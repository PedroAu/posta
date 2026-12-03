#!/usr/bin/python3
"""Two fixed-kind Unix-to-TCP dialers for V2 witness observation.

The root-owned unit selects ``main`` or ``dlq``.  The authenticated observer
never supplies a destination: each instance reads only its own root-owned,
short-lived allowlist and opens TCP/443 to one address in that snapshot.
TLS remains end-to-end in the observer process.
"""

import errno
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import select
import selectors
import signal
import socket
import stat
import struct
import subprocess
import sys
import time


ROOT = Path("/run/posta-authority-egress-v2")
BOOT_ID = Path("/proc/sys/kernel/random/boot_id")
OBSERVER_UNIT = "posta-witness-observe.service"
OBSERVER_USER = "posta-witness-observer"
KIND_ENV = "POSTA_WITNESS_EGRESS_KIND"
CONFIGS = {
    "main": {
        "kind": "main",
        "state": ROOT / "main-allowlist.json",
        "socket": ROOT / "main.sock",
        "fdname": "witness-egress-main",
        "dialerUser": "posta-witness-egress-main",
        "tag": b"posta-witness-egress/main/v1\0",
    },
    "dlq": {
        "kind": "dlq",
        "state": ROOT / "dlq-allowlist.json",
        "socket": ROOT / "dlq.sock",
        "fdname": "witness-egress-dlq",
        "dialerUser": "posta-witness-egress-dlq",
        "tag": b"posta-witness-egress/dlq/v1\0",
    },
}
MAX_STATE_BYTES = 16_384
MAX_ADDRESSES = 16
MAX_BUFFER = 65_536
MAX_TTL_SECONDS = 120
CONNECT_TIMEOUT_SECONDS = 4
IDLE_TIMEOUT_SECONDS = 15
SESSION_TIMEOUT_SECONDS = 35
CRED = struct.Struct("iII")
INVOCATION = re.compile(r"^[0-9a-f]{32}$")
FQDN = re.compile(
    r"(?=.{1,253}\Z)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+"
    r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\Z"
)
SAFE_FAILURE_STAGES = frozenset(
    {"listener", "accept", "peer", "pin", "state", "connect", "relay", "runtime"}
)
STATE_FIELDS = (
    "version",
    "kind",
    "bootId",
    "configDigest",
    "fqdn",
    "port",
    "dialerUid",
    "addresses",
    "refreshedAt",
    "refreshedMonotonicNs",
    "expiresMonotonicNs",
    "elementTtlSeconds",
    "rulesetDigest",
)
STABLE_FIELDS = (
    "st_dev", "st_ino", "st_mode", "st_uid", "st_gid", "st_nlink",
    "st_size", "st_mtime_ns", "st_ctime_ns",
)


def require(value):
    if not value:
        raise RuntimeError("witness egress dialer unavailable")


class DialerStageError(RuntimeError):
    def __init__(self, stage):
        require(stage in SAFE_FAILURE_STAGES)
        self.stage = stage
        super().__init__("witness egress dialer unavailable")


def fail_stage(stage, operation):
    try:
        return operation()
    except (
        OSError, RuntimeError, ValueError, KeyError, struct.error,
        subprocess.SubprocessError,
    ) as error:
        raise DialerStageError(stage) from error


def selected_config(environment=None):
    source = os.environ if environment is None else environment
    kind = source.get(KIND_ENV)
    require(kind in CONFIGS)
    return CONFIGS[kind]


def _pairs(pairs):
    value = {}
    for name, item in pairs:
        require(name not in value)
        value[name] = item
    return value


def _same(left, right):
    return all(getattr(left, field) == getattr(right, field) for field in STABLE_FIELDS)


