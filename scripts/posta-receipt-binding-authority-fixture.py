#!/usr/bin/python3
"""Single-process synthetic CAS for the receipt-fixture binding. Linux only."""

import argparse
import fcntl
import hashlib
import hmac
from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import secrets
import select
import selectors
import socket
import stat
import struct
import sys


PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_BINDING_ELECTION_V1"
OPERATION_PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_OPERATION_AUTHORITY_V1"
ATTESTATION_PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_ATTESTATION_V1"
OPERATION_CONTEXT_FIELDS = ("instance", "scope", "binding", "profileSha256")
ATTESTATION_FIELDS = (*OPERATION_CONTEXT_FIELDS, "predecessor")
OPERATION_BOOTSTRAP = "POSTA_MAIN_RECEIPT_FIXTURE_OPERATION_BOOTSTRAP_V1"
REVIEW_WRITE_BOOTSTRAP = "POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_WRITE_BOOTSTRAP_V2"
APPROVAL_WRITE_BOOTSTRAP = "POSTA_MAIN_RECEIPT_FIXTURE_APPROVAL_WRITE_BOOTSTRAP_V3"
REVIEW_APPROVAL_BOOTSTRAP = "POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_APPROVAL_BOOTSTRAP_V4"
CONFIRMED_APPROVAL = "POSTA_RECEIPT_CONFIRMED_APPROVAL_FIXTURE_V1"
CONFIRMATION_LEASE_PROFILE = "POSTA_CLOSED_E2_CUSTODY_RO_V1"
REVISION_ID = re.compile(r"[A-Za-z0-9._:-]{1,128}")
REVIEW_WRITE_PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_WRITE_AUTHORITY_V1"
REVIEW_APPROVAL_PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_APPROVAL_AUTHORITY_V4"
OPERATION_FIELDS = (*ATTESTATION_FIELDS, "seed")
CAMPAIGN_SCOPE_FIELDS = ("tenant", "actor", "campaign")
HEAD_FIELDS = ("position", "version", "commitment", "snapshot")
UUID4 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")

LIMIT = 4096
MAX_CHALLENGES = 65536
CREDENTIAL = struct.Struct("3i")
FD_SIZE = struct.calcsize("i")
SCOPE_FIELDS = ("installationId", "storeId", "generationId", "epochId")
DIGEST_FIELDS = ("bindingSha256", "e2MaterialsSha256", "handoverSha256")
BINDING_FIELDS = (*DIGEST_FIELDS, "mainDev", "mainIno")
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")
HEX32 = re.compile(r"[a-f0-9]{32}")
HEX64 = re.compile(r"[a-f0-9]{64}")
UINT64 = re.compile(r"0|[1-9][0-9]{0,19}")


def unavailable():
    return RuntimeError("receipt binding authority fixture unavailable")


def fixture_required():
    if (sys.platform != "linux" or os.environ.get("NODE_ENV") != "test"
            or os.environ.get("POSTA_TEST_SLICE") != "1"
            or "AWS_LAMBDA_FUNCTION_NAME" in os.environ
            or os.getuid() != os.geteuid() or os.getgid() != os.getegid()):
        raise unavailable()


def pairs(items):
    result = {}
    for name, value in items:
        if name in result:
            raise unavailable()
        result[name] = value
    return result


def reject_constant(_value):
    raise unavailable()


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def parse_frame(frame):
    value = json.loads(frame.decode("ascii"), object_pairs_hook=pairs, parse_constant=reject_constant)
    if not isinstance(value, dict) or canonical(value) != frame:
        raise unavailable()
    return value


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def scope_key(scope):
    if (not isinstance(scope, dict) or set(scope) != set(SCOPE_FIELDS)
            or scope["storeId"] != "main"
            or not all(matches(ID, scope[field]) for field in SCOPE_FIELDS)):
        raise unavailable()
    return tuple(scope[field] for field in SCOPE_FIELDS)


def valid_binding(binding):
    if (not isinstance(binding, dict) or set(binding) != set(BINDING_FIELDS)
            or not all(matches(HEX64, binding[field]) for field in DIGEST_FIELDS)
            or not all(matches(UINT64, binding[field]) and int(binding[field]) < 2**64
                       for field in ("mainDev", "mainIno"))
            or binding["mainIno"] == "0"):
        raise unavailable()


