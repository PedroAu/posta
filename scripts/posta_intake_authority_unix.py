#!/usr/bin/python3
"""CLOSED local authority writer for a future intake coordinator composition.

The writer owns only its dedicated SQLite file and an inherited AF_UNIX socket.
It has no main/spool DB, AWS, SQS, SES, network or intake submission surface.
This module does not connect the capability to the coordinator; that boundary
remains explicitly closed until a separately reviewed composition exists.
"""

import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import stat
import struct
import sys
import threading
import time
import uuid


PROTOCOL = "POSTA_INTAKE_AUTHORITY_UNIX_CLOSED_V1"
SOCKET_PATH = "/run/posta-intake-authority/fence.sock"
DATABASE_PATH = "/var/lib/posta-intake-authority/authority.sqlite"
CONFIG_PATH = "/run/credentials/posta-intake-authority.service/posta-intake-authority-config"
KEY_PATH = "/run/credentials/posta-intake-authority.service/posta-intake-authority-key"
CLIENT_CONFIG_PATH = "/run/credentials/posta-intake-coordinator.service/posta-intake-authority-config"
CLIENT_KEY_PATH = "/run/credentials/posta-intake-coordinator.service/posta-intake-authority-key"
BROKER_WRITER_CONFIG_PATH = "/run/credentials/posta-intake-authority-broker-writer.service/posta-intake-authority-config"
BROKER_WRITER_KEY_PATH = "/run/credentials/posta-intake-authority-broker-writer.service/posta-intake-authority-key"
ID = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
DIGEST = re.compile(r"^[a-f0-9]{64}$")
DECIMAL = re.compile(r"^(0|[1-9][0-9]{0,19})$")
MUTATING_OPERATIONS = frozenset(("reserve", "confirm", "cancel"))
OBSERVE_OPERATIONS = frozenset(f"observe-{operation}" for operation in MUTATING_OPERATIONS)
OPERATIONS = MUTATING_OPERATIONS | OBSERVE_OPERATIONS
_issued = {}
_issued_lock = threading.Lock()
APPLICATION_ID = 0x50535441
SCHEMA_VERSION = 1
PEER_TAG = b"posta-authority-peer/v1\0"
CREDENTIAL_TAG = PEER_TAG
CREDENTIAL_STRUCT = struct.Struct("3i")
META_DDL = "CREATE TABLE meta (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID"
OPERATIONS_DDL = "CREATE TABLE operations (operation_id TEXT PRIMARY KEY, request_digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('RESERVED','CONFIRMED','CANCELLED','REJECTED')), expected_position TEXT NOT NULL, expected_commitment TEXT NOT NULL, next_position TEXT, next_commitment TEXT, reason TEXT, decision_head_position TEXT NOT NULL, decision_head_commitment TEXT NOT NULL) STRICT, WITHOUT ROWID"
RESERVED_HEAD_INDEX_DDL = "CREATE UNIQUE INDEX operations_reserved_head_idx ON operations(expected_position,expected_commitment) WHERE state='RESERVED'"
STATE_INDEX_DDL = "CREATE INDEX operations_state_idx ON operations(state)"
SCHEMA_CHECKSUM = hashlib.sha256((json.dumps([META_DDL, OPERATIONS_DDL, RESERVED_HEAD_INDEX_DDL, STATE_INDEX_DDL], separators=(",", ":")) + "\n").encode("ascii")).hexdigest()


def _unavailable():
    return RuntimeError("intake authority unix unavailable")


def _canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def _exact(value, fields):
    if not isinstance(value, dict) or set(value) != set(fields):
        raise _unavailable()
    return value


def _anchor(value):
    fields = (
        "protocol", "installationId", "storeId", "generationId", "epochId",
        "headPosition", "headCommitment", "clientUid", "serverUid",
        "databasePath", "socketPath",
    )
    value = _exact(value, fields)
    if (
        value["protocol"] != PROTOCOL
        or not all(isinstance(value[name], str) and ID.fullmatch(value[name]) for name in ("installationId", "storeId", "generationId", "epochId"))
        or not isinstance(value["headPosition"], str)
        or not DECIMAL.fullmatch(value["headPosition"])
        or not isinstance(value["headCommitment"], str)
        or not DIGEST.fullmatch(value["headCommitment"])
        or not all(isinstance(value[name], int) and value[name] > 0 for name in ("clientUid", "serverUid"))
        or value["databasePath"] != DATABASE_PATH
        or value["socketPath"] != SOCKET_PATH
    ):
        raise _unavailable()
    return dict(value)


