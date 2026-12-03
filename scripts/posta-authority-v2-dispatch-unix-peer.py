#!/usr/bin/python3
"""Fixed coordinator peer for the authenticated V2 dispatcher Unix ingress."""

import ctypes
import json
import os
import socket
import stat
import struct
import sys
import time


PROTOCOL = "POSTA_AUTHORITY_V2_DISPATCH_UNIX_V1"
FRAME_PROTOCOL = "POSTA_AUTHORITY_V2_DISPATCH_FRAME_V1"
SOCKET_PATH = "/run/posta-authority-v2-dispatch/control.sock"
CONFIG_PATH = "/run/credentials/posta-intake-coordinator.service/posta-authority-v2-dispatch-unix-config"
PEER_TAG = b"posta-authority-v2-dispatch-peer/v1\0"
MAX_FRAME = 16_384
DEADLINE_SECONDS = 35.0
CREDENTIAL = struct.Struct("3i")
METHODS = frozenset((
    "reserve", "confirm", "observe", "observeHead", "observeFinalization", "observeFinalizationPrepared", "discoverPrepared",
    "claimCancellation", "finalizeCancellation", "installRecoveryBarrier",
))
CHANNEL_FD = 23
CHANNEL_ROLE = "intake-coordinator-authority-v2-channel"
PR_SET_PDEATHSIG = 1
PDEATHSIG = 1


def unavailable():
    return RuntimeError("authority v2 dispatch unix peer unavailable")


def _pairs(items):
    result = {}
    for name, value in items:
        if name in result:
            raise unavailable()
        result[name] = value
    return result


def strict_json(data):
    try:
        value = json.loads(data.decode("ascii"), object_pairs_hook=_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError, RuntimeError) as error:
        raise unavailable() from error
    if not isinstance(value, dict):
        raise unavailable()
    return value


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def read_config(path=CONFIG_PATH):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        before = os.fstat(descriptor)
        current = os.lstat(path)
        if (
            not stat.S_ISREG(before.st_mode)
            or before.st_uid != os.geteuid()
            or before.st_gid not in (0, os.getegid())
            or before.st_nlink != 1
            or stat.S_IMODE(before.st_mode) != 0o400
            or not 0 < before.st_size <= 4096
            or (before.st_dev, before.st_ino) != (current.st_dev, current.st_ino)
            or os.path.realpath(path) != path
        ):
            raise unavailable()
        data = b""
        while len(data) < before.st_size:
            chunk = os.read(descriptor, before.st_size - len(data))
            if not chunk:
                raise unavailable()
            data += chunk
        after = os.fstat(descriptor)
        current = os.lstat(path)
        if (
            (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns)
            != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns)
            or (before.st_dev, before.st_ino) != (current.st_dev, current.st_ino)
        ):
            raise unavailable()
    finally:
        os.close(descriptor)
    value = strict_json(data)
    fields = (
        "protocol", "installationId", "storeId", "generationId", "epochId",
        "coordinatorUid", "dispatcherUid", "socketPath",
    )
    if not isinstance(value, dict) or set(value) != set(fields) or canonical(value) != data:
        raise unavailable()
    if (
        value["protocol"] != PROTOCOL
        or value["storeId"] != "main"
        or value["coordinatorUid"] != os.geteuid()
        or value["dispatcherUid"] == value["coordinatorUid"]
        or value["socketPath"] != SOCKET_PATH
    ):
        raise unavailable()
    return value


def assert_socket_path(config):
    edge = os.lstat(SOCKET_PATH)
    if (
        not stat.S_ISSOCK(edge.st_mode)
        or edge.st_uid != config["coordinatorUid"]
        or edge.st_nlink != 1
        or stat.S_IMODE(edge.st_mode) != 0o660
    ):
        raise unavailable()
    return edge.st_dev, edge.st_ino


