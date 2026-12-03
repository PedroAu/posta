#!/usr/bin/python3
"""Authenticate the three fixed systemd roles, then exec fixed Node entries.

The launcher accepts no arguments or configurable paths. It proves the peer's
kernel credentials, systemd MainPID/invocation and live pidfd before handing a
single Unix stream to the CLOSED health/close protocol.
"""
import errno
import grp
import os
from pathlib import Path
import pwd
import re
import secrets
import select
import socket
import stat
import struct
import subprocess
import sys
import time

SOCKET_PATH = Path("/run/posta-operational-closed.sock")
PUBLIC_PATH = Path("/run/posta-public-intake/http.sock")
SLICE = "/system.slice/system-posta.slice/"
USERS = {
    "coordinator": "posta-coordinator",
    "receiver": "posta-receiver",
    "worker": "posta-worker",
}
UNITS = {role: f"posta-{role}.service" for role in USERS}
ENTRIES = {
    role: f"/opt/posta/releases/operational-closed-v1/scripts/posta-{role}-operational-closed.mjs"
    for role in USERS
}
NODE = "/opt/posta/releases/operational-closed-v1/bin/node"
GROUP = "posta-channel"
TAG = b"posta/operational-closed/v1\0"
CRED = struct.Struct("iII")


def require(value):
    if not value:
        raise RuntimeError("operational closed peer unavailable")


def remaining(deadline):
    value = deadline - time.monotonic()
    if value <= 0:
        raise TimeoutError()
    return value


def process_cgroup(pid):
    entries = Path(f"/proc/{pid}/cgroup").read_text(encoding="ascii").splitlines()
    unified = [line.split("::", 1)[1] for line in entries if line.startswith("0::")]
    require(len(unified) == 1)
    return os.path.normpath(unified[0])


def service_identity(role, pid, deadline):
    unit = UNITS[role]
    output = subprocess.run(
        ["/usr/bin/systemctl", "--system", "show", "--property=ActiveState,MainPID,InvocationID,ControlGroup,Restart", unit],
        check=True,
        capture_output=True,
        text=True,
        timeout=min(3, remaining(deadline)),
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
    ).stdout.splitlines()
    require(all("=" in line for line in output))
    fields = dict(line.split("=", 1) for line in output)
    require(set(fields) == {"ActiveState", "MainPID", "InvocationID", "ControlGroup", "Restart"})
    require(fields["ActiveState"] in ("active", "activating"))
    require(fields["MainPID"] == str(pid))
    require(fields["ControlGroup"] == process_cgroup(pid))
    require(fields["ControlGroup"].endswith(SLICE + unit))
    require(fields["Restart"] == "no")
    require(re.fullmatch(r"[a-f0-9]{32}", fields["InvocationID"]) is not None)
    return fields["InvocationID"]


def credentialled_bytes(stream, length, deadline, expected=None):
    value = bytearray()
    credentials = expected
    while len(value) < length:
        stream.settimeout(remaining(deadline))
        data, ancillary, flags, _ = stream.recvmsg(
            length - len(value), socket.CMSG_SPACE(CRED.size), socket.MSG_CMSG_CLOEXEC
        )
        require(data and not flags & socket.MSG_CTRUNC and len(ancillary) == 1)
        level, kind, payload = ancillary[0]
        require(level == socket.SOL_SOCKET and kind == socket.SCM_CREDENTIALS)
        observed = CRED.unpack(payload)
        if credentials is None:
            credentials = observed
        require(observed == credentials)
        value.extend(data)
    require(credentials is not None)
    return (bytes(value), credentials)


def pin_identity(expected, role, uid, gid, deadline):
    pid = expected[0]
    require(pid > 1 and expected[1:] == (uid, gid))
    pidfd = os.pidfd_open(pid)
    try:
        poller = select.poll()
        poller.register(pidfd, select.POLLIN)
        invocation = service_identity(role, pid, deadline)
        require(not poller.poll(0))
        return (pidfd, pid, role, invocation)
    except BaseException:
        os.close(pidfd)
        raise


