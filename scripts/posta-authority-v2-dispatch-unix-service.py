#!/usr/bin/python3
"""Socket-activated authenticated Unix ingress for the durable V2 dispatcher."""

import importlib.util
import json
import os
from pathlib import Path
import signal
import socket
import stat
import struct
import sys
import traceback
import time


PROTOCOL = "POSTA_AUTHORITY_V2_DISPATCH_UNIX_V1"
FRAME_PROTOCOL = "POSTA_AUTHORITY_V2_DISPATCH_FRAME_V1"
SOCKET_PATH = "/run/posta-authority-v2-dispatch/control.sock"
CONFIG_PATH = "/run/credentials/posta-authority-v2-dispatch.service/posta-authority-v2-dispatch-unix-config"
DISPATCHER_SOURCE = "/opt/posta/libexec/posta-authority-v2-dispatch-openat.py"
PEER_TAG = b"posta-authority-v2-dispatch-peer/v1\0"
MAX_FRAME = 16_384
FRAME_DEADLINE_SECONDS = 2.0
CREDENTIAL = struct.Struct("3i")
METHODS = frozenset((
    "reserve", "confirm", "observe", "observeHead", "observeFinalization", "observeFinalizationPrepared", "discoverPrepared",
    "claimCancellation", "finalizeCancellation", "installRecoveryBarrier",
))


def unavailable():
    return RuntimeError("authority v2 dispatch unix unavailable")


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
        or not all(isinstance(value[name], str) and value[name] for name in (
            "installationId", "generationId", "epochId",
        ))
        or not all(isinstance(value[name], int) and not isinstance(value[name], bool) and value[name] > 1 for name in (
            "coordinatorUid", "dispatcherUid",
        ))
        or value["coordinatorUid"] == value["dispatcherUid"]
        or value["dispatcherUid"] != os.geteuid()
        or value["socketPath"] != SOCKET_PATH
    ):
        raise unavailable()
    return value


def _close_rights(ancillary):
    for level, kind, value in ancillary:
        if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
            width = struct.calcsize("i")
            count = len(value) // width
            for descriptor in struct.unpack(f"{count}i", value[:count * width]):
                try:
                    os.close(descriptor)
                except OSError:
                    pass


def credentialled_frame(connection, deadline, expected_uid, expected_peer):
    data = bytearray()
    peer = None
    while not data.endswith(b"\n") and len(data) <= MAX_FRAME:
        if time.monotonic() >= deadline:
            raise unavailable()
        connection.settimeout(max(0.001, deadline - time.monotonic()))
        chunk, ancillary, flags, _address = connection.recvmsg(
            MAX_FRAME + 1 - len(data),
            socket.CMSG_SPACE(CREDENTIAL.size),
            socket.MSG_CMSG_CLOEXEC,
        )
        _close_rights(ancillary)
        if (
            not chunk
            or flags & (socket.MSG_CTRUNC | socket.MSG_TRUNC)
            or len(ancillary) != 1
        ):
            raise unavailable()
        level, kind, value = ancillary[0]
        if level != socket.SOL_SOCKET or kind != socket.SCM_CREDENTIALS or len(value) != CREDENTIAL.size:
            raise unavailable()
        current = CREDENTIAL.unpack(value)
        if (
            current[0] <= 1
            or current[1] != expected_uid
            or (expected_peer is not None and current != expected_peer)
        ):
            raise unavailable()
        peer = current
        data.extend(chunk)
    if len(data) > MAX_FRAME or not data.endswith(b"\n") or data.count(b"\n") != 1:
        raise unavailable()
    return bytes(data), peer


def require_eof(connection, deadline):
    connection.settimeout(max(0.001, deadline - time.monotonic()))
    chunk, ancillary, flags, _address = connection.recvmsg(
        1, socket.CMSG_SPACE(CREDENTIAL.size), socket.MSG_CMSG_CLOEXEC
    )
    _close_rights(ancillary)
    eof_credentials = (
        len(ancillary) == 1
        and ancillary[0][0] == socket.SOL_SOCKET
        and ancillary[0][1] == socket.SCM_CREDENTIALS
        and ancillary[0][2] == bytes(CREDENTIAL.size)
    )
    if chunk or (ancillary and not eof_credentials) or flags & (socket.MSG_CTRUNC | socket.MSG_TRUNC):
        raise unavailable()


def validate_frame(frame):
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


