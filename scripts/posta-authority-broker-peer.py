#!/usr/bin/python3
"""Pinned AF_UNIX peer bridge for the coordinator's CLOSED broker client.

The helper has no endpoint or UID arguments.  It reads the coordinator's
fixed credential and authenticates the accepting process using SCM_CREDENTIALS
before forwarding a frame. SO_PEERCRED on a socket-activated listener identifies
systemd, not the accepting service. A wrong peer receives no operation frame.
"""

import json
import os
import socket
import stat
import struct
import sys
import time


SOCKET_PATH = "/run/posta-intake-authority-broker/control.sock"
WRITER_SOCKET_PATH = "/run/posta-intake-authority/fence.sock"
CONFIG_PATH = "/run/credentials/posta-intake-coordinator.service/posta-intake-authority-broker-config"
PROTOCOL = "POSTA_INTAKE_AUTHORITY_BROKER_CLOSED_V1"
MAX_FRAME = 65_536
DEADLINE_SECONDS = 1.0
PEER_TAG = b"posta-authority-peer/v1\0"
CREDENTIAL = struct.Struct("iII")


def unavailable():
    return RuntimeError("posta authority broker peer unavailable")


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def strict_json(data):
    def pairs(items):
        result = {}
        for name, value in items:
            if name in result:
                raise unavailable()
            result[name] = value
        return result

    try:
        return json.loads(data.decode("ascii"), object_pairs_hook=pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise unavailable() from error


def read_config(path=CONFIG_PATH):
    descriptor = -1
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
        edge = os.fstat(descriptor)
        current = os.lstat(path)
        if (
            not stat.S_ISREG(edge.st_mode)
            or edge.st_uid != os.geteuid()
            or edge.st_gid not in (0, os.getegid())
            or edge.st_nlink != 1
            or stat.S_IMODE(edge.st_mode) != 0o400
            or edge.st_size < 1
            or edge.st_size > 4096
            or (edge.st_dev, edge.st_ino) != (current.st_dev, current.st_ino)
            or os.path.realpath(path) != path
        ):
            raise unavailable()
        data = bytearray()
        while len(data) < edge.st_size:
            chunk = os.read(descriptor, edge.st_size - len(data))
            if not chunk:
                raise unavailable()
            data.extend(chunk)
        after = os.fstat(descriptor)
        current = os.lstat(path)
        if (
            len(data) != edge.st_size
            or (edge.st_dev, edge.st_ino, edge.st_size, edge.st_mtime_ns, edge.st_ctime_ns)
            != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns)
            or (edge.st_dev, edge.st_ino) != (current.st_dev, current.st_ino)
        ):
            raise unavailable()
        data = bytes(data)
    finally:
        if descriptor >= 0:
            os.close(descriptor)
    value = strict_json(data)
    fields = (
        "protocol", "installationId", "storeId", "generationId", "epochId",
        "coordinatorUid", "brokerUid", "writerUid", "brokerSocketPath", "writerSocketPath",
    )
    if not isinstance(value, dict) or set(value) != set(fields) or canonical(value) != data:
        raise unavailable()
    if (
        value["protocol"] != PROTOCOL
        or not all(isinstance(value[name], str) and value[name] for name in ("installationId", "storeId", "generationId", "epochId"))
        or not all(isinstance(value[name], int) and not isinstance(value[name], bool) and value[name] > 0 for name in ("coordinatorUid", "brokerUid", "writerUid"))
        or len({value["coordinatorUid"], value["brokerUid"], value["writerUid"]}) != 3
        or value["coordinatorUid"] != os.geteuid()
        or value["brokerSocketPath"] != SOCKET_PATH
        or value["writerSocketPath"] != WRITER_SOCKET_PATH
    ):
        raise unavailable()
    return value