def _request(value):
    fields = (
        "protocol", "requestId", "operation", "operationId", "operationType",
        "installationId", "storeId", "generationId", "epochId",
        "expectedPosition", "expectedCommitment", "nextPosition", "nextCommitment",
    )
    value = _exact(value, fields)
    if (
        value["protocol"] != PROTOCOL
        or value["operation"] not in OPERATIONS
        or not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", value["requestId"] or "")
        or not isinstance(value["operationId"], str)
        or not ID.fullmatch(value["operationId"])
        or value["operationType"] != "intake"
        or not all(isinstance(value[name], str) and ID.fullmatch(value[name]) for name in ("installationId", "storeId", "generationId", "epochId"))
        or not isinstance(value["expectedPosition"], str)
        or not DECIMAL.fullmatch(value["expectedPosition"])
        or not isinstance(value["expectedCommitment"], str)
        or not DIGEST.fullmatch(value["expectedCommitment"])
    ):
        raise _unavailable()
    if value["operation"] in {"confirm", "observe-confirm"}:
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


def _response(request, value):
    fields = (
        "protocol", "requestId", "operationId", "remoteState", "reason",
        "headPosition", "headCommitment", "clean", "admission", "ack",
        "send", "productionReady",
    )
    value = _exact(value, fields)
    state = value.get("remoteState")
    if (
        value.get("protocol") != PROTOCOL
        or value.get("requestId") != request["requestId"]
        or value.get("operationId") != request["operationId"]
        or state not in {"ABSENT", "RESERVED", "CONFIRMED", "CANCELLED", "REJECTED"}
        or not isinstance(value.get("headPosition"), str)
        or not DECIMAL.fullmatch(value["headPosition"])
        or not isinstance(value.get("headCommitment"), str)
        or not DIGEST.fullmatch(value["headCommitment"])
        or any(value.get(name) is not False for name in ("clean", "admission", "ack", "send", "productionReady"))
        or (state == "REJECTED") != (value.get("reason") in {"HEAD_MISMATCH", "HEAD_RESERVED"})
        or (state == "ABSENT") != (value.get("reason") == "OPERATION_ABSENT")
        or (state not in {"ABSENT", "REJECTED"} and value.get("reason") is not None)
    ):
        raise _unavailable()
    head = (value["headPosition"], value["headCommitment"])
    expected = (request["expectedPosition"], request["expectedCommitment"])
    if (
        (request["operation"] == "confirm" and state != "CONFIRMED")
        or (request["operation"] == "cancel" and state != "CANCELLED")
        or (request["operation"] not in OBSERVE_OPERATIONS and state == "ABSENT")
        or (state == "ABSENT" and head != expected)
        or (state == "RESERVED" and head != expected)
        or (state == "REJECTED" and value["reason"] == "HEAD_MISMATCH" and head == expected)
        or (state == "REJECTED" and value["reason"] == "HEAD_RESERVED" and head != expected)
        or (state == "CONFIRMED" and request["operation"] == "confirm" and head != (request["nextPosition"], request["nextCommitment"]))
        or (state == "CONFIRMED" and request["operation"] == "observe-confirm" and head != (request["nextPosition"], request["nextCommitment"]))
        or (state == "CONFIRMED" and request["operation"] in {"reserve", "observe-reserve"} and int(value["headPosition"]) != int(request["expectedPosition"]) + 1)
        or (state == "CANCELLED" and request["operation"] == "reserve" and int(value["headPosition"]) < int(request["expectedPosition"]))
    ):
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
    body = _canonical(value)
    return {"body": value, "mac": hmac.new(key, body, hashlib.sha256).hexdigest()}


def _verified(envelope, key):
    envelope = _exact(envelope, ("body", "mac"))
    if not isinstance(envelope["mac"], str) or not DIGEST.fullmatch(envelope["mac"]):
        raise _unavailable()
    body = envelope["body"]
    expected = hmac.new(key, _canonical(body), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, envelope["mac"]):
        raise _unavailable()
    return body


def _enable_passcred(connection):
    """Require kernel credentials on every received stream frame."""
    if not hasattr(socket, "SO_PASSCRED") or not hasattr(socket, "SCM_CREDENTIALS"):
        raise _unavailable()
    connection.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)


def _credential_from_ancillary(ancillary):
    values = []
    received_descriptors = []
    for level, kind, value in ancillary:
        if level == socket.SOL_SOCKET and kind == getattr(socket, "SCM_RIGHTS", -1):
            if len(value) % 4 == 0:
                received_descriptors.extend(
                    descriptor for (descriptor,) in struct.iter_unpack("i", value)
                )
            continue
        if level == socket.SOL_SOCKET and kind == socket.SCM_CREDENTIALS:
            if len(value) != CREDENTIAL_STRUCT.size:
                values.append(None)
            else:
                values.append(CREDENTIAL_STRUCT.unpack(value))
    for descriptor in received_descriptors:
        if descriptor >= 0:
            try:
                os.close(descriptor)
            except OSError:
                pass
    if len(ancillary) != 1 or len(values) != 1:
        raise _unavailable()
    if values[0] is None:
        raise _unavailable()
    pid, uid, gid = values[0]
    if pid <= 0 or uid < 0 or gid < 0:
        raise _unavailable()
    return values[0]


