#!/usr/bin/python3
"""Fail-closed DNS/nftables guard for the fixed Posta authority dialer.

The guard has no access to mTLS material. It resolves one root-owned FQDN
through systemd-resolved, publishes a short-lived root-owned address snapshot,
and installs an nftables output rule that permits only the fixed dialer UID to
reach those addresses on TCP/443. An empty or expired set is deny-all.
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


CONFIG = Path("/etc/posta/authority-egress.json")
STATE_DIRECTORY = Path("/run/posta-authority-egress")
STATE = STATE_DIRECTORY / "allowlist.json"
BOOT_ID = Path("/proc/sys/kernel/random/boot_id")
RESOLVECTL = "/usr/bin/resolvectl"
NFT = "/usr/sbin/nft"
TABLE = "posta_authority_egress"
DIALER_USER = "posta-authority-egress-dialer"
MAX_CONFIG_BYTES = 4096
MAX_STATE_BYTES = 16384
MAX_NFT_JSON_BYTES = 131072
MAX_ADDRESSES = 16
MIN_TTL_SECONDS = 15
MAX_TTL_SECONDS = 120
MIN_REFRESH_SECONDS = 5
VERIFY_INTERVAL_SECONDS = 1.0
UUID = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
)
FQDN = re.compile(
    r"(?=^.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$"
)
STABLE_FIELDS = (
    "st_dev",
    "st_ino",
    "st_mode",
    "st_uid",
    "st_gid",
    "st_nlink",
    "st_size",
    "st_mtime_ns",
    "st_ctime_ns",
)


def require(value):
    if not value:
        raise RuntimeError("authority egress guard unavailable")


def exact_object(raw, fields):
    require(isinstance(raw, dict) and set(raw) == set(fields))
    return raw


def dns_name(value):
    if not isinstance(value, str) or FQDN.fullmatch(value) is None:
        return False
    try:
        ipaddress.ip_address(value)
    except ValueError:
        return value == value.lower()
    return False


def stable(left, right):
    return all(getattr(left, name) == getattr(right, name) for name in STABLE_FIELDS)


def read_root_file(path, limit):
    require(path.is_absolute())
    descriptor = os.open(
        path,
        os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK,
    )
    try:
        before = os.fstat(descriptor)
        require(
            stat.S_ISREG(before.st_mode)
            and before.st_uid == 0
            and before.st_nlink == 1
            and not before.st_mode & 0o022
            and 0 < before.st_size <= limit
        )
        value = bytearray()
        while len(value) <= limit:
            chunk = os.read(descriptor, min(65536, limit + 1 - len(value)))
            if not chunk:
                break
            value.extend(chunk)
        after = os.fstat(descriptor)
        require(
            len(value) == before.st_size
            and len(value) <= limit
            and stable(before, after)
            and stable(after, path.lstat())
        )
        return bytes(value), before
    finally:
        os.close(descriptor)


def load_config(path=CONFIG):
    raw, info = read_root_file(path, MAX_CONFIG_BYTES)
    try:
        value = json.loads(raw, object_pairs_hook=_unique_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeError("authority egress guard unavailable") from error
    exact_object(
        value,
        ("version", "fqdn", "port", "refreshSeconds", "elementTtlSeconds"),
    )
    require(
        value["version"] == 1
        and dns_name(value["fqdn"])
        and value["port"] == 443
        and isinstance(value["refreshSeconds"], int)
        and MIN_REFRESH_SECONDS <= value["refreshSeconds"] <= 30
        and isinstance(value["elementTtlSeconds"], int)
        and MIN_TTL_SECONDS <= value["elementTtlSeconds"] <= MAX_TTL_SECONDS
        and value["refreshSeconds"] * 2 <= value["elementTtlSeconds"]
    )
    canonical = (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode(
        "ascii"
    )
    require(raw == canonical)
    return value, hashlib.sha256(raw).hexdigest(), info


def _unique_pairs(pairs):
    value = {}
    for name, item in pairs:
        require(name not in value)
        value[name] = item
    return value


def parse_resolved_records(raw, fqdn, record_type):
    """Parse the legend-free textual DNS RR form emitted by resolvectl."""
    require(record_type in (1, 28) and isinstance(raw, bytes) and 0 < len(raw) <= 16384)
    require(b"\r" not in raw and b"\0" not in raw)
    lines = raw.splitlines()
    require(1 <= len(lines) <= MAX_ADDRESSES * 2)
    addresses = []
    expected_type = "A" if record_type == 1 else "AAAA"
    for line in lines:
        try:
            text = line.decode("ascii")
        except UnicodeDecodeError as error:
            raise RuntimeError("authority egress guard unavailable") from error
        fields = text.split(" ")
        require(
            len(fields) == 4
            and fields[0].rstrip(".").lower() == fqdn
            and fields[0] in (fqdn, fqdn + ".")
            and fields[1] == "IN"
            and fields[2] == expected_type
        )
        try:
            address = ipaddress.ip_address(fields[3])
        except ValueError as error:
            raise RuntimeError("authority egress guard unavailable") from error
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
        canonical = address.compressed.lower()
        if canonical not in addresses:
            addresses.append(canonical)
    require(1 <= len(addresses) <= MAX_ADDRESSES)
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
        require(len(result.stdout) <= 16384 and len(result.stderr) <= 4096)
        if result.returncode == 0:
            require(not result.stderr)
            addresses.extend(parse_resolved_records(result.stdout, fqdn, record_type))
    unique = tuple(sorted(set(addresses), key=lambda item: (ipaddress.ip_address(item).version, item)))
    require(1 <= len(unique) <= MAX_ADDRESSES)
    return unique


def install_batch(uid):
    require(isinstance(uid, int) and uid > 0)
    return f"""add table inet {TABLE}