def credentialled_chunk(connection, size, deadline, expected_uid, expected_peer=None):
    if expected_uid <= 0 or time.monotonic() >= deadline:
        raise unavailable()
    connection.settimeout(max(0.001, deadline - time.monotonic()))
    chunk, ancillary, flags, _ = connection.recvmsg(
        size, socket.CMSG_SPACE(CREDENTIAL.size), socket.MSG_CMSG_CLOEXEC,
    )
    # recvmsg installs SCM_RIGHTS descriptors even when the message is invalid
    # or truncated. No descriptor transfer is part of this protocol.
    for level, kind, value in ancillary:
        if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
            count = len(value) // struct.calcsize("i")
            for descriptor in struct.unpack(f"{count}i", value[:count * struct.calcsize("i")]):
                try:
                    os.close(descriptor)
                except OSError:
                    pass
    if not chunk or flags & (socket.MSG_CTRUNC | socket.MSG_TRUNC) or len(ancillary) != 1:
        raise unavailable()
    level, kind, value = ancillary[0]
    if level != socket.SOL_SOCKET or kind != socket.SCM_CREDENTIALS or len(value) != CREDENTIAL.size:
        raise unavailable()
    peer = CREDENTIAL.unpack(value)
    if peer[0] <= 1 or peer[1] != expected_uid or (expected_peer is not None and peer != expected_peer):
        raise unavailable()
    return chunk, peer


def authenticate_service(connection, deadline, expected_uid):
    data = bytearray()
    peer = None
    while len(data) < len(PEER_TAG):
        chunk, peer = credentialled_chunk(connection, len(PEER_TAG) - len(data), deadline, expected_uid, peer)
        data.extend(chunk)
    if bytes(data) != PEER_TAG:
        raise unavailable()
    return peer


def assert_socket_path(config):
    edge = os.lstat(SOCKET_PATH)
    if (
        not stat.S_ISSOCK(edge.st_mode)
        or edge.st_nlink != 1
        or edge.st_uid != config["coordinatorUid"]
        or stat.S_IMODE(edge.st_mode) != 0o660
    ):
        raise unavailable()
    return edge.st_dev, edge.st_ino


def read_stdin_frame(deadline):
    data = bytearray()
    while not data.endswith(b"\n") and len(data) <= MAX_FRAME:
        if time.monotonic() >= deadline:
            raise unavailable()
        chunk = sys.stdin.buffer.read1(MAX_FRAME + 1 - len(data))
        if not chunk:
            raise unavailable()
        data.extend(chunk)
    if len(data) > MAX_FRAME or not data.endswith(b"\n"):
        raise unavailable()
    return bytes(data)


def read_socket_frame(connection, deadline, peer):
    data = bytearray()
    while not data.endswith(b"\n") and len(data) <= MAX_FRAME:
        chunk, _ = credentialled_chunk(connection, MAX_FRAME + 1 - len(data), deadline, peer[1], peer)
        data.extend(chunk)
    if len(data) > MAX_FRAME or not data.endswith(b"\n"):
        raise unavailable()
    return bytes(data)


def run(config=None, connection_factory=None, stdin_frame=None, stdout=None):
    if os.environ.get("NODE_ENV") != "production" or os.environ.get("POSTA_INTAKE_AUTHORITY_BROKER_CLIENT") != "1" or len(sys.argv) != 1:
        raise unavailable()
    config = read_config() if config is None else config
    if config["coordinatorUid"] != os.geteuid() or config["brokerSocketPath"] != SOCKET_PATH:
        raise unavailable()
    socket_identity = assert_socket_path(config)
    connection = connection_factory() if connection_factory else socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        deadline = time.monotonic() + DEADLINE_SECONDS
        # Enable before connect: credentials must accompany even bytes queued
        # before the first recvmsg. Never fall back to the listener owner's UID.
        connection.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        connection.settimeout(max(0.001, deadline - time.monotonic()))
        if connection_factory is None:
            connection.connect(SOCKET_PATH)
        # This must precede stdin read and sendall.  A wrong peer gets no frame.
        peer = authenticate_service(connection, deadline, config["brokerUid"])
        if assert_socket_path(config) != socket_identity:
            raise unavailable()
        frame = stdin_frame if stdin_frame is not None else read_stdin_frame(deadline)
        if not isinstance(frame, bytes) or len(frame) > MAX_FRAME or not frame.endswith(b"\n"):
            raise unavailable()
        connection.sendall(frame)
        output = read_socket_frame(connection, deadline, peer)
        if assert_socket_path(config) != socket_identity:
            raise unavailable()
        (stdout or sys.stdout.buffer).write(output)
        (stdout or sys.stdout.buffer).flush()
    finally:
        connection.close()


if __name__ == "__main__":
    try:
        run()
    except BaseException:
        raise SystemExit(1)
