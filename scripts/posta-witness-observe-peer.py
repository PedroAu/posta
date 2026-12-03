#!/usr/bin/python3
"""Fixed coordinator peer for the authenticated witness observation service."""

import ctypes
import importlib.util
import os
import socket
import stat
import sys
import time


CORE_SOURCE = "/opt/posta/libexec/posta-witness-observe-unix.py"
CHANNEL_FD = 24
CHANNEL_ROLE = "intake-coordinator-witness-observe-channel"
PR_SET_PDEATHSIG = 1
PDEATHSIG = 1


def unavailable():
    return RuntimeError("witness observe peer unavailable")


def load_core():
    current = os.path.dirname(CORE_SOURCE)
    while current not in ("", "/"):
        directory = os.lstat(current)
        if (
            not stat.S_ISDIR(directory.st_mode)
            or directory.st_uid != 0
            or directory.st_gid != 0
            or directory.st_nlink < 1
            or directory.st_mode & 0o022
        ):
            raise unavailable()
        current = os.path.dirname(current)
    edge = os.lstat(CORE_SOURCE)
    if (
        not stat.S_ISREG(edge.st_mode)
        or edge.st_uid != 0
        or edge.st_nlink != 1
        or edge.st_mode & 0o022
        or os.path.realpath(CORE_SOURCE) != CORE_SOURCE
    ):
        raise unavailable()
    spec = importlib.util.spec_from_file_location("posta_witness_observe_unix", CORE_SOURCE)
    if spec is None or spec.loader is None:
        raise unavailable()
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    required = (
        "COORDINATOR_CONFIG_PATH", "CREDENTIAL", "DEADLINE_SECONDS", "MAX_FRAME", "PEER_TAG",
        "SOCKET_PATH", "credentialled_chunk", "credentialled_frame", "read_config",
        "require_eof", "strict_json", "validate_request", "validate_response",
        "validate_socket_path",
    )
    if any(not hasattr(module, name) for name in required):
        raise unavailable()
    return module


def authenticate_service(connection, deadline, config, core):
    data = bytearray()
    peer = None
    while len(data) < len(core.PEER_TAG):
        chunk, peer = core.credentialled_chunk(
            connection,
            len(core.PEER_TAG) - len(data),
            deadline,
            config["observerUid"],
            config["observerGid"],
            peer,
        )
        data.extend(chunk)
    if bytes(data) != core.PEER_TAG:
        raise unavailable()
    return peer


def read_response(connection, deadline, peer, request, core):
    raw, response_peer = core.credentialled_frame(
        connection,
        deadline,
        peer[1],
        peer[2],
        peer,
    )
    if response_peer != peer:
        raise unavailable()
    core.require_eof(connection, deadline)
    value = core.strict_json(raw.removesuffix(b"\n"))
    core.validate_response(value, request)
    return raw


def exchange_frame(config, frame, core=None, connection_factory=None):
    core = load_core() if core is None else core
    request = core.validate_request(core.strict_json(frame.removesuffix(b"\n")))
    if not frame.endswith(b"\n") or frame.count(b"\n") != 1 or len(frame) > core.MAX_FRAME:
        raise unavailable()
    socket_identity = core.validate_socket_path(config)
    connection = (
        connection_factory()
        if connection_factory is not None
        else socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    )
    try:
        deadline = time.monotonic() + core.DEADLINE_SECONDS
        connection.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        connection.settimeout(max(0.001, deadline - time.monotonic()))
        if connection_factory is None:
            connection.connect(core.SOCKET_PATH)
        service_peer = authenticate_service(connection, deadline, config, core)
        if core.validate_socket_path(config) != socket_identity:
            raise unavailable()
        connection.sendall(frame)
        connection.shutdown(socket.SHUT_WR)
        response = read_response(connection, deadline, service_peer, request, core)
        if core.validate_socket_path(config) != socket_identity:
            raise unavailable()
        return response
    finally:
        connection.close()


def arm_parent_death(parent_pid):
    if parent_pid <= 1:
        raise unavailable()
    libc = ctypes.CDLL(None, use_errno=True)
    if (
        libc.prctl(PR_SET_PDEATHSIG, PDEATHSIG, 0, 0, 0) != 0
        or os.getppid() != parent_pid
    ):
        raise unavailable()


def read_private_frame(channel, core):
    # This inherited socketpair is authenticated by SO_PEERCRED plus PDEATHSIG.
    # Linux may report pid=0 in automatic SCM_CREDENTIALS on a socketpair
    # inherited across fork, so SCM authentication is reserved for the real
    # peer<->service Unix connection below, where both sides send messages.
    channel.settimeout(None)
    first = channel.recv(core.MAX_FRAME + 1)
    if not first:
        return None
    data = bytearray(first)
    deadline = time.monotonic() + core.DEADLINE_SECONDS
    while not data.endswith(b"\n") and len(data) <= core.MAX_FRAME:
        if time.monotonic() >= deadline:
            raise unavailable()
        channel.settimeout(max(0.001, deadline - time.monotonic()))
        chunk = channel.recv(core.MAX_FRAME + 1 - len(data))
        if not chunk:
            raise unavailable()
        data.extend(chunk)
    if (
        time.monotonic() >= deadline
        or len(data) > core.MAX_FRAME
        or not data.endswith(b"\n")
        or data.count(b"\n") != 1
    ):
        raise unavailable()
    frame = bytes(data)
    core.validate_request(core.strict_json(frame.removesuffix(b"\n")))
    return frame


def run_channel():
    if (
        sys.platform != "linux"
        or os.getuid() == 0
        or os.getuid() != os.geteuid()
        or os.getgid() != os.getegid()
        or len(sys.argv) != 1
        or os.environ.get("NODE_ENV") != "production"
        or os.environ.get("POSTA_PROCESS_ROLE") != CHANNEL_ROLE
        or os.environ.get("AWS_LAMBDA_FUNCTION_NAME") is not None
        or os.environ.get("POSTA_TEST_SLICE") is not None
    ):
        raise unavailable()
    core = load_core()
    config = core.read_config(core.COORDINATOR_CONFIG_PATH, "coordinator")
    parent_pid = os.getppid()
    arm_parent_death(parent_pid)
    channel = socket.socket(fileno=CHANNEL_FD)
    peer = core.CREDENTIAL.unpack(
        channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, core.CREDENTIAL.size)
    )
    if (
        peer[0] != parent_pid
        or peer[1] != config["coordinatorUid"]
        or peer[2] != config["coordinatorGid"]
    ):
        raise unavailable()
    try:
        while True:
            frame = read_private_frame(channel, core)
            if frame is None:
                return
            response = exchange_frame(config, frame, core=core)
            channel.sendall(response)
    finally:
        channel.close()


if __name__ == "__main__":
    try:
        run_channel()
    except BaseException:
        raise SystemExit(70)
