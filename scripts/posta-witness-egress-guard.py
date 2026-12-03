#!/usr/bin/python3
"""Fail-closed, fixed-kind DNS/nft guard for V2 witness dialers.

The root service selects one immutable kind.  Each instance owns one nft table
and one short-lived state file; it never removes or rewrites the other kind.
The implementation is independent from the V1 guard.  No caller supplies a
destination, table, path or UID.
"""

import hashlib
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time


KIND_ENV = "POSTA_WITNESS_EGRESS_KIND"
STATE_DIRECTORY = Path("/run/posta-authority-egress-v2")
BOOT_ID = Path("/proc/sys/kernel/random/boot_id")
RESOLVECTL = "/usr/bin/resolvectl"
NFT = "/usr/sbin/nft"
KINDS = {
    "main": {
        "kind": "main",
        "config": Path("/etc/posta/intake/posta-witness-egress-main.json"),
        "state": STATE_DIRECTORY / "main-allowlist.json",
        "table": "posta_witness_egress_main",
        "dialerUser": "posta-witness-egress-main",
    },
    "dlq": {
        "kind": "dlq",
        "config": Path("/etc/posta/intake/posta-witness-egress-dlq.json"),
        "state": STATE_DIRECTORY / "dlq-allowlist.json",
        "table": "posta_witness_egress_dlq",
        "dialerUser": "posta-witness-egress-dlq",
    },
}
MAX_STATE_BYTES = 16_384
MAX_CONFIG_BYTES = 4_096
MAX_NFT_JSON_BYTES = 131_072
MAX_ADDRESSES = 16
MIN_TTL_SECONDS = 15
MAX_TTL_SECONDS = 120
MIN_REFRESH_SECONDS = 5
VERIFY_INTERVAL_SECONDS = 1.0
REFRESH_DEADLINE_SECONDS = 20.0
UUID = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
)
FQDN = re.compile(
    r"(?=^.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+"
    r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$"
)
STABLE_FIELDS = (
    "st_dev", "st_ino", "st_mode", "st_uid", "st_gid", "st_nlink",
    "st_size", "st_mtime_ns", "st_ctime_ns",
)


def unavailable():
    return RuntimeError("witness egress guard unavailable")


def require(value):
    if not value:
        raise unavailable()


def _pairs(items):
    result = {}
    for name, value in items:
        require(name not in result)
        result[name] = value
    return result


def _stable(left, right):
    return all(getattr(left, name) == getattr(right, name) for name in STABLE_FIELDS)


def _exact(value, fields):
    require(isinstance(value, dict) and set(value) == set(fields))
    return value


def _dns_name(value):
    if not isinstance(value, str) or FQDN.fullmatch(value) is None or value != value.lower():
        return False
    try:
        ipaddress.ip_address(value)
    except ValueError:
        return True
    return False


def read_root_file(path, limit):
    require(path.is_absolute() and os.path.realpath(path) == str(path))
    current = path.parent
    while str(current) != "/":
        parent = current.lstat()
        require(
            stat.S_ISDIR(parent.st_mode)
            and parent.st_uid == 0
            and parent.st_gid == 0
            and not parent.st_mode & 0o022
        )
        current = current.parent
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        before = os.fstat(descriptor)
        require(
            stat.S_ISREG(before.st_mode)
            and before.st_uid == 0
            and before.st_gid == 0
            and before.st_nlink == 1
            and stat.S_IMODE(before.st_mode) == 0o444
            and 0 < before.st_size <= limit
            and _stable(before, path.lstat())
        )
        raw = bytearray()
        while len(raw) < before.st_size:
            chunk = os.pread(descriptor, before.st_size - len(raw), len(raw))
            require(chunk)
            raw.extend(chunk)
        require(_stable(before, os.fstat(descriptor)) and _stable(before, path.lstat()))
        return bytes(raw), before
    finally:
        os.close(descriptor)