def _peer_credentials(connection):
    if not hasattr(socket, "SO_PEERCRED"):
        raise _unavailable()
    raw = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIAL_STRUCT.size)
    if len(raw) != CREDENTIAL_STRUCT.size:
        raise _unavailable()
    credentials = CREDENTIAL_STRUCT.unpack(raw)
    if credentials[0] <= 0 or credentials[1] < 0 or credentials[2] < 0:
        raise _unavailable()
    return credentials


def _read_credentialled_frame(
    connection,
    deadline,
    expected_uid=None,
    expected_credentials=None,
    exact_length=None,
):
    data = bytearray()
    seen = None
    while (
        (len(data) < exact_length if exact_length is not None else not data.endswith(b"\n"))
        and len(data) <= 65_536
    ):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise _unavailable()
        connection.settimeout(remaining)
        remaining_bytes = (
            exact_length - len(data) if exact_length is not None else 65_537 - len(data)
        )
        chunk, ancillary, flags, _ = connection.recvmsg(
            remaining_bytes,
            socket.CMSG_SPACE(CREDENTIAL_STRUCT.size),
            getattr(socket, "MSG_CMSG_CLOEXEC", 0),
        )
        credentials = _credential_from_ancillary(ancillary)
        if flags & (getattr(socket, "MSG_CTRUNC", 0) | getattr(socket, "MSG_TRUNC", 0)):
            raise _unavailable()
        if seen is None:
            seen = credentials
        elif credentials != seen:
            raise _unavailable()
        if expected_uid is not None and credentials[1] != expected_uid:
            raise _unavailable()
        if expected_credentials is not None and credentials != expected_credentials:
            raise _unavailable()
        if not chunk:
            break
        data.extend(chunk)
    if (
        (len(data) != exact_length if exact_length is not None else not data.endswith(b"\n"))
        or len(data) > 65_536
    ):
        raise _unavailable()
    return bytes(data), seen


def _send_credential_greeting(connection, deadline=None):
    if deadline is not None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise _unavailable()
        connection.settimeout(remaining)
    connection.sendall(CREDENTIAL_TAG)


def _receive_credential_greeting(connection, deadline, expected_uid):
    frame, credentials = _read_credentialled_frame(
        connection,
        deadline,
        expected_uid=expected_uid,
        exact_length=len(CREDENTIAL_TAG),
    )
    if frame != CREDENTIAL_TAG:
        raise _unavailable()
    return credentials