def _credentialled_chunk(connection, size, deadline, expected_uid, expected_peer):
    connection.settimeout(max(0.001, deadline - time.monotonic()))
    chunk, ancillary, flags, _address = connection.recvmsg(
        size, socket.CMSG_SPACE(CREDENTIAL.size), socket.MSG_CMSG_CLOEXEC
    )
    for level, kind, value in ancillary:
        if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
            width = struct.calcsize("i")
            count = len(value) // width
            for descriptor in struct.unpack(f"{count}i", value[:count * width]):
                try:
                    os.close(descriptor)
                except OSError:
                    pass
    if (
        not chunk
        or flags & (socket.MSG_CTRUNC | socket.MSG_TRUNC)
        or len(ancillary) != 1
    ):
        raise unavailable()
    level, kind, value = ancillary[0]
    if level != socket.SOL_SOCKET or kind != socket.SCM_CREDENTIALS or len(value) != CREDENTIAL.size:
        raise unavailable()
    peer = CREDENTIAL.unpack(value)
    if (
        peer[0] <= 1
        or peer[1] != expected_uid
        or (expected_peer is not None and peer != expected_peer)
    ):
        raise unavailable()
    return chunk, peer


def authenticate_service(connection, deadline, expected_uid):
    data = bytearray()
    peer = None
    while len(data) < len(PEER_TAG):
        chunk, peer = _credentialled_chunk(
            connection, len(PEER_TAG) - len(data), deadline, expected_uid, peer
        )
        data.extend(chunk)
    if bytes(data) != PEER_TAG:
        raise unavailable()
    return peer


def read_frame(stream):
    frame = stream.readline(MAX_FRAME + 1)
    if (
        not frame.endswith(b"\n")
        or len(frame) > MAX_FRAME
        or frame.count(b"\n") != 1
        or stream.read(1)
    ):
        raise unavailable()
    value = strict_json(frame.removesuffix(b"\n"))
    if (
        set(value) != {"protocol", "method", "body"}
        or value["protocol"] != FRAME_PROTOCOL
        or value["method"] not in METHODS
        or not isinstance(value["body"], str)
        or len(value["body"].encode("utf-8")) > 8192
    ):
        raise unavailable()
    return frame


def read_response(connection, deadline, peer):
    data = bytearray()
    while not data.endswith(b"\n") and len(data) <= 8192:
        chunk, _current = _credentialled_chunk(
            connection, 8193 - len(data), deadline, peer[1], peer
        )
        data.extend(chunk)
    if len(data) > 8192 or not data.endswith(b"\n") or data.count(b"\n") != 1:
        raise unavailable()
    connection.settimeout(max(0.001, deadline - time.monotonic()))
    chunk, ancillary, flags, _address = connection.recvmsg(
        1, socket.CMSG_SPACE(CREDENTIAL.size), socket.MSG_CMSG_CLOEXEC
    )
    for level, kind, value in ancillary:
        if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
            width = struct.calcsize("i")
            count = len(value) // width
            for descriptor in struct.unpack(f"{count}i", value[:count * width]):
                try:
                    os.close(descriptor)
                except OSError:
                    pass
    eof_credentials = (
        len(ancillary) == 1
        and ancillary[0][0] == socket.SOL_SOCKET
        and ancillary[0][1] == socket.SCM_CREDENTIALS
        and ancillary[0][2] == bytes(CREDENTIAL.size)
    )
    if chunk or (ancillary and not eof_credentials) or flags & (socket.MSG_CTRUNC | socket.MSG_TRUNC):
        raise unavailable()
    return bytes(data)


def exchange_frame(config, frame, connection_factory=None):
    socket_identity = assert_socket_path(config)
    connection = connection_factory() if connection_factory else socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        deadline = time.monotonic() + DEADLINE_SECONDS
        connection.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        connection.settimeout(max(0.001, deadline - time.monotonic()))
        if connection_factory is None:
            connection.connect(SOCKET_PATH)
        service_peer = authenticate_service(connection, deadline, config["dispatcherUid"])
        if assert_socket_path(config) != socket_identity:
            raise unavailable()
        connection.sendall(frame)
        connection.shutdown(socket.SHUT_WR)
        response = read_response(connection, deadline, service_peer)
        if assert_socket_path(config) != socket_identity:
            raise unavailable()
        return response
    finally:
        connection.close()