def load_config(selected):
    require(selected is KINDS[selected["kind"]])
    raw, info = read_root_file(selected["config"], MAX_CONFIG_BYTES)
    try:
        value = json.loads(raw, object_pairs_hook=_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise unavailable() from error
    _exact(value, ("version", "fqdn", "port", "refreshSeconds", "elementTtlSeconds"))
    require(
        value["version"] == 1
        and _dns_name(value["fqdn"])
        and value["port"] == 443
        and type(value["refreshSeconds"]) is int
        and MIN_REFRESH_SECONDS <= value["refreshSeconds"] <= 30
        and type(value["elementTtlSeconds"]) is int
        and MIN_TTL_SECONDS <= value["elementTtlSeconds"] <= MAX_TTL_SECONDS
        and value["refreshSeconds"] * 2 <= value["elementTtlSeconds"]
    )
    canonical = (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")
    require(raw == canonical)
    return value, hashlib.sha256(raw).hexdigest(), info


def parse_resolved_records(raw, fqdn, record_type):
    require(record_type in (1, 28) and isinstance(raw, bytes) and 0 < len(raw) <= 16_384)
    require(b"\r" not in raw and b"\0" not in raw)
    addresses = []
    expected = "A" if record_type == 1 else "AAAA"
    lines = raw.splitlines()
    require(1 <= len(lines) <= MAX_ADDRESSES * 2)
    for line in lines:
        try:
            fields = line.decode("ascii").split(" ")
        except UnicodeDecodeError as error:
            raise unavailable() from error
        require(
            len(fields) == 4
            and fields[0] in (fqdn, fqdn + ".")
            and fields[1] == "IN"
            and fields[2] == expected
        )
        try:
            address = ipaddress.ip_address(fields[3])
        except ValueError as error:
            raise unavailable() from error
        require(
            address.version == (4 if record_type == 1 else 6)
            and fields[3] == address.compressed.lower()
            and address.is_global
            and not address.is_multicast
            and not address.is_unspecified
            and not address.is_loopback
            and not address.is_link_local
            and not getattr(address, "ipv4_mapped", None)
        )
        if fields[3] not in addresses:
            addresses.append(fields[3])
    require(addresses)
    return tuple(sorted(addresses, key=lambda item: (ipaddress.ip_address(item).version, item)))


def resolve(fqdn):
    addresses = []
    for name, record_type in (("A", 1), ("AAAA", 28)):
        result = subprocess.run(
            [RESOLVECTL, "query", "--legend=no", f"--type={name}", fqdn],
            check=False,
            capture_output=True,
            timeout=4,
            env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "SYSTEMD_COLORS": "0"},
        )
        require(len(result.stdout) <= 16_384 and len(result.stderr) <= 4_096)
        if result.returncode == 0:
            require(not result.stderr)
            addresses.extend(parse_resolved_records(result.stdout, fqdn, record_type))
    unique = tuple(sorted(set(addresses), key=lambda item: (ipaddress.ip_address(item).version, item)))
    require(1 <= len(unique) <= MAX_ADDRESSES)
    return unique


def selected_kind(environment=None):
    source = os.environ if environment is None else environment
    kind = source.get(KIND_ENV)
    require(kind in KINDS)
    return KINDS[kind]


def install_batch(selected, uid):
    require(selected is KINDS[selected["kind"]] and type(uid) is int and uid > 0)
    table = selected["table"]
    return f"""add table inet {table}
add set inet {table} allowed_v4 {{ type ipv4_addr; flags timeout; }}
add set inet {table} allowed_v6 {{ type ipv6_addr; flags timeout; }}
add chain inet {table} output {{ type filter hook output priority -150; policy accept; }}
add rule inet {table} output meta skuid {uid} tcp dport 443 ip daddr @allowed_v4 accept
add rule inet {table} output meta skuid {uid} tcp dport 443 ip6 daddr @allowed_v6 accept
add rule inet {table} output meta skuid {uid} drop
"""


def refresh_batch(selected, addresses, ttl_seconds):
    require(
        selected is KINDS[selected["kind"]]
        and isinstance(addresses, tuple)
        and 1 <= len(addresses) <= MAX_ADDRESSES
        and type(ttl_seconds) is int
        and MIN_TTL_SECONDS <= ttl_seconds <= MAX_TTL_SECONDS
    )
    table = selected["table"]
    lines = [f"flush set inet {table} allowed_v4", f"flush set inet {table} allowed_v6"]
    for version, name in ((4, "allowed_v4"), (6, "allowed_v6")):
        items = [item for item in addresses if ipaddress.ip_address(item).version == version]
        if items:
            elements = ", ".join(f"{item} timeout {ttl_seconds}s" for item in items)
            lines.append(f"add element inet {table} {name} {{ {elements} }}")
    return "\n".join(lines) + "\n"


def run_nft(selected, batch):
    require(selected is KINDS[selected["kind"]] and isinstance(batch, str) and batch.endswith("\n"))
    for arguments in ((NFT, "--check", "--file", "-"), (NFT, "--file", "-")):
        result = subprocess.run(
            list(arguments), input=batch.encode("ascii"), check=False,
            capture_output=True, timeout=3,
            env={"PATH": "/usr/sbin:/usr/bin:/bin", "LC_ALL": "C"},
        )
        require(result.returncode == 0 and not result.stdout and not result.stderr)


def table_exists(selected):
    require(selected is KINDS[selected["kind"]])
    result = subprocess.run(
        [NFT, "--json", "list", "tables"], check=False, capture_output=True,
        timeout=3, env={"PATH": "/usr/sbin:/usr/bin:/bin", "LC_ALL": "C"},
    )
    require(result.returncode == 0 and not result.stderr and 0 < len(result.stdout) <= MAX_NFT_JSON_BYTES)
    try:
        document = json.loads(result.stdout, object_pairs_hook=_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise unavailable() from error
    _exact(document, ("nftables",))
    found = 0
    for index, item in enumerate(document["nftables"]):
        require(isinstance(item, dict) and len(item) == 1)
        kind, value = next(iter(item.items()))
        if index == 0:
            require(kind == "metainfo")
            continue
        require(kind == "table" and isinstance(value, dict))
        if value.get("family") == "inet" and value.get("name") == selected["table"]:
            found += 1
    require(found <= 1)
    return found == 1


def _positive(value):
    return type(value) is int and value > 0


def parse_nft_ruleset(selected, raw, uid, addresses, ttl_seconds):
    require(
        selected is KINDS[selected["kind"]]
        and isinstance(raw, bytes)
        and 0 < len(raw) <= MAX_NFT_JSON_BYTES
        and _positive(uid)
        and isinstance(addresses, tuple)
        and len(addresses) <= MAX_ADDRESSES
        and type(ttl_seconds) is int
        and MIN_TTL_SECONDS <= ttl_seconds <= MAX_TTL_SECONDS
    )
    try:
        document = json.loads(raw, object_pairs_hook=_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise unavailable() from error
    _exact(document, ("nftables",))
    objects = document["nftables"]
    require(isinstance(objects, list) and len(objects) == 8)
    expected_kinds = ("metainfo", "table", "set", "set", "chain", "rule", "rule", "rule")
    values = []
    for item, expected_kind in zip(objects, expected_kinds, strict=True):
        require(isinstance(item, dict) and set(item) == {expected_kind})
        values.append(item[expected_kind])
    meta, table, v4_set, v6_set, chain, *rules = values
    _exact(meta, ("version", "release_name", "json_schema_version"))
    require(meta["json_schema_version"] == 1)
    _exact(table, ("family", "name", "handle"))
    require(table["family"] == "inet" and table["name"] == selected["table"] and _positive(table["handle"]))
    expected_addresses = {
        4: tuple(item for item in addresses if ipaddress.ip_address(item).version == 4),
        6: tuple(item for item in addresses if ipaddress.ip_address(item).version == 6),
    }
    # Table handles and table-object handles use separate nft namespaces.  Set,
    # chain and rule handles within this table must still be pairwise distinct.
    handles = []
    for observed, version, name, nft_type in (
        (v4_set, 4, "allowed_v4", "ipv4_addr"),
        (v6_set, 6, "allowed_v6", "ipv6_addr"),
    ):
        required = {"family", "name", "table", "type", "handle", "flags"}
        require(isinstance(observed, dict) and set(observed) in (required, required | {"elem"}))
        require(
            observed["family"] == "inet"
            and observed["name"] == name
            and observed["table"] == selected["table"]
            and observed["type"] == nft_type
            and observed["flags"] == ["timeout"]
            and _positive(observed["handle"])
        )
        actual = []
        for wrapper in observed.get("elem", []):
            _exact(wrapper, ("elem",))
            element = _exact(wrapper["elem"], ("val", "timeout", "expires"))
            try:
                address = ipaddress.ip_address(element["val"])
            except ValueError as error:
                raise unavailable() from error
            require(
                address.version == version
                and element["val"] == address.compressed.lower()
                and element["timeout"] == ttl_seconds
                and _positive(element["expires"])
                and element["expires"] <= ttl_seconds
            )
            actual.append(element["val"])
        require(tuple(sorted(actual)) == tuple(sorted(expected_addresses[version])) and len(actual) == len(set(actual)))
        handles.append(observed["handle"])
    _exact(chain, ("family", "table", "name", "handle", "type", "hook", "prio", "policy"))
    require(
        chain["family"] == "inet"
        and chain["table"] == selected["table"]
        and chain["name"] == "output"
        and chain["type"] == "filter"
        and chain["hook"] == "output"
        and chain["prio"] == -150
        and chain["policy"] == "accept"
        and _positive(chain["handle"])
    )
    match_uid = {"match": {"op": "==", "left": {"meta": {"key": "skuid"}}, "right": uid}}
    match_port = {"match": {"op": "==", "left": {"payload": {"protocol": "tcp", "field": "dport"}}, "right": 443}}
    expected_rules = (
        [match_uid, match_port, {"match": {"op": "==", "left": {"payload": {"protocol": "ip", "field": "daddr"}}, "right": "@allowed_v4"}}, {"accept": None}],
        [match_uid, match_port, {"match": {"op": "==", "left": {"payload": {"protocol": "ip6", "field": "daddr"}}, "right": "@allowed_v6"}}, {"accept": None}],
        [match_uid, {"drop": None}],
    )
    handles.append(chain["handle"])
    for rule, expressions in zip(rules, expected_rules, strict=True):
        _exact(rule, ("family", "table", "chain", "handle", "expr"))
        require(
            rule["family"] == "inet"
            and rule["table"] == selected["table"]
            and rule["chain"] == "output"
            and _positive(rule["handle"])
            and rule["expr"] == expressions
        )
        handles.append(rule["handle"])
    require(len(handles) == len(set(handles)))
    return True


def observe_ruleset(selected, uid, addresses, ttl_seconds):
    require(selected is KINDS[selected["kind"]])
    result = subprocess.run(
        [NFT, "--json", "list", "table", "inet", selected["table"]],
        check=False, capture_output=True, timeout=3,
        env={"PATH": "/usr/sbin:/usr/bin:/bin", "LC_ALL": "C"},
    )
    require(result.returncode == 0 and not result.stderr and 0 < len(result.stdout) <= MAX_NFT_JSON_BYTES)
    return parse_nft_ruleset(selected, result.stdout, uid, addresses, ttl_seconds)


def ensure_table(selected, uid):
    exists = table_exists(selected)
    batch = (
        f"delete table inet {selected['table']}\n" if exists else ""
    ) + install_batch(selected, uid)
    run_nft(selected, batch)


def force_deny_all(selected, uid):
    ensure_table(selected, uid)
    observe_ruleset(selected, uid, (), MIN_TTL_SECONDS)


def cleanup_table(selected):
    require(selected is KINDS[selected["kind"]])
    if not table_exists(selected):
        return
    result = subprocess.run(
        [NFT, "delete", "table", "inet", selected["table"]], check=False,
        capture_output=True, timeout=3,
        env={"PATH": "/usr/sbin:/usr/bin:/bin", "LC_ALL": "C"},
    )
    require(result.returncode == 0 and not result.stdout and not result.stderr)
    require(not table_exists(selected))


def _boot_id():
    value = BOOT_ID.read_text(encoding="ascii").strip().lower()
    require(UUID.fullmatch(value) is not None)
    return value


def state_payload(selected, config, config_digest, uid, addresses, now_wall, now_mono_ns):
    require(
        selected is KINDS[selected["kind"]]
        and isinstance(uid, int)
        and not isinstance(uid, bool)
        and uid > 0
        and isinstance(addresses, tuple)
        and 1 <= len(addresses) <= MAX_ADDRESSES
    )
    ttl = config["elementTtlSeconds"]
    value = {
        "version": 1,
        "kind": selected["kind"],
        "bootId": _boot_id(),
        "configDigest": config_digest,
        "fqdn": config["fqdn"],
        "port": 443,
        "dialerUid": uid,
        "addresses": list(addresses),
        "refreshedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now_wall)),
        "refreshedMonotonicNs": now_mono_ns,
        "expiresMonotonicNs": now_mono_ns + ttl * 1_000_000_000,
        "elementTtlSeconds": ttl,
    }
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":")).encode("ascii")
    value["rulesetDigest"] = hashlib.sha256(encoded).hexdigest()
    return value


def _directory_identity():
    info = STATE_DIRECTORY.lstat()
    require(
        stat.S_ISDIR(info.st_mode)
        and info.st_uid == 0
        and info.st_gid == 0
        and stat.S_IMODE(info.st_mode) in (0o555, 0o755)
        and STATE_DIRECTORY.resolve() == STATE_DIRECTORY
    )
    return tuple(
        getattr(info, name)
        for name in ("st_dev", "st_ino", "st_mode", "st_uid", "st_gid")
    )


def publish_state(selected, value, guard=None):
    require(selected is KINDS[selected["kind"]])
    before = _directory_identity()
    raw = (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")
    require(0 < len(raw) <= MAX_STATE_BYTES)
    descriptor, temporary = tempfile.mkstemp(
        prefix=f".{selected['kind']}-allowlist-", dir=STATE_DIRECTORY
    )
    try:
        os.fchmod(descriptor, 0o444)
        require(os.write(descriptor, raw) == len(raw))
        os.fsync(descriptor)
        os.close(descriptor)
        descriptor = -1
        require(_directory_identity() == before)
        if guard is not None:
            guard()
        os.replace(temporary, selected["state"])
        parent = os.open(
            STATE_DIRECTORY, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC
        )
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
        require(_directory_identity() == before)
        if guard is not None:
            guard()
    finally:
        if descriptor >= 0:
            os.close(descriptor)
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass


def invalidate_state(selected):
    require(selected is KINDS[selected["kind"]] and selected["state"].parent == STATE_DIRECTORY)
    _directory_identity()
    try:
        selected["state"].unlink()
    except FileNotFoundError:
        return
    parent = os.open(STATE_DIRECTORY, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)


def verify_published_state(selected, expected):
    raw, info = read_root_file(selected["state"], MAX_STATE_BYTES)
    canonical = (
        json.dumps(expected, sort_keys=True, separators=(",", ":")) + "\n"
    ).encode("ascii")
    require(
        stat.S_IMODE(info.st_mode) == 0o444
        and raw == canonical
        and expected["kind"] == selected["kind"]
        and time.monotonic_ns() < expected["expiresMonotonicNs"]
    )


def verify_live(selected, expected, uid):
    verify_published_state(selected, expected)
    return observe_ruleset(
        selected,
        uid,
        tuple(expected["addresses"]),
        expected["elementTtlSeconds"],
    )


def _active(stopped, deadline):
    require(not stopped() and time.monotonic() < deadline)


def refresh_once(selected, config, config_digest, uid, stopped=lambda: False):
    started_wall = time.time()
    started = time.monotonic()
    started_ns = time.monotonic_ns()
    deadline = min(
        started + REFRESH_DEADLINE_SECONDS,
        started_ns / 1_000_000_000 + config["elementTtlSeconds"],
    )
    active = lambda: _active(stopped, deadline)
    active()
    addresses = resolve(config["fqdn"])
    active()
    run_nft(selected, refresh_batch(selected, addresses, config["elementTtlSeconds"]))
    active()
    # The kernel policy is observed before any usable state is published.  The
    # state deadline starts before the nft elements, so it cannot outlive them.
    observe_ruleset(selected, uid, addresses, config["elementTtlSeconds"])
    active()
    value = state_payload(
        selected, config, config_digest, uid, addresses, started_wall, started_ns
    )
    active()
    publish_state(selected, value, guard=active)
    active()
    verify_live(selected, value, uid)
    active()
    return value


def watchdog_environment():
    value = os.environ.get("WATCHDOG_USEC")
    if value is None:
        return None
    require(value.isascii() and value.isdigit() and 1_000_000 <= int(value) <= 60_000_000)
    pid = os.environ.get("WATCHDOG_PID", str(os.getpid()))
    require(pid.isascii() and pid.isdigit() and int(pid) == os.getpid())
    return int(value) / 3_000_000


def notifier():
    address = os.environ.get("NOTIFY_SOCKET", "")
    require(address.startswith(("/", "@")) and len(address) <= 107)
    target = "\0" + address[1:] if address.startswith("@") else address
    channel = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    channel.connect(target)
    return channel


def notify(channel, selected, watchdog=False):
    prefix = "WATCHDOG=1" if watchdog else "READY=1"
    message = f"{prefix}\nSTATUS=witness egress {selected['kind']} verified\n".encode("ascii")
    require(channel.send(message) == len(message))


def _deny(selected, uid):
    try:
        invalidate_state(selected)
    finally:
        force_deny_all(selected, uid)


def main():
    require(
        sys.platform == "linux"
        and os.geteuid() == 0
        and sys.argv[1:] in ([], ["--cleanup"])
        and os.environ.get("NODE_ENV") == "production"
        and not any(name.startswith(("AWS_", "SES_", "SQS_")) for name in os.environ)
    )
    selected = selected_kind()
    account = pwd.getpwnam(selected["dialerUser"])
    require(account.pw_uid > 0)
    _directory_identity()
    if sys.argv[1:] == ["--cleanup"]:
        _deny(selected, account.pw_uid)
        return
    # Seal this kind before trusting configuration or DNS.  A prior state file
    # must never survive a failed restart while its monotonic TTL is still live.
    _deny(selected, account.pw_uid)
    config, config_digest, _ = load_config(selected)
    stopped = False

    def stop(*_unused):
        nonlocal stopped
        stopped = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        current = refresh_once(
            selected, config, config_digest, account.pw_uid, stopped=lambda: stopped
        )
        watchdog_interval = watchdog_environment()
        verify_interval = min(
            VERIFY_INTERVAL_SECONDS,
            watchdog_interval if watchdog_interval is not None else VERIFY_INTERVAL_SECONDS,
        )
        with notifier() as channel:
            require(not stopped)
            notify(channel, selected)
            require(not stopped)
            refresh_deadline = time.monotonic() + config["refreshSeconds"]
            verify_deadline = time.monotonic() + verify_interval
            while not stopped:
                deadline = min(refresh_deadline, verify_deadline)
                while not stopped and time.monotonic() < deadline:
                    time.sleep(min(0.25, max(0.0, deadline - time.monotonic())))
                if stopped:
                    break
                now = time.monotonic()
                if now >= refresh_deadline:
                    current = refresh_once(
                        selected,
                        config,
                        config_digest,
                        account.pw_uid,
                        stopped=lambda: stopped,
                    )
                    refresh_deadline = time.monotonic() + config["refreshSeconds"]
                else:
                    require(not stopped)
                    verify_live(selected, current, account.pw_uid)
                    require(not stopped)
                if watchdog_interval is not None:
                    notify(channel, selected, watchdog=True)
                verify_deadline = time.monotonic() + verify_interval
    finally:
        _deny(selected, account.pw_uid)


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        sys.stderr.write("witness egress guard unavailable\n")
        raise SystemExit(1)