def close_rights(ancillary):
    for level, kind, value in ancillary:
        if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
            count = len(value) // FD_SIZE
            for descriptor in struct.unpack(f"{count}i", value[:count * FD_SIZE]):
                os.close(descriptor)


def credentialled_packet(connection, expected_peer):
    frame, ancillary, flags, _ = connection.recvmsg(
        LIMIT + 1, socket.CMSG_SPACE(CREDENTIAL.size), socket.MSG_CMSG_CLOEXEC
    )
    close_rights(ancillary)
    if (not frame or len(frame) > LIMIT or flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC)
            or len(ancillary) != 1):
        raise unavailable()
    level, kind, value = ancillary[0]
    if (level != socket.SOL_SOCKET or kind != socket.SCM_CREDENTIALS
            or len(value) != CREDENTIAL.size or CREDENTIAL.unpack(value) != expected_peer):
        raise unavailable()
    return parse_frame(frame)


def private_endpoint(fd, owned):
    connection = owned.enter_context(socket.socket(fileno=fd))
    if (connection.family != socket.AF_UNIX
            or connection.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_SEQPACKET
            or connection.getsockname() or connection.getpeername()):
        raise unavailable()
    connection.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
    connection.settimeout(2)
    return connection


def confirmed_approval_sink(connection, expected_peer, packet):
    raw = canonical(packet)
    if (not isinstance(packet, dict) or set(packet) != {"protocol", *OPERATION_CONTEXT_FIELDS,
            "predecessor", "seed", "successor", "receipt"}
            or packet["protocol"] != CONFIRMED_APPROVAL or len(raw) > LIMIT
            or connection.send(raw) != len(raw)):
        raise unavailable()
    ack, ancillary, flags, _ = connection.recvmsg(
        65, socket.CMSG_SPACE(CREDENTIAL.size) + socket.CMSG_SPACE(FD_SIZE), socket.MSG_CMSG_CLOEXEC)
    close_rights(ancillary)
    if (flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC)
            or ancillary != [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, CREDENTIAL.pack(*expected_peer))]
            or len(ack) != 64 or not hmac.compare_digest(ack, hashlib.sha256(raw).hexdigest().encode("ascii"))):
        raise unavailable()


def process_identity(pid):
    raw = Path(f"/proc/{pid}/stat").read_text(encoding="ascii")
    fields = raw[raw.rfind(")") + 2:].split()
    if len(fields) < 20 or fields[0] not in "RSDTtIW" or not matches(UINT64, fields[19]):
        raise unavailable()
    return int(fields[1]), fields[19]


def valid_head(head):
    if (not isinstance(head, dict) or set(head) != set(HEAD_FIELDS)
            or not all(matches(UINT64, head[field]) and int(head[field]) < 2**64
                       for field in ("position", "version"))
            or not all(matches(HEX64, head[field]) for field in ("commitment", "snapshot"))):
        raise unavailable()


def bootstrap_file_stamp(fd, path):
    named = os.stat(path, follow_symlinks=False)
    image = os.fstat(fd)
    fields = ("st_dev", "st_ino", "st_mode", "st_uid", "st_gid", "st_nlink",
              "st_size", "st_ctime_ns", "st_mtime_ns")
    stamp = tuple(getattr(image, field) for field in fields)
    if (stamp != tuple(getattr(named, field) for field in fields)
            or not stat.S_ISREG(image.st_mode) or stat.S_IMODE(image.st_mode) != 0o400
            or (image.st_uid, image.st_gid, image.st_nlink) != (os.getuid(), os.getgid(), 1)
            or not 0 < image.st_size <= LIMIT):
        raise unavailable()
    return stamp


