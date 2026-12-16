#!/usr/bin/python3
"""Write-ahead dispatcher for the external V2 authority.

This process is not an authority. It owns one authenticated local journal,
holds an interprocess lock while its one-shot Node transport runs, and never
redispatches a mutation after an uncertain result or cold restart.
"""

import fcntl
import ctypes
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import selectors
import signal
import stat
import subprocess
import sys
import time


LEDGER_PROTOCOL = "POSTA_AUTHORITY_V2_DISPATCH_LEDGER_V1"
ANCHOR_PROTOCOL = "POSTA_AUTHORITY_V2_DISPATCH_ANCHOR_V2"
RPC_PROTOCOL = "POSTA_AUTHORITY_RPC_V2"
FRAME_PROTOCOL = "POSTA_AUTHORITY_V2_DISPATCH_FRAME_V1"
LEDGER_PATH = Path("/var/lib/posta-authority-v2-dispatch/dispatch-ledger.json")
CREDENTIAL_DIRECTORY = Path("/run/credentials/posta-authority-v2-dispatch.service")
ANCHOR_PATH = CREDENTIAL_DIRECTORY / "posta-authority-v2-dispatch-anchor"
LEDGER_KEY_PATH = CREDENTIAL_DIRECTORY / "posta-authority-v2-dispatch-ledger-key"
RUNTIME_TRUST_PATH = Path("/etc/posta/intake/posta-node22-runtime-trust.json")
NODE_PATH = "/opt/posta/releases/authority-v2-dispatch-v1/bin/node"
TRANSPORT_PATH = "/opt/posta/releases/authority-v2-dispatch-v1/app/transport.mjs"
TRANSPORT_CONFIG_PATH = CREDENTIAL_DIRECTORY / "posta-authority-v2-transport-config"
TRANSPORT_KEY_PATH = CREDENTIAL_DIRECTORY / "posta-authority-v2-client-key"
TRANSPORT_CERT_PATH = CREDENTIAL_DIRECTORY / "posta-authority-v2-client-certificate"
TRANSPORT_CA_PATH = CREDENTIAL_DIRECTORY / "posta-authority-v2-server-ca"
MAX_FRAME = 16_384
MAX_ENTRIES = 4096
MAX_CHILD_SECONDS = 30.0
METHODS = frozenset((
    "reserve", "confirm", "observe", "observeHead", "observeFinalization", "observeFinalizationPrepared", "discoverPrepared",
    "claimCancellation", "finalizeCancellation", "installRecoveryBarrier",
))
MUTATIONS = frozenset((
    "reserve", "confirm", "claimCancellation", "finalizeCancellation",
    "installRecoveryBarrier",
))
READS = METHODS - MUTATIONS
IDENTITY_FIELDS = (
    "installationId", "storeId", "generationId", "epochId", "rootVersion",
    "generationRecordSha256",
)
BASE_FIELDS = (
    "operationId", "operationType", "expectedVersion", "previousCommitment",
    "previousPosition",
)
CONFIRM_FIELDS = (*BASE_FIELDS, "position", "nextCommitment")
ANCHOR_FIELDS = (
    "protocol", *IDENTITY_FIELDS, "tableId", "handoverDigest",
    "mainWitnessDigest", "dlqWitnessDigest", "certificateSha256",
    "transportSha256", "nodeRuntimeSha256",
)
ENTRY_FIELDS = (
    "sequence", "method", "requestId", "requestDigest", "bodySha256",
    "identity", "payload", "recoveryOf", "adoptionOf", "phase", "response",
)
RESULT_FIELDS = ("transport", "remoteState", "clean", "admission", "ack")
UUID = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
)
IDENTIFIER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
CORE_ID = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
DIGEST = re.compile(r"^[0-9a-f]{64}$")
DECIMAL = re.compile(r"^(0|[1-9][0-9]{0,19})$")
TABLE_ID = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
)
OPERATION_TYPES = frozenset((
    "schema", "open", "nonce", "binding", "intent", "conflict",
    "quarantine", "replay-main", "replay-spool", "checkpoint",
    "provider-completion", "consent-grant", "auth-session", "schedule-operation", "schedule-stage", "schedule-publish", "queue-operation", "queue-resume", "owner-test-prepare", "owner-test-finish",
))
REMOTE_STATES = frozenset((
    "UNCERTAIN", "PREPARED", "CANCELLING", "REJECTED", "CONFIRMED",
    "CANCELLED",
))
OPERATION_TERMINAL = frozenset(("REJECTED", "CONFIRMED", "CANCELLED"))
OBSERVED_FOR = {
    "reserve": frozenset(("PREPARED", "CANCELLING", *OPERATION_TERMINAL)),
    "confirm": frozenset(("CONFIRMED", "CANCELLED", "REJECTED")),
    "claimCancellation": frozenset(("CANCELLING", "CANCELLED", "REJECTED")),
    "finalizeCancellation": frozenset(("CANCELLED", "REJECTED")),
    "installRecoveryBarrier": frozenset(("CANCELLING", "CANCELLED", "REJECTED")),
}


def _unavailable():
    return RuntimeError("authority v2 dispatch unavailable")


def _pairs(items):
    value = {}
    for name, item in items:
        if name in value:
            raise _unavailable()
        value[name] = item
    return value


def _strict_json(data, maximum=MAX_FRAME):
    if not isinstance(data, bytes) or not 0 < len(data) <= maximum:
        raise _unavailable()
    try:
        value = json.loads(data.decode("utf-8"), object_pairs_hook=_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError, RuntimeError) as error:
        raise _unavailable() from error
    if not isinstance(value, dict):
        raise _unavailable()
    return value


def _exact(value, fields):
    if not isinstance(value, dict) or set(value) != set(fields):
        raise _unavailable()
    return value


def _canonical(value):
    try:
        return (json.dumps(
            value, ensure_ascii=True, allow_nan=False, separators=(",", ":"),
            sort_keys=True,
        ) + "\n").encode("ascii")
    except (TypeError, ValueError, UnicodeEncodeError) as error:
        raise _unavailable() from error


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


