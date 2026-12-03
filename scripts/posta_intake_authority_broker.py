#!/usr/bin/python3
"""Durably latched CLOSED broker between coordinator and authority writer.

The broker owns only an authenticated file ledger (never SQLite) and has no
AWS, queue, mail, intake or main database capability. It authenticates two
separate AF_UNIX edges. A timeout is durably latched as uncertain and is never
retried automatically; a later explicit observe operation is the only path.
"""

import hashlib
import hmac
import importlib.util
import json
import os
import fcntl
from pathlib import Path
import re
import signal
import socket
import stat
import struct
import sys
import threading
import time
import uuid


PROTOCOL = "POSTA_INTAKE_AUTHORITY_BROKER_CLOSED_V1"
BROKER_SOCKET_PATH = "/run/posta-intake-authority-broker/control.sock"
WRITER_SOCKET_PATH = "/run/posta-intake-authority/fence.sock"
CONFIG_PATH = "/run/credentials/posta-intake-authority-broker.service/posta-intake-authority-broker-config"
BROKER_KEY_PATH = "/run/credentials/posta-intake-authority-broker.service/posta-intake-authority-broker-key"
LEDGER_KEY_PATH = "/run/credentials/posta-intake-authority-broker.service/posta-intake-authority-broker-ledger-key"
SOURCE_PIN_PATH = "/run/credentials/posta-intake-authority-broker.service/posta-intake-authority-broker-source-pin"
WRITER_CONFIG_PATH = "/run/credentials/posta-intake-authority-broker.service/posta-intake-authority-config"
WRITER_KEY_PATH = "/run/credentials/posta-intake-authority-broker.service/posta-intake-authority-key"
AUTHORITY_SOURCE = "/opt/posta/libexec/posta_intake_authority_unix.py"
BROKER_SOURCE = "/opt/posta/libexec/posta_intake_authority_broker.py"
BROKER_ENTRYPOINT = "/opt/posta/libexec/posta-intake-authority-broker-service.py"
AUTHORITY_ENTRYPOINT = "/opt/posta/libexec/posta-intake-authority-broker-writer-service.py"
BROKER_SERVICE_UNIT = "/etc/systemd/system/posta-intake-authority-broker.service"
BROKER_SOCKET_UNIT = "/etc/systemd/system/posta-intake-authority-broker.socket"
WRITER_SERVICE_UNIT = "/etc/systemd/system/posta-intake-authority-broker-writer.service"
WRITER_SOCKET_UNIT = "/etc/systemd/system/posta-intake-authority-broker-writer.socket"
SOURCE_PIN_PROTOCOL = "POSTA_INTAKE_AUTHORITY_BROKER_SOURCE_PIN_V1"
LEDGER_PATH = "/var/lib/posta-intake-authority-broker/pending-ledger.json"
LEDGER_PROTOCOL = "POSTA_INTAKE_AUTHORITY_BROKER_LEDGER_V1"
ID = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
REASON = re.compile(r"^[A-Z_]{1,64}$")
DIGEST = re.compile(r"^[a-f0-9]{64}$")
DECIMAL = re.compile(r"^(0|[1-9][0-9]{0,19})$")
REQUEST_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
OPERATIONS = frozenset((
    "reserve", "confirm", "cancel",
    "observe-reserve", "observe-confirm", "observe-cancel",
))
MAX_FRAME = 65_536
INBOUND_DEADLINE_SECONDS = 1.0
OUTBOUND_DEADLINE_SECONDS = 0.4
MAX_LEDGER_ENTRIES = 1024
PEER_TAG = b"posta-authority-peer/v1\0"
CREDENTIAL_STRUCT = struct.Struct("3i")


def _unavailable():
    return RuntimeError("intake authority broker unavailable")


def _canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def _exact(value, fields):
    if not isinstance(value, dict) or set(value) != set(fields):
        raise _unavailable()
    return value