class AuthorityEngine:
    def __init__(self, database_path, anchor, key, production=False):
        self.anchor = _anchor(anchor)
        if not isinstance(key, bytes) or len(key) != 32:
            raise _unavailable()
        self.schema_authentication = hmac.new(
            key,
            b"posta/intake-authority/schema/v1\0"
            + _canonical(self.anchor)
            + SCHEMA_CHECKSUM.encode("ascii"),
            hashlib.sha256,
        ).hexdigest()
        database_path = Path(database_path)
        if production:
            parent = database_path.parent.lstat()
            if (
                not stat.S_ISDIR(parent.st_mode)
                or parent.st_uid != self.anchor["serverUid"]
                or parent.st_gid != os.getegid()
                or parent.st_mode & 0o077
                or database_path.parent.resolve() != database_path.parent
            ):
                raise _unavailable()
            if database_path.exists() or database_path.is_symlink():
                current = database_path.lstat()
                if (
                    not stat.S_ISREG(current.st_mode)
                    or current.st_uid != self.anchor["serverUid"]
                    or current.st_gid != os.getegid()
                    or current.st_nlink != 1
                    or current.st_mode & 0o177
                    or database_path.resolve() != database_path
                ):
                    raise _unavailable()
        self.connection = sqlite3.connect(database_path, isolation_level=None, timeout=0.1, check_same_thread=False)
        if production:
            current = database_path.lstat()
            if (
                not stat.S_ISREG(current.st_mode)
                or current.st_uid != self.anchor["serverUid"]
                or current.st_gid != os.getegid()
                or current.st_nlink != 1
                or current.st_mode & 0o177
                or database_path.resolve() != database_path
            ):
                self.connection.close()
                raise _unavailable()
        try:
            self.connection.execute("PRAGMA journal_mode=DELETE")
            self.connection.execute("PRAGMA synchronous=FULL")
            self.connection.execute("PRAGMA foreign_keys=ON")
            self.connection.execute("PRAGMA trusted_schema=OFF")
            self._initialize_or_validate()
        except BaseException:
            self.connection.close()
            raise

    def _catalog(self):
        return self.connection.execute(
            "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name"
        ).fetchall()

    def _assert_pragmas(self):
        expected = {
            "journal_mode": "delete",
            "synchronous": 2,
            "foreign_keys": 1,
            "trusted_schema": 0,
            "user_version": SCHEMA_VERSION,
            "application_id": APPLICATION_ID,
        }
        for name, value in expected.items():
            current = self.connection.execute(f"PRAGMA {name}").fetchone()[0]
            if current != value:
                raise _unavailable()

    def _assert_schema(self):
        expected = [
            ("index", "operations_reserved_head_idx", "operations", RESERVED_HEAD_INDEX_DDL),
            ("index", "operations_state_idx", "operations", STATE_INDEX_DDL),
            ("table", "meta", "meta", META_DDL),
            ("table", "operations", "operations", OPERATIONS_DDL),
        ]
        if self._catalog() != expected:
            raise _unavailable()
        rows = dict(self.connection.execute("SELECT name,value FROM meta ORDER BY name").fetchall())
        identity = _canonical(self.anchor).decode("ascii").strip()
        expected_meta = {
            "anchor": identity,
            "headCommitment": rows.get("headCommitment"),
            "headPosition": rows.get("headPosition"),
            "schemaAuthentication": self.schema_authentication,
            "schemaChecksum": SCHEMA_CHECKSUM,
            "schemaVersion": str(SCHEMA_VERSION),
        }
        if (
            rows != expected_meta
            or not DECIMAL.fullmatch(rows.get("headPosition", ""))
            or not DIGEST.fullmatch(rows.get("headCommitment", ""))
        ):
            raise _unavailable()
        self._assert_pragmas()

    def _initialize_or_validate(self):
        identity = _canonical(self.anchor).decode("ascii").strip()
        catalog = self._catalog()
        if not catalog:
            if (
                self.connection.execute("PRAGMA user_version").fetchone()[0] != 0
                or self.connection.execute("PRAGMA application_id").fetchone()[0] != 0
            ):
                raise _unavailable()
            self.connection.execute("BEGIN IMMEDIATE")
            try:
                self.connection.execute(META_DDL)
                self.connection.execute(OPERATIONS_DDL)
                self.connection.execute(RESERVED_HEAD_INDEX_DDL)
                self.connection.execute(STATE_INDEX_DDL)
                self.connection.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
                self.connection.execute(f"PRAGMA application_id={APPLICATION_ID}")
                self.connection.executemany(
                    "INSERT INTO meta(name,value) VALUES(?,?)",
                    (
                        ("anchor", identity),
                        ("headPosition", self.anchor["headPosition"]),
                        ("headCommitment", self.anchor["headCommitment"]),
                        ("schemaVersion", str(SCHEMA_VERSION)),
                        ("schemaChecksum", SCHEMA_CHECKSUM),
                        ("schemaAuthentication", self.schema_authentication),
                    ),
                )
                self.connection.execute("COMMIT")
            except BaseException:
                self.connection.execute("ROLLBACK")
                raise
        self._assert_schema()

    def close(self):
        self.connection.close()

    def _identity(self, request):
        for name in ("installationId", "storeId", "generationId", "epochId"):
            if request[name] != self.anchor[name]:
                raise _unavailable()

    def _observe(self, request):
        """Read one durable operation without creating or changing authority state."""
        observed_operation = request["operation"].removeprefix("observe-")
        self.connection.execute("BEGIN")
        try:
            self._assert_schema()
            row = self.connection.execute(
                "SELECT request_digest,state,expected_position,expected_commitment,"
                "next_position,next_commitment,reason,decision_head_position,decision_head_commitment "
                "FROM operations WHERE operation_id=?",
                (request["operationId"],),
            ).fetchone()
            head = self.connection.execute(
                "SELECT (SELECT value FROM meta WHERE name='headPosition'), "
                "(SELECT value FROM meta WHERE name='headCommitment')"
            ).fetchone()
            if row is None:
                if head != (request["expectedPosition"], request["expectedCommitment"]):
                    raise _unavailable()
                state = "ABSENT"
                reason = "OPERATION_ABSENT"
                decision_head = head
            else:
                if row[2] != request["expectedPosition"] or row[3] != request["expectedCommitment"]:
                    raise _unavailable()
                original = dict(request)
                original["operation"] = observed_operation
                original_digest = hashlib.sha256(
                    _canonical({name: original[name] for name in original if name != "requestId"})
                ).hexdigest()
                if observed_operation == "reserve" and row[0] != original_digest:
                    raise _unavailable()
                if observed_operation == "confirm" and row[1] == "CONFIRMED" and (
                    row[4] != request["nextPosition"]
                    or row[5] != request["nextCommitment"]
                ):
                    raise _unavailable()
                state = row[1]
                reason = row[6]
                decision_head = (row[7], row[8])
            self.connection.execute("COMMIT")
            return {
                "protocol": PROTOCOL,
                "requestId": request["requestId"],
                "operationId": request["operationId"],
                "remoteState": state,
                "reason": reason,
                "headPosition": decision_head[0],
                "headCommitment": decision_head[1],
                "clean": False,
                "admission": False,
                "ack": False,
                "send": False,
                "productionReady": False,
            }
        except BaseException:
            self.connection.execute("ROLLBACK")
            raise

    def apply(self, request):
        request = _request(request)
        self._identity(request)
        if request["operation"] in OBSERVE_OPERATIONS:
            return self._observe(request)
        digest = hashlib.sha256(_canonical({name: request[name] for name in request if name != "requestId"})).hexdigest()
        self.connection.execute("BEGIN IMMEDIATE")
        try:
            row = self.connection.execute("SELECT request_digest,state,expected_position,expected_commitment,next_position,next_commitment,reason,decision_head_position,decision_head_commitment FROM operations WHERE operation_id=?", (request["operationId"],)).fetchone()
            head = self.connection.execute("SELECT (SELECT value FROM meta WHERE name='headPosition'), (SELECT value FROM meta WHERE name='headCommitment')").fetchone()
            if request["operation"] == "reserve":
                if row is not None:
                    if row[0] != digest or row[2] != request["expectedPosition"] or row[3] != request["expectedCommitment"]:
                        raise _unavailable()
                    state = row[1]
                    reason = row[6]
                    decision_head = (row[7], row[8])
                elif head != (request["expectedPosition"], request["expectedCommitment"]):
                    state = "REJECTED"
                    reason = "HEAD_MISMATCH"
                    decision_head = head
                    self.connection.execute("INSERT INTO operations(operation_id,request_digest,state,expected_position,expected_commitment,reason,decision_head_position,decision_head_commitment) VALUES(?,?,?,?,?,?,?,?)", (request["operationId"], digest, state, request["expectedPosition"], request["expectedCommitment"], reason, *decision_head))
                else:
                    reserved = self.connection.execute(
                        "SELECT operation_id FROM operations WHERE state='RESERVED' AND expected_position=? AND expected_commitment=?",
                        head,
                    ).fetchone()
                    if reserved is not None:
                        state = "REJECTED"
                        reason = "HEAD_RESERVED"
                        decision_head = head
                        self.connection.execute("INSERT INTO operations(operation_id,request_digest,state,expected_position,expected_commitment,reason,decision_head_position,decision_head_commitment) VALUES(?,?,?,?,?,?,?,?)", (request["operationId"], digest, state, request["expectedPosition"], request["expectedCommitment"], reason, *decision_head))
                    else:
                        self.connection.execute("INSERT INTO operations(operation_id,request_digest,state,expected_position,expected_commitment,decision_head_position,decision_head_commitment) VALUES(?,?,?,?,?,?,?)", (request["operationId"], digest, "RESERVED", request["expectedPosition"], request["expectedCommitment"], *head))
                        state = "RESERVED"
                        reason = None
                        decision_head = head
            else:
                if row is None or row[2] != request["expectedPosition"] or row[3] != request["expectedCommitment"]:
                    raise _unavailable()
                if request["operation"] == "confirm":
                    if row[1] == "CONFIRMED":
                        if row[4] != request["nextPosition"] or row[5] != request["nextCommitment"]:
                            raise _unavailable()
                        decision_head = (row[7], row[8])
                    elif row[1] != "RESERVED" or head != (request["expectedPosition"], request["expectedCommitment"]):
                        raise _unavailable()
                    else:
                        self.connection.execute("UPDATE meta SET value=? WHERE name='headPosition'", (request["nextPosition"],))
                        self.connection.execute("UPDATE meta SET value=? WHERE name='headCommitment'", (request["nextCommitment"],))
                        self.connection.execute("UPDATE operations SET state='CONFIRMED',next_position=?,next_commitment=?,decision_head_position=?,decision_head_commitment=? WHERE operation_id=?", (request["nextPosition"], request["nextCommitment"], request["nextPosition"], request["nextCommitment"], request["operationId"]))
                        decision_head = (request["nextPosition"], request["nextCommitment"])
                    state = "CONFIRMED"
                    reason = None
                else:
                    if row[1] == "RESERVED":
                        self.connection.execute("UPDATE operations SET state='CANCELLED',decision_head_position=?,decision_head_commitment=? WHERE operation_id=?", (*head, request["operationId"]))
                        state = "CANCELLED"
                        decision_head = head
                    elif row[1] == "CANCELLED":
                        state = "CANCELLED"
                        decision_head = (row[7], row[8])
                    else:
                        raise _unavailable()
                    reason = None
            self.connection.execute("COMMIT")
            return {"protocol": PROTOCOL, "requestId": request["requestId"], "operationId": request["operationId"], "remoteState": state, "reason": reason, "headPosition": decision_head[0], "headCommitment": decision_head[1], "clean": False, "admission": False, "ack": False, "send": False, "productionReady": False}
        except BaseException:
            self.connection.execute("ROLLBACK")
            raise