def _identity(value):
    value = _exact(value, IDENTITY_FIELDS)
    if (
        not all(isinstance(value[name], str) for name in IDENTITY_FIELDS)
        or not IDENTIFIER.fullmatch(value["installationId"])
        or value["storeId"] != "main"
        or not IDENTIFIER.fullmatch(value["generationId"])
        or not IDENTIFIER.fullmatch(value["epochId"])
        or not DECIMAL.fullmatch(value["rootVersion"])
        or int(value["rootVersion"]) > (1 << 64) - 1
        or not DIGEST.fullmatch(value["generationRecordSha256"])
    ):
        raise _unavailable()
    return {name: value[name] for name in IDENTITY_FIELDS}


def _base_payload(value, confirmation=False, *, types=OPERATION_TYPES):
    fields = CONFIRM_FIELDS if confirmation else BASE_FIELDS
    value = _exact(value, fields)
    if (
        not all(isinstance(value[name], str) for name in fields)
        or not CORE_ID.fullmatch(value["operationId"])
        or value["operationType"] not in types
        or not DECIMAL.fullmatch(value["expectedVersion"])
        or int(value["expectedVersion"]) > (1 << 64) - 1
        or not DIGEST.fullmatch(value["previousCommitment"])
        or not DECIMAL.fullmatch(value["previousPosition"])
        or int(value["previousPosition"]) > (1 << 64) - 1
        or (confirmation and (
            not DECIMAL.fullmatch(value["position"])
            or int(value["position"]) > (1 << 64) - 1
            or not DIGEST.fullmatch(value["nextCommitment"])
        ))
    ):
        raise _unavailable()
    return {name: value[name] for name in fields}


def _payload(method, value):
    if method == "discoverPrepared":
        _exact(value, ())
        return {}
    if method in ("observeHead", "observeFinalization"):
        fields = ("expectedVersion", "previousPosition", "previousCommitment")
        value = _exact(value, fields)
        if (
            not all(isinstance(value[name], str) for name in fields)
            or not DECIMAL.fullmatch(value["expectedVersion"])
            or int(value["expectedVersion"]) > (1 << 64) - 1
            or not DECIMAL.fullmatch(value["previousPosition"])
            or int(value["previousPosition"]) > (1 << 64) - 1
            or not DIGEST.fullmatch(value["previousCommitment"])
        ):
            raise _unavailable()
        return {name: value[name] for name in fields}
    confirmation = method in ("confirm", "finalizeCancellation", "observeFinalizationPrepared") or (
        method == "observe" and isinstance(value, dict) and "position" in value
    )
    return _base_payload(value, confirmation)


def capture_request(method, body):
    return _capture_request(method, body, _payload)


def _capture_request(method, body, parse_payload):
    if method not in METHODS or not isinstance(body, bytes) or len(body) > 8192:
        raise _unavailable()
    value = _exact(
        _strict_json(body), ("protocol", "requestId", "identity", "payload")
    )
    if (
        value["protocol"] != RPC_PROTOCOL
        or not isinstance(value["requestId"], str)
        or not UUID.fullmatch(value["requestId"])
    ):
        raise _unavailable()
    captured = {
        "protocol": RPC_PROTOCOL,
        "requestId": value["requestId"],
        "identity": _identity(value["identity"]),
        "payload": parse_payload(method, value["payload"]),
    }
    exact = json.dumps(
        captured, ensure_ascii=True, separators=(",", ":")
    ).encode("ascii")
    if not hmac.compare_digest(exact, body):
        raise _unavailable()
    return captured


def _anchor(value):
    value = _exact(value, ANCHOR_FIELDS)
    identity = _identity({name: value[name] for name in IDENTITY_FIELDS})
    digests = (
        "handoverDigest", "mainWitnessDigest", "dlqWitnessDigest",
        "certificateSha256", "transportSha256", "nodeRuntimeSha256",
    )
    if (
        value["protocol"] != ANCHOR_PROTOCOL
        or not all(
            isinstance(value[name], str) and DIGEST.fullmatch(value[name])
            for name in digests
        )
        or not isinstance(value["tableId"], str)
        or not TABLE_ID.fullmatch(value["tableId"])
    ):
        raise _unavailable()
    return {name: value[name] for name in ANCHOR_FIELDS} | identity


def _request_parts(method, request, body):
    return {
        "method": method,
        "requestId": request["requestId"],
        "requestDigest": _sha256(method.encode("ascii") + b"\0" + body),
        "bodySha256": _sha256(body),
        "identity": request["identity"],
        "payload": request["payload"],
    }


def _capture_result(value, method, parse_operation):
    fields = list(RESULT_FIELDS)
    if isinstance(value, dict) and "operation" in value:
        fields.append("operation")
    value = _exact(value, fields)
    if (
        value["transport"] not in ("UNKNOWN", "RESPONSE_RECEIVED")
        or value["remoteState"] not in REMOTE_STATES
        or value["clean"] is not False
        or value["admission"] is not False
        or value["ack"] is not False
        or (value["transport"] == "UNKNOWN"
            and value["remoteState"] != "UNCERTAIN")
    ):
        raise _unavailable()
    result = {name: value[name] for name in RESULT_FIELDS}
    if "operation" in value:
        if method != "discoverPrepared" or value["remoteState"] not in (
            "PREPARED", "CANCELLING",
        ):
            raise _unavailable()
        result["operation"] = parse_operation(value["operation"])
    elif method == "discoverPrepared" and value["remoteState"] in (
        "PREPARED", "CANCELLING"
    ):
        raise _unavailable()
    return result


def capture_response(method, request, request_body, response_body):
    return _capture_response(method, request, request_body, response_body, _base_payload)


def _capture_response(method, request, request_body, response_body, parse_operation):
    value = _exact(
        _strict_json(response_body),
        ("protocol", "requestId", "requestDigest", "identity", "result"),
    )
    if (
        value["protocol"] != RPC_PROTOCOL
        or value["requestId"] != request["requestId"]
        or value["requestDigest"] != _sha256(request_body)
        or _identity(value["identity"]) != request["identity"]
    ):
        raise _unavailable()
    result = _capture_result(value["result"], method, parse_operation)
    if method in MUTATIONS and (
        result["transport"] != "RESPONSE_RECEIVED"
        or result["remoteState"] != "UNCERTAIN"
    ):
        raise _unavailable()
    if method in ("observeHead", "observeFinalization") and result["remoteState"] not in (
        "CONFIRMED", "UNCERTAIN"
    ):
        raise _unavailable()
    if method == "observeFinalizationPrepared" and result["remoteState"] not in ("PREPARED", "UNCERTAIN"):
        raise _unavailable()
    captured = {
        "body": response_body.decode("utf-8"),
        "bodySha256": _sha256(response_body),
        "transport": result["transport"],
        "remoteState": result["remoteState"],
    }
    if "operation" in result:
        captured["operation"] = result["operation"]
    return captured


