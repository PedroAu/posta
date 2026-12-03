#!/usr/bin/python3
"""Fixed-destination Unix-to-TCP dialer for Posta authority observation.

The dialer accepts no destination bytes. A caller authenticated with
SO_PEERCRED receives a raw tunnel to one address from the short-lived,
root-owned allowlist. TLS and mTLS remain end-to-end in the observer.
"""

import hashlib
import errno
import ipaddress
import json
import os
from pathlib import Path
import pwd
import selectors
import signal
import socket
import stat
import struct
import sys
import time
import re
import select
import subprocess


STATE = Path("/run/posta-authority-egress/allowlist.json")
BOOT_ID = Path("/proc/sys/kernel/random/boot_id")
SOCKET_PATH = Path("/run/posta-authority-egress/dial.sock")
OBSERVER_USER = "posta-authority-observer"
DIALER_USER = "posta-authority-egress-dialer"
MAX_STATE_BYTES = 16384
MAX_ADDRESSES = 16
MAX_BUFFER = 65536
CONNECT_TIMEOUT_SECONDS = 4
IDLE_TIMEOUT_SECONDS = 15
CRED = struct.Struct("iII")
OBSERVER_UNIT = "posta-authority-observer.service"
INVOCATION = re.compile(r"^[0-9a-f]{32}$")
SAFE_FAILURE_STAGES = frozenset(
    {"listener", "accept", "peer", "pin", "state", "connect", "relay", "runtime"}
)
STATE_FIELDS = (
    "version",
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
        raise RuntimeError("authority egress dialer unavailable")


class DialerStageError(RuntimeError):
    def __init__(self, stage):
        require(stage in SAFE_FAILURE_STAGES)
        self.stage = stage
        super().__init__("authority egress dialer unavailable")


def fail_stage(stage, operation):
    try:
        return operation()
    except (
        OSError,
        RuntimeError,
        ValueError,
        KeyError,
        struct.error,
        subprocess.SubprocessError,
    ) as error:
        raise DialerStageError(stage) from error


def _pairs(pairs):
    value = {}
    for name, item in pairs:
        require(name not in value)
        value[name] = item
    return value


def _same(left, right):
    return all(getattr(left, field) == getattr(right, field) for field in STABLE_FIELDS)


def load_state(path=STATE, expected_uid=None, now_ns=None, boot_id=None):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        before = os.fstat(fd)
        require(
            stat.S_ISREG(before.st_mode)
            and before.st_uid == 0
            and before.st_nlink == 1
            and stat.S_IMODE(before.st_mode) == 0o444
            and 0 < before.st_size <= MAX_STATE_BYTES
        )
        raw = bytearray()
        while len(raw) <= MAX_STATE_BYTES:
            chunk = os.read(fd, min(65536, MAX_STATE_BYTES + 1 - len(raw)))
            if not chunk:
                break
            raw.extend(chunk)
        after = os.fstat(fd)
        require(
            len(raw) == before.st_size
            and len(raw) <= MAX_STATE_BYTES
            and _same(before, after)
            and _same(after, path.lstat())
        )
    finally:
        os.close(fd)
    try:
        value = json.loads(bytes(raw), object_pairs_hook=_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeError("authority egress dialer unavailable") from error
    uid = os.geteuid() if expected_uid is None else expected_uid
    current_ns = time.monotonic_ns() if now_ns is None else now_ns
    current_boot = (
        BOOT_ID.read_text(encoding="ascii").strip().lower()
        if boot_id is None
        else boot_id
    )
    return capture_state(value, uid, current_ns, current_boot)


def capture_state(value, expected_uid, now_ns, boot_id):
    require(isinstance(value, dict) and set(value) == set(STATE_FIELDS))
    require(
        value["version"] == 1
        and value["bootId"] == boot_id
        and isinstance(value["configDigest"], str)
        and len(value["configDigest"]) == 64
        and isinstance(value["fqdn"], str)
        and value["port"] == 443
        and value["dialerUid"] == expected_uid
        and isinstance(value["refreshedMonotonicNs"], int)
        and isinstance(value["expiresMonotonicNs"], int)
        and value["refreshedMonotonicNs"] <= now_ns < value["expiresMonotonicNs"]
        and value["expiresMonotonicNs"] - value["refreshedMonotonicNs"]
        == value["elementTtlSeconds"] * 1_000_000_000
        and isinstance(value["rulesetDigest"], str)
        and len(value["rulesetDigest"]) == 64
        and all(character in "0123456789abcdef" for character in value["configDigest"])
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
            raise RuntimeError("authority egress dialer unavailable") from error
        require(address.is_global and address.compressed.lower() == item)
        require(item not in addresses)
        addresses.append(item)
    require(addresses == sorted(addresses, key=lambda item: (ipaddress.ip_address(item).version, item)))
    unsigned = {name: value[name] for name in STATE_FIELDS if name != "rulesetDigest"}
    digest = hashlib.sha256(
        json.dumps(unsigned, sort_keys=True, separators=(",", ":")).encode("ascii")
    ).hexdigest()
    require(value["rulesetDigest"] == digest)
    return value


def listener_from_systemd(observer_uid):
    require(
        os.environ.get("LISTEN_PID") == str(os.getpid())
        and os.environ.get("LISTEN_FDS") == "1"
        and os.environ.get("LISTEN_FDNAMES") == "authority-egress"
    )
    listener = socket.socket(fileno=3)
    require(
        listener.getsockopt(socket.SOL_SOCKET, socket.SO_DOMAIN) == socket.AF_UNIX
        and listener.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_STREAM
        and listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) == 1
        and listener.getsockname() == str(SOCKET_PATH)
    )
    info = SOCKET_PATH.lstat()
    require(
        stat.S_ISSOCK(info.st_mode)
        and stat.S_IMODE(info.st_mode) == 0o600
        and info.st_uid == observer_uid
        and SOCKET_PATH.resolve() == SOCKET_PATH
    )
    return listener


def initialize_listener(observer_uid):
    listener = listener_from_systemd(observer_uid)
    listener.settimeout(1)
    return listener


def process_cgroup(pid):
    entries = Path(f"/proc/{pid}/cgroup").read_text(encoding="ascii").splitlines()
    unified = [line.split("::", 1)[1] for line in entries if line.startswith("0::")]
    require(len(unified) == 1)
    return os.path.normpath(unified[0])


def service_identity(pid, observer_uid, initial=False):
    output = subprocess.run(
        [
            "/usr/bin/systemctl",
            "--system",
            "show",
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
            name, value = line.split(":", 1)
            status[name] = value.strip()
    require(
        status["State"].split()[0] not in {"T", "t", "X", "Z"}
        and [int(item) for item in status["Uid"].split()] == [observer_uid] * 4
    )
    return fields["InvocationID"], cgroup


def pin_observer(peer, observer_uid):
    pid, uid, _ = peer
    require(pid > 1 and uid == observer_uid)
    pidfd = os.pidfd_open(pid)
    try:
        poller = select.poll()
        poller.register(pidfd, select.POLLIN)
        require(not poller.poll(0))
        invocation, cgroup = service_identity(pid, observer_uid, initial=True)
        require(not poller.poll(0))
        return pidfd, pid, invocation, cgroup
    except BaseException:
        os.close(pidfd)
        raise


def check_observer_pin(pin, observer_uid):
    pidfd, pid, invocation, cgroup = pin
    poller = select.poll()
    poller.register(pidfd, select.POLLIN)
    require(not poller.poll(0))
    current_invocation, current_cgroup = service_identity(pid, observer_uid)
    require((current_invocation, current_cgroup) == (invocation, cgroup))
    require(not poller.poll(0))


def connect_allowed(state):
    last_error = None
    for item in state["addresses"]:
        address = ipaddress.ip_address(item)
        family = socket.AF_INET if address.version == 4 else socket.AF_INET6
        target = (item, 443) if family == socket.AF_INET else (item, 443, 0, 0)
        outbound = socket.socket(family, socket.SOCK_STREAM)
        try:
            outbound.settimeout(CONNECT_TIMEOUT_SECONDS)
            outbound.connect(target)
            outbound.settimeout(None)
            return outbound
        except OSError as error:
            last_error = error
            outbound.close()
    raise RuntimeError("authority egress dialer unavailable") from last_error


def relay(left, right, stopped=None, assert_peer=None):
    stop = stopped if stopped is not None else (lambda: False)
    left.setblocking(False)
    right.setblocking(False)
    selector = selectors.DefaultSelector()
    buffers = {left: bytearray(), right: bytearray()}
    peers = {left: right, right: left}
    read_open = {left: True, right: True}
    shutdown_when_drained = {left: False, right: False}
    last_activity = time.monotonic()
    next_peer_check = last_activity
    try:
        selector.register(left, selectors.EVENT_READ)
        selector.register(right, selectors.EVENT_READ)
        while not stop() and (read_open[left] or read_open[right] or buffers[left] or buffers[right]):
            now = time.monotonic()
            if now - last_activity >= IDLE_TIMEOUT_SECONDS:
                raise RuntimeError("authority egress dialer unavailable")
            if assert_peer is not None and now >= next_peer_check:
                assert_peer()
                next_peer_check = now + 1
            for key, mask in selector.select(0.25):
                current = key.fileobj
                peer = peers[current]
                if mask & selectors.EVENT_READ and read_open[current]:
                    try:
                        data = current.recv(min(16384, MAX_BUFFER - len(buffers[peer])))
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
            require(len(buffers[left]) <= MAX_BUFFER and len(buffers[right]) <= MAX_BUFFER)
    finally:
        selector.close()
        for value in buffers.values():
            value.clear()


def serve_one(listener, observer_uid, dialer_uid, stopped):
    try:
        client, _ = listener.accept()
    except socket.timeout:
        return False
    except OSError as error:
        if error.errno in {errno.EINTR, errno.ECONNABORTED}:
            return False
        raise DialerStageError("accept") from error
    try:
        try:
            peer = CRED.unpack(
                client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CRED.size)
            )
        except (OSError, struct.error) as error:
            raise DialerStageError("peer") from error
        pin = fail_stage("pin", lambda: pin_observer(peer, observer_uid))
        try:
            state = fail_stage(
                "state", lambda: load_state(expected_uid=dialer_uid)
            )
            outbound = fail_stage("connect", lambda: connect_allowed(state))
            try:
                fail_stage(
                    "relay",
                    lambda: relay(
                        client,
                        outbound,
                        stopped,
                        assert_peer=lambda: check_observer_pin(pin, observer_uid),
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


def main():
    require(
        sys.platform == "linux"
        and len(sys.argv) == 1
        and os.environ.get("NODE_ENV") == "production"
        and not any(
            item
            for name, item in os.environ.items()
            if name.startswith(("AWS_", "SES_", "SQS_"))
        )
    )
    observer_uid = pwd.getpwnam(OBSERVER_USER).pw_uid
    dialer_uid = pwd.getpwnam(DIALER_USER).pw_uid
    require(
        observer_uid > 0
        and dialer_uid > 0
        and observer_uid != dialer_uid
        and os.getresuid() == (dialer_uid,) * 3
    )
    listener = fail_stage("listener", lambda: initialize_listener(observer_uid))
    stopped = False

    def stop(*_):
        nonlocal stopped
        stopped = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    while not stopped:
        try:
            serve_one(listener, observer_uid, dialer_uid, lambda: stopped)
        except DialerStageError:
            raise
        except (OSError, RuntimeError, ValueError, KeyError, struct.error) as error:
            raise DialerStageError("runtime") from error


if __name__ == "__main__":
    try:
        main()
    except DialerStageError as error:
        sys.stderr.write(
            f"authority egress dialer unavailable stage={error.stage}\n"
        )
        raise SystemExit(1)
    except BaseException:
        sys.stderr.write("authority egress dialer unavailable stage=runtime\n")
        raise SystemExit(1)