def _peer_uid(connection):
    if not hasattr(socket, "SO_PEERCRED"):
        raise _unavailable()
    _pid, uid, _gid = struct.unpack("3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
    return uid


def handle_connection(connection, engine, key, allowed_uid, delay=0, peer_uid=None):
    if peer_uid is not None and (
        os.environ.get("NODE_ENV") != "test"
        or os.environ.get("POSTA_TEST_SLICE") != "1"
    ):
        raise _unavailable()
    deadline = time.monotonic() + 1
    expected_credentials = None
    if peer_uid is None:
        expected_credentials = _peer_credentials(connection)
        if expected_credentials[1] != allowed_uid:
            raise _unavailable()
        _enable_passcred(connection)
        _send_credential_greeting(connection, deadline)
    elif peer_uid != allowed_uid:
        raise _unavailable()
    if expected_credentials is None:
        data = b""
        while not data.endswith(b"\n") and len(data) <= 65_536:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise _unavailable()
            connection.settimeout(remaining)
            chunk = connection.recv(65_537 - len(data))
            if not chunk:
                break
            data += chunk
        if not data.endswith(b"\n") or len(data) > 65_536:
            raise _unavailable()
    else:
        data, _credentials = _read_credentialled_frame(
            connection, deadline, expected_credentials=expected_credentials
        )
    envelope = _strict_json(data)
    request = _verified(envelope, key)
    response = engine.apply(request)
    if delay:
        threading.Event().wait(delay)
    connection.sendall(_canonical(_signed(response, key)))


class _Capability:
    __slots__ = ("token",)
    def __init__(self, token):
        self.token = token


def issue_client_fixture(anchor, key, socket_path, timeout_seconds=0.2, server_uid_override=None):
    if os.environ.get("NODE_ENV") != "test" or os.environ.get("POSTA_TEST_SLICE") != "1" or len(key) != 32:
        raise _unavailable()
    token = uuid.uuid4().hex
    with _issued_lock:
        override = server_uid_override
        if override is None and not hasattr(socket, "SO_PEERCRED"):
            override = anchor["serverUid"]
        _issued[token] = (_anchor(anchor), bytes(key), str(socket_path), float(timeout_seconds), override)
    return _Capability(token)


def consume_client_capability(capability):
    if not isinstance(capability, _Capability):
        raise _unavailable()
    with _issued_lock:
        config = _issued.pop(capability.token, None)
    capability.token = ""
    if config is None:
        raise _unavailable()
    return UnixAuthorityClient(*config)


def load_client_capability():
    if (
        sys.platform != "linux"
        or os.environ.get("NODE_ENV") != "production"
        or os.environ.get("POSTA_INTAKE_ROLE") != "coordinator"
        or os.environ.get("AWS_LAMBDA_FUNCTION_NAME")
        or len(sys.argv) != 1
    ):
        raise _unavailable()
    config_bytes = _read_fixed(CLIENT_CONFIG_PATH, 65_536)
    config = _anchor(json.loads(config_bytes.decode("ascii")))
    key = _read_fixed(CLIENT_KEY_PATH, 32)
    if (
        _canonical(config) != config_bytes
        or len(key) != 32
        or os.getuid() != config["clientUid"]
        or os.geteuid() != config["clientUid"]
    ):
        raise _unavailable()
    edge = os.lstat(SOCKET_PATH)
    if (
        not stat.S_ISSOCK(edge.st_mode)
        or edge.st_uid != config["clientUid"]
        or edge.st_nlink != 1
        or edge.st_mode & 0o007
        or Path(SOCKET_PATH).resolve() != Path(SOCKET_PATH)
    ):
        raise _unavailable()
    token = uuid.uuid4().hex
    with _issued_lock:
        _issued[token] = (config, key, SOCKET_PATH, 0.5, None)
    return _Capability(token)


class UnixAuthorityClient:
    def __init__(self, anchor, key, socket_path, timeout_seconds, server_uid_override=None):
        self.anchor = anchor
        self.key = key
        self.socket_path = socket_path
        self.timeout = timeout_seconds
        self.uncertain = False
        self.pending_request = None
        self.server_uid_override = server_uid_override

    def _call(self, operation, operation_id, expected_position, expected_commitment, next_position=None, next_commitment=None, recovery=False):
        if self.uncertain and not (operation in OBSERVE_OPERATIONS and recovery):
            raise _unavailable()
        request = {"protocol": PROTOCOL, "requestId": str(uuid.uuid4()), "operation": operation, "operationId": operation_id, "operationType": "intake", "installationId": self.anchor["installationId"], "storeId": self.anchor["storeId"], "generationId": self.anchor["generationId"], "epochId": self.anchor["epochId"], "expectedPosition": expected_position, "expectedCommitment": expected_commitment, "nextPosition": next_position, "nextCommitment": next_commitment}
        connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        deadline = time.monotonic() + self.timeout

        def remaining():
            value = deadline - time.monotonic()
            if value <= 0:
                raise socket.timeout()
            connection.settimeout(value)

        try:
            remaining()
            if self.server_uid_override is None:
                _enable_passcred(connection)
            connection.connect(self.socket_path)
            peer = self.server_uid_override
            if peer is not None and (
                os.environ.get("NODE_ENV") != "test"
                or os.environ.get("POSTA_TEST_SLICE") != "1"
            ):
                raise _unavailable()
            if peer is not None and peer != self.anchor["serverUid"]:
                raise _unavailable()
            server_credentials = None
            if peer is None:
                server_credentials = _receive_credential_greeting(
                    connection, deadline, self.anchor["serverUid"]
                )
            remaining()
            connection.sendall(_canonical(_signed(request, self.key)))
            if server_credentials is None:
                data = b""
                while not data.endswith(b"\n") and len(data) <= 65_536:
                    remaining()
                    chunk = connection.recv(65_537 - len(data))
                    if not chunk:
                        break
                    data += chunk
                if not data.endswith(b"\n") or len(data) > 65_536:
                    raise _unavailable()
            else:
                data, _credentials = _read_credentialled_frame(
                    connection, deadline, expected_credentials=server_credentials
                )
            response = _verified(_strict_json(data), self.key)
            return _response(request, response)
        except (TimeoutError, socket.timeout):
            if operation in MUTATING_OPERATIONS:
                self.pending_request = dict(request)
                self.uncertain = True
            return {"protocol": PROTOCOL, "transport": "UNKNOWN", "remoteState": "UNCERTAIN", "clean": False, "admission": False, "ack": False, "send": False, "productionReady": False}
        except BaseException:
            if operation in MUTATING_OPERATIONS:
                self.pending_request = dict(request)
                self.uncertain = True
            raise
        finally:
            connection.close()

    def reserve(self, operation_id, position, commitment):
        return self._call("reserve", operation_id, position, commitment)

    def confirm(self, operation_id, position, commitment, next_position, next_commitment):
        return self._call("confirm", operation_id, position, commitment, next_position, next_commitment)

    def cancel(self, operation_id, position, commitment):
        return self._call("cancel", operation_id, position, commitment)

    def observe(self, operation, operation_id, position, commitment, next_position=None, next_commitment=None):
        if operation not in MUTATING_OPERATIONS:
            raise _unavailable()
        return self._call(
            f"observe-{operation}",
            operation_id,
            position,
            commitment,
            next_position,
            next_commitment,
        )

    def reconcile(self):
        """Observe the last uncertain mutation without repeating or advancing it."""
        if not self.uncertain or self.pending_request is None:
            raise _unavailable()
        pending = dict(self.pending_request)
        response = self._call(
            f"observe-{pending['operation']}",
            pending["operationId"],
            pending["expectedPosition"],
            pending["expectedCommitment"],
            pending["nextPosition"],
            pending["nextCommitment"],
            recovery=True,
        )
        if response.get("remoteState") == "UNCERTAIN":
            return response
        terminal_states = {
            "reserve": {"RESERVED", "CONFIRMED", "CANCELLED", "REJECTED"},
            "confirm": {"CONFIRMED", "CANCELLED", "REJECTED"},
            "cancel": {"CANCELLED", "CONFIRMED", "REJECTED"},
        }
        if response["remoteState"] in terminal_states[pending["operation"]]:
            self.uncertain = False
            self.pending_request = None
        return response


def _read_fixed(path, limit):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size < 1 or before.st_size > limit or before.st_uid not in (0, os.geteuid()) or before.st_mode & 0o022:
            raise _unavailable()
        chunks = []
        total = 0
        while total < before.st_size:
            chunk = os.read(descriptor, before.st_size - total)
            if not chunk:
                raise _unavailable()
            chunks.append(chunk)
            total += len(chunk)
        value = b"".join(chunks)
        after = os.fstat(descriptor)
        current = os.lstat(path)
        if len(value) != before.st_size or (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns) or (before.st_dev, before.st_ino) != (current.st_dev, current.st_ino):
            raise _unavailable()
        return value
    finally:
        os.close(descriptor)


def _validate_listener(listener, config, directory_uid=0, directory_gid=0):
    _validate_socket_directory(Path(SOCKET_PATH).parent, directory_uid, directory_gid)
    edge = os.lstat(SOCKET_PATH)
    descriptor = os.fstat(listener.fileno())
    if (
        listener.family != socket.AF_UNIX
        or listener.type & socket.SOCK_STREAM != socket.SOCK_STREAM
        or listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) != 1
        or listener.getsockname() != SOCKET_PATH
        or not stat.S_ISSOCK(edge.st_mode)
        or not stat.S_ISSOCK(descriptor.st_mode)
        or edge.st_uid != config["clientUid"]
        or edge.st_gid != os.getegid()
        or edge.st_nlink != 1
        or stat.S_IMODE(edge.st_mode) != 0o660
        or Path(SOCKET_PATH).resolve() != Path(SOCKET_PATH)
    ):
        raise _unavailable()
    # AF_UNIX sockfs and the directory filesystem legitimately expose
    # different st_dev/st_ino values. Pin the inherited listener by its
    # canonical name, accepting state, and a stable, root-owned path edge.
    after = os.lstat(SOCKET_PATH)
    if (
        (edge.st_dev, edge.st_ino, edge.st_mode, edge.st_uid, edge.st_gid, edge.st_nlink,
         edge.st_size, edge.st_mtime_ns, edge.st_ctime_ns)
        !=
        (after.st_dev, after.st_ino, after.st_mode, after.st_uid, after.st_gid, after.st_nlink,
         after.st_size, after.st_mtime_ns, after.st_ctime_ns)
    ):
        raise _unavailable()


