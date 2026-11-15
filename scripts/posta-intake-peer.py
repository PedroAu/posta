#!/usr/bin/python3
"""Exec a systemd service's reviewed role entry point with one authenticated Unix stream."""
import errno
import contextlib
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

DIRECTORY = Path("/run/posta-intake-channel")
ROLES = {"coordinator": "posta-coordinator", "receiver": "posta-receiver"}
CRED = struct.Struct("iII")
TAG = b"posta-intake/v1\0"
SESSION_TAG = b"posta-session/v1\0"


def require(ok):
    if not ok:
        raise RuntimeError("intake peer unavailable")


def watchdog_environment():
    value = os.environ.get("WATCHDOG_USEC")
    if value is None:
        return {}
    require(value.isascii() and value.isdigit() and 1_000_000 <= int(value) <= 60_000_000)
    pid = os.environ.get("WATCHDOG_PID", str(os.getpid()))
    require(pid.isascii() and pid.isdigit() and int(pid) == os.getpid())
    return {"WATCHDOG_USEC": value, "WATCHDOG_PID": str(os.getpid())}


def remaining(end):
    seconds = end - time.monotonic()
    if seconds <= 0:
        raise TimeoutError()
    return seconds


def service_identity(unit, pid, end):
    fields = "ActiveState,MainPID,InvocationID,ControlGroup"
    out = subprocess.run(["/usr/bin/systemctl", "--system", "show", "--property=" + fields, unit],
                         check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
                         env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}, timeout=min(3, remaining(end)))
    view = dict(line.split("=", 1) for line in out.stdout.splitlines())
    # Fixed synthetic hierarchy only. This never enables an alternate
    # production path and is not itself proof of supervisor ownership.
    test_slice = os.environ.get("POSTA_TEST_SLICE")
    require(test_slice is None or (test_slice == "1" and os.environ.get("NODE_ENV") == "test"))
    group = ("/system.slice/system-posta.slice/" if test_slice == "1" else "/system.slice/") + unit
    require(view.get("ActiveState") in ("active", "activating") and view.get("MainPID") == str(pid)
            and view.get("ControlGroup") == group
            and re.fullmatch(r"[a-f0-9]{32}", view.get("InvocationID", "")))
    return view["InvocationID"]


def credentialled_bytes(sock, length, expected, end):
    pieces = bytearray()
    while len(pieces) < length:
        sock.settimeout(remaining(end))
        data, ancillary, flags, _ = sock.recvmsg(length - len(pieces), socket.CMSG_SPACE(CRED.size), socket.MSG_CMSG_CLOEXEC)
        require(data and not flags & socket.MSG_CTRUNC and len(ancillary) == 1)
        level, kind, value = ancillary[0]
        require(level == socket.SOL_SOCKET and kind == socket.SCM_CREDENTIALS and CRED.unpack(value) == expected)
        pieces.extend(data)
    return bytes(pieces)


def authenticate(sock, unit, uid, gid, end, tag=TAG):
    expected = CRED.unpack(sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CRED.size))
    pid = expected[0]
    require(pid > 1 and expected[1:] == (uid, gid))
    pidfd = os.pidfd_open(pid)
    try:
        poller = select.poll()
        poller.register(pidfd, select.POLLIN)
        invocation = service_identity(unit, pid, end)
        require(not poller.poll(0))
        nonce = secrets.token_bytes(32)
        sock.settimeout(remaining(end))
        sock.sendall(tag + nonce)
        incoming = credentialled_bytes(sock, len(tag) + 32, expected, end)
        require(incoming.startswith(tag))
        sock.settimeout(remaining(end))
        sock.sendall(incoming[len(tag):])
        require(credentialled_bytes(sock, 32, expected, end) == nonce)
        require(service_identity(unit, pid, end) == invocation and not poller.poll(0))
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 0)
        sock.setblocking(True)
    finally:
        os.close(pidfd)


def check_path(path, mode, uid, gid, kind):
    value = path.lstat()
    require(kind(value.st_mode) and stat.S_IMODE(value.st_mode) == mode and (value.st_uid, value.st_gid) == (uid, gid))