def read_operation_bootstrap(fd, scope, launcher_pid, review_write=False, approval_write=False,
                             review_approval=False):
    fixture_required()
    path = os.readlink(f"/proc/self/fd/{fd}")
    if (fd < 3 or not os.path.isabs(path) or os.path.realpath(path) != path
            or fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE != os.O_RDONLY):
        raise unavailable()
    before = bootstrap_file_stamp(fd, path)
    raw = os.pread(fd, LIMIT + 1, 0)
    if len(raw) != before[6] or bootstrap_file_stamp(fd, path) != before:
        raise unavailable()
    profile = parse_frame(raw)
    boot_id = Path("/proc/sys/kernel/random/boot_id").read_text(encoding="ascii").strip()
    expected_launcher = {
        "pid": launcher_pid, "startTime": process_identity(launcher_pid)[1], "bootId": boot_id,
    }
    expected_protocol = (APPROVAL_WRITE_BOOTSTRAP if approval_write
                         else REVIEW_WRITE_BOOTSTRAP if review_write else OPERATION_BOOTSTRAP)
    fields = {"protocol", "launcher", *OPERATION_FIELDS}
    if review_approval:
        if review_write or approval_write:
            raise unavailable()
        expected_protocol = REVIEW_APPROVAL_BOOTSTRAP
        fields.add("approvalIntent")
    if (set(profile) != fields
            or profile["protocol"] != expected_protocol
            or scope_key(profile["scope"]) != scope_key(scope)
            or profile["launcher"] != expected_launcher or not matches(HEX64, profile["instance"])
            or not matches(HEX64, profile["profileSha256"])):
        raise unavailable()
    valid_binding(profile["binding"])
    valid_head(profile["predecessor"])
    max_version = 2**64 - (5 if review_approval else 3)
    if profile["predecessor"]["position"] != "0" or int(profile["predecessor"]["version"]) > max_version:
        raise unavailable()
    valid_review_seed(profile["seed"], approval_write)
    if review_approval:
        valid_approval_intent(profile)
    return profile


def valid_review_seed(seed, approval=False):
    fields = {"operationId", "authorityId", "action", "requestDigest"}
    if approval:
        fields.add("revision")
    if (not isinstance(seed, dict) or set(seed) != fields or seed["action"] != ("approve" if approval else "review")
            or not matches(UUID4, seed["operationId"])
            or not all(matches(HEX64, seed[field]) for field in ("authorityId", "requestDigest"))
            or (approval and not matches(REVISION_ID, seed["revision"]))):
        raise unavailable()


def campaign_revision_authority_id(scope, campaign_scope, operation_id):
    values = ("posta/campaign-revision/authority/v1", scope["installationId"], scope["storeId"],
              *(campaign_scope[field] for field in CAMPAIGN_SCOPE_FIELDS), operation_id)
    return hashlib.sha256(json.dumps(values, separators=(",", ":")).encode("ascii")).hexdigest()


def derive_approval_seed(scope, intent, revision):
    operation_id = intent["operationId"]
    scoped_values = (*(intent[field] for field in CAMPAIGN_SCOPE_FIELDS), operation_id)
    digest_values = ("posta/campaign-revision/request/v1", *scoped_values, "approve", revision)
    return {"action": "approve", "operationId": operation_id, "revision": revision,
            "authorityId": campaign_revision_authority_id(scope, intent, operation_id),
            "requestDigest": hashlib.sha256(json.dumps(digest_values, separators=(",", ":")).encode("ascii")).hexdigest()}


def valid_approval_intent(profile):
    intent, seed = profile["approvalIntent"], profile["seed"]
    if (not isinstance(intent, dict)
            or set(intent) != {"action", "operationId", "parentReviewOperationId", *CAMPAIGN_SCOPE_FIELDS}
            or intent["action"] != "approve" or not matches(UUID4, intent["operationId"])
            or intent["operationId"] == seed["operationId"] or intent["parentReviewOperationId"] != seed["operationId"]
            or not all(matches(REVISION_ID, intent[field]) for field in CAMPAIGN_SCOPE_FIELDS)
            or seed["authorityId"] != campaign_revision_authority_id(profile["scope"], intent, seed["operationId"])):
        raise unavailable()


def operation_bootstrap_digest(profile):
    return hashlib.sha256(canonical(profile)).hexdigest()


