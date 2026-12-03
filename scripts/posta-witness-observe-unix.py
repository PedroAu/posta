#!/usr/bin/python3
"""Authenticated Unix transport core for read-only V2 witness observations."""

import json
import os
import re
import socket
import stat
import struct
import time


PROTOCOL = "POSTA_WITNESS_OBSERVE_UNIX_V1"
FRAME_PROTOCOL = "POSTA_WITNESS_OBSERVE_CHANNEL_V1"
SOCKET_PATH = "/run/posta-witness-observe/control.sock"
COORDINATOR_CONFIG_PATH = "/run/credentials/posta-intake-coordinator.service/posta-witness-observe-unix-config"
OBSERVER_CONFIG_PATH = "/run/credentials/posta-witness-observe.service/posta-witness-observe-unix-config"
PEER_TAG = b"posta-witness-observe/v1\0"
MAX_FRAME = 32_768
DEADLINE_SECONDS = 35.0
CREDENTIAL = struct.Struct("3i")
ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
HASH_PATTERN = re.compile(r"^[0-9a-f]{64}$")
UINT64_PATTERN = re.compile(r"^(0|[1-9][0-9]{0,19})$")
SEQUENCE_PATTERN = re.compile(r"^[1-9][0-9]{0,19}$")
CHALLENGE_PATTERN = re.compile(r"^[A-Za-z0-9_-]{43}$")
SIGNATURE_PATTERN = re.compile(r"^[A-Za-z0-9_-]{86}$")
MAX_UINT64 = (1 << 64) - 1
CONFIG_FIELDS = frozenset((
    "protocol", "installationId", "generationId", "epochId",
    "coordinatorUid", "coordinatorGid", "observerUid", "observerGid",
    "socketPath",
))
REQUEST_FIELDS = frozenset((
    "protocol", "id", "op", "kind", "challenge", "operationId",
    "minimumWitnessVersion", "expectedRootVersion", "expectedBindingDigest",
))
RESPONSE_FIELDS = frozenset(("protocol", "id", "op", "kind", "signedObservation"))
ENVELOPE_FIELDS = frozenset((
    "observation", "signature", "production", "clean", "admission", "ack",
    "deletePermitted", "send",
))


def unavailable():
    return RuntimeError("witness observe unix unavailable")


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
    try:
        encoded = (json.dumps(
            value, sort_keys=True, separators=(",", ":"), ensure_ascii=True
        ) + "\n").encode("ascii")
    except (TypeError, ValueError, UnicodeEncodeError) as error:
        raise unavailable() from error
    if len(encoded) > MAX_FRAME:
        raise unavailable()
    return encoded


def _counter(value, positive=False):
    pattern = SEQUENCE_PATTERN if positive else UINT64_PATTERN
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise unavailable()
    number = int(value)
    if number > MAX_UINT64:
        raise unavailable()
    return number


def _base64url(value, pattern, size):
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise unavailable()
    try:
        import base64
        raw = base64.urlsafe_b64decode(value + "=" * ((4 - len(value) % 4) % 4))
        if len(raw) != size or base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=") != value:
            raise unavailable()
    except (ValueError, TypeError) as error:
        raise unavailable() from error


def validate_request(value):
    if (
        not isinstance(value, dict)
        or set(value) != REQUEST_FIELDS
        or value["protocol"] != FRAME_PROTOCOL
        or value["op"] != "observe"
        or value["kind"] not in ("main", "dlq")
        or not HASH_PATTERN.fullmatch(value.get("operationId", ""))
        or not HASH_PATTERN.fullmatch(value.get("expectedBindingDigest", ""))
    ):
        raise unavailable()
    _counter(value["id"], positive=True)
    _counter(value["minimumWitnessVersion"])
    _counter(value["expectedRootVersion"])
    _base64url(value["challenge"], CHALLENGE_PATTERN, 32)
    return value


def validate_response(value, request):
    if (
        not isinstance(value, dict)
        or set(value) != RESPONSE_FIELDS
        or value["protocol"] != FRAME_PROTOCOL
        or value["id"] != request["id"]
        or value["op"] != "observe"
        or value["kind"] != request["kind"]
        or not isinstance(value["signedObservation"], dict)
    ):
        raise unavailable()
    signed = value["signedObservation"]
    if (
        set(signed) != ENVELOPE_FIELDS
        or not isinstance(signed["observation"], dict)
        or any(signed[field] is not False for field in (
            "production", "clean", "admission", "ack", "deletePermitted", "send"
        ))
    ):
        raise unavailable()
    _base64url(signed.get("signature"), SIGNATURE_PATTERN, 64)
    return value