add set inet {TABLE} allowed_v4 {{ type ipv4_addr; flags timeout; }}
add set inet {TABLE} allowed_v6 {{ type ipv6_addr; flags timeout; }}
add chain inet {TABLE} output {{ type filter hook output priority -150; policy accept; }}
add rule inet {TABLE} output meta skuid {uid} tcp dport 443 ip daddr @allowed_v4 accept
add rule inet {TABLE} output meta skuid {uid} tcp dport 443 ip6 daddr @allowed_v6 accept
add rule inet {TABLE} output meta skuid {uid} drop
"""


def refresh_batch(addresses, ttl_seconds):
    require(
        isinstance(addresses, tuple)
        and 1 <= len(addresses) <= MAX_ADDRESSES
        and isinstance(ttl_seconds, int)
        and MIN_TTL_SECONDS <= ttl_seconds <= MAX_TTL_SECONDS
    )
    v4 = [item for item in addresses if ipaddress.ip_address(item).version == 4]
    v6 = [item for item in addresses if ipaddress.ip_address(item).version == 6]
    lines = [
        f"flush set inet {TABLE} allowed_v4",
        f"flush set inet {TABLE} allowed_v6",
    ]
    if v4:
        elements = ", ".join(f"{item} timeout {ttl_seconds}s" for item in v4)
        lines.append(f"add element inet {TABLE} allowed_v4 {{ {elements} }}")
    if v6:
        elements = ", ".join(f"{item} timeout {ttl_seconds}s" for item in v6)
        lines.append(f"add element inet {TABLE} allowed_v6 {{ {elements} }}")
    return "\n".join(lines) + "\n"


def deny_all_batch():
    return (
        f"flush set inet {TABLE} allowed_v4\n"
        f"flush set inet {TABLE} allowed_v6\n"
    )


def _positive_integer(value):
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def _canonical_address(value, version):
    require(isinstance(value, str))
    try:
        address = ipaddress.ip_address(value)
    except ValueError as error:
        raise RuntimeError("authority egress guard unavailable") from error
    require(address.version == version and value == address.compressed.lower())
    return value


def parse_nft_ruleset(raw, uid, addresses, ttl_seconds):
    """Validate the complete live nft table emitted by ``nft --json``."""
    require(
        isinstance(raw, bytes)
        and 0 < len(raw) <= MAX_NFT_JSON_BYTES
        and _positive_integer(uid)
        and isinstance(addresses, tuple)
        and len(addresses) <= MAX_ADDRESSES
        and isinstance(ttl_seconds, int)
        and MIN_TTL_SECONDS <= ttl_seconds <= MAX_TTL_SECONDS
    )
    try:
        document = json.loads(raw, object_pairs_hook=_unique_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeError("authority egress guard unavailable") from error
    exact_object(document, ("nftables",))
    objects = document["nftables"]
    require(isinstance(objects, list) and len(objects) == 8)
    kinds = []
    values = []
    for item in objects:
        require(isinstance(item, dict) and len(item) == 1)
        kind, value = next(iter(item.items()))
        require(kind in ("metainfo", "table", "set", "chain", "rule"))
        kinds.append(kind)
        values.append(value)
    require(kinds == ["metainfo", "table", "set", "set", "chain", "rule", "rule", "rule"])

    metainfo, table, v4_set, v6_set, chain, *rules = values
    exact_object(metainfo, ("version", "release_name", "json_schema_version"))
    require(
        isinstance(metainfo["version"], str)
        and isinstance(metainfo["release_name"], str)
        and metainfo["json_schema_version"] == 1
    )
    exact_object(table, ("family", "name", "handle"))
    require(
        table["family"] == "inet"
        and table["name"] == TABLE
        and _positive_integer(table["handle"])
    )

    expected_by_version = {
        4: tuple(item for item in addresses if ipaddress.ip_address(item).version == 4),
        6: tuple(item for item in addresses if ipaddress.ip_address(item).version == 6),
    }
    for observed, version, name, kind in (
        (v4_set, 4, "allowed_v4", "ipv4_addr"),
        (v6_set, 6, "allowed_v6", "ipv6_addr"),
    ):
        base_fields = {"family", "name", "table", "type", "handle", "flags"}
        require(isinstance(observed, dict) and set(observed) in (base_fields, base_fields | {"elem"}))
        require(
            observed["family"] == "inet"
            and observed["name"] == name
            and observed["table"] == TABLE
            and observed["type"] == kind
            and _positive_integer(observed["handle"])
            and observed["flags"] == ["timeout"]
        )
        elements = observed.get("elem", [])
        require(isinstance(elements, list) and len(elements) == len(expected_by_version[version]))
        actual = []
        for wrapper in elements:
            exact_object(wrapper, ("elem",))
            element = exact_object(wrapper["elem"], ("val", "timeout", "expires"))
            actual.append(_canonical_address(element["val"], version))
            require(
                element["timeout"] == ttl_seconds
                and isinstance(element["expires"], int)
                and not isinstance(element["expires"], bool)
                and 0 < element["expires"] <= ttl_seconds
            )
        require(
            len(actual) == len(set(actual))
            and tuple(sorted(actual)) == tuple(sorted(expected_by_version[version]))
        )

    exact_object(chain, ("family", "table", "name", "handle", "type", "hook", "prio", "policy"))
    require(
        chain["family"] == "inet"
        and chain["table"] == TABLE
        and chain["name"] == "output"
        and _positive_integer(chain["handle"])
        and chain["type"] == "filter"
        and chain["hook"] == "output"
        and chain["prio"] == -150
        and chain["policy"] == "accept"
    )
    expected_expressions = [
        [
            {"match": {"op": "==", "left": {"meta": {"key": "skuid"}}, "right": uid}},
            {"match": {"op": "==", "left": {"payload": {"protocol": "tcp", "field": "dport"}}, "right": 443}},
            {"match": {"op": "==", "left": {"payload": {"protocol": "ip", "field": "daddr"}}, "right": "@allowed_v4"}},
            {"accept": None},
        ],
        [
            {"match": {"op": "==", "left": {"meta": {"key": "skuid"}}, "right": uid}},
            {"match": {"op": "==", "left": {"payload": {"protocol": "tcp", "field": "dport"}}, "right": 443}},
            {"match": {"op": "==", "left": {"payload": {"protocol": "ip6", "field": "daddr"}}, "right": "@allowed_v6"}},
            {"accept": None},
        ],
        [
            {"match": {"op": "==", "left": {"meta": {"key": "skuid"}}, "right": uid}},
            {"drop": None},
        ],
    ]
    handles = [v4_set["handle"], v6_set["handle"], chain["handle"]]
    for rule, expressions in zip(rules, expected_expressions, strict=True):
        exact_object(rule, ("family", "table", "chain", "handle", "expr"))
        require(
            rule["family"] == "inet"
            and rule["table"] == TABLE
            and rule["chain"] == "output"
            and _positive_integer(rule["handle"])
            and rule["expr"] == expressions
        )
        handles.append(rule["handle"])
    require(len(handles) == len(set(handles)))
    return True


def observe_ruleset(uid, addresses, ttl_seconds, nft=NFT):
    result = subprocess.run(
        [nft, "--json", "list", "table", "inet", TABLE],
        check=False,
        capture_output=True,
        timeout=3,
        env={"PATH": "/usr/sbin:/usr/bin:/bin", "LC_ALL": "C"},
    )
    require(
        result.returncode == 0
        and not result.stderr
        and 0 < len(result.stdout) <= MAX_NFT_JSON_BYTES
    )
    return parse_nft_ruleset(result.stdout, uid, addresses, ttl_seconds)


def run_nft(batch, nft=NFT):
    require(isinstance(batch, str) and 1 <= len(batch) <= 16384 and batch.endswith("\n"))
    result = subprocess.run(
        [nft, "--check", "--file", "-"],
        input=batch.encode("ascii"),
        check=False,
        capture_output=True,
        timeout=3,
        env={"PATH": "/usr/sbin:/usr/bin:/bin", "LC_ALL": "C"},
    )
    require(result.returncode == 0 and not result.stdout and not result.stderr)
    result = subprocess.run(
        [nft, "--file", "-"],
        input=batch.encode("ascii"),
        check=False,
        capture_output=True,
        timeout=3,
        env={"PATH": "/usr/sbin:/usr/bin:/bin", "LC_ALL": "C"},
    )
    require(result.returncode == 0 and not result.stdout and not result.stderr)


def table_exists(nft=NFT):
    result = subprocess.run(
        [nft, "--json", "list", "tables"],
        check=False,
        capture_output=True,
        timeout=3,
        env={"PATH": "/usr/sbin:/usr/bin:/bin", "LC_ALL": "C"},
    )
    require(
        result.returncode == 0
        and not result.stderr
        and 0 < len(result.stdout) <= MAX_NFT_JSON_BYTES
    )
    try:
        document = json.loads(result.stdout, object_pairs_hook=_unique_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeError("authority egress guard unavailable") from error
    exact_object(document, ("nftables",))
    require(isinstance(document["nftables"], list) and document["nftables"])
    found = 0
    for index, item in enumerate(document["nftables"]):
        require(isinstance(item, dict) and len(item) == 1)
        kind, value = next(iter(item.items()))
        if index == 0:
            require(kind == "metainfo")
            exact_object(value, ("version", "release_name", "json_schema_version"))
            require(value["json_schema_version"] == 1)
            continue
        require(kind == "table")
        exact_object(value, ("family", "name", "handle"))
        require(
            isinstance(value["family"], str)
            and isinstance(value["name"], str)
            and _positive_integer(value["handle"])
        )
        if value["family"] == "inet" and value["name"] == TABLE:
            found += 1
    require(found <= 1)
    return found == 1


def ensure_table(uid):
    exists = table_exists()
    batch = (f"delete table inet {TABLE}\n" if exists else "") + install_batch(uid)
    run_nft(batch)


def force_deny_all(uid):
    ensure_table(uid)
    observe_ruleset(uid, (), MIN_TTL_SECONDS)


def cleanup_table(nft=NFT):
    if not table_exists(nft):
        return
    result = subprocess.run(
        [nft, "delete", "table", "inet", TABLE],
        check=False,
        capture_output=True,
        timeout=3,
        env={"PATH": "/usr/sbin:/usr/bin:/bin", "LC_ALL": "C"},
    )
    require(result.returncode == 0 and not result.stdout and not result.stderr)
    require(not table_exists(nft))


def _boot_id():
    value = BOOT_ID.read_text(encoding="ascii").strip().lower()
    require(UUID.fullmatch(value) is not None)
    return value


def state_payload(config, config_digest, uid, addresses, now_wall, now_mono_ns):
    ttl = config["elementTtlSeconds"]
    value = {
        "version": 1,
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
    digest_input = json.dumps(value, sort_keys=True, separators=(",", ":")).encode("ascii")
    value["rulesetDigest"] = hashlib.sha256(digest_input).hexdigest()
    return value


def publish_state(value, directory=STATE_DIRECTORY, destination=STATE):
    require(directory.is_absolute() and destination.parent == directory)
    info = directory.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022)
    raw = (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")
    require(0 < len(raw) <= MAX_STATE_BYTES)
    fd, temporary = tempfile.mkstemp(prefix=".allowlist-", dir=directory)
    try:
        os.fchmod(fd, 0o444)
        require(os.write(fd, raw) == len(raw))
        os.fsync(fd)
        os.close(fd)
        fd = -1
        os.replace(temporary, destination)
        parent = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    finally:
        if fd >= 0:
            os.close(fd)
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass


def invalidate_state(directory=STATE_DIRECTORY, destination=STATE):
    require(directory.is_absolute() and destination.parent == directory)
    try:
        destination.unlink()
    except FileNotFoundError:
        return
    parent = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)


def verify_published_state(expected, destination=STATE):
    raw, info = read_root_file(destination, MAX_STATE_BYTES)
    canonical = (
        json.dumps(expected, sort_keys=True, separators=(",", ":")) + "\n"
    ).encode("ascii")
    require(
        stat.S_IMODE(info.st_mode) == 0o444
        and raw == canonical
        and time.monotonic_ns() < expected["expiresMonotonicNs"]
    )


def verify_live(expected, uid):
    verify_published_state(expected)
    return observe_ruleset(
        uid,
        tuple(expected["addresses"]),
        expected["elementTtlSeconds"],
    )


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


def notify(channel, message):
    require(message in (
        b"READY=1\nSTATUS=authority egress verified\n",
        b"WATCHDOG=1\nSTATUS=authority egress verified\n",
    ))
    require(channel.send(message) == len(message))


def refresh_once(config, config_digest, uid):
    addresses = resolve(config["fqdn"])
    batch = refresh_batch(addresses, config["elementTtlSeconds"])
    run_nft(batch)
    now_wall = time.time()
    now_mono_ns = time.monotonic_ns()
    value = state_payload(config, config_digest, uid, addresses, now_wall, now_mono_ns)
    publish_state(value)
    verify_live(value, uid)
    return value


def main():
    require(
        sys.platform == "linux"
        and os.geteuid() == 0
        and sys.argv[1:] in ([], ["--cleanup"])
        and os.environ.get("NODE_ENV") == "production"
        and not any(
            item
            for name, item in os.environ.items()
            if name.startswith(("AWS_", "SES_", "SQS_"))
        )
    )
    if sys.argv[1:] == ["--cleanup"]:
        cleanup_table()
        return
    config, config_digest, _ = load_config()
    uid = pwd.getpwnam(DIALER_USER).pw_uid
    require(uid > 0)
    info = STATE_DIRECTORY.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022)
    ensure_table(uid)
    stopped = False

    def stop(*_):
        nonlocal stopped
        stopped = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    current = None
    try:
        current = refresh_once(config, config_digest, uid)
        watchdog_interval = watchdog_environment()
        verify_interval = min(
            VERIFY_INTERVAL_SECONDS,
            watchdog_interval if watchdog_interval is not None else VERIFY_INTERVAL_SECONDS,
        )
        with notifier() as channel:
            notify(channel, b"READY=1\nSTATUS=authority egress verified\n")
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
                    current = refresh_once(config, config_digest, uid)
                    refresh_deadline = time.monotonic() + config["refreshSeconds"]
                else:
                    verify_live(current, uid)
                if watchdog_interval is not None:
                    notify(channel, b"WATCHDOG=1\nSTATUS=authority egress verified\n")
                verify_deadline = time.monotonic() + verify_interval
    except BaseException:
        try:
            invalidate_state()
        finally:
            try:
                force_deny_all(uid)
            finally:
                raise
    finally:
        try:
            invalidate_state()
        except BaseException:
            pass
        try:
            force_deny_all(uid)
        except BaseException:
            pass


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        sys.stderr.write("authority egress guard unavailable\n")
        raise SystemExit(1)