class OperationAuthority:
    """Volatile simulator state for one prebooted review, never a SQLite assertion."""

    def __init__(self, profile):
        self.expected = {field: profile[field] for field in OPERATION_FIELDS}
        self.state = "ABSENT"
        self.successor = None

    def reply(self, request, elected):
        op = request.get("op")
        expected = {"protocol", "op", "challenge", *OPERATION_FIELDS}
        if op == "confirmOperation":
            expected.add("successor")
        elif op not in ("reserveOperation", "observeOperation"):
            raise unavailable()
        if (set(request) != expected or elected != self.expected["binding"]
                or any(request[field] != value for field, value in self.expected.items())):
            raise unavailable()
        if op == "reserveOperation":
            if self.state == "ABSENT":
                self.state = "PREPARED"
        elif op == "confirmOperation":
            successor, predecessor = request["successor"], self.expected["predecessor"]
            valid_head(successor)
            if (self.state == "ABSENT" or int(successor["position"]) != int(predecessor["position"]) + 1
                    or int(successor["version"]) != int(predecessor["version"]) + 2
                    or (self.successor is not None and successor != self.successor)):
                raise unavailable()
            if self.state == "PREPARED":
                self.successor = successor
                self.state = "CONFIRMED"
        return {
            "protocol": OPERATION_PROTOCOL, "op": op, "challenge": request["challenge"],
            **self.expected, "state": self.state, "successor": self.successor,
            "transport": "RESPONSE_RECEIVED", "simulatorOnly": True, "sqliteCommitVerified": False,
        }