def capture_state(value, config, expected_uid, now_ns, boot_id):
    require(
        isinstance(value, dict)
        and set(value) == set(STATE_FIELDS)
        and value["version"] == 1
        and value["kind"] == config["kind"]
        and value["bootId"] == boot_id
        and isinstance(value["configDigest"], str)
        and len(value["configDigest"]) == 64
        and all(character in "0123456789abcdef" for character in value["configDigest"])
        and isinstance(value["fqdn"], str)
        and FQDN.fullmatch(value["fqdn"]) is not None
        and value["port"] == 443
        and value["dialerUid"] == expected_uid
        and isinstance(value["refreshedAt"], str)
        and isinstance(value["refreshedMonotonicNs"], int)
        and not isinstance(value["refreshedMonotonicNs"], bool)
        and isinstance(value["expiresMonotonicNs"], int)
        and not isinstance(value["expiresMonotonicNs"], bool)
        and isinstance(value["elementTtlSeconds"], int)
        and not isinstance(value["elementTtlSeconds"], bool)
        and 0 < value["elementTtlSeconds"] <= MAX_TTL_SECONDS
        and value["refreshedMonotonicNs"] <= now_ns < value["expiresMonotonicNs"]
        and value["expiresMonotonicNs"] - value["refreshedMonotonicNs"]
        == value["elementTtlSeconds"] * 1_000_000_000
        and isinstance(value["rulesetDigest"], str)
        and len(value["rulesetDigest"]) == 64
        and all(character in "0123456789abcdef" for character in value["rulesetDigest"])
        and isinstance(value["addresses"], list)
        and 1 <= len(value["addresses"]) <= MAX_ADDRESSES
    )
    addresses = []
    for item in value["addresses"]:
        require(isinstance(item, str) and "%" not in item)
        try:
            address = ipaddress.ip_address(item)
        except ValueError as error:
            raise RuntimeError("witness egress dialer unavailable") from error
        require(
            address.is_global
            and address.compressed.lower() == item
            and item not in addresses
        )
        addresses.append(item)
    require(
        addresses
        == sorted(addresses, key=lambda item: (ipaddress.ip_address(item).version, item))
    )
    unsigned = {name: value[name] for name in STATE_FIELDS if name != "rulesetDigest"}
    expected = hashlib.sha256(
        json.dumps(unsigned, sort_keys=True, separators=(",", ":")).encode("ascii")
    ).hexdigest()
    require(value["rulesetDigest"] == expected)
    return value


def load_state(config, expected_uid, now_ns=None, boot_id=None):
    path = config["state"]
    directory = ROOT.lstat()
    require(
        stat.S_ISDIR(directory.st_mode)
        and directory.st_uid == 0
        and directory.st_gid == 0
        and stat.S_IMODE(directory.st_mode) in {0o555, 0o755}
        and ROOT.resolve() == ROOT
    )
    descriptor = os.open(
        path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
    )
    try:
        before = os.fstat(descriptor)
        require(
            stat.S_ISREG(before.st_mode)
            and before.st_uid == 0
            and before.st_gid == 0
            and before.st_nlink == 1
            and stat.S_IMODE(before.st_mode) == 0o444
            and 0 < before.st_size <= MAX_STATE_BYTES
        )
        raw = bytearray()
        while len(raw) <= MAX_STATE_BYTES:
            chunk = os.read(
                descriptor, min(65_536, MAX_STATE_BYTES + 1 - len(raw))
            )
            if not chunk:
                break
            raw.extend(chunk)
        after = os.fstat(descriptor)
        require(
            len(raw) == before.st_size
            and len(raw) <= MAX_STATE_BYTES
            and _same(before, after)
            and _same(after, path.lstat())
            and _same(directory, ROOT.lstat())
        )
    finally:
        os.close(descriptor)
    try:
        value = json.loads(bytes(raw), object_pairs_hook=_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeError("witness egress dialer unavailable") from error
    current_ns = time.monotonic_ns() if now_ns is None else now_ns
    current_boot = (
        BOOT_ID.read_text(encoding="ascii").strip().lower()
        if boot_id is None else boot_id
    )
    return capture_state(value, config, expected_uid, current_ns, current_boot)


def listener_from_systemd(config, observer_uid, observer_gid):
    require(
        os.environ.get("LISTEN_PID") == str(os.getpid())
        and os.environ.get("LISTEN_FDS") == "1"
        and os.environ.get("LISTEN_FDNAMES") == config["fdname"]
    )
    listener = socket.socket(fileno=3)
    require(
        listener.getsockopt(socket.SOL_SOCKET, socket.SO_DOMAIN) == socket.AF_UNIX
        and listener.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_STREAM
        and listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) == 1
        and listener.getsockname() == str(config["socket"])
    )
    info = config["socket"].lstat()
    require(
        stat.S_ISSOCK(info.st_mode)
        and stat.S_IMODE(info.st_mode) == 0o600
        and info.st_uid == observer_uid
        and info.st_gid == observer_gid
        and config["socket"].resolve() == config["socket"]
    )
    return listener