def _validate_socket_directory(path, expected_uid=0, expected_gid=0):
    edge = Path(path).lstat()
    if (
        not stat.S_ISDIR(edge.st_mode)
        or edge.st_uid != expected_uid
        or edge.st_gid != expected_gid
        or stat.S_IMODE(edge.st_mode) != 0o755
        or Path(path).resolve() != Path(path)
    ):
        raise _unavailable()


def _run_service(config_path, key_path):
    if (
        sys.platform != "linux"
        or os.environ.get("NODE_ENV") != "production"
        or os.environ.get("POSTA_INTAKE_AUTHORITY_ROLE") != "writer"
        or os.environ.get("LISTEN_FDS") != "1"
        or os.environ.get("LISTEN_FDNAMES") != "posta-intake-authority"
        or os.environ.get("LISTEN_PID") != str(os.getpid())
        or os.environ.get("AWS_LAMBDA_FUNCTION_NAME")
        or len(sys.argv) != 1
    ):
        raise _unavailable()
    if (config_path, key_path) not in {
        (CONFIG_PATH, KEY_PATH),
        (BROKER_WRITER_CONFIG_PATH, BROKER_WRITER_KEY_PATH),
    }:
        raise _unavailable()
    config_bytes = _read_fixed(config_path, 65_536)
    config = _anchor(json.loads(config_bytes.decode("ascii")))
    if _canonical(config) != config_bytes or os.getuid() != config["serverUid"] or os.geteuid() != config["serverUid"]:
        raise _unavailable()
    key = _read_fixed(key_path, 32)
    if len(key) != 32:
        raise _unavailable()
    listener = socket.socket(fileno=3)
    _validate_listener(listener, config)
    engine = AuthorityEngine(DATABASE_PATH, config, key, production=True)
    try:
        while True:
            connection, _address = listener.accept()
            try:
                handle_connection(connection, engine, key, config["clientUid"])
            except BaseException:
                pass
            finally:
                connection.close()
    finally:
        engine.close()
        key = b"\0" * len(key)


def run_service():
    _run_service(CONFIG_PATH, KEY_PATH)


def run_broker_writer_service():
    _run_service(BROKER_WRITER_CONFIG_PATH, BROKER_WRITER_KEY_PATH)