class ReviewApprovalPreparation:
    """Two typed slots in the original CAS, with separate confirmation proofs."""

    def __init__(self, profile, confirmation_sink=None):
        self.context = {field: profile[field] for field in OPERATION_CONTEXT_FIELDS}
        self.review = OperationAuthority(profile)
        self.intent = profile["approvalIntent"]
        self.review_proof = None
        self.approval = None
        self.approval_grant = None
        self.approval_proof = None
        self.confirmation_sink = confirmation_sink

    def reply(self, request, may_elect, elected):
        op = request["op"]
        if op == "prepareApproval" and not may_elect:
            return self.prepare_approval(request)
        if op == "observePreparedApproval" and not may_elect:
            return self.observe_prepared_approval(request)
        if op in ("armApproval", "confirmApproval", "observeApproval") and not may_elect:
            return self.approval_write_reply(request)
        if (op == "reserveReview" and may_elect) or (op == "observeReview" and not may_elect):
            expected = {"protocol", "op", "challenge", *OPERATION_FIELDS}
            if set(request) != expected:
                raise unavailable()
            transition = "reserveOperation" if may_elect else "observeOperation"
            result = self.review.reply({**request, "protocol": OPERATION_PROTOCOL, "op": transition}, elected)
            return {**result, "protocol": REVIEW_APPROVAL_PROTOCOL, "op": op}
        if op != "confirmReview" or may_elect:
            raise unavailable()
        return self.confirm_review(request, elected)

    def confirm_review(self, request, elected):
        proof_fields = ("grantId", "sessionId", "proofDigest", "receipt", "successor")
        if (set(request) != {"protocol", "op", "challenge", *OPERATION_FIELDS, *proof_fields}
                or not matches(HEX64, request["grantId"]) or not matches(HEX32, request["sessionId"])
                or not matches(HEX64, request["proofDigest"])):
            raise unavailable()
        proof = {field: request[field] for field in proof_fields}
        receipt = proof["receipt"]
        expected_receipt = {field: self.intent[field] for field in CAMPAIGN_SCOPE_FIELDS}
        expected_receipt.update(self.review.expected["seed"], status=201)
        if (not isinstance(receipt, dict) or set(receipt) != {*expected_receipt, "revision"}
                or any(receipt[field] != value for field, value in expected_receipt.items())
                or not matches(REVISION_ID, receipt["revision"])
                or (self.review_proof is not None and proof != self.review_proof)):
            raise unavailable()
        inner = {key: request[key] for key in ("challenge", *OPERATION_FIELDS)}
        confirmed = self.review.reply({**inner, "protocol": OPERATION_PROTOCOL, "op": "confirmOperation",
                                       "successor": proof["successor"]}, elected)
        # The credentialed fixture peer supplies this projection. The CAS has no SQLite handle.
        self.review_proof = proof
        return {**confirmed, **proof, "protocol": REVIEW_APPROVAL_PROTOCOL, "op": request["op"]}

    def prepare_approval(self, request):
        fields = {"protocol", "op", "challenge", *OPERATION_CONTEXT_FIELDS,
                  "sessionId", "parentReviewOperationId", "predecessor", "seed"}
        if (set(request) != fields or self.review.state != "CONFIRMED" or self.review_proof is None
                or self.approval is not None or any(request[field] != value for field, value in self.context.items())
                or request["sessionId"] != self.review_proof["sessionId"]
                or request["parentReviewOperationId"] != self.intent["parentReviewOperationId"]
                or request["predecessor"] != self.review.successor):
            raise unavailable()
        seed = derive_approval_seed(self.context["scope"], self.intent, self.review_proof["receipt"]["revision"])
        if request["seed"] != seed:
            raise unavailable()
        self.approval = {"seed": seed, "predecessor": self.review.successor, "state": "PREPARED"}
        return self.prepared_approval_status(request)

    def check_approval_frame(self, request, extra_fields=()):
        fields = {"protocol", "op", "challenge", *OPERATION_CONTEXT_FIELDS,
                  "sessionId", "parentGrantId", "parentProofDigest", "predecessor", "seed", *extra_fields}
        if (set(request) != fields or self.review.state != "CONFIRMED" or self.approval is None
                or any(request[field] != value for field, value in self.context.items())
                or request["sessionId"] != self.review_proof["sessionId"]
                or request["parentGrantId"] != self.review_proof["grantId"]
                or request["parentProofDigest"] != self.review_proof["proofDigest"]
                or any(request[field] != self.approval[field] for field in ("predecessor", "seed"))):
            raise unavailable()

    def observe_prepared_approval(self, request):
        self.check_approval_frame(request)
        if self.approval["state"] != "PREPARED":
            raise unavailable()
        return self.prepared_approval_status(request)

    def approval_write_reply(self, request):
        op = request["op"]
        if op == "armApproval":
            self.check_approval_frame(request, ("grantId",))
            if (self.approval["state"] != "PREPARED" or self.approval_grant is not None
                    or not matches(HEX64, request["grantId"]) or request["grantId"] == request["parentGrantId"]):
                raise unavailable()
            self.approval_grant = request["grantId"]
            return self.prepared_approval_status(request)
        fields = ("grantId", "successor", "proofDigest", "receipt")
        self.check_approval_frame(request, fields)
        if (self.approval_grant is None or request["grantId"] != self.approval_grant
                or not matches(HEX64, request["proofDigest"])):
            raise unavailable()
        proof = {field: request[field] for field in fields}
        successor, predecessor = proof["successor"], self.approval["predecessor"]
        valid_head(successor)
        if (int(successor["position"]) != int(predecessor["position"]) + 1
                or int(successor["version"]) != int(predecessor["version"]) + 2):
            raise unavailable()
        self.check_approval_receipt(proof["receipt"])
        if self.approval_proof is not None:
            if self.approval_proof != proof:
                raise unavailable()
        elif op == "confirmApproval":
            if self.confirmation_sink is not None:
                packet = {"protocol": CONFIRMED_APPROVAL,
                          **{field: request[field] for field in OPERATION_CONTEXT_FIELDS},
                          "predecessor": predecessor, "seed": request["seed"],
                          "successor": successor, "receipt": proof["receipt"]}
                self.confirmation_sink(packet)
            self.approval_proof = proof
            self.approval["state"] = "CONFIRMED"
        else:
            raise unavailable()
        return {**self.prepared_approval_status(request), "successor": successor}

    def check_approval_receipt(self, receipt):
        if not isinstance(receipt, dict) or set(receipt) != {"status", "approvalId", "revision", "rejectCode"}:
            raise unavailable()
        if receipt["status"] == 200:
            if (not matches(UUID4, receipt["approvalId"]) or receipt["revision"] != self.approval["seed"]["revision"]
                    or receipt["rejectCode"] is not None):
                raise unavailable()
        elif (receipt["status"] != 409 or receipt["approvalId"] is not None or receipt["revision"] is not None
              or receipt["rejectCode"] not in ("campaign_ineligible", "revision_obsolete", "approval_invalidated",
                                               "approval_window_expired")):
            raise unavailable()

    def prepared_approval_status(self, request):
        return {**request, **self.approval, "successor": None, "scopeAvailable": False,
                "transport": "RESPONSE_RECEIVED", "simulatorOnly": True, "sqliteCommitVerified": False}