def initialize_listener(config, observer_uid, observer_gid):
    listener = listener_from_systemd(config, observer_uid, observer_gid)
    listener.settimeout(1)
    return listener


def process_cgroup(pid):
    entries = Path(f"/proc/{pid}/cgroup").read_text(encoding="ascii").splitlines()
    unified = [line.split("::", 1)[1] for line in entries if line.startswith("0::")]
    require(len(unified) == 1)
    return os.path.normpath(unified[0])


def service_identity(pid, observer_uid, observer_gid, initial=False):
    output = subprocess.run(
        [
            "/usr/bin/systemctl", "--system", "show",
            "--property=ActiveState,MainPID,InvocationID,ControlGroup,Restart,User",
            OBSERVER_UNIT,
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=3,
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
    ).stdout.splitlines()
    require(all("=" in line for line in output))
    fields = dict(line.split("=", 1) for line in output)
    cgroup = process_cgroup(pid)
    require(
        set(fields)
        == {"ActiveState", "MainPID", "InvocationID", "ControlGroup", "Restart", "User"}
        and fields["ActiveState"] in ({"active", "activating"} if initial else {"active"})
        and fields["MainPID"] == str(pid)
        and INVOCATION.fullmatch(fields["InvocationID"]) is not None
        and fields["ControlGroup"] == cgroup
        and cgroup.endswith(f"/system.slice/system-posta.slice/{OBSERVER_UNIT}")
        and fields["Restart"] == "no"
        and fields["User"] == OBSERVER_USER
    )
    status = {}
    for line in Path(f"/proc/{pid}/status").read_text(encoding="ascii").splitlines():
        if ":" in line:
            name, item = line.split(":", 1)
            status[name] = item.strip()
    require(
        status["State"].split()[0] not in {"T", "t", "X", "Z"}
        and [int(item) for item in status["Uid"].split()] == [observer_uid] * 4
        and [int(item) for item in status["Gid"].split()] == [observer_gid] * 4
    )
    return fields["InvocationID"], cgroup


def pin_observer(peer, observer_uid, observer_gid):
    pid, uid, gid = peer
    require(pid > 1 and uid == observer_uid and gid == observer_gid)
    pidfd = os.pidfd_open(pid)
    try:
        poller = select.poll()
        poller.register(pidfd, select.POLLIN)
        require(not poller.poll(0))
        invocation, cgroup = service_identity(
            pid, observer_uid, observer_gid, initial=True
        )
        require(not poller.poll(0))
        return pidfd, pid, invocation, cgroup
    except BaseException:
        os.close(pidfd)
        raise


def check_observer_pin(pin, observer_uid, observer_gid):
    pidfd, pid, invocation, cgroup = pin
    poller = select.poll()
    poller.register(pidfd, select.POLLIN)
    require(not poller.poll(0))
    current = service_identity(pid, observer_uid, observer_gid)
    require(current == (invocation, cgroup) and not poller.poll(0))


def connect_allowed(state, stopped, session_deadline):
    last_error = None
    deadline = min(
        time.monotonic() + CONNECT_TIMEOUT_SECONDS,
        state["expiresMonotonicNs"] / 1_000_000_000,
        session_deadline,
    )
    for item in state["addresses"]:
        now = time.monotonic()
        require(not stopped() and now < deadline)
        address = ipaddress.ip_address(item)
        family = socket.AF_INET if address.version == 4 else socket.AF_INET6
        target = (item, 443) if family == socket.AF_INET else (item, 443, 0, 0)
        outbound = socket.socket(family, socket.SOCK_STREAM)
        try:
            outbound.settimeout(max(0.001, deadline - now))
            outbound.connect(target)
            require(not stopped() and time.monotonic() < deadline)
            outbound.settimeout(None)
            return outbound
        except BaseException as error:
            outbound.close()
            if isinstance(error, OSError):
                last_error = error
                continue
            raise
    raise RuntimeError("witness egress dialer unavailable") from last_error


def assert_deadlines(started, last_activity, now, absolute_deadline=None):
    deadline = started + SESSION_TIMEOUT_SECONDS
    if absolute_deadline is not None:
        deadline = min(deadline, absolute_deadline)
    require(now < deadline)
    require(now - last_activity < IDLE_TIMEOUT_SECONDS)


def relay(left, right, stopped=None, assert_peer=None, absolute_deadline=None):
    stop = stopped if stopped is not None else (lambda: False)
    left.setblocking(False)
    right.setblocking(False)
    selector = selectors.DefaultSelector()
    buffers = {left: bytearray(), right: bytearray()}
    peers = {left: right, right: left}
    read_open = {left: True, right: True}
    shutdown_when_drained = {left: False, right: False}
    started = last_activity = time.monotonic()
    next_peer_check = started
    try:
        selector.register(left, selectors.EVENT_READ)
        selector.register(right, selectors.EVENT_READ)
        while not stop() and (
            read_open[left] or read_open[right] or buffers[left] or buffers[right]
        ):
            now = time.monotonic()
            assert_deadlines(started, last_activity, now, absolute_deadline)
            if assert_peer is not None and now >= next_peer_check:
                assert_peer()
                now = time.monotonic()
                assert_deadlines(started, last_activity, now, absolute_deadline)
                next_peer_check = now + 1
            timeout = min(
                0.25,
                min(
                    started + SESSION_TIMEOUT_SECONDS,
                    absolute_deadline
                    if absolute_deadline is not None
                    else started + SESSION_TIMEOUT_SECONDS,
                ) - now,
                IDLE_TIMEOUT_SECONDS - (now - last_activity),
            )
            for key, mask in selector.select(max(0, timeout)):
                current = key.fileobj
                peer = peers[current]
                if mask & selectors.EVENT_READ and read_open[current]:
                    assert_deadlines(
                        started, last_activity, time.monotonic(), absolute_deadline
                    )
                    try:
                        data = current.recv(min(16_384, MAX_BUFFER - len(buffers[peer])))
                    except BlockingIOError:
                        data = None
                    except (BrokenPipeError, ConnectionResetError):
                        data = b""
                    if data:
                        buffers[peer].extend(data)
                        last_activity = time.monotonic()
                    elif data == b"":
                        read_open[current] = False
                        shutdown_when_drained[peer] = True
                if mask & selectors.EVENT_WRITE and buffers[current]:
                    assert_deadlines(
                        started, last_activity, time.monotonic(), absolute_deadline
                    )
                    try:
                        sent = current.send(buffers[current])
                    except BlockingIOError:
                        sent = 0
                    except (BrokenPipeError, ConnectionResetError):
                        return
                    if sent:
                        del buffers[current][:sent]
                        last_activity = time.monotonic()
            for current in (left, right):
                peer = peers[current]
                events = 0
                if read_open[current] and len(buffers[peer]) < MAX_BUFFER:
                    events |= selectors.EVENT_READ
                if buffers[current]:
                    events |= selectors.EVENT_WRITE
                try:
                    selector.get_key(current)
                    registered = True
                except KeyError:
                    registered = False
                if events and registered:
                    selector.modify(current, events)
                elif events:
                    selector.register(current, events)
                elif registered:
                    selector.unregister(current)
                if shutdown_when_drained[current] and not buffers[current]:
                    try:
                        current.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
                    shutdown_when_drained[current] = False
            require(
                len(buffers[left]) <= MAX_BUFFER and len(buffers[right]) <= MAX_BUFFER
            )
    finally:
        selector.close()
        for value in buffers.values():
            value.clear()


def serve_one(listener, config, observer_uid, observer_gid, dialer_uid, stopped):
    try:
        client, _ = listener.accept()
    except socket.timeout:
        return False
    except OSError as error:
        if error.errno in {errno.EINTR, errno.ECONNABORTED}:
            return False
        raise DialerStageError("accept") from error
    try:
        session_deadline = time.monotonic() + SESSION_TIMEOUT_SECONDS
        try:
            peer = CRED.unpack(
                client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CRED.size)
            )
        except (OSError, struct.error) as error:
            raise DialerStageError("peer") from error
        pin = fail_stage(
            "pin", lambda: pin_observer(peer, observer_uid, observer_gid)
        )
        try:
            state = fail_stage(
                "state", lambda: load_state(config, expected_uid=dialer_uid)
            )
            effective_deadline = min(
                session_deadline, state["expiresMonotonicNs"] / 1_000_000_000
            )
            outbound = fail_stage(
                "connect",
                lambda: connect_allowed(state, stopped, effective_deadline),
            )
            try:
                def send_tag():
                    remaining = effective_deadline - time.monotonic()
                    require(not stopped() and remaining > 0)
                    client.settimeout(remaining)
                    client.sendall(config["tag"])
                    require(not stopped() and time.monotonic() < effective_deadline)

                fail_stage("relay", send_tag)
                fail_stage(
                    "relay",
                    lambda: relay(
                        client,
                        outbound,
                        stopped,
                        assert_peer=lambda: check_observer_pin(
                            pin, observer_uid, observer_gid
                        ),
                        absolute_deadline=effective_deadline,
                    ),
                )
            finally:
                try:
                    outbound.close()
                except OSError:
                    pass
        finally:
            try:
                os.close(pin[0])
            except OSError:
                pass
    finally:
        try:
            client.close()
        except OSError:
            pass
    return True