def authenticate_accepted(stream, role, uid, gid, deadline):
    expected = CRED.unpack(
        stream.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CRED.size)
    )
    pin = pin_identity(expected, role, uid, gid, deadline)
    try:
        coordinator_nonce = secrets.token_bytes(32)
        stream.settimeout(remaining(deadline))
        stream.sendall(TAG + coordinator_nonce)
        incoming, _ = credentialled_bytes(
            stream, len(TAG) + 64, deadline, expected
        )
        require(incoming.startswith(TAG))
        require(incoming[len(TAG):len(TAG) + 32] == coordinator_nonce)
        peer_nonce = incoming[len(TAG) + 32:]
        stream.sendall(peer_nonce)
        check_pin(pin, deadline)
        stream.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 0)
        stream.setblocking(True)
        return pin
    except BaseException:
        os.close(pin[0])
        raise


def authenticate_connector(stream, role, uid, gid, deadline):
    incoming, expected = credentialled_bytes(stream, len(TAG) + 32, deadline)
    require(incoming.startswith(TAG))
    pin = pin_identity(expected, role, uid, gid, deadline)
    try:
        peer_nonce = secrets.token_bytes(32)
        stream.settimeout(remaining(deadline))
        stream.sendall(TAG + incoming[len(TAG):] + peer_nonce)
        returned, _ = credentialled_bytes(stream, 32, deadline, expected)
        require(returned == peer_nonce)
        check_pin(pin, deadline)
        stream.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 0)
        stream.setblocking(True)
        return pin
    except BaseException:
        os.close(pin[0])
        raise


def check_pin(pin, deadline):
    pidfd, pid, role, invocation = pin
    poller = select.poll()
    poller.register(pidfd, select.POLLIN)
    require(not poller.poll(0))
    require(service_identity(role, pid, deadline) == invocation)
    require(not poller.poll(0))


def check_socket_path(coordinator_uid, gid):
    info = SOCKET_PATH.lstat()
    require(stat.S_ISSOCK(info.st_mode))
    require(stat.S_IMODE(info.st_mode) == 0o660)
    require((info.st_uid, info.st_gid) == (coordinator_uid, gid))
    require(SOCKET_PATH.resolve() == SOCKET_PATH)


def connect(coordinator_uid, gid, deadline):
    stream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    stream.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
    while True:
        try:
            check_socket_path(coordinator_uid, gid)
            stream.settimeout(remaining(deadline))
            stream.connect(str(SOCKET_PATH))
            return stream
        except OSError as error:
            if error.errno not in (errno.ENOENT, errno.ECONNREFUSED):
                stream.close()
                raise
            time.sleep(min(0.05, remaining(deadline)))


def notify_socket(peer_fds):
    address = os.environ.get("NOTIFY_SOCKET", "")
    require(address.startswith(("/", "@")) and len(address) <= 107)
    channel = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    channel.connect("\0" + address[1:] if address.startswith("@") else address)
    require(channel.fileno() > 2 and channel.fileno() not in peer_fds)
    os.set_inheritable(channel.fileno(), True)
    return channel


def exec_role(role, streams, pins, notify=None, public=None):
    deadline = time.monotonic() + 5
    service_identity(role, os.getpid(), deadline)
    for pin in pins:
        check_pin(pin, deadline)
    env = {
        "PATH": "/usr/bin:/bin",
        "LANG": "C.UTF-8",
        "NODE_ENV": "production",
        "POSTA_CLOSED_ROLE": role,
    }
    for name, stream in streams.items():
        fd = stream.fileno()
        require(fd > 2)
        os.set_inheritable(fd, True)
        env[f"POSTA_CLOSED_{name.upper()}_FD"] = str(fd)
    if notify is not None:
        env["POSTA_CLOSED_NOTIFY_FD"] = str(notify.fileno())
    if public is not None:
        fd = public.fileno()
        require(fd > 2 and fd not in {stream.fileno() for stream in streams.values()})
        os.set_inheritable(fd, True)
        env["POSTA_CLOSED_PUBLIC_FD"] = str(fd)
    os.execve(NODE, [NODE, ENTRIES[role]], env)