def _validate_config(value, role):
    if (
        role not in ("coordinator", "observer")
        or not isinstance(value, dict)
        or set(value) != CONFIG_FIELDS
        or value["protocol"] != PROTOCOL
        or value["socketPath"] != SOCKET_PATH
        or not all(
            isinstance(value[name], str) and ID_PATTERN.fullmatch(value[name])
            for name in ("installationId", "generationId", "epochId")
        )
        or not all(
            isinstance(value[name], int)
            and not isinstance(value[name], bool)
            and value[name] > 1
            for name in (
                "coordinatorUid", "coordinatorGid", "observerUid", "observerGid"
            )
        )
        or value["coordinatorUid"] == value["observerUid"]
        or (role == "coordinator" and (
            value["coordinatorUid"] != os.geteuid()
            or value["coordinatorGid"] != os.getegid()
        ))
        or (role == "observer" and (
            value["observerUid"] != os.geteuid()
            or value["observerGid"] != os.getegid()
        ))
    ):
        raise unavailable()
    return value


def _validate_credential_path(path):
    if os.path.realpath(path) != path:
        raise unavailable()
    parent = os.path.dirname(path)
    ancestors = []
    current = parent
    while current not in ("", "/"):
        ancestors.append(current)
        current = os.path.dirname(current)
    for directory in reversed(ancestors):
        edge = os.lstat(directory)
        if (
            not stat.S_ISDIR(edge.st_mode)
            or edge.st_nlink < 1
            or (directory in ("/run", "/run/credentials") and edge.st_uid != 0)
            or (directory == parent and edge.st_uid not in (0, os.geteuid()))
            or edge.st_mode & 0o022
        ):
            raise unavailable()


def read_config(path, role):
    if role not in ("coordinator", "observer"):
        raise unavailable()
    _validate_credential_path(path)
    descriptor = os.open(
        path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
    )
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
        data = bytearray()
        while len(data) < before.st_size:
            chunk = os.read(descriptor, before.st_size - len(data))
            if not chunk:
                raise unavailable()
            data.extend(chunk)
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
    raw = bytes(data)
    value = strict_json(raw)
    for index in range(len(data)):
        data[index] = 0
    if canonical(value) != raw:
        raise unavailable()
    return _validate_config(value, role)


def _close_rights(ancillary):
    for level, kind, value in ancillary:
        if level == socket.SOL_SOCKET and kind == getattr(socket, "SCM_RIGHTS", -1):
            width = struct.calcsize("i")
            count = len(value) // width
            for descriptor in struct.unpack(f"{count}i", value[:count * width]):
                try:
                    os.close(descriptor)
                except OSError:
                    pass


def credentialled_chunk(
    connection, size, deadline, expected_uid, expected_gid,
    expected_peer=None, allow_eof=False,
):
    if deadline is not None and time.monotonic() >= deadline:
        raise unavailable()
    connection.settimeout(
        None if deadline is None else max(0.001, deadline - time.monotonic())
    )
    chunk, ancillary, flags, _address = connection.recvmsg(
        size,
        socket.CMSG_SPACE(CREDENTIAL.size) + socket.CMSG_SPACE(struct.calcsize("i")),
        socket.MSG_CMSG_CLOEXEC,
    )
    _close_rights(ancillary)
    eof_credentials = (
        len(ancillary) == 1
        and ancillary[0][0] == socket.SOL_SOCKET
        and ancillary[0][1] == socket.SCM_CREDENTIALS
        and ancillary[0][2] == bytes(CREDENTIAL.size)
    )
    if not chunk and allow_eof:
        if (
            flags & (socket.MSG_CTRUNC | socket.MSG_TRUNC)
            or (ancillary and not eof_credentials)
        ):
            raise unavailable()
        return b"", expected_peer
    if (
        not chunk
        or flags & (socket.MSG_CTRUNC | socket.MSG_TRUNC)
        or len(ancillary) != 1
    ):
        raise unavailable()
    level, kind, value = ancillary[0]
    if (
        level != socket.SOL_SOCKET
        or kind != socket.SCM_CREDENTIALS
        or len(value) != CREDENTIAL.size
    ):
        raise unavailable()
    peer = CREDENTIAL.unpack(value)
    if (
        peer[0] <= 1
        or peer[1] != expected_uid
        or peer[2] != expected_gid
        or (expected_peer is not None and peer != expected_peer)
    ):
        raise unavailable()
    return chunk, peer