def connect_after_listener(sock, path, coord_uid, gid, end):
    while True:
        try:
            check_path(DIRECTORY, 0o750, coord_uid, gid, stat.S_ISDIR)
            check_path(path, 0o660, coord_uid, gid, stat.S_ISSOCK)
            sock.settimeout(remaining(end))
            sock.connect(str(path))
            return
        except OSError as exc:
            if exc.errno not in (errno.ENOENT, errno.ECONNREFUSED):
                raise
            time.sleep(min(0.05, remaining(end)))


def pin_authenticated_peer(sock, unit, uid, gid, end, tag=TAG):
    """Retain a pidfd through both handshakes to detect peer death/restart."""
    pid, actual_uid, actual_gid = CRED.unpack(sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CRED.size))
    require(pid > 1 and (actual_uid, actual_gid) == (uid, gid))
    pidfd = os.pidfd_open(pid)
    try:
        authenticate(sock, unit, uid, gid, end, tag)
        invocation = service_identity(unit, pid, end)
        pin = (pidfd, pid, unit, invocation)
        check_pinned_peer(pin, end)
        return pin
    except BaseException:
        os.close(pidfd)
        raise


def check_pinned_peer(pin, end):
    pidfd, pid, unit, invocation = pin
    poller = select.poll()
    poller.register(pidfd, select.POLLIN)
    require(not poller.poll(0) and service_identity(unit, pid, end) == invocation and not poller.poll(0))


def launch_paired(role, argv):
    """Candidate two-channel bootstrap; strictly synthetic, never production.

    Both listeners exist before waiting, and each role is authenticated against
    a distinct systemd MainPID and UID. The protected service definitions and
    kernel are trusted; this is not proof of fencing or deployment readiness.
    """
    require(sys.platform == "linux" and os.environ.get("NODE_ENV") == "test"
            and role in ("coordinator-paired", "worker") and argv and os.path.isabs(argv[0]))
    coordinator = "posta-coordinator"
    names = {"receiver": "posta-receiver", "worker": "posta-worker", "coordinator": coordinator}
    ids = {name: pwd.getpwnam(value).pw_uid for name, value in names.items()}
    gid = grp.getgrnam("posta-channel").gr_gid
    own = "coordinator" if role == "coordinator-paired" else "worker"
    require(len(set(ids.values())) == 3 and min(*ids.values(), gid) > 0
            and os.getresuid() == (ids[own],) * 3 and os.getresgid() == (gid,) * 3
            and set(os.getgroups()).issubset({gid}))
    end = time.monotonic() + 20
    own_invocation = service_identity(names[own] + ".service", os.getpid(), end)
    paths = {"receiver": DIRECTORY / "coordinator.sock", "worker": DIRECTORY / "worker.sock"}
    check_path(DIRECTORY, 0o750, ids["coordinator"], gid, stat.S_ISDIR)
    with contextlib.ExitStack() as stack:
        if own == "worker":
            sock = stack.enter_context(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM))
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            connect_after_listener(sock, paths["worker"], ids["coordinator"], gid, end)
            pin = pin_authenticated_peer(sock, names["coordinator"] + ".service", ids["coordinator"], gid, end)
            stack.callback(os.close, pin[0])
            peer_pins = [pin]
            streams = {"worker": sock}
        else:
            listeners, pins, streams, peer_pins = {}, {}, {}, []
            try:
                for peer in ("receiver", "worker"):
                    listener = stack.enter_context(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM))
                    listener.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
                    old_mask = os.umask(0o117)
                    try: listener.bind(str(paths[peer]))
                    finally: os.umask(old_mask)
                    pins[peer] = paths[peer].lstat()
                    listener.listen(1)
                    listeners[peer] = listener
                for peer in ("receiver", "worker"):
                    while True:
                        listeners[peer].settimeout(remaining(end))
                        stream, _ = listeners[peer].accept()
                        try:
                            pin = pin_authenticated_peer(stream, names[peer] + ".service", ids[peer], gid, end)
                            stack.callback(os.close, pin[0])
                            peer_pins.append(pin)
                            streams[peer] = stack.enter_context(stream)
                            break
                        except (RuntimeError, OSError, ValueError, subprocess.SubprocessError):
                            stream.close()
            finally:
                for peer, inode in pins.items():
                    current = paths[peer].lstat()
                    require((current.st_dev, current.st_ino) == (inode.st_dev, inode.st_ino))
                    paths[peer].unlink()
        require(service_identity(names[own] + ".service", os.getpid(), end) == own_invocation)
        for pin in peer_pins: check_pinned_peer(pin, end)
        env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "NODE_ENV": "test",
               "POSTA_WORKER_CHANNEL_FD": str(streams["worker"].fileno())}
        fixture_watchdog = os.environ.get("FIXTURE_WATCHDOG")
        require(fixture_watchdog in (None, "1"))
        if fixture_watchdog == "1":
            env["FIXTURE_WATCHDOG"] = "1"
        if own == "coordinator":
            env["POSTA_INTAKE_CHANNEL_FD"] = str(streams["receiver"].fileno())
            address = os.environ.get("NOTIFY_SOCKET", "")
            require(address.startswith(("/", "@")) and len(address) <= 107)
            notify = stack.enter_context(socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM))
            notify.connect("\0" + address[1:] if address.startswith("@") else address)
            notify_fd = notify.fileno()
            require(notify_fd > 3 and notify_fd not in {stream.fileno() for stream in streams.values()})
            os.set_inheritable(notify_fd, True)
            env["POSTA_NOTIFY_FD"] = str(notify_fd)
        for stream in streams.values(): os.set_inheritable(stream.fileno(), True)
        os.execve(argv[0], argv, env)