def _derive_ledger_key(key):
    if not isinstance(key, bytes) or len(key) != 32:
        raise _unavailable()
    return hmac.new(
        key,
        b"posta/operational-v2-authority-dispatch-ledger/v1\0",
        hashlib.sha256,
    ).digest()


def _copy_entry(value):
    return json.loads(json.dumps(value, ensure_ascii=True, separators=(",", ":")))


def _same_fields(left, right, fields):
    return all(left.get(name) == right.get(name) for name in fields)


_PROVISION_LEDGER = object()


class DurableDispatchLedger:
    """Authenticated write-ahead journal; never an authority or freshness proof."""

    def __init__(self, path, anchor, key, _provision_token=None):
        self.path = Path(path)
        self.lock_path = self.path.with_name(f".{self.path.name}.lock")
        self.anchor = _anchor(anchor)
        self.anchor_digest = _sha256(_canonical(self.anchor))
        self.key = _derive_ledger_key(key)
        self.lock_fd = -1
        self.entries = []
        try:
            self._validate_directory()
            self.lock_fd = os.open(
                self.lock_path,
                os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC,
                0o600,
            )
            try:
                fcntl.flock(self.lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise _unavailable() from error
            self._validate_directory()
            if self.path.exists():
                self.entries = self._load()
                if any(entry["phase"] == "PREPARED" for entry in self.entries):
                    candidate = [
                        {
                            **_copy_entry(entry),
                            "phase": "UNCERTAIN"
                            if entry["phase"] == "PREPARED"
                            else entry["phase"],
                            "response": {
                                "body": "",
                                "bodySha256": _sha256(b""),
                                "transport": "UNKNOWN",
                                "remoteState": "UNCERTAIN",
                            }
                            if entry["phase"] == "PREPARED"
                            else entry["response"],
                        }
                        for entry in self.entries
                    ]
                    self._persist(candidate)
                    self.entries = candidate
            else:
                if _provision_token is not _PROVISION_LEDGER:
                    raise _unavailable()
                self._persist([])
        except BaseException:
            self.close()
            raise

    @classmethod
    def provision(cls, path, anchor, key):
        path = Path(path)
        if path.exists():
            raise _unavailable()
        return cls(path, anchor, key, _PROVISION_LEDGER)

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
        if self.lock_fd >= 0:
            current = self.lock_path.lstat()
            descriptor = os.fstat(self.lock_fd)
            if (
                not stat.S_ISREG(descriptor.st_mode)
                or (descriptor.st_dev, descriptor.st_ino)
                != (current.st_dev, current.st_ino)
                or current.st_uid != os.geteuid()
                or current.st_gid != os.getegid()
                or current.st_nlink != 1
                or stat.S_IMODE(current.st_mode) != 0o600
            ):
                raise _unavailable()

    def _validate_file(self):
        edge = self.path.lstat()
        if (
            not stat.S_ISREG(edge.st_mode)
            or edge.st_uid != os.geteuid()
            or edge.st_gid != os.getegid()
            or edge.st_nlink != 1
            or stat.S_IMODE(edge.st_mode) != 0o600
            or self.path.resolve() != self.path
            or not 0 < edge.st_size <= MAX_FRAME * MAX_ENTRIES
        ):
            raise _unavailable()
        return edge

    _entry_payload = staticmethod(_payload)
    _entry_operation = staticmethod(_base_payload)

    def _capture_entry(self, value):
        value = _exact(value, ENTRY_FIELDS)
        if (
            not isinstance(value["sequence"], int)
            or isinstance(value["sequence"], bool)
            or value["sequence"] < 1
            or value["method"] not in METHODS
            or not isinstance(value["requestId"], str)
            or not UUID.fullmatch(value["requestId"])
            or not isinstance(value["requestDigest"], str)
            or not DIGEST.fullmatch(value["requestDigest"])
            or not isinstance(value["bodySha256"], str)
            or not DIGEST.fullmatch(value["bodySha256"])
            or value["phase"] not in ("PREPARED", "UNCERTAIN", "RESOLVED")
        ):
            raise _unavailable()
        identity = _identity(value["identity"])
        payload = self._entry_payload(value["method"], value["payload"])
        recovery_of = value["recoveryOf"]
        if recovery_of is not None and (
            value["method"] != "installRecoveryBarrier"
            or not isinstance(recovery_of, str)
            or not DIGEST.fullmatch(recovery_of)
        ):
            raise _unavailable()
        adoption_of = value["adoptionOf"]
        if adoption_of is not None and (
            value["method"] not in (
                "observe", "claimCancellation", "finalizeCancellation"
            )
            or not isinstance(adoption_of, str)
            or not DIGEST.fullmatch(adoption_of)
        ):
            raise _unavailable()
        response = value["response"]
        if value["phase"] == "PREPARED":
            if response is not None:
                raise _unavailable()
        else:
            response_fields = ["body", "bodySha256", "transport", "remoteState"]
            if isinstance(response, dict) and "operation" in response:
                response_fields.append("operation")
            response = _exact(response, response_fields)
            if (
                not isinstance(response["body"], str)
                or not isinstance(response["bodySha256"], str)
                or not DIGEST.fullmatch(response["bodySha256"])
                or _sha256(response["body"].encode("utf-8"))
                != response["bodySha256"]
                or response["transport"] not in ("UNKNOWN", "RESPONSE_RECEIVED")
                or response["remoteState"] not in REMOTE_STATES
                or (response["transport"] == "UNKNOWN"
                    and response["remoteState"] != "UNCERTAIN")
            ):
                raise _unavailable()
            if "operation" in response:
                if (
                    value["method"] != "discoverPrepared"
                    or response["remoteState"] not in ("PREPARED", "CANCELLING")
                ):
                    raise _unavailable()
                response = {
                    **response,
                    "operation": self._entry_operation(response["operation"]),
                }
        return {
            "sequence": value["sequence"],
            "method": value["method"],
            "requestId": value["requestId"],
            "requestDigest": value["requestDigest"],
            "bodySha256": value["bodySha256"],
            "identity": identity,
            "payload": payload,
            "recoveryOf": recovery_of,
            "adoptionOf": adoption_of,
            "phase": value["phase"],
            "response": None if response is None else dict(response),
        }

    def _validate_history(self, entries):
        if len(entries) > MAX_ENTRIES:
            raise _unavailable()
        if [entry["sequence"] for entry in entries] != list(
            range(1, len(entries) + 1)
        ):
            raise _unavailable()
        if len({entry["requestId"] for entry in entries}) != len(entries):
            raise _unavailable()
        if len({entry["requestDigest"] for entry in entries}) != len(entries):
            raise _unavailable()
        for entry in entries:
            if entry["identity"] != {
                name: self.anchor[name] for name in IDENTITY_FIELDS
            }:
                raise _unavailable()
            if entry["recoveryOf"] is not None:
                target = next(
                    (item for item in entries[: entry["sequence"] - 1]
                     if item["requestDigest"] == entry["recoveryOf"]),
                    None,
                )
                if (
                    target is None
                    or target["method"] not in MUTATIONS
                    or entry["payload"]["operationType"] != "checkpoint"
                    or entry["payload"]["operationId"]
                    == target["payload"].get("operationId")
                    or not _same_fields(
                        entry["payload"], target["payload"],
                        ("expectedVersion", "previousPosition", "previousCommitment"),
                    )
                ):
                    raise _unavailable()
                observed_uncertain = any(
                    prior["method"] == "observe"
                    and prior["phase"] == "RESOLVED"
                    and prior["response"]["transport"] == "RESPONSE_RECEIVED"
                    and prior["response"]["remoteState"] == "UNCERTAIN"
                    and len(prior["payload"]) == len(target["payload"])
                    and _same_fields(
                        prior["payload"], target["payload"],
                        tuple(target["payload"].keys()),
                    )
                    for prior in entries[: entry["sequence"] - 1]
                )
                if not observed_uncertain:
                    raise _unavailable()
            if entry["adoptionOf"] is not None:
                discovery = next(
                    (item for item in entries[: entry["sequence"] - 1]
                     if item["requestDigest"] == entry["adoptionOf"]),
                    None,
                )
                if (
                    discovery is None
                    or discovery["method"] != "discoverPrepared"
                    or discovery["phase"] != "RESOLVED"
                    or discovery["response"]["transport"] != "RESPONSE_RECEIVED"
                    or "operation" not in discovery["response"]
                    or not _same_fields(
                        entry["payload"], discovery["response"]["operation"],
                        BASE_FIELDS,
                    )
                ):
                    raise _unavailable()

    def _load(self):
        before = self._validate_file()
        descriptor = os.open(
            self.path,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK,
        )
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
        current = self._validate_file()
        if (
            (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns,
             before.st_ctime_ns)
            != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns,
                after.st_ctime_ns)
            or (before.st_dev, before.st_ino) != (current.st_dev, current.st_ino)
        ):
            raise _unavailable()
        envelope = _exact(
            _strict_json(data, MAX_FRAME * MAX_ENTRIES), ("body", "mac")
        )
        if not isinstance(envelope["mac"], str) or not DIGEST.fullmatch(
            envelope["mac"]
        ):
            raise _unavailable()
        expected = hmac.new(
            self.key, _canonical(envelope["body"]), hashlib.sha256
        ).hexdigest()
        if not hmac.compare_digest(expected, envelope["mac"]):
            raise _unavailable()
        body = _exact(envelope["body"], ("protocol", "anchorDigest", "entries"))
        if (
            body["protocol"] != LEDGER_PROTOCOL
            or body["anchorDigest"] != self.anchor_digest
            or not isinstance(body["entries"], list)
        ):
            raise _unavailable()
        entries = [self._capture_entry(item) for item in body["entries"]]
        self._validate_history(entries)
        return entries

    def _persist(self, entries):
        self._validate_directory()
        self._validate_history(entries)
        body = {
            "protocol": LEDGER_PROTOCOL,
            "anchorDigest": self.anchor_digest,
            "entries": entries,
        }
        envelope = {
            "body": body,
            "mac": hmac.new(self.key, _canonical(body), hashlib.sha256).hexdigest(),
        }
        data = _canonical(envelope)
        directory_fd = os.open(
            self.path.parent,
            os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
        )
        temporary = f".{self.path.name}.next"
        descriptor = None
        try:
            descriptor = os.open(
                temporary,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
                | os.O_CLOEXEC,
                0o600,
                dir_fd=directory_fd,
            )
            offset = 0
            while offset < len(data):
                count = os.write(descriptor, data[offset:])
                if count <= 0:
                    raise _unavailable()
                offset += count
            os.fsync(descriptor)
            os.close(descriptor)
            descriptor = None
            os.replace(
                temporary, self.path.name,
                src_dir_fd=directory_fd, dst_dir_fd=directory_fd,
            )
            os.fsync(directory_fd)
        except BaseException:
            if descriptor is not None:
                os.close(descriptor)
            try:
                os.unlink(temporary, dir_fd=directory_fd)
            except FileNotFoundError:
                pass
            raise
        finally:
            os.close(directory_fd)
        self._validate_file()

    def _find_exact(self, parts):
        by_id = next(
            (entry for entry in self.entries
             if entry["requestId"] == parts["requestId"]),
            None,
        )
        if by_id is None:
            return None
        if any(by_id[name] != parts[name] for name in (
            "method", "requestDigest", "bodySha256", "identity", "payload"
        )):
            raise _unavailable()
        return by_id

    def _unresolved_mutations(self):
        covered = {
            entry["recoveryOf"]
            for entry in self.entries
            if entry["method"] == "installRecoveryBarrier"
            and entry["phase"] == "RESOLVED"
            and entry["response"]["transport"] == "RESPONSE_RECEIVED"
            and entry["response"]["remoteState"] in ("CANCELLING", "CANCELLED")
        }
        return [
            entry for entry in self.entries
            if entry["method"] in MUTATIONS
            and entry["phase"] in ("PREPARED", "UNCERTAIN")
            and entry["requestDigest"] not in covered
        ]

    def _latest_operation(self):
        for entry in reversed(self.entries):
            if (
                entry["method"] in MUTATIONS
                and entry["phase"] == "RESOLVED"
                and entry["response"]["transport"] == "RESPONSE_RECEIVED"
            ):
                return entry
        return None

    def _uncertain_observed(self, target):
        for entry in reversed(self.entries):
            if (
                entry["method"] == "observe"
                and entry["phase"] == "RESOLVED"
                and entry["response"]["transport"] == "RESPONSE_RECEIVED"
                and entry["response"]["remoteState"] == "UNCERTAIN"
                and _same_fields(
                    entry["payload"], target["payload"],
                    tuple(target["payload"].keys()),
                )
            ):
                return True
        return False

    def _active_discovery(self):
        for discovery in reversed(self.entries):
            if discovery["method"] != "discoverPrepared" or discovery["phase"] != "RESOLVED":
                continue
            operation = discovery["response"].get("operation")
            if operation is not None and any(
                entry["method"] in MUTATIONS
                and _same_fields(entry["payload"], operation, BASE_FIELDS)
                for entry in self.entries
            ):
                return None
            terminal = any(
                entry["adoptionOf"] == discovery["requestDigest"]
                and entry["phase"] == "RESOLVED"
                and entry["response"]["transport"] == "RESPONSE_RECEIVED"
                and entry["response"]["remoteState"] in OPERATION_TERMINAL
                for entry in self.entries[discovery["sequence"]:]
            )
            return None if operation is not None and terminal else discovery
        return None

    def _adopted_observation(self, discovery):
        return next((
            entry for entry in reversed(self.entries)
            if entry["method"] == "observe"
            and entry["adoptionOf"] == discovery["requestDigest"]
            and entry["phase"] == "RESOLVED"
            and entry["response"]["transport"] == "RESPONSE_RECEIVED"
        ), None)

    def _authorize_mutation(self, parts):
        method = parts["method"]
        payload = parts["payload"]
        # A failed read cannot fall back to an older successful observation.
        # Only a later explicit read of the same method/payload resolves that
        # transport uncertainty. This also survives a process restart.
        seen_reads = set()
        for observed in reversed(self.entries):
            if observed["method"] not in READS:
                continue
            identity = (observed["method"], _canonical(observed["payload"]))
            if identity in seen_reads:
                continue
            seen_reads.add(identity)
            if (
                observed["phase"] != "RESOLVED"
                or observed["response"]["transport"] != "RESPONSE_RECEIVED"
            ):
                raise _unavailable()
        unresolved = self._unresolved_mutations()
        if method in ("reserve", "installRecoveryBarrier"):
            for read_kinds in (("observeHead",), ("observeFinalization", "observeFinalizationPrepared")):
                head = next((entry for entry in reversed(self.entries)
                             if entry["method"] in read_kinds), None)
                if head is not None and head["response"]["remoteState"] != "CONFIRMED":
                    raise _unavailable()
        if method == "installRecoveryBarrier":
            if len(unresolved) != 1:
                raise _unavailable()
            target = unresolved[0]
            if (
                target["method"] == "installRecoveryBarrier"
                or not self._uncertain_observed(target)
                or payload["operationType"] != "checkpoint"
                or payload["operationId"] == target["payload"]["operationId"]
                or not _same_fields(
                    payload, target["payload"],
                    ("expectedVersion", "previousPosition", "previousCommitment"),
                )
            ):
                raise _unavailable()
            return target["requestDigest"]
        if unresolved:
            raise _unavailable()
        discovery = self._active_discovery()
        if discovery is not None:
            operation = discovery["response"].get("operation")
            observed = self._adopted_observation(discovery)
            if operation is None or observed is None or not _same_fields(
                payload, operation, BASE_FIELDS
            ):
                raise _unavailable()
            latest = next((
                entry for entry in reversed(self.entries)
                if entry["method"] in MUTATIONS
                and entry["phase"] == "RESOLVED"
                and entry["response"]["transport"] == "RESPONSE_RECEIVED"
                and _same_fields(entry["payload"], operation, BASE_FIELDS)
            ), None)
            if method == "claimCancellation":
                allowed = (
                    latest is None
                    and discovery["response"]["remoteState"] == "PREPARED"
                    and observed["response"]["remoteState"] == "PREPARED"
                )
            elif method == "finalizeCancellation":
                allowed = (
                    observed["response"]["remoteState"] == "CANCELLING"
                    and (latest is None or latest.get("adoptionOf") == discovery["requestDigest"])
                )
            else:
                allowed = False
            if not allowed:
                raise _unavailable()
            return None, discovery["requestDigest"]
        if method == "reserve":
            latest = self._latest_operation()
            if latest is not None and latest["response"]["remoteState"] not in (
                "CONFIRMED", "CANCELLED", "REJECTED"
            ):
                raise _unavailable()
            return None, None
        latest = self._latest_operation()
        required = {
            "confirm": "PREPARED",
            "claimCancellation": "PREPARED",
            "finalizeCancellation": "CANCELLING",
        }[method]
        if (
            latest is None
            or latest["response"]["remoteState"] != required
            or not _same_fields(payload, latest["payload"], BASE_FIELDS)
        ):
            raise _unavailable()
        return None, latest.get("adoptionOf")

    def _observation_target(self, payload):
        candidates = [
            entry for entry in self.entries
            if entry["method"] in MUTATIONS
            and _same_fields(payload, entry["payload"], tuple(payload.keys()))
            and len(payload) == len(entry["payload"])
        ]
        if candidates:
            return candidates[-1], candidates[-1].get("adoptionOf")
        if len(payload) == len(CONFIRM_FIELDS):
            same_base_confirms = [
                entry for entry in self.entries
                if entry["method"] == "confirm"
                and _same_fields(payload, entry["payload"], BASE_FIELDS)
            ]
            if same_base_confirms:
                raise _unavailable()
            reserves = [
                entry for entry in self.entries
                if entry["method"] == "reserve"
                and _same_fields(payload, entry["payload"], BASE_FIELDS)
            ]
            if reserves:
                return reserves[-1], None
        discoveries = [
            entry for entry in self.entries
            if entry["method"] == "discoverPrepared"
            and entry["phase"] == "RESOLVED"
            and entry["response"]["transport"] == "RESPONSE_RECEIVED"
            and entry["response"].get("operation") == payload
        ]
        if discoveries:
            return discoveries[-1], discoveries[-1]["requestDigest"]
        raise _unavailable()

    def prepare(self, method, request, body):
        if request != capture_request(method, body):
            raise _unavailable()
        return self._prepare(method, request, body)

    _prepare_parts = staticmethod(_request_parts)

    def _prepare(self, method, request, body):
        parts = self._prepare_parts(method, request, body)
        existing = self._find_exact(parts)
        if existing is not None:
            raise _unavailable()
        recovery_of = None
        adoption_of = None
        if method in MUTATIONS:
            authorized = self._authorize_mutation(parts)
            if isinstance(authorized, tuple):
                recovery_of, adoption_of = authorized
            else:
                recovery_of = authorized
        elif method == "observe":
            _target, adoption_of = self._observation_target(parts["payload"])
        entry = {
            "sequence": len(self.entries) + 1,
            **parts,
            "recoveryOf": recovery_of,
            "adoptionOf": adoption_of,
            "phase": "PREPARED",
            "response": None,
        }
        candidate = [*_copy_entry(self.entries), entry]
        self._persist(candidate)
        self.entries = candidate
        return self.entries[-1], True

    def mark_uncertain(self, entry):
        if entry not in self.entries or entry["phase"] != "PREPARED":
            raise _unavailable()
        candidate = _copy_entry(self.entries)
        candidate[entry["sequence"] - 1]["phase"] = "UNCERTAIN"
        candidate[entry["sequence"] - 1]["response"] = {
            "body": "",
            "bodySha256": _sha256(b""),
            "transport": "UNKNOWN",
            "remoteState": "UNCERTAIN",
        }
        self._persist(candidate)
        self.entries = candidate

    def finish(self, entry, response):
        return self._finish(entry, response)

    def _finish(self, entry, response):
        if entry not in self.entries or entry["phase"] != "PREPARED":
            raise _unavailable()
        candidate = _copy_entry(self.entries)
        current = candidate[entry["sequence"] - 1]
        current["response"] = dict(response)
        current["phase"] = (
            "RESOLVED" if entry["method"] in READS else "UNCERTAIN"
        )
        if entry["method"] == "observe":
            target, adoption_of = self._observation_target(entry["payload"])
            state = response["remoteState"]
            if target["method"] in MUTATIONS and (
                response["transport"] != "RESPONSE_RECEIVED"
                or state == "UNCERTAIN"
            ):
                target_copy = candidate[target["sequence"] - 1]
                target_copy["phase"] = "UNCERTAIN"
                target_copy["response"] = dict(response)
            if (
                target["method"] in MUTATIONS
                and
                response["transport"] == "RESPONSE_RECEIVED"
                and state in OBSERVED_FOR[target["method"]]
            ):
                target_copy = candidate[target["sequence"] - 1]
                target_copy["phase"] = "RESOLVED"
                target_copy["response"] = dict(response)
        self._persist(candidate)
        self.entries = candidate
        return response["body"].encode("utf-8")

    def status(self):
        return {
            "closed": True,
            "entries": len(self.entries),
            "uncertain": sum(
                entry["phase"] in ("PREPARED", "UNCERTAIN")
                for entry in self.entries
            ),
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

    def close(self):
        self.key = b"\0" * len(getattr(self, "key", b""))
        if self.lock_fd >= 0:
            try:
                fcntl.flock(self.lock_fd, fcntl.LOCK_UN)
            finally:
                os.close(self.lock_fd)
                self.lock_fd = -1


class _OwnerRevisionLedger(DurableDispatchLedger):
    """Dedicated storage for the bound FD6 supervisor, never a transport."""

    @staticmethod
    def _entry_operation(value):
        return _base_payload(value, types=("auth-session", "campaign-revision"))

    def _read_response(self, method, request, body, raw):
        return _capture_response(method, request, body, raw, self._entry_operation)

    @staticmethod
    def _entry_payload(method, value):
        if isinstance(value, dict) and value.get("operationType") == "campaign-revision":
            if method not in ("reserve", "observe", "confirm", "observeFinalizationPrepared"):
                raise _unavailable()
            confirmation = method in ("confirm", "observeFinalizationPrepared") or (method == "observe" and "position" in value)
            return _base_payload(value, confirmation, types=("campaign-revision",))
        if isinstance(value, dict) and value.get("operationType", "auth-session") != "auth-session":
            raise _unavailable()
        return _payload(method, value)

    def _prepare_parts(self, method, request, body):
        parts = _request_parts(method, request, body)
        # Distinguish a terminal recovery read from the fourth normal RPC.
        # Local MAC-covered metadata only. The RPC and common ledger stay exact.
        if self._revision_only and method == "observe" and "position" in parts["payload"]:
            parts["ownerRecovery"] = True
        return parts

    def _capture_entry(self, value):
        marked = isinstance(value, dict) and "ownerRecovery" in value
        if marked:
            value = value.copy()
            if value.pop("ownerRecovery") is not True:
                raise _unavailable()
        entry = super()._capture_entry(value)
        method = entry["method"]
        if marked:
            if (method != "observe" or "position" not in entry["payload"]
                    or entry["payload"]["operationType"] != "campaign-revision"):
                raise _unavailable()
            entry["ownerRecovery"] = True
        request = dict(protocol=RPC_PROTOCOL, requestId=entry["requestId"],
                       identity=entry["identity"], payload=entry["payload"])
        body = json.dumps(request, separators=(",", ":"), ensure_ascii=True).encode("ascii")
        parts = _request_parts(method, request, body)
        if any(entry[k] != v for k, v in parts.items()):
            raise _unavailable()
        # Mutation rows can contain a later observation. Authenticate each
        # read against its own exact bytes, not the mutation's request ID.
        if method in READS and entry["phase"] == "RESOLVED":
            response = entry["response"]
            if self._read_response(method, request, body, response["body"].encode("utf-8")) != response:
                raise _unavailable()
        return entry

    def prepare(self, method, request, body):
        raise _unavailable()

    def finish(self, entry, response):
        raise _unavailable()

    def mark_uncertain(self, entry):
        raise _unavailable()


def _child_frame(method, body):
    return _canonical({
        "protocol": FRAME_PROTOCOL,
        "method": method,
        "body": body.decode("utf-8"),
    })


def _communicate_bounded(child, frame, timeout_seconds):
    deadline = time.monotonic() + timeout_seconds
    output = {child.stdout: bytearray(), child.stderr: bytearray()}
    limits = {child.stdout: 8193, child.stderr: 4097}
    written = 0
    selector = selectors.DefaultSelector()
    try:
        for stream in output:
            os.set_blocking(stream.fileno(), False)
            selector.register(stream, selectors.EVENT_READ)
        os.set_blocking(child.stdin.fileno(), False)
        selector.register(child.stdin, selectors.EVENT_WRITE)
        while selector.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired(child.args, timeout_seconds)
            events = selector.select(remaining)
            if not events:
                raise subprocess.TimeoutExpired(child.args, timeout_seconds)
            for key, _mask in events:
                stream = key.fileobj
                if stream is child.stdin:
                    try:
                        count = os.write(stream.fileno(), frame[written:])
                    except BrokenPipeError:
                        count = 0
                        written = len(frame)
                    else:
                        if count <= 0:
                            raise _unavailable()
                        written += count
                    if written == len(frame):
                        selector.unregister(stream)
                        stream.close()
                        child.stdin = None
                    continue
                chunk = os.read(stream.fileno(), 4096)
                if not chunk:
                    selector.unregister(stream)
                    continue
                output[stream].extend(chunk)
                if len(output[stream]) >= limits[stream]:
                    raise _unavailable()
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise subprocess.TimeoutExpired(child.args, timeout_seconds)
        child.wait(timeout=remaining)
        return bytes(output[child.stdout]), bytes(output[child.stderr])
    finally:
        selector.close()
        if child.stdin is not None:
            child.stdin.close()
            child.stdin = None
        for stream in output:
            stream.close()


def dispatch_once(
    *, ledger, method, request_body, child_argv, child_env=None,
    timeout_seconds=MAX_CHILD_SECONDS, pass_fds=(), preexec_fn=None,
):
    if (
        type(ledger) is not DurableDispatchLedger
        or not isinstance(child_argv, tuple)
        or not child_argv
        or not isinstance(timeout_seconds, (int, float))
        or isinstance(timeout_seconds, bool)
        or not 0 < timeout_seconds <= MAX_CHILD_SECONDS
    ):
        raise _unavailable()
    request = capture_request(method, request_body)
    entry, should_dispatch = ledger.prepare(method, request, request_body)
    if not should_dispatch:
        raise _unavailable()
    child = None
    parent_pid = os.getpid()
    def child_setup():
        if sys.platform == "linux":
            libc = ctypes.CDLL(None, use_errno=True)
            if (
                libc.prctl(1, signal.SIGKILL, 0, 0, 0) != 0
                or os.getppid() != parent_pid
            ):
                os._exit(70)
        if preexec_fn is not None:
            preexec_fn()
    try:
        child = subprocess.Popen(
            child_argv,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=child_env if child_env is not None else {
                "NODE_ENV": "production",
                "POSTA_PROCESS_ROLE": "authority-v2-dispatch-transport",
            },
            close_fds=True,
            pass_fds=tuple(pass_fds),
            preexec_fn=child_setup,
            start_new_session=True,
        )
        stdout, stderr = _communicate_bounded(
            child, _child_frame(method, request_body), timeout_seconds
        )
        if (
            child.returncode != 0
            or stderr
            or not 0 < len(stdout) <= 8192
            or stdout.count(b"\n") != 1
            or not stdout.endswith(b"\n")
        ):
            raise _unavailable()
        response = capture_response(
            method, request, request_body, stdout.removesuffix(b"\n")
        )
        return ledger.finish(entry, response)
    except BaseException:
        if child is not None and child.poll() is None:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()
        try:
            if entry in ledger.entries and entry["phase"] == "PREPARED":
                ledger.mark_uncertain(entry)
        except BaseException:
            pass
        raise


def _read_file(path, *, maximum, credential=False):
    descriptor, data = _open_validated_file(
        path, maximum=maximum, credential=credential
    )
    os.close(descriptor)
    return data


def _open_validated_file(path, *, maximum, credential=False):
    edge = path.lstat()
    expected_mode = 0o400 if credential else 0o444
    expected_uid = os.geteuid() if credential else 0
    if (
        not stat.S_ISREG(edge.st_mode)
        or edge.st_uid != expected_uid
        or edge.st_nlink != 1
        or stat.S_IMODE(edge.st_mode) != expected_mode
        or path.resolve() != path
        or not 0 < edge.st_size <= maximum
    ):
        raise _unavailable()
    descriptor = os.open(
        path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
    )
    try:
        data = b""
        while len(data) < edge.st_size:
            chunk = os.read(descriptor, edge.st_size - len(data))
            if not chunk:
                raise _unavailable()
            data += chunk
        after = os.fstat(descriptor)
    except BaseException:
        os.close(descriptor)
        raise
    if (edge.st_dev, edge.st_ino, edge.st_size, edge.st_mtime_ns, edge.st_ctime_ns) != (
        after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns,
        after.st_ctime_ns,
    ):
        os.close(descriptor)
        raise _unavailable()
    os.lseek(descriptor, 0, os.SEEK_SET)
    return descriptor, data


def _open_node_runtime(expected_digest):
    # Capture the executable through the same FD passed to the child. This is
    # deliberately per dispatch: no long-lived descriptor/cache can silently
    # survive a release replacement or restart.
    if (not isinstance(expected_digest, str)
            or not DIGEST.fullmatch(expected_digest)
            or expected_digest == "0" * 64):
        raise _unavailable()
    trust_bytes = _read_file(RUNTIME_TRUST_PATH, maximum=16384)
    trust = _exact(_strict_json(trust_bytes), ("major", "protocol", "sha256", "version"))
    digests = trust["sha256"]
    if (type(trust["version"]) is not int or trust["version"] != 1
            or type(trust["major"]) is not int or trust["major"] != 22
            or trust["protocol"] != "POSTA_INTAKE_NODE22_RUNTIME_TRUST_V1"
            or not isinstance(digests, list) or not 0 < len(digests) <= 32
            or not all(isinstance(item, str) and DIGEST.fullmatch(item) for item in digests)
            or digests != sorted(set(digests))
            or _canonical(trust) != trust_bytes or expected_digest not in digests):
        raise _unavailable()
    path = Path(NODE_PATH)
    edge = path.lstat()
    fields = ("st_dev", "st_ino", "st_uid", "st_gid", "st_mode", "st_nlink",
              "st_size", "st_mtime_ns", "st_ctime_ns")
    identity = lambda info: tuple(getattr(info, name) for name in fields)
    if (
        not stat.S_ISREG(edge.st_mode)
        or edge.st_uid != 0 or edge.st_gid != 0
        or edge.st_nlink != 1
        or stat.S_IMODE(edge.st_mode) != 0o555
        or not 0 < edge.st_size <= 256 * 1024 * 1024
        or path.resolve() != path
    ):
        raise _unavailable()
    descriptor = os.open(
        path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
    )
    try:
        if identity(edge) != identity(os.fstat(descriptor)):
            raise _unavailable()
        digest = hashlib.sha256()
        size = 0
        while size < edge.st_size:
            chunk = os.read(descriptor, min(65536, edge.st_size - size))
            if not chunk:
                raise _unavailable()
            digest.update(chunk)
            size += len(chunk)
        if (os.read(descriptor, 1) or digest.hexdigest() != expected_digest
                or identity(edge) != identity(os.fstat(descriptor))
                or identity(edge) != identity(path.lstat())
                or path.resolve() != path):
            raise _unavailable()
        os.lseek(descriptor, 0, os.SEEK_SET)
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise


def _production_child_descriptors(anchor):
    paths = (
        (TRANSPORT_CONFIG_PATH, 4096, True),
        (TRANSPORT_KEY_PATH, 16384, True),
        (TRANSPORT_CERT_PATH, 16384, True),
        (TRANSPORT_CA_PATH, 65536, True),
        (Path(TRANSPORT_PATH), 256 * 1024, False),
    )
    opened = []
    fixed_opened = []
    try:
        captured = []
        for path, maximum, secret in paths:
            descriptor, data = _open_validated_file(
                path, maximum=maximum, credential=secret
            )
            if path == Path(TRANSPORT_PATH):
                if _sha256(data) != anchor["transportSha256"]:
                    os.close(descriptor)
                    raise _unavailable()
            captured.append(data)
            opened.append(descriptor)
        config = _exact(
            _strict_json(captured[0], 4096),
            ("origin", "apiId", "timeoutMs", "identity", "certificateSha256"),
        )
        if (
            _identity(config["identity"])
            != {name: anchor[name] for name in IDENTITY_FIELDS}
            or config["certificateSha256"] != anchor["certificateSha256"]
            or not isinstance(config["origin"], str)
            or not isinstance(config["apiId"], str)
            or not re.fullmatch(r"[a-z0-9]{5,20}", config["apiId"])
            or not isinstance(config["timeoutMs"], int)
            or isinstance(config["timeoutMs"], bool)
            or not 1 <= config["timeoutMs"] <= 30000
        ):
            raise _unavailable()
        opened.append(_open_node_runtime(anchor["nodeRuntimeSha256"]))
        fixed = (23, 24, 25, 26, 27, 28)
        for target in fixed:
            try:
                os.fstat(target)
            except OSError:
                continue
            raise _unavailable()
        for source, target in zip(opened, fixed):
            os.dup2(source, target, inheritable=True)
            fixed_opened.append(target)
        for descriptor in opened:
            os.close(descriptor)
        opened = []
        return tuple(fixed_opened), None
    except BaseException:
        for descriptor in opened:
            os.close(descriptor)
        for descriptor in fixed_opened:
            os.close(descriptor)
        raise


def _assert_production_context(role):
    if (
        sys.platform != "linux"
        or os.getuid() == 0
        or os.getuid() != os.geteuid()
        or os.getgid() != os.getegid()
        or os.environ.get("NODE_ENV") != "production"
        or os.environ.get("POSTA_PROCESS_ROLE") != role
        or os.environ.get("POSTA_TEST_SLICE") is not None
        or os.environ.get("AWS_LAMBDA_FUNCTION_NAME") is not None
    ):
        raise _unavailable()


def dispatch_production_frame(frame):
    _assert_production_context("authority-v2-dispatch-unix")
    return _dispatch_fixed_frame(frame)


def _dispatch_fixed_frame(frame):
    if (
        not isinstance(frame, bytes)
        or not frame.endswith(b"\n")
        or len(frame) > MAX_FRAME
        or frame.count(b"\n") != 1
    ):
        raise _unavailable()
    anchor = _anchor(_strict_json(
        _read_file(ANCHOR_PATH, maximum=4096, credential=True)
    ))
    ledger_key = _read_file(LEDGER_KEY_PATH, maximum=32, credential=True)
    if len(ledger_key) != 32:
        raise _unavailable()
    value = _exact(_strict_json(frame.removesuffix(b"\n")), (
        "protocol", "method", "body"
    ))
    if (
        value["protocol"] != FRAME_PROTOCOL
        or value["method"] not in METHODS
        or not isinstance(value["body"], str)
    ):
        raise _unavailable()
    descriptors, mapper = _production_child_descriptors(anchor)
    ledger = None
    try:
        ledger = DurableDispatchLedger(LEDGER_PATH, anchor, ledger_key)
        response = dispatch_once(
            ledger=ledger,
            method=value["method"],
            request_body=value["body"].encode("utf-8"),
            child_argv=("/proc/self/fd/28", "/proc/self/fd/27"),
            child_env={
                "NODE_ENV": "production",
                "POSTA_PROCESS_ROLE": "authority-v2-dispatch-transport",
            },
            timeout_seconds=MAX_CHILD_SECONDS,
            pass_fds=descriptors,
            preexec_fn=mapper,
        )
        return response + b"\n"
    finally:
        if ledger is not None:
            ledger.close()
        for descriptor in descriptors:
            os.close(descriptor)
        ledger_key = b"\0" * len(ledger_key)


def main():
    if len(sys.argv) != 1:
        raise _unavailable()
    _assert_production_context("authority-v2-dispatch")
    frame = sys.stdin.buffer.readline(MAX_FRAME + 1)
    if (
        not frame.endswith(b"\n")
        or len(frame) > MAX_FRAME
        or sys.stdin.buffer.read(1)
    ):
        raise _unavailable()
    output = _dispatch_fixed_frame(frame)
    sys.stdout.buffer.write(output)
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        raise SystemExit(70)