def resolve_principals():
    observer = pwd.getpwnam(OBSERVER_USER)
    dialers = {
        kind: pwd.getpwnam(config["dialerUser"])
        for kind, config in CONFIGS.items()
    }
    principals = (observer, dialers["main"], dialers["dlq"])
    require(
        all(item.pw_uid > 0 and item.pw_gid > 0 for item in principals)
        and len({item.pw_uid for item in principals}) == len(principals)
        and len({item.pw_gid for item in principals}) == len(principals)
    )
    return observer, dialers


def main():
    require(
        sys.platform == "linux"
        and len(sys.argv) == 1
        and os.environ.get("NODE_ENV") == "production"
        and os.environ.get("POSTA_TEST_SLICE") is None
        and os.environ.get("AWS_LAMBDA_FUNCTION_NAME") is None
        and not any(
            name.startswith(("AWS_", "SES_", "SQS_")) for name in os.environ
        )
    )
    config = selected_config()
    observer, dialers = resolve_principals()
    dialer = dialers[config["kind"]]
    require(
        os.getresuid() == (dialer.pw_uid,) * 3
        and os.getresgid() == (dialer.pw_gid,) * 3
    )
    listener = fail_stage(
        "listener",
        lambda: initialize_listener(config, observer.pw_uid, observer.pw_gid),
    )
    stopped = False

    def stop(*_):
        nonlocal stopped
        stopped = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        while not stopped:
            serve_one(
                listener, config, observer.pw_uid, observer.pw_gid,
                dialer.pw_uid, lambda: stopped,
            )
    finally:
        listener.close()


if __name__ == "__main__":
    try:
        main()
    except DialerStageError as error:
        sys.stderr.write(f"witness egress dialer unavailable stage={error.stage}\n")
        raise SystemExit(1)
    except BaseException:
        sys.stderr.write("witness egress dialer unavailable stage=runtime\n")
        raise SystemExit(1)