def launch_session(role, argv):
    """Session-only candidate. Never enabled outside a synthetic Linux test.

    One existing launcher per systemd role authenticates the actual process
    before handing its connected descriptor to Node. No service readiness,
    durable authority, host fence, or production admission is established.
    """
    require(sys.platform == "linux" and os.environ.get("NODE_ENV") == "test"
            and role in ("coordinator-session", "session-app") and argv and os.path.isabs(argv[0]))
    names = {"coordinator": "posta-coordinator", "app": "posta-session-app"}
    own = "coordinator" if role == "coordinator-session" else "app"
    other = "app" if own == "coordinator" else "coordinator"
    ids = {name: pwd.getpwnam(value).pw_uid for name, value in names.items()}
    gid = grp.getgrnam("posta-channel").gr_gid
    require(ids["coordinator"] != ids["app"] and min(*ids.values(), gid) > 0
            and os.getresuid() == (ids[own],) * 3 and os.getresgid() == (gid,) * 3
            and set(os.getgroups()).issubset({gid}))
    end = time.monotonic() + 20
    own_invocation = service_identity(names[own] + ".service", os.getpid(), end)
    path = DIRECTORY / "session.sock"
    check_path(DIRECTORY, 0o750, ids["coordinator"], gid, stat.S_ISDIR)
    with contextlib.ExitStack() as stack:
        initial = stack.enter_context(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM))
        initial.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        if own == "coordinator":
            old_mask = os.umask(0o117)
            try: initial.bind(str(path))
            finally: os.umask(old_mask)
            inode = path.lstat()
            try:
                initial.listen(1)
                while True:
                    initial.settimeout(remaining(end))
                    stream, _ = initial.accept()
                    try:
                        pin = pin_authenticated_peer(stream, names[other] + ".service", ids[other], gid, end, SESSION_TAG)
                        stack.callback(os.close, pin[0])
                        stack.enter_context(stream)
                        break
                    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError):
                        stream.close()
            finally:
                current = path.lstat()
                require((current.st_dev, current.st_ino) == (inode.st_dev, inode.st_ino))
                path.unlink()
        else:
            connect_after_listener(initial, path, ids["coordinator"], gid, end)
            stream = initial
            pin = pin_authenticated_peer(stream, names[other] + ".service", ids[other], gid, end, SESSION_TAG)
            stack.callback(os.close, pin[0])
        require(service_identity(names[own] + ".service", os.getpid(), end) == own_invocation)
        check_pinned_peer(pin, end)
        fd = stream.fileno()
        require(fd > 2)
        os.set_inheritable(fd, True)
        os.execve(argv[0], argv, {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "NODE_ENV": "test",
                                  "POSTA_SESSION_CHANNEL_FD": str(fd)})


