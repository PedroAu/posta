#!/usr/bin/python3
"""Four-role launcher for the fixed AUTHORITY_OBSERVED_CLOSED release."""
import importlib.util
import os
from pathlib import Path
import socket
import sys

ROOT = Path("/opt/posta/releases/authority-observed-closed-v1")
SOURCE = ROOT / "scripts/posta-operational-closed-peer.py"


def require(value):
    if not value:
        raise RuntimeError("authority observed launcher unavailable")


def coordinator(module, ids, gid, deadline):
    require(os.environ.get("LISTEN_PID") == str(os.getpid()))
    require(os.environ.get("LISTEN_FDS") == "1")
    require(os.environ.get("LISTEN_FDNAMES") == "closed-control")
    listener = socket.socket(fileno=3)
    require(listener.getsockopt(socket.SOL_SOCKET, socket.SO_DOMAIN) == socket.AF_UNIX)
    require(listener.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_STREAM)
    require(listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) == 1)
    require(listener.getsockname() == str(module.SOCKET_PATH))
    module.check_socket_path(ids["coordinator"], gid)
    streams = {}
    pins = []
    try:
        while len(streams) != 3:
            listener.settimeout(module.remaining(deadline))
            stream, _ = listener.accept()
            stream.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            try:
                _, peer_uid, peer_gid = module.CRED.unpack(
                    stream.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, module.CRED.size)
                )
                role = next(
                    name for name in ("receiver", "worker", "observer")
                    if ids[name] == peer_uid and peer_gid == gid and name not in streams
                )
                pin = module.authenticate_accepted(stream, role, ids[role], gid, deadline)
                streams[role] = stream
                pins.append(pin)
            except BaseException:
                stream.close()
        listener.close()
        notify = module.notify_socket({stream.fileno() for stream in streams.values()})
        module.exec_role("coordinator", streams, pins, notify)
    except BaseException:
        for stream in streams.values():
            stream.close()
        for pin in pins:
            os.close(pin[0])
        raise


def main():
    require(sys.platform == "linux" and len(sys.argv) == 1)
    spec = importlib.util.spec_from_file_location("posta_closed_peer_primitive", SOURCE)
    require(spec is not None and spec.loader is not None)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.USERS = {
        "coordinator": "posta-coordinator",
        "receiver": "posta-receiver",
        "worker": "posta-worker",
        "observer": "posta-authority-observer",
    }
    module.UNITS = {role: f"posta-{role}.service" for role in module.USERS}
    module.UNITS["observer"] = "posta-authority-observer.service"
    module.ENTRIES = {
        role: str(ROOT / "scripts" / f"posta-{role}-authority-observed-closed.mjs")
        for role in module.USERS
    }
    module.NODE = str(ROOT / "bin/node")
    module.SOCKET_PATH = Path("/run/posta-authority-observed-closed.sock")
    module.TAG = b"posta/authority-observed-closed/v1\0"
    original_execve = module.os.execve

    def fixed_execve(path, argv, env):
        if env.get("POSTA_CLOSED_ROLE") == "observer":
            env = dict(env)
            env["CREDENTIALS_DIRECTORY"] = "/run/posta-authority-observer-credential-view"
        original_execve(path, argv, env)

    module.os.execve = fixed_execve
    module.coordinator = lambda ids, gid, deadline: coordinator(module, ids, gid, deadline)
    module.require(os.environ.get("NODE_ENV") == "production")
    module.require(not any(
        value for name, value in os.environ.items()
        if name.startswith(("AWS_", "SES_", "SQS_"))
    ))
    ids = {
        role: module.pwd.getpwnam(user).pw_uid
        for role, user in module.USERS.items()
    }
    gid = module.grp.getgrnam(module.GROUP).gr_gid
    credential_gid = module.grp.getgrnam("posta-observer-credentials").gr_gid
    module.require(
        len(set(ids.values())) == 4
        and min(*ids.values(), gid, credential_gid) > 0
        and credential_gid != gid
    )
    own = next(role for role, uid in ids.items() if uid == os.geteuid())
    module.require(os.getresuid() == (ids[own],) * 3)
    module.require(os.getresgid() == (gid,) * 3)
    groups = set(os.getgroups())
    module.require(groups.issubset({gid, credential_gid}))
    module.require((credential_gid in groups) == (own == "observer"))
    deadline = module.time.monotonic() + 20
    module.service_identity(own, os.getpid(), deadline)
    if own == "coordinator":
        module.coordinator(ids, gid, deadline)
    else:
        module.peer(own, ids, gid, deadline)


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        sys.stderr.write("authority observed launcher unavailable\n")
        raise SystemExit(1)