def credentialled_frame(connection, deadline, expected_uid, expected_gid, expected_peer=None):
    data = bytearray()
    peer = expected_peer
    while not data.endswith(b"\n") and len(data) <= MAX_FRAME:
        chunk, peer = credentialled_chunk(
            connection,
            MAX_FRAME + 1 - len(data),
            deadline,
            expected_uid,
            expected_gid,
            peer,
        )
        data.extend(chunk)
    if (
        time.monotonic() >= deadline
        or len(data) > MAX_FRAME
        or not data.endswith(b"\n")
        or data.count(b"\n") != 1
    ):
        raise unavailable()
    return bytes(data), peer


def require_eof(connection, deadline):
    if time.monotonic() >= deadline:
        raise unavailable()
    connection.settimeout(max(0.001, deadline - time.monotonic()))
    chunk, ancillary, flags, _address = connection.recvmsg(
        1,
        socket.CMSG_SPACE(CREDENTIAL.size) + socket.CMSG_SPACE(struct.calcsize("i")),
        socket.MSG_CMSG_CLOEXEC,
    )
    _close_rights(ancillary)
    eof_credentials = (
        len(ancillary) == 1
        and ancillary[0][0] == socket.SOL_SOCKET
        and ancillary[0][1] == socket.SCM_CREDENTIALS
        and ancillary[0][2] == bytes(CREDENTIAL.size)
    )
    if (
        chunk
        or (ancillary and not eof_credentials)
        or flags & (socket.MSG_CTRUNC | socket.MSG_TRUNC)
    ):
        raise unavailable()


def validate_socket_path(config):
    if os.path.realpath(SOCKET_PATH) != SOCKET_PATH:
        raise unavailable()
    directory = os.path.dirname(SOCKET_PATH)
    parent = os.lstat(directory)
    if (
        not stat.S_ISDIR(parent.st_mode)
        or parent.st_uid != 0
        or parent.st_gid != 0
        or parent.st_nlink < 1
        or stat.S_IMODE(parent.st_mode) != 0o755
    ):
        raise unavailable()
    edge = os.lstat(SOCKET_PATH)
    if (
        not stat.S_ISSOCK(edge.st_mode)
        or edge.st_uid != config["coordinatorUid"]
        or edge.st_gid != config["observerGid"]
        or edge.st_nlink != 1
        or stat.S_IMODE(edge.st_mode) != 0o660
    ):
        raise unavailable()
    return edge.st_dev, edge.st_ino


def validate_listener(listener, config):
    descriptor = os.fstat(listener.fileno())
    identity = validate_socket_path(config)
    if (
        not stat.S_ISSOCK(descriptor.st_mode)
        or listener.getsockname() != SOCKET_PATH
    ):
        raise unavailable()
    return identity


class WitnessObserveUnixService:
    """One fail-closed sequence shared by all authenticated connections."""

    def __init__(self, config, handler):
        if not callable(handler):
            raise unavailable()
        self.config = dict(_validate_config(config, "observer"))
        self.handler = handler
        self.sequence = 0
        self.closed = False

    def dispatch(self, raw):
        if self.closed:
            raise unavailable()
        try:
            request = validate_request(strict_json(raw.removesuffix(b"\n")))
            sequence = _counter(request["id"], positive=True)
            if sequence != self.sequence + 1:
                raise unavailable()
            self.sequence = sequence
            response = self.handler(request)
            validate_response(response, request)
            return canonical(response)
        except BaseException:
            self.closed = True
            raise unavailable()

    def serve_connection(self, connection):
        if self.closed:
            raise unavailable()
        try:
            socket_identity = validate_socket_path(self.config)
            if connection.getsockname() != SOCKET_PATH:
                raise unavailable()
            deadline = time.monotonic() + DEADLINE_SECONDS
            connection.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            peer = CREDENTIAL.unpack(
                connection.getsockopt(
                    socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIAL.size
                )
            )
            if (
                peer[0] <= 1
                or peer[1] != self.config["coordinatorUid"]
                or peer[2] != self.config["coordinatorGid"]
            ):
                raise unavailable()
            connection.sendall(PEER_TAG)
            frame, message_peer = credentialled_frame(
                connection,
                deadline,
                self.config["coordinatorUid"],
                self.config["coordinatorGid"],
                peer,
            )
            if message_peer != peer:
                raise unavailable()
            require_eof(connection, deadline)
            if validate_socket_path(self.config) != socket_identity:
                raise unavailable()
            response = self.dispatch(frame)
            if (
                time.monotonic() >= deadline
                or validate_socket_path(self.config) != socket_identity
            ):
                raise unavailable()
            connection.settimeout(max(0.001, deadline - time.monotonic()))
            connection.sendall(response)
            connection.shutdown(socket.SHUT_WR)
        except BaseException:
            self.closed = True
            raise unavailable()