def validate_listener(listener, config):
    descriptor = os.fstat(listener.fileno())
    edge = os.lstat(SOCKET_PATH)
    if (
        not stat.S_ISSOCK(descriptor.st_mode)
        or not stat.S_ISSOCK(edge.st_mode)
        or edge.st_uid != config["coordinatorUid"]
        or edge.st_nlink != 1
        or stat.S_IMODE(edge.st_mode) != 0o660
        or listener.getsockname() != SOCKET_PATH
    ):
        raise unavailable()


def inherited_listener(config):
    if (
        os.environ.get("LISTEN_PID") != str(os.getpid())
        or os.environ.get("LISTEN_FDS") != "1"
        or os.environ.get("LISTEN_FDNAMES") != "posta-authority-v2-dispatch"
    ):
        raise unavailable()
    listener = socket.fromfd(3, socket.AF_UNIX, socket.SOCK_STREAM)
    validate_listener(listener, config)
    return listener


def serve_connection(connection, config, dispatch_frame):
    deadline = time.monotonic() + FRAME_DEADLINE_SECONDS
    connection.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
    raw = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIAL.size)
    peer = CREDENTIAL.unpack(raw)
    if peer[0] <= 1 or peer[1] != config["coordinatorUid"]:
        raise unavailable()
    connection.sendall(PEER_TAG)
    frame, message_peer = credentialled_frame(
        connection, deadline, config["coordinatorUid"], peer
    )
    if message_peer != peer:
        raise unavailable()
    require_eof(connection, deadline)
    response = dispatch_frame(validate_frame(frame))
    if (
        not isinstance(response, bytes)
        or not response.endswith(b"\n")
        or len(response) > 8192
        or response.count(b"\n") != 1
    ):
        raise unavailable()
    connection.settimeout(1.0)
    connection.sendall(response)
    connection.shutdown(socket.SHUT_WR)


def load_dispatcher():
    edge = os.lstat(DISPATCHER_SOURCE)
    if (
        not stat.S_ISREG(edge.st_mode)
        or edge.st_uid != 0
        or edge.st_nlink != 1
        or edge.st_mode & 0o022
        or os.path.realpath(DISPATCHER_SOURCE) != DISPATCHER_SOURCE
    ):
        raise unavailable()
    spec = importlib.util.spec_from_file_location("posta_authority_v2_dispatch", DISPATCHER_SOURCE)
    if spec is None or spec.loader is None:
        raise unavailable()
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    if not callable(getattr(module, "dispatch_production_frame", None)):
        raise unavailable()
    return module.dispatch_production_frame


def run_service(listener=None, config=None, dispatch_frame=None):
    if listener is not None or config is not None or dispatch_frame is not None:
        raise unavailable()
    if (
        sys.platform != "linux"
        or os.getuid() == 0
        or os.getuid() != os.geteuid()
        or os.getgid() != os.getegid()
        or len(sys.argv) != 1
        or os.environ.get("NODE_ENV") != "production"
        or os.environ.get("POSTA_PROCESS_ROLE") != "authority-v2-dispatch-unix"
        or os.environ.get("AWS_LAMBDA_FUNCTION_NAME") is not None
        or os.environ.get("POSTA_TEST_SLICE") is not None
    ):
        raise unavailable()
    config = read_config()
    listener = inherited_listener(config)
    dispatch_frame = load_dispatcher()
    stopping = False

    def stop(_signum, _frame):
        nonlocal stopping
        stopping = True

    previous_term = signal.signal(signal.SIGTERM, stop)
    previous_int = signal.signal(signal.SIGINT, stop)
    try:
        listener.settimeout(0.2)
        while not stopping:
            try:
                connection, _address = listener.accept()
            except socket.timeout:
                continue
            try:
                serve_connection(connection, config, dispatch_frame)
            except BaseException as error:
                # Only code locations are recorded: frames and error messages
                # can otherwise expose request data or credential contents.
                print(json.dumps({"dispatchFailure": {"type": type(error).__name__,
                    "frames": [{"file": os.path.basename(frame.filename),
                                "function": frame.name, "line": frame.lineno}
                               for frame in traceback.extract_tb(error.__traceback__)]}}),
                      file=sys.stderr, flush=True)
            finally:
                connection.close()
    finally:
        signal.signal(signal.SIGTERM, previous_term)
        signal.signal(signal.SIGINT, previous_int)
        listener.close()


if __name__ == "__main__":
    try:
        run_service()
    except BaseException:
        raise SystemExit(70)