class ActivationAttestation:
    """One observer-only transition from staged to finalized in the original CAS."""

    def __init__(self, profile):
        self.expected = {key: profile[key] for key in ATTESTATION_FIELDS}
        self.staged = None
        self.finalized = False

    def reply(self, request):
        op = request.get("op")
        fields = {"protocol", "op", "challenge", "intentSha256", *ATTESTATION_FIELDS}
        if op == "finalizeActivation":
            fields.add("witness")
        elif op != "stageActivation":
            raise unavailable()
        if (set(request) != fields or self.finalized
                or any(request[key] != value for key, value in self.expected.items())
                or not matches(HEX64, request["intentSha256"])):
            raise unavailable()
        if op == "stageActivation":
            if self.staged is not None:
                raise unavailable()
            self.staged = (request["intentSha256"], secrets.token_hex(32))
        else:
            if self.staged != (request["intentSha256"], request["witness"]):
                raise unavailable()
            self.finalized = True
        return {
            **request, "witness": self.staged[1], "transport": "RESPONSE_RECEIVED",
            "state": "FINALIZED" if self.finalized else "STAGED",
        }


class BindingAuthority:
    """One CAS store shared by both roles. The observer can never elect a binding."""

    def __init__(self, scope, operation_bootstrap=None, operation_attestation=False, review_write=False,
                 confirmation_sink=None):
        self.scope = scope_key(scope)
        self.winner = None
        self.seen = set()
        self.expected_binding = operation_bootstrap["binding"] if operation_bootstrap is not None else None
        review_approval = (operation_bootstrap is not None
                           and operation_bootstrap.get("protocol") == REVIEW_APPROVAL_BOOTSTRAP)
        if confirmation_sink is not None and not review_approval:
            raise unavailable()
        self.review_approval = ReviewApprovalPreparation(operation_bootstrap, confirmation_sink) if review_approval else None
        self.operation = OperationAuthority(operation_bootstrap) if operation_bootstrap and not review_approval else None
        self.attestation = ActivationAttestation(operation_bootstrap) if operation_attestation else None
        self.review_write = review_write
        self.review_commit = None

    def spend_challenge(self, challenge):
        if not matches(HEX32, challenge) or challenge in self.seen or len(self.seen) >= MAX_CHALLENGES:
            raise unavailable()
        self.seen.add(challenge)

    def write_review_reply(self, request):
        op = request["op"]
        if op == "observeWriteReview":
            observed = self.operation.reply({**request, "protocol": OPERATION_PROTOCOL, "op": "observeOperation"},
                                            self.winner)
            return {**observed, "protocol": REVIEW_WRITE_PROTOCOL, "op": op}
        if op not in ("confirmCommittedReview", "observeCommittedReview"):
            raise unavailable()
        fields = ("grantId", "sessionId", "proofDigest", "successor")
        if (set(request) != {"protocol", "op", "challenge", *OPERATION_FIELDS, *fields}
                or not matches(HEX64, request["grantId"]) or not matches(HEX32, request["sessionId"])
                or not matches(HEX64, request["proofDigest"])):
            raise unavailable()
        proof = {field: request[field] for field in fields}
        if self.review_commit is not None and self.review_commit != proof:
            raise unavailable()
        valid_head(proof["successor"])
        inner = {key: request[key] for key in ("challenge", *OPERATION_FIELDS)}
        if op == "confirmCommittedReview":
            result = self.operation.reply({**inner, "protocol": OPERATION_PROTOCOL,
                                           "op": "confirmOperation", "successor": proof["successor"]}, self.winner)
            self.review_commit = proof
        else:
            if self.review_commit is None:
                raise unavailable()
            result = self.operation.reply({**inner, "protocol": OPERATION_PROTOCOL, "op": "observeOperation"}, self.winner)
        if result["state"] != "CONFIRMED" or result["successor"] != proof["successor"]:
            raise unavailable()
        return {**result, **proof, "protocol": REVIEW_WRITE_PROTOCOL, "op": op}

    def reply(self, request, may_elect):
        operation = request.get("op")
        challenge = request.get("challenge")
        protocol = request.get("protocol")
        if protocol == ATTESTATION_PROTOCOL:
            if may_elect or self.attestation is None or self.winner != self.expected_binding:
                raise unavailable()
            self.spend_challenge(challenge)
            return self.attestation.reply(request)
        if protocol == REVIEW_APPROVAL_PROTOCOL:
            if (self.review_approval is None or self.attestation is None or not self.attestation.finalized
                    or self.winner != self.expected_binding):
                raise unavailable()
            self.spend_challenge(challenge)
            return self.review_approval.reply(request, may_elect, self.winner)
        if protocol == REVIEW_WRITE_PROTOCOL:
            if (self.review_approval is not None or may_elect or not self.review_write
                    or self.attestation is None or not self.attestation.finalized):
                raise unavailable()
            self.spend_challenge(challenge)
            return self.write_review_reply(request)
        if protocol == OPERATION_PROTOCOL:
            if self.operation is None:
                raise unavailable()
            if self.attestation is None:
                if not may_elect:
                    raise unavailable()
            elif not self.attestation.finalized or operation not in (
                ("reserveOperation", "observeOperation") if may_elect else ("observeOperation",)
            ):
                raise unavailable()
            self.spend_challenge(challenge)
            return self.operation.reply(request, self.winner)
        expected = {"protocol", "op", "challenge", "scope"}
        if operation == "electBinding" and may_elect:
            expected.add("binding")
        elif operation != "observeBinding":
            raise unavailable()
        if (set(request) != expected or request["protocol"] != PROTOCOL
                or scope_key(request["scope"]) != self.scope):
            raise unavailable()
        self.spend_challenge(challenge)

        state = "ELECTED"
        if operation == "electBinding":
            proposed = request["binding"]
            valid_binding(proposed)
            if self.winner is None:
                if self.expected_binding is not None and proposed != self.expected_binding:
                    raise unavailable()
                self.winner = proposed
            elif proposed != self.winner:
                state = "CONFLICT"
        elif self.winner is None:
            state = "ABSENT"

        return {
            "protocol": PROTOCOL, "op": operation, "challenge": challenge, "scope": request["scope"],
            "transport": "RESPONSE_RECEIVED", "state": state, "winner": self.winner,
        }