def run(config=None, connection_factory=None, stdin=None, stdout=None):
    if (
        sys.platform != "linux"
        or os.getuid() == 0
        or os.getuid() != os.geteuid()
        or os.getgid() != os.getegid()
        or len(sys.argv) != 1
        or os.environ.get("NODE_ENV") != "production"
        or os.environ.get("POSTA_PROCESS_ROLE") != "intake-coordinator-authority-v2-peer"
        or os.environ.get("POSTA_TEST_SLICE") is not None
    ):
        raise unavailable()
    config = read_config() if config is None else config
    if config["coordinatorUid"] != os.geteuid() or config["socketPath"] != SOCKET_PATH:
        raise unavailable()
    frame = read_frame(stdin or sys.stdin.buffer)
    response = exchange_frame(config, frame, connection_factory)
    target = stdout or sys.stdout.buffer
    target.write(response)
    target.flush()


def _arm_parent_death(parent_pid):
    if parent_pid <= 1:
        raise unavailable()
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_PDEATHSIG, PDEATHSIG, 0, 0, 0) != 0 or os.getppid() != parent_pid:
        raise unavailable()


def _read_channel_frame(channel, frame_seconds=DEADLINE_SECONDS, clock=time.monotonic):
    data = bytearray()
    # Idle time is not a request deadline. Parent death is bounded by
    # PDEATHSIG/systemd and a clean parent close is observed as EOF. Once the
    # first byte arrives, one absolute monotonic deadline covers the whole
    # frame and is never renewed by slow chunks.
    channel.settimeout(None)
    chunk = channel.recv(MAX_FRAME + 1)
    if not chunk:
        return None
    data.extend(chunk)
    deadline = clock() + frame_seconds
    while not data.endswith(b"\n") and len(data) <= MAX_FRAME:
        if clock() >= deadline:
            raise unavailable()
        channel.settimeout(max(0.001, deadline - clock()))
        chunk = channel.recv(MAX_FRAME + 1 - len(data))
        if not chunk:
            raise unavailable()
        data.extend(chunk)
    if clock() >= deadline or len(data) > MAX_FRAME or not data.endswith(b"\n") or data.count(b"\n") != 1:
        raise unavailable()
    return bytes(data)


def run_channel(config=None, descriptor=CHANNEL_FD, exchange=exchange_frame):
    if (
        sys.platform != "linux"
        or os.getuid() == 0
        or os.getuid() != os.geteuid()
        or os.getgid() != os.getegid()
        or len(sys.argv) != 1
        or os.environ.get("NODE_ENV") != "production"
        or os.environ.get("POSTA_PROCESS_ROLE") != CHANNEL_ROLE
        or os.environ.get("POSTA_TEST_SLICE") is not None
    ):
        raise unavailable()
    config = read_config() if config is None else config
    if config["coordinatorUid"] != os.geteuid() or config["socketPath"] != SOCKET_PATH:
        raise unavailable()
    parent_pid = os.getppid()
    _arm_parent_death(parent_pid)
    channel = socket.socket(fileno=descriptor)
    peer = CREDENTIAL.unpack(channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIAL.size))
    if peer[0] != parent_pid or peer[1] != config["coordinatorUid"]:
        raise unavailable()
    try:
        while True:
            frame = _read_channel_frame(channel)
            if frame is None:
                return
            value = strict_json(frame.removesuffix(b"\n"))
            if (
                set(value) != {"protocol", "method", "body"}
                or value["protocol"] != FRAME_PROTOCOL
                or value["method"] not in METHODS
                or not isinstance(value["body"], str)
                or len(value["body"].encode("utf-8")) > 8192
            ):
                raise unavailable()
            response = exchange(config, frame)
            if not isinstance(response, bytes) or not response.endswith(b"\n") or response.count(b"\n") != 1 or len(response) > 8192:
                raise unavailable()
            channel.sendall(response)
    finally:
        channel.close()


if __name__ == "__main__":
    try:
        if os.environ.get("POSTA_PROCESS_ROLE") == CHANNEL_ROLE:
            run_channel()
        else:
            run()
    except BaseException:
        raise SystemExit(70)