def launch(role, argv):
    if role in ("coordinator-session", "session-app"):
        return launch_session(role, argv)
    if role in ("coordinator-paired", "worker"):
        return launch_paired(role, argv)
    require(sys.platform == "linux" and role in ROLES and argv and os.path.isabs(argv[0]))
    own = ROLES[role]
    other = ROLES["coordinator" if role == "receiver" else "receiver"]
    coord_uid = pwd.getpwnam(ROLES["coordinator"]).pw_uid
    own_uid, peer_uid = pwd.getpwnam(own).pw_uid, pwd.getpwnam(other).pw_uid
    gid = grp.getgrnam("posta-channel").gr_gid
    require(own_uid != peer_uid and min(own_uid, peer_uid, gid) > 0
            and os.getresuid() == (own_uid,) * 3 and os.getresgid() == (gid,) * 3)
    if role == "receiver":
        require(os.environ.get("LISTEN_PID") == str(os.getpid()) and os.environ.get("LISTEN_FDS") == "1"
                and os.environ.get("LISTEN_FDNAMES") == "public-intake")
        with socket.fromfd(3, socket.AF_UNIX, socket.SOCK_STREAM) as public:
            require(public.getsockopt(socket.SOL_SOCKET, socket.SO_DOMAIN) == socket.AF_UNIX
                    and public.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_STREAM
                    and public.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) == 1
                    and public.getsockname() == "/run/posta-public-intake/http.sock")
    end = time.monotonic() + 20
    service_identity(own + ".service", os.getpid(), end)
    path = DIRECTORY / "coordinator.sock"
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as initial:
        initial.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        if role == "coordinator":
            check_path(DIRECTORY, 0o750, coord_uid, gid, stat.S_ISDIR)
            # Create with the final permissions before any client can connect.
            old_mask = os.umask(0o117)
            try:
                initial.bind(str(path))
            finally:
                os.umask(old_mask)
            inode = path.lstat()
            try:
                initial.listen(1)
                while True:
                    initial.settimeout(remaining(end))
                    stream, _ = initial.accept()
                    try:
                        authenticate(stream, other + ".service", peer_uid, gid, end)
                        break
                    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError):
                        stream.close()
            finally:
                # Only release the name created by this invocation.
                current = path.lstat()
                require((current.st_dev, current.st_ino) == (inode.st_dev, inode.st_ino))
                path.unlink()
        else:
            connect_after_listener(initial, path, coord_uid, gid, end)
            stream = initial.dup()
            try:
                authenticate(stream, other + ".service", peer_uid, gid, end)
            except BaseException:
                stream.close()
                raise
        with stream:
            fd = stream.fileno()
            os.set_inheritable(fd, True)
            env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "NODE_ENV": os.environ.get("NODE_ENV", "production"),
                   "POSTA_INTAKE_CHANNEL_FD": str(fd)}
            if role == "receiver":
                for name in ("LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES"):
                    if name in os.environ:
                        env[name] = os.environ[name]
                env.update(watchdog_environment())
                # Connect while still in the launcher, then let the same
                # MainPID send READY after the Node receiver is serving and
                # its authenticated coordinator answers the readiness probe.
                address = os.environ.get("NOTIFY_SOCKET", "")
                require(address.startswith(("/", "@")) and len(address) <= 107)
                notify = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
                notify.connect("\0" + address[1:] if address.startswith("@") else address)
                notify_fd = notify.fileno()
                require(notify_fd > 3 and notify_fd != fd)
                os.set_inheritable(notify_fd, True)
                env["POSTA_NOTIFY_FD"] = str(notify_fd)
            elif "CREDENTIALS_DIRECTORY" in os.environ:
                env["CREDENTIALS_DIRECTORY"] = os.environ["CREDENTIALS_DIRECTORY"]
            os.execve(argv[0], argv, env)


if __name__ == "__main__":
    try:
        launch(sys.argv[1], sys.argv[2:])
    except (RuntimeError, OSError, ValueError, KeyError, IndexError, struct.error, subprocess.SubprocessError):
        sys.exit("intake peer unavailable")