def _strict_json(data):
    def pairs(items):
        result = {}
        for name, value in items:
            if name in result:
                raise _unavailable()
            result[name] = value
        return result
    try:
        return json.loads(data.decode("ascii"), object_pairs_hook=pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise _unavailable() from error


def _signed(value, key):
    return {"body": value, "mac": hmac.new(key, _canonical(value), hashlib.sha256).hexdigest()}


def _verified(value, key):
    value = _exact(value, ("body", "mac"))
    if not isinstance(value["mac"], str) or not DIGEST.fullmatch(value["mac"]):
        raise _unavailable()
    expected = hmac.new(key, _canonical(value["body"]), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, value["mac"]):
        raise _unavailable()
    return value["body"]


def _broker_anchor(value):
    fields = (
        "protocol", "installationId", "storeId", "generationId", "epochId",
        "coordinatorUid", "brokerUid", "writerUid",
        "brokerSocketPath", "writerSocketPath",
    )
    value = _exact(value, fields)
    if (
        value["protocol"] != PROTOCOL
        or not all(isinstance(value[name], str) and ID.fullmatch(value[name]) for name in ("installationId", "storeId", "generationId", "epochId"))
        or not all(isinstance(value[name], int) and not isinstance(value[name], bool) and value[name] > 0 for name in ("coordinatorUid", "brokerUid", "writerUid"))
        or len({value["coordinatorUid"], value["brokerUid"], value["writerUid"]}) != 3
        or value["brokerSocketPath"] != BROKER_SOCKET_PATH
        or value["writerSocketPath"] != WRITER_SOCKET_PATH
    ):
        raise _unavailable()
    return dict(value)


def _request(value):
    fields = (
        "protocol", "requestId", "operation", "operationId",
        "expectedPosition", "expectedCommitment", "nextPosition", "nextCommitment",
    )
    value = _exact(value, fields)
    if (
        value["protocol"] != PROTOCOL
        or not isinstance(value["requestId"], str)
        or not REQUEST_ID.fullmatch(value["requestId"])
        or value["operation"] not in OPERATIONS
        or not isinstance(value["operationId"], str)
        or not ID.fullmatch(value["operationId"])
        or not isinstance(value["expectedPosition"], str)
        or not DECIMAL.fullmatch(value["expectedPosition"])
        or not isinstance(value["expectedCommitment"], str)
        or not DIGEST.fullmatch(value["expectedCommitment"])
    ):
        raise _unavailable()
    needs_next = value["operation"] in ("confirm", "observe-confirm")
    if needs_next:
        if (
            not isinstance(value["nextPosition"], str)
            or not DECIMAL.fullmatch(value["nextPosition"])
            or int(value["nextPosition"]) != int(value["expectedPosition"]) + 1
            or not isinstance(value["nextCommitment"], str)
            or not DIGEST.fullmatch(value["nextCommitment"])
        ):
            raise _unavailable()
    elif value["nextPosition"] is not None or value["nextCommitment"] is not None:
        raise _unavailable()
    return dict(value)


_FALSE_GATES = {
    "authorityCurrent": False,
    "authorityHeadVerified": False,
    "recoveryValidated": False,
    "clean": False,
    "admission": False,
    "ack": False,
    "deletePermitted": False,
    "retryPermitted": False,
    "send": False,
    "productionReady": False,
}

_RESPONSE_FIELDS = (
    "protocol", "requestId", "operationId", "remoteState", "reason",
    "headPosition", "headCommitment", "authorityCurrent",
    "authorityHeadVerified", "recoveryValidated", "clean", "admission",
    "ack", "deletePermitted", "retryPermitted", "send", "productionReady",
)


def _broker_response(request, value):
    value = _exact(value, _RESPONSE_FIELDS)
    state = value["remoteState"]
    reason = value["reason"]
    if (
        value["protocol"] != PROTOCOL
        or value["requestId"] != request["requestId"]
        or value["operationId"] != request["operationId"]
        or state not in {"RESERVED", "CONFIRMED", "CANCELLED", "REJECTED", "ABSENT", "UNCERTAIN"}
        or any(value[name] is not False for name in _FALSE_GATES)
        or (state == "UNCERTAIN") != (reason == "TRANSPORT_UNKNOWN")
        or (state == "ABSENT") != (reason == "OPERATION_ABSENT")
        or (state == "REJECTED") != (reason in {"HEAD_MISMATCH", "HEAD_RESERVED"})
        or (state not in {"UNCERTAIN", "ABSENT", "REJECTED"} and reason is not None)
    ):
        raise _unavailable()
    if state == "UNCERTAIN":
        if value["headPosition"] is not None or value["headCommitment"] is not None:
            raise _unavailable()
    elif (
        not isinstance(value["headPosition"], str)
        or not DECIMAL.fullmatch(value["headPosition"])
        or not isinstance(value["headCommitment"], str)
        or not DIGEST.fullmatch(value["headCommitment"])
    ):
        raise _unavailable()
    return value


def _closed_response(request, result):
    state = result.get("remoteState") if isinstance(result, dict) else None
    if state == "UNCERTAIN":
        head_position = None
        head_commitment = None
        reason = "TRANSPORT_UNKNOWN"
    else:
        if state not in {"RESERVED", "CONFIRMED", "CANCELLED", "REJECTED", "ABSENT"}:
            raise _unavailable()
        head_position = result.get("headPosition")
        head_commitment = result.get("headCommitment")
        if not isinstance(head_position, str) or not DECIMAL.fullmatch(head_position):
            raise _unavailable()
        if not isinstance(head_commitment, str) or not DIGEST.fullmatch(head_commitment):
            raise _unavailable()
        reason = result.get("reason")
        if reason is not None and (not isinstance(reason, str) or not REASON.fullmatch(reason)):
            raise _unavailable()
    if any(result.get(name) is not False for name in ("clean", "admission", "ack", "send", "productionReady")):
        raise _unavailable()
    return _broker_response(request, {
        "protocol": PROTOCOL,
        "requestId": request["requestId"],
        "operationId": request["operationId"],
        "remoteState": state,
        "reason": reason,
        "headPosition": head_position,
        "headCommitment": head_commitment,
        **_FALSE_GATES,
    })


def _request_shape(request):
    return {name: request[name] for name in (
        "protocol", "operation", "operationId", "expectedPosition",
        "expectedCommitment", "nextPosition", "nextCommitment",
    )}


def _request_digest(request):
    return hashlib.sha256(_canonical(_request_shape(request))).hexdigest()


def _response_shape(response):
    return {name: response[name] for name in (
        "remoteState", "reason", "headPosition", "headCommitment",
    )}


class DurableBrokerLedger:
    """Small authenticated file ledger; no SQLite and no ambient path input."""

    def __init__(self, path, anchor, key, production=False):
        self.path = Path(path)
        if production and self.path != Path(LEDGER_PATH):
            raise _unavailable()
        self.anchor_digest = hashlib.sha256(_canonical(_broker_anchor(anchor))).hexdigest()
        if not isinstance(key, bytes) or len(key) != 32:
            raise _unavailable()
        self.key = hmac.new(key, b"posta/intake-authority-broker/ledger/v1\0", hashlib.sha256).digest()
        self.production = production
        self._validate_directory()
        self.lock_path = self.path.parent / ".broker-ledger.lock"
        self.lock_fd = os.open(
            self.lock_path,
            os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC,
            0o600,
        )
        try:
            lock_edge = os.fstat(self.lock_fd)
            if (
                not stat.S_ISREG(lock_edge.st_mode)
                or lock_edge.st_uid != os.geteuid()
                or lock_edge.st_gid != os.getegid()
                or lock_edge.st_nlink != 1
                or stat.S_IMODE(lock_edge.st_mode) != 0o600
            ):
                raise _unavailable()
            fcntl.flock(self.lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BaseException:
            os.close(self.lock_fd)
            self.lock_fd = -1
            raise _unavailable()
        self.entries = []
        try:
            if self.path.exists() or self.path.is_symlink():
                self.entries = self._load()
            if any(entry["phase"] == "PREPARED" for entry in self.entries):
                candidate = [
                    {
                        **entry,
                        "phase": "UNCERTAIN" if entry["phase"] == "PREPARED" else entry["phase"],
                        "response": {
                            "remoteState": "UNCERTAIN",
                            "reason": "TRANSPORT_UNKNOWN",
                            "headPosition": None,
                            "headCommitment": None,
                        } if entry["phase"] == "PREPARED" else entry["response"],
                    }
                    for entry in self.entries
                ]
                self._persist(candidate)
                self.entries = candidate
        except BaseException:
            self.close()
            raise

    def _validate_directory(self):
        edge = self.path.parent.lstat()
        if (
            not stat.S_ISDIR(edge.st_mode)
            or edge.st_uid != os.geteuid()
            or edge.st_gid != os.getegid()
            or stat.S_IMODE(edge.st_mode) != 0o700
            or self.path.parent.resolve() != self.path.parent
        ):
            raise _unavailable()
        if getattr(self, "lock_fd", -1) >= 0:
            descriptor = os.fstat(self.lock_fd)
            current = self.lock_path.lstat()
            if (
                not stat.S_ISREG(descriptor.st_mode)
                or (descriptor.st_dev, descriptor.st_ino) != (current.st_dev, current.st_ino)
                or current.st_uid != os.geteuid()
                or current.st_gid != os.getegid()
                or current.st_nlink != 1
                or stat.S_IMODE(current.st_mode) != 0o600
            ):
                raise _unavailable()

    def _validate_file(self, path):
        edge = path.lstat()
        if (
            not stat.S_ISREG(edge.st_mode)
            or edge.st_uid != os.geteuid()
            or edge.st_gid != os.getegid()
            or edge.st_nlink != 1
            or stat.S_IMODE(edge.st_mode) != 0o600
            or path.resolve() != path
            or edge.st_size < 1
            or edge.st_size > MAX_FRAME * 16
        ):
            raise _unavailable()
        return edge

    def _entry(self, value):
        value = _exact(value, ("requestDigest", "request", "phase", "response"))
        request = _exact(value["request"], (
            "protocol", "operation", "operationId", "expectedPosition",
            "expectedCommitment", "nextPosition", "nextCommitment",
        ))
        validated = _request({**request, "requestId": "00000000-0000-4000-8000-000000000000"})
        if value["requestDigest"] != _request_digest(validated) or value["phase"] not in {"PREPARED", "UNCERTAIN", "RESOLVED"}:
            raise _unavailable()
        response = value["response"]
        if value["phase"] == "PREPARED":
            if response is not None:
                raise _unavailable()
        else:
            response = _exact(response, ("remoteState", "reason", "headPosition", "headCommitment"))
            synthetic = _closed_response(
                {**validated, "requestId": "00000000-0000-4000-8000-000000000000"},
                {
                    **response,
                    "clean": False,
                    "admission": False,
                    "ack": False,
                    "send": False,
                    "productionReady": False,
                },
            )
            response = _response_shape(synthetic)
        return {
            "requestDigest": value["requestDigest"],
            "request": dict(request),
            "phase": value["phase"],
            "response": None if response is None else dict(response),
        }

    def _load(self):
        before = self._validate_file(self.path)
        descriptor = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            data = b""
            while len(data) < before.st_size:
                chunk = os.read(descriptor, before.st_size - len(data))
                if not chunk:
                    raise _unavailable()
                data += chunk
            after = os.fstat(descriptor)
        finally:
            os.close(descriptor)
        current = self._validate_file(self.path)
        if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns) or (before.st_dev, before.st_ino) != (current.st_dev, current.st_ino):
            raise _unavailable()
        envelope = _exact(_strict_json(data), ("body", "mac"))
        if not isinstance(envelope["mac"], str) or not DIGEST.fullmatch(envelope["mac"]):
            raise _unavailable()
        expected = hmac.new(self.key, _canonical(envelope["body"]), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, envelope["mac"]):
            raise _unavailable()
        body = _exact(envelope["body"], ("protocol", "anchorDigest", "entries"))
        if body["protocol"] != LEDGER_PROTOCOL or body["anchorDigest"] != self.anchor_digest or not isinstance(body["entries"], list) or len(body["entries"]) > MAX_LEDGER_ENTRIES:
            raise _unavailable()
        entries = [self._entry(value) for value in body["entries"]]
        if len({value["requestDigest"] for value in entries}) != len(entries):
            raise _unavailable()
        return entries

    def _persist(self, entries):
        self._validate_directory()
        if len(entries) > MAX_LEDGER_ENTRIES:
            raise _unavailable()
        body = {"protocol": LEDGER_PROTOCOL, "anchorDigest": self.anchor_digest, "entries": entries}
        data = _canonical({"body": body, "mac": hmac.new(self.key, _canonical(body), hashlib.sha256).hexdigest()})
        directory_fd = os.open(self.path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        temporary = f".{self.path.name}.next"
        descriptor = None
        try:
            descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory_fd)
            written = 0
            while written < len(data):
                count = os.write(descriptor, data[written:])
                if count <= 0:
                    raise _unavailable()
                written += count
            os.fsync(descriptor)
            os.close(descriptor)
            descriptor = None
            os.replace(temporary, self.path.name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
            os.fsync(directory_fd)
        except BaseException:
            if descriptor is not None:
                os.close(descriptor)
            raise
        finally:
            os.close(directory_fd)
        self._validate_file(self.path)

    def _find(self, request):
        digest_value = _request_digest(request)
        return next((entry for entry in self.entries if entry["requestDigest"] == digest_value), None)

    def resolved(self, request):
        entry = self._find(request)
        if entry is None or entry["phase"] != "RESOLVED":
            return None
        return dict(entry["response"])

    def prepare(self, request):
        existing = self._find(request)
        if existing is not None:
            raise _unavailable()
        if any(entry["phase"] in {"PREPARED", "UNCERTAIN"} for entry in self.entries):
            raise _unavailable()
        entry = {
            "requestDigest": _request_digest(request),
            "request": _request_shape(request),
            "phase": "PREPARED",
            "response": None,
        }
        candidate = [*self.entries, entry]
        self._persist(candidate)
        self.entries = candidate
        return self.entries[-1]

    def observation_target(self, observation):
        operation = observation["operation"].removeprefix("observe-")
        target = dict(_request_shape(observation), operation=operation)
        target_request = _request({**target, "requestId": observation["requestId"]})
        entry = self._find(target_request)
        if entry is None:
            raise _unavailable()
        return target_request, entry

    def mark(self, entry, phase, response):
        if entry not in self.entries or phase not in {"UNCERTAIN", "RESOLVED"}:
            raise _unavailable()
        index = self.entries.index(entry)
        candidate = [
            {
                "requestDigest": value["requestDigest"],
                "request": dict(value["request"]),
                "phase": value["phase"],
                "response": None if value["response"] is None else dict(value["response"]),
            }
            for value in self.entries
        ]
        candidate[index]["phase"] = phase
        candidate[index]["response"] = _response_shape(response)
        self._persist(candidate)
        self.entries = candidate

    def close(self):
        self.key = b"\0" * len(self.key)
        if getattr(self, "lock_fd", -1) >= 0:
            try:
                fcntl.flock(self.lock_fd, fcntl.LOCK_UN)
            finally:
                os.close(self.lock_fd)
                self.lock_fd = -1


class AuthorityBroker:
    """Every outbound session is fresh, bounded and never retried."""

    def __init__(self, anchor, broker_key, writer_anchor, writer_key, authority_module, ledger, client_factory=None):
        self.anchor = _broker_anchor(anchor)
        if not isinstance(broker_key, bytes) or len(broker_key) != 32:
            raise _unavailable()
        if not isinstance(writer_key, bytes) or len(writer_key) != 32 or hmac.compare_digest(broker_key, writer_key):
            raise _unavailable()
        self.broker_key = bytes(broker_key)
        self.writer_key = bytes(writer_key)
        self.authority_module = authority_module
        if not isinstance(ledger, DurableBrokerLedger):
            raise _unavailable()
        if client_factory is not None and (
            os.environ.get("NODE_ENV") != "test"
            or os.environ.get("POSTA_TEST_SLICE") != "1"
        ):
            raise _unavailable()
        self.ledger = ledger
        self.writer_anchor = authority_module._anchor(writer_anchor)
        if (
            self.writer_anchor["installationId"] != self.anchor["installationId"]
            or self.writer_anchor["storeId"] != self.anchor["storeId"]
            or self.writer_anchor["generationId"] != self.anchor["generationId"]
            or self.writer_anchor["epochId"] != self.anchor["epochId"]
            or self.writer_anchor["clientUid"] != self.anchor["brokerUid"]
            or self.writer_anchor["serverUid"] != self.anchor["writerUid"]
            or self.writer_anchor["socketPath"] != WRITER_SOCKET_PATH
        ):
            raise _unavailable()
        self.client_factory = client_factory

    def _client(self):
        if self.client_factory is not None:
            return self.client_factory()
        return self.authority_module.UnixAuthorityClient(
            self.writer_anchor, self.writer_key, WRITER_SOCKET_PATH, OUTBOUND_DEADLINE_SECONDS
        )

    def apply(self, value):
        request = _request(value)
        operation = request["operation"]
        if operation.startswith("observe-"):
            target, entry = self.ledger.observation_target(request)
            if entry["phase"] == "RESOLVED":
                return _closed_response(
                    request,
                    {**entry["response"], "clean": False, "admission": False, "ack": False, "send": False, "productionReady": False},
                )
            client = self._client()
            observe = getattr(client, "observe", None)
            if not callable(observe):
                raise _unavailable()
            result = observe(
                target["operation"], target["operationId"],
                target["expectedPosition"], target["expectedCommitment"],
                target["nextPosition"], target["nextCommitment"],
            )
            response = _closed_response(request, result)
            terminal = (
                (target["operation"] == "reserve" and result.get("remoteState") in {"RESERVED", "CONFIRMED", "CANCELLED", "REJECTED"})
                or (target["operation"] == "confirm" and result.get("remoteState") in {"CONFIRMED", "CANCELLED", "REJECTED"})
                or (target["operation"] == "cancel" and result.get("remoteState") in {"CANCELLED", "CONFIRMED", "REJECTED"})
            )
            self.ledger.mark(entry, "RESOLVED" if terminal else "UNCERTAIN", response)
            return response
        resolved = self.ledger.resolved(request)
        if resolved is not None:
            return _closed_response(
                request,
                {**resolved, "clean": False, "admission": False, "ack": False, "send": False, "productionReady": False},
            )
        entry = self.ledger.prepare(request)
        if entry["phase"] != "PREPARED":
            raise _unavailable()
        client = self._client()
        try:
            if operation == "reserve":
                result = client.reserve(request["operationId"], request["expectedPosition"], request["expectedCommitment"])
            elif operation == "confirm":
                result = client.confirm(request["operationId"], request["expectedPosition"], request["expectedCommitment"], request["nextPosition"], request["nextCommitment"])
            else:
                result = client.cancel(request["operationId"], request["expectedPosition"], request["expectedCommitment"])
            response = _closed_response(request, result)
            phase = "UNCERTAIN" if result.get("remoteState") == "UNCERTAIN" else "RESOLVED"
            self.ledger.mark(entry, phase, response)
            return response
        except BaseException:
            uncertain = _closed_response(request, {
                "remoteState": "UNCERTAIN", "clean": False, "admission": False,
                "ack": False, "send": False, "productionReady": False,
            })
            self.ledger.mark(entry, "UNCERTAIN", uncertain)
            raise

    def close(self):
        self.ledger.close()
        self.broker_key = b"\0" * len(self.broker_key)
        self.writer_key = b"\0" * len(self.writer_key)


def _peer_uid(connection):
    if not hasattr(socket, "SO_PEERCRED"):
        raise _unavailable()
    _pid, uid, _gid = struct.unpack("3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
    return uid


def _read_frame(connection, deadline):
    data = b""
    while not data.endswith(b"\n") and len(data) <= MAX_FRAME:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise _unavailable()
        connection.settimeout(remaining)
        chunk = connection.recv(MAX_FRAME + 1 - len(data))
        if not chunk:
            break
        data += chunk
    if not data.endswith(b"\n") or len(data) > MAX_FRAME:
        raise _unavailable()
    return data


def handle_connection(connection, broker, allowed_uid, peer_uid=None):
    if peer_uid is not None and (os.environ.get("NODE_ENV") != "test" or os.environ.get("POSTA_TEST_SLICE") != "1"):
        raise _unavailable()
    authority = broker.authority_module
    deadline = time.monotonic() + INBOUND_DEADLINE_SECONDS
    expected_credentials = None
    if peer_uid is None:
        expected_credentials = authority._peer_credentials(connection)
        if expected_credentials[1] != allowed_uid:
            raise _unavailable()
        authority._enable_passcred(connection)
        authority._send_credential_greeting(connection, deadline)
    elif peer_uid != allowed_uid:
        raise _unavailable()
    if expected_credentials is None:
        data = _read_frame(connection, deadline)
    else:
        data, _credentials = authority._read_credentialled_frame(
            connection, deadline, expected_credentials=expected_credentials
        )
    request = _verified(_strict_json(data), broker.broker_key)
    response = broker.apply(request)
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise _unavailable()
    connection.settimeout(remaining)
    connection.sendall(_canonical(_signed(response, broker.broker_key)))


def _fixture_credentialled_frame(connection, deadline, expected_uid=None, expected_peer=None, exact_length=None):
    """Test-only SCM_CREDENTIALS reader for the fixture client path."""
    data = bytearray()
    seen = None
    while (
        (len(data) < exact_length if exact_length is not None else not data.endswith(b"\n"))
        and len(data) <= MAX_FRAME
    ):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise _unavailable()
        connection.settimeout(remaining)
        remaining_bytes = exact_length - len(data) if exact_length is not None else MAX_FRAME + 1 - len(data)
        chunk, ancillary, flags, _ = connection.recvmsg(
            remaining_bytes,
            socket.CMSG_SPACE(CREDENTIAL_STRUCT.size),
            getattr(socket, "MSG_CMSG_CLOEXEC", 0),
        )
        received_descriptors = []
        values = []
        for level, kind, value in ancillary:
            if level == socket.SOL_SOCKET and kind == getattr(socket, "SCM_RIGHTS", -1):
                if len(value) % 4 == 0:
                    received_descriptors.extend(
                        descriptor for (descriptor,) in struct.iter_unpack("i", value)
                    )
            elif level == socket.SOL_SOCKET and kind == getattr(socket, "SCM_CREDENTIALS", -1):
                if len(value) == CREDENTIAL_STRUCT.size:
                    values.append(CREDENTIAL_STRUCT.unpack(value))
        for descriptor in received_descriptors:
            if descriptor >= 0:
                try:
                    os.close(descriptor)
                except OSError:
                    pass
        if flags & (getattr(socket, "MSG_CTRUNC", 0) | getattr(socket, "MSG_TRUNC", 0)):
            raise _unavailable()
        if len(ancillary) != 1 or len(values) != 1 or not chunk:
            raise _unavailable()
        credentials = values[0]
        if credentials[0] <= 0 or credentials[1] < 0 or credentials[2] < 0:
            raise _unavailable()
        if expected_uid is not None and credentials[1] != expected_uid:
            raise _unavailable()
        if expected_peer is not None and credentials != expected_peer:
            raise _unavailable()
        if seen is None:
            seen = credentials
        elif seen != credentials:
            raise _unavailable()
        data.extend(chunk)
    if (len(data) != exact_length if exact_length is not None else not data.endswith(b"\n")):
        raise _unavailable()
    return bytes(data), seen


class BrokerFixtureClient:
    def __init__(self, key, socket_path, broker_uid, timeout_seconds=0.5, peer_uid=None):
        if os.environ.get("NODE_ENV") != "test" or os.environ.get("POSTA_TEST_SLICE") != "1":
            raise _unavailable()
        self.key = bytes(key)
        self.socket_path = str(socket_path)
        self.broker_uid = broker_uid
        self.timeout = float(timeout_seconds)
        self.peer_uid = peer_uid
        self.uncertain = False

    def call(self, operation, operation_id, position, commitment, next_position=None, next_commitment=None, request_id=None):
        if self.uncertain:
            raise _unavailable()
        request = _request({
            "protocol": PROTOCOL,
            "requestId": request_id or str(uuid.uuid4()),
            "operation": operation,
            "operationId": operation_id,
            "expectedPosition": position,
            "expectedCommitment": commitment,
            "nextPosition": next_position,
            "nextCommitment": next_commitment,
        })
        connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        deadline = time.monotonic() + self.timeout
        try:
            connection.settimeout(max(0.001, deadline - time.monotonic()))
            authenticated_peer = None
            if self.peer_uid is None:
                if not hasattr(socket, "SO_PASSCRED") or not hasattr(socket, "SCM_CREDENTIALS"):
                    raise _unavailable()
                connection.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            connection.connect(self.socket_path)
            if self.peer_uid is not None:
                if self.peer_uid != self.broker_uid:
                    raise _unavailable()
            else:
                data, authenticated_peer = _fixture_credentialled_frame(
                    connection, deadline, expected_uid=self.broker_uid,
                    exact_length=len(PEER_TAG),
                )
                if data != PEER_TAG:
                    raise _unavailable()
            connection.settimeout(max(0.001, deadline - time.monotonic()))
            connection.sendall(_canonical(_signed(request, self.key)))
            if authenticated_peer is None:
                response_frame = _read_frame(connection, deadline)
            else:
                response_frame, _ = _fixture_credentialled_frame(
                    connection, deadline, expected_peer=authenticated_peer,
                )
            response = _verified(_strict_json(response_frame), self.key)
            return _broker_response(request, response)
        except (TimeoutError, socket.timeout):
            self.uncertain = True
            return {
                "protocol": PROTOCOL, "requestId": request["requestId"],
                "operationId": request["operationId"], "remoteState": "UNCERTAIN",
                "reason": "TRANSPORT_UNKNOWN", "headPosition": None, "headCommitment": None,
                **_FALSE_GATES,
            }
        except BaseException:
            self.uncertain = True
            raise
        finally:
            connection.close()


def _read_fixed(path, limit):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size < 1 or before.st_size > limit or before.st_uid not in (0, os.geteuid()) or before.st_mode & 0o022:
            raise _unavailable()
        data = b""
        while len(data) < before.st_size:
            chunk = os.read(descriptor, before.st_size - len(data))
            if not chunk:
                raise _unavailable()
            data += chunk
        after = os.fstat(descriptor)
        current = os.lstat(path)
        if len(data) != before.st_size or (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns) or (before.st_dev, before.st_ino) != (current.st_dev, current.st_ino):
            raise _unavailable()
        return data
    finally:
        os.close(descriptor)


def _read_secret(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        before = os.fstat(descriptor)
        if (
            not stat.S_ISREG(before.st_mode)
            or before.st_uid != os.geteuid()
            or before.st_gid not in (0, os.getegid())
            or before.st_nlink != 1
            or before.st_size != 32
            or stat.S_IMODE(before.st_mode) != 0o400
        ):
            raise _unavailable()
        data = b""
        while len(data) < 32:
            chunk = os.read(descriptor, 32 - len(data))
            if not chunk:
                raise _unavailable()
            data += chunk
        after = os.fstat(descriptor)
        current = os.lstat(path)
        if (
            len(data) != 32
            or (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns)
            != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns)
            or (before.st_dev, before.st_ino) != (current.st_dev, current.st_ino)
        ):
            raise _unavailable()
        return data
    finally:
        os.close(descriptor)


def _hash_fixed(path, expected_uid=0, limit=1_048_576):
    if expected_uid == 0:
        current = Path(path).parent
        while True:
            edge = current.lstat()
            if not stat.S_ISDIR(edge.st_mode) or edge.st_uid != 0 or edge.st_mode & 0o022 or current.resolve() != current:
                raise _unavailable()
            if current == current.parent:
                break
            current = current.parent
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        before = os.fstat(descriptor)
        if (
            not stat.S_ISREG(before.st_mode)
            or before.st_uid != expected_uid
            or before.st_nlink != 1
            or before.st_size < 1
            or before.st_size > limit
            or before.st_mode & 0o022
        ):
            raise _unavailable()
        digest_value = hashlib.sha256()
        total = 0
        while total < before.st_size:
            chunk = os.read(descriptor, min(65_536, before.st_size - total))
            if not chunk:
                raise _unavailable()
            digest_value.update(chunk)
            total += len(chunk)
        after = os.fstat(descriptor)
        current = os.lstat(path)
        if (
            total != before.st_size
            or (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns)
            != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns)
            or (before.st_dev, before.st_ino) != (current.st_dev, current.st_ino)
        ):
            raise _unavailable()
        return digest_value.hexdigest()
    finally:
        os.close(descriptor)


def _validate_source_pin(pin_bytes, paths, expected_uid=0):
    fields = (
        "protocol", "brokerSourceSha256", "brokerEntrypointSha256",
        "authoritySourceSha256", "authorityEntrypointSha256",
        "brokerServiceSha256", "writerServiceSha256",
        "brokerSocketSha256", "writerSocketSha256",
    )
    value = _exact(_strict_json(pin_bytes), fields)
    if value["protocol"] != SOURCE_PIN_PROTOCOL or _canonical(value) != pin_bytes:
        raise _unavailable()
    mapping = {
        "brokerSourceSha256": "brokerSource",
        "brokerEntrypointSha256": "brokerEntrypoint",
        "authoritySourceSha256": "authoritySource",
        "authorityEntrypointSha256": "authorityEntrypoint",
        "brokerServiceSha256": "brokerService",
        "writerServiceSha256": "writerService",
        "brokerSocketSha256": "brokerSocket",
        "writerSocketSha256": "writerSocket",
    }
    if set(paths) != set(mapping.values()):
        raise _unavailable()
    for field, name in mapping.items():
        if not isinstance(value[field], str) or not DIGEST.fullmatch(value[field]) or _hash_fixed(paths[name], expected_uid=expected_uid) != value[field]:
            raise _unavailable()
    return value


def _load_authority_module():
    spec = importlib.util.spec_from_file_location("posta_intake_authority_unix", AUTHORITY_SOURCE)
    if spec is None or spec.loader is None:
        raise _unavailable()
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _validate_listener(listener, anchor, expected_gid):
    directory = Path(BROKER_SOCKET_PATH).parent
    directory_edge = directory.lstat()
    edge = os.lstat(BROKER_SOCKET_PATH)
    descriptor = os.fstat(listener.fileno())
    if (
        not stat.S_ISDIR(directory_edge.st_mode) or directory_edge.st_uid != 0 or directory_edge.st_gid != 0
        or stat.S_IMODE(directory_edge.st_mode) != 0o755 or directory.resolve() != directory
        or listener.family != socket.AF_UNIX or listener.type & socket.SOCK_STREAM != socket.SOCK_STREAM
        or listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) != 1
        or listener.getsockname() != BROKER_SOCKET_PATH
        or not stat.S_ISSOCK(edge.st_mode) or not stat.S_ISSOCK(descriptor.st_mode)
        or edge.st_uid != anchor["coordinatorUid"] or edge.st_gid != expected_gid
        or edge.st_nlink != 1 or stat.S_IMODE(edge.st_mode) != 0o660
        or Path(BROKER_SOCKET_PATH).resolve() != Path(BROKER_SOCKET_PATH)
    ):
        raise _unavailable()
    # AF_UNIX sockfs and the directory filesystem legitimately expose
    # different st_dev/st_ino values. Pin the inherited listener by its
    # canonical name, accepting state, and a stable path edge instead.
    after = os.lstat(BROKER_SOCKET_PATH)
    if (
        (edge.st_dev, edge.st_ino, edge.st_mode, edge.st_uid, edge.st_gid, edge.st_nlink,
         edge.st_size, edge.st_mtime_ns, edge.st_ctime_ns)
        !=
        (after.st_dev, after.st_ino, after.st_mode, after.st_uid, after.st_gid, after.st_nlink,
         after.st_size, after.st_mtime_ns, after.st_ctime_ns)
    ):
        raise _unavailable()


def serve_listener(listener, broker, allowed_uid, stopped, peer_uid=None):
    listener.settimeout(0.2)
    while not stopped.is_set():
        try:
            connection, _address = listener.accept()
        except socket.timeout:
            continue
        try:
            handle_connection(connection, broker, allowed_uid, peer_uid=peer_uid)
        except BaseException:
            pass
        finally:
            connection.close()


def run_service():
    if (
        sys.platform != "linux" or os.environ.get("NODE_ENV") != "production"
        or os.environ.get("POSTA_INTAKE_AUTHORITY_BROKER_ROLE") != "broker"
        or os.environ.get("LISTEN_FDS") != "1"
        or os.environ.get("LISTEN_FDNAMES") != "posta-intake-authority-broker"
        or os.environ.get("LISTEN_PID") != str(os.getpid())
        or os.environ.get("AWS_LAMBDA_FUNCTION_NAME") or len(sys.argv) != 1
    ):
        raise _unavailable()
    source_pin_bytes = _read_fixed(SOURCE_PIN_PATH, MAX_FRAME)
    _validate_source_pin(
        source_pin_bytes,
        {
            "brokerSource": BROKER_SOURCE,
            "brokerEntrypoint": BROKER_ENTRYPOINT,
            "authoritySource": AUTHORITY_SOURCE,
            "authorityEntrypoint": AUTHORITY_ENTRYPOINT,
            "brokerService": BROKER_SERVICE_UNIT,
            "writerService": WRITER_SERVICE_UNIT,
            "brokerSocket": BROKER_SOCKET_UNIT,
            "writerSocket": WRITER_SOCKET_UNIT,
        },
    )
    anchor_bytes = _read_fixed(CONFIG_PATH, MAX_FRAME)
    anchor = _broker_anchor(_strict_json(anchor_bytes))
    if _canonical(anchor) != anchor_bytes or os.getuid() != anchor["brokerUid"] or os.geteuid() != anchor["brokerUid"]:
        raise _unavailable()
    broker_key = _read_secret(BROKER_KEY_PATH)
    ledger_key = _read_secret(LEDGER_KEY_PATH)
    writer_anchor_bytes = _read_fixed(WRITER_CONFIG_PATH, MAX_FRAME)
    writer_key = _read_secret(WRITER_KEY_PATH)
    if (
        len(broker_key) != 32 or len(ledger_key) != 32 or len(writer_key) != 32
        or len({broker_key, ledger_key, writer_key}) != 3
    ):
        raise _unavailable()
    authority_module = _load_authority_module()
    writer_anchor = authority_module._anchor(_strict_json(writer_anchor_bytes))
    if authority_module._canonical(writer_anchor) != writer_anchor_bytes:
        raise _unavailable()
    ledger = DurableBrokerLedger(LEDGER_PATH, anchor, ledger_key, production=True)
    broker = AuthorityBroker(anchor, broker_key, writer_anchor, writer_key, authority_module, ledger)
    listener = socket.socket(fileno=3)
    _validate_listener(listener, anchor, os.getegid())
    stopped = threading.Event()

    def stop(_signum, _frame):
        stopped.set()

    previous_term = signal.signal(signal.SIGTERM, stop)
    previous_int = signal.signal(signal.SIGINT, stop)
    try:
        serve_listener(listener, broker, anchor["coordinatorUid"], stopped)
    finally:
        signal.signal(signal.SIGTERM, previous_term)
        signal.signal(signal.SIGINT, previous_int)
        broker.close()
        listener.close()


if __name__ == "__main__":
    try:
        run_service()
    except BaseException:
        raise SystemExit(1)