def coordinator(ids, gid, deadline):
    require(os.environ.get("LISTEN_PID") == str(os.getpid()))
    require(os.environ.get("LISTEN_FDS") == "1")
    require(os.environ.get("LISTEN_FDNAMES") == "closed-control")
    listener = socket.socket(fileno=3)
    require(listener.getsockopt(socket.SOL_SOCKET, socket.SO_DOMAIN) == socket.AF_UNIX)
    require(listener.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_STREAM)
    require(listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) == 1)
    require(listener.getsockname() == str(SOCKET_PATH))
    check_socket_path(ids["coordinator"], gid)
    streams = {}
    pins = []
    try:
        while len(streams) != 2:
            listener.settimeout(remaining(deadline))
            stream, _ = listener.accept()
            stream.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            try:
                _, peer_uid, peer_gid = CRED.unpack(
                    stream.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CRED.size)
                )
                role = next(
                    name
                    for name in ("receiver", "worker")
                    if ids[name] == peer_uid and peer_gid == gid and name not in streams
                )
                pin = authenticate_accepted(stream, role, ids[role], gid, deadline)
                streams[role] = stream
                pins.append(pin)
            except (RuntimeError, OSError, StopIteration, ValueError, subprocess.SubprocessError):
                stream.close()
        listener.close()
        notify = notify_socket({stream.fileno() for stream in streams.values()})
        exec_role("coordinator", streams, pins, notify)
    except BaseException:
        for stream in streams.values():
            stream.close()
        for pin in pins:
            os.close(pin[0])
        raise


def peer(role, ids, gid, deadline):
    public = None
    if role == "receiver":
        require(os.environ.get("LISTEN_PID") == str(os.getpid()))
        require(os.environ.get("LISTEN_FDS") == "1")
        require(os.environ.get("LISTEN_FDNAMES") == "public-intake")
        public = socket.socket(fileno=3)
        require(public.getsockopt(socket.SOL_SOCKET, socket.SO_DOMAIN) == socket.AF_UNIX)
        require(public.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_STREAM)
        require(public.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) == 1)
        require(public.getsockname() == str(PUBLIC_PATH))
    stream = connect(ids["coordinator"], gid, deadline)
    pin = authenticate_connector(
        stream, "coordinator", ids["coordinator"], gid, deadline
    )
    try:
        exec_role(role, {role: stream}, [pin], public=public)
    except BaseException:
        stream.close()
        if public is not None:
            public.close()
        os.close(pin[0])
        raise


def main():
    require(sys.platform == "linux" and len(sys.argv) == 1)
    require(os.environ.get("NODE_ENV") == "production")
    require(not any(value for name, value in os.environ.items() if name.startswith(("AWS_", "SES_", "SQS_"))))
    ids = {role: pwd.getpwnam(user).pw_uid for role, user in USERS.items()}
    gid = grp.getgrnam(GROUP).gr_gid
    require(len(set(ids.values())) == 3 and min(*ids.values(), gid) > 0)
    own = next(role for role, uid in ids.items() if uid == os.geteuid())
    require(os.getresuid() == (ids[own],) * 3)
    require(os.getresgid() == (gid,) * 3)
    require(set(os.getgroups()).issubset({gid}))
    deadline = time.monotonic() + 20
    service_identity(own, os.getpid(), deadline)
    if own == "coordinator":
        coordinator(ids, gid, deadline)
    else:
        peer(own, ids, gid, deadline)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, ValueError, KeyError, StopIteration, TimeoutError, struct.error, subprocess.SubprocessError):
        sys.stderr.write("operational closed peer unavailable\n")
        sys.exit(1)