def serve(elect_fd, observe_fd, ready_fd, elect_pid, observe_pid, scope,
          operation_bootstrap_fd=None, expected_bootstrap_digest=None, operation_attestation=False,
          review_write=False, approval_write=False, review_approval=False, confirmation_sink_fd=None):
    fixture_required()
    if (min(elect_fd, observe_fd, ready_fd) < 3 or len({elect_fd, observe_fd, ready_fd}) != 3
            or min(elect_pid, observe_pid) <= 1 or elect_pid == observe_pid
            or os.fstat(elect_fd).st_ino == os.fstat(observe_fd).st_ino
            or not stat.S_ISFIFO(os.fstat(ready_fd).st_mode)):
        raise unavailable()
    operation_bootstrap = None
    if ((operation_bootstrap_fd is None) != (expected_bootstrap_digest is None)
            or (operation_attestation and operation_bootstrap_fd is None)
            or (review_write and not operation_attestation) or (approval_write and not review_write)
            or (review_approval and (not operation_attestation or review_write or approval_write))
            or (confirmation_sink_fd is not None and (not review_approval or confirmation_sink_fd != 10
                or confirmation_sink_fd in (elect_fd, observe_fd, ready_fd, operation_bootstrap_fd)))):
        raise unavailable()
    if operation_bootstrap_fd is not None:
        if (operation_bootstrap_fd in (elect_fd, observe_fd, ready_fd) or elect_pid != os.getppid()
                or not matches(HEX64, expected_bootstrap_digest)):
            raise unavailable()
        try:
            launcher_pid, _ = process_identity(elect_pid)
            operation_bootstrap = read_operation_bootstrap(operation_bootstrap_fd, scope, launcher_pid, review_write,
                                                           approval_write, review_approval)
            if operation_bootstrap_digest(operation_bootstrap) != expected_bootstrap_digest:
                raise unavailable()
        finally:
            os.close(operation_bootstrap_fd)
    with ExitStack() as owned:
        confirmation_sink = None
        if confirmation_sink_fd is not None:
            endpoint = private_endpoint(confirmation_sink_fd, owned)
            node_pid = process_identity(elect_pid)[0]
            independent_pid = process_identity(node_pid)[0]
            expected_sink_peer = (independent_pid, os.getuid(), os.getgid())
            if (independent_pid <= 1 or CREDENTIAL.unpack(endpoint.getsockopt(
                    socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIAL.size)) != expected_sink_peer):
                raise unavailable()
            confirmation_sink = lambda packet: confirmed_approval_sink(endpoint, expected_sink_peer, packet)
        authority = BindingAuthority(scope, operation_bootstrap, operation_attestation,
                                     review_write, confirmation_sink)
        selector = owned.enter_context(selectors.DefaultSelector())
        peer_fds = []
        for fd, pid, may_elect in ((elect_fd, elect_pid, True), (observe_fd, observe_pid, False)):
            connection = private_endpoint(fd, owned)
            pidfd = os.pidfd_open(pid)
            owned.callback(os.close, pidfd)
            peer_fds.append(pidfd)
            selector.register(pidfd, selectors.EVENT_READ)
            peer = (pid, os.getuid(), os.getgid())
            selector.register(connection, selectors.EVENT_READ, (peer, may_elect))

        # Readiness reports setup and liveness at this check. Each request
        # still authenticates its sender and checks both peers again.
        with os.fdopen(ready_fd, "wb", buffering=0) as ready:
            if select.select(peer_fds, [], [], 0)[0]:
                raise unavailable()
            ready.write(b"1")

        while True:
            events = selector.select()
            if any(key.data is None for key, _ in events):
                raise unavailable()
            for key, _ in events:
                peer, may_elect = key.data
                request = credentialled_packet(key.fileobj, peer)
                if select.select(peer_fds, [], [], 0)[0]:
                    raise unavailable()
                reply = canonical(authority.reply(request, may_elect))
                if (select.select(peer_fds, [], [], 0)[0]
                        or len(reply) > LIMIT or key.fileobj.send(reply) != len(reply)):
                    raise unavailable()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--elect-fd", type=int, required=True)
    parser.add_argument("--observe-fd", type=int, required=True)
    parser.add_argument("--ready-fd", type=int, required=True)
    parser.add_argument("--elect-pid", type=int, required=True)
    parser.add_argument("--observe-pid", type=int, required=True)
    parser.add_argument("--operation-bootstrap-fd", type=int)
    parser.add_argument("--operation-bootstrap-sha256")
    parser.add_argument("--operation-attestation", action="store_true")
    parser.add_argument("--review-write", action="store_true")
    parser.add_argument("--approval-write", action="store_true")
    parser.add_argument("--review-approval", action="store_true")
    parser.add_argument("--confirmation-sink-fd", type=int)
    for field in SCOPE_FIELDS:
        parser.add_argument(f"--{field}", required=True)
    args = parser.parse_args()
    try:
        serve(args.elect_fd, args.observe_fd, args.ready_fd, args.elect_pid, args.observe_pid,
              {field: getattr(args, field) for field in SCOPE_FIELDS},
              args.operation_bootstrap_fd, args.operation_bootstrap_sha256, args.operation_attestation,
              args.review_write, args.approval_write, args.review_approval, args.confirmation_sink_fd)
    except (OSError, ValueError, RuntimeError, RecursionError):
        return 1
    return 1


if __name__ == "__main__":
    sys.exit(main())
