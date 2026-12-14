#!/usr/bin/python3
"""Dedicated Linux fixture FD6 handshake. No domain or scope operations."""

from contextlib import ExitStack
import fcntl
import hashlib
import hmac
import importlib.util
import json
import os
import re
from pathlib import Path
import secrets
import select
import socket
import stat
import subprocess
import sys
import time


SPEC = importlib.util.spec_from_file_location("receipt_fixture_peer",
    Path(__file__).with_name("posta-receipt-binding-peer-fixture.py"))
BRIDGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BRIDGE)
AUTHORITY = BRIDGE.PROTOCOL
PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_SUPERVISOR_FD6_V2"
REVIEW_PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_GRANT_FD6_V1"
REVIEW_WRITE_PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_WRITE_GRANT_FD6_V1"
APPROVAL_WRITE_PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_APPROVAL_WRITE_GRANT_FD6_V1"
REVIEW_APPROVAL_PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_APPROVAL_PREPARE_FD6_V4"
APPROVAL_INSPECTION_PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_APPROVAL_INSPECTION_GRANT_FD6_V4"
APPROVAL_CONTINUATION_PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_APPROVAL_WRITE_GRANT_FD6_V4"
REVIEW_TTL_MS = 5000
APPROVAL_INSPECTION_TTL_MS = 5000
DIRECTORY = BRIDGE.ACTIVATION_DIRECTORY
ACTIVATION_SIGNAL_PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_COMPLETE_V1"
TERMINAL = "POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_TERMINAL_V2"
INTENT = "POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_INTENT_V2"
CUSTODY_RO = "POSTA_CLOSED_E2_CUSTODY_RO_V1"
TERMINAL_RO = "POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_TERMINAL_V3"
INTENT_RO = "POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_INTENT_V3"
PIN_FIELDS = ("dev", "ino", "mode", "uid", "gid", "nlink")
MAX_ARTIFACT = 32768
PROFILE = {"schemaVersion": "0019", "possibleKind": "campaign-revision",
           "queryOnly": True, "snapshotOnly": True, "scopeAvailable": False, "leaseObserved": True}


def startup_profile(compound, approval_write, review_approval=False):
    profile = AUTHORITY.parse_frame(sys.stdin.buffer.readline(AUTHORITY.LIMIT + 1))
    fields = {"scope", "instance", "nodePid", "authorityPid", "nodeStart", "authorityStart", "bridgeStart", "pin"}
    if compound:
        fields.update(("compoundBinding", "compoundPredecessor", "compoundSeed", "compoundSessionId"))
    if review_approval:
        fields.add("approvalIntent")
    if (set(profile) != fields
            or not all(AUTHORITY.matches(AUTHORITY.UINT64, profile[field])
                       for field in ("nodeStart", "authorityStart", "bridgeStart"))
            or not AUTHORITY.matches(AUTHORITY.HEX64, profile["instance"])
            or not all(type(profile[field]) is int and profile[field] > 1
                       for field in ("nodePid", "authorityPid"))):
        raise AUTHORITY.unavailable()
    AUTHORITY.scope_key(profile["scope"])
    pin = profile["pin"]
    pin_fields = {"activationDirectory", "leaseSlot", "profileSha256"}
    if (not isinstance(pin, dict) or set(pin) not in (pin_fields, pin_fields | {"leaseProfile"})
            or type(pin["leaseSlot"]) is not int or not 3 <= pin["leaseSlot"] < 2**20
            or not AUTHORITY.matches(AUTHORITY.HEX64, pin["profileSha256"])):
        raise AUTHORITY.unavailable()
    if "leaseProfile" in pin and (not compound or pin["leaseProfile"] != CUSTODY_RO):
        raise AUTHORITY.unavailable()
    if compound:
        AUTHORITY.valid_binding(profile["compoundBinding"])
        AUTHORITY.valid_head(profile["compoundPredecessor"])
        AUTHORITY.valid_review_seed(profile["compoundSeed"], approval_write)
        if not AUTHORITY.matches(AUTHORITY.HEX32, profile["compoundSessionId"]):
            raise AUTHORITY.unavailable()
    if review_approval:
        AUTHORITY.valid_approval_intent({**review_operation(profile), "approvalIntent": profile["approvalIntent"]})
    return profile


def pin_stat(value):
    return {field: str(getattr(value, f"st_{field}")) for field in PIN_FIELDS}


def stamp(value):
    return (pin_stat(value), value.st_size, value.st_mtime_ns, value.st_ctime_ns)


def activation_dir(profile):
    directory = os.fstat(DIRECTORY)
    flags = fcntl.fcntl(DIRECTORY, fcntl.F_GETFL)
    path = os.readlink(f"/proc/self/fd/{DIRECTORY}")
    if (not stat.S_ISDIR(directory.st_mode) or stat.S_IMODE(directory.st_mode) != 0o700
            or flags & os.O_ACCMODE != os.O_RDONLY or not flags & os.O_DIRECTORY
            or not flags & os.O_NOFOLLOW or (directory.st_uid, directory.st_gid) != (os.getuid(), os.getgid())
            or not os.path.isabs(path) or not path.endswith(".activation")
            or os.path.realpath(path) != path
            or pin_stat(directory) != profile["pin"]["activationDirectory"]
            or stamp(directory) != stamp(os.stat(path, follow_symlinks=False))):
        raise AUTHORITY.unavailable()
    return path, stamp(directory)


def read_artifact(name):
    descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=DIRECTORY)
    with os.fdopen(descriptor, "rb") as source:
        image = os.fstat(descriptor)
        if (not stat.S_ISREG(image.st_mode) or stat.S_IMODE(image.st_mode) != 0o400
                or image.st_nlink != 1 or (image.st_uid, image.st_gid) != (os.getuid(), os.getgid())
                or not 0 < image.st_size <= MAX_ARTIFACT):
            raise AUTHORITY.unavailable()
        raw = source.read(MAX_ARTIFACT + 1)
        if (len(raw) != image.st_size or not raw.endswith(b"\n")
                or stamp(image) != stamp(os.fstat(descriptor))
                or stamp(image) != stamp(os.stat(name, dir_fd=DIRECTORY, follow_symlinks=False))):
            raise AUTHORITY.unavailable()
    value = json.loads(raw, object_pairs_hook=AUTHORITY.pairs, parse_constant=AUTHORITY.reject_constant)
    if not isinstance(value, dict) or not AUTHORITY.matches(AUTHORITY.HEX64, value.get("mac")):
        raise AUTHORITY.unavailable()
    return value, hashlib.sha256(raw).hexdigest(), stamp(image)


FLOCK = re.compile(r"lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+-?\d+\s+([0-9a-f]+):([0-9a-f]+):(\d+)\s+0 EOF")


def observe_lease(profile, path):
    node, slot = profile["nodePid"], profile["pin"]["leaseSlot"]
    custody_ro = profile["pin"].get("leaseProfile") == CUSTODY_RO
    remote = f"/proc/{node}/fd/{slot}"
    image = os.stat("lease", dir_fd=DIRECTORY, follow_symlinks=False)
    if (not stat.S_ISREG(image.st_mode) or stat.S_IMODE(image.st_mode) != 0o600 or image.st_nlink != 1
            or (custody_ro and image.st_size != 0)
            or (image.st_uid, image.st_gid) != (os.getuid(), os.getgid())
            or os.readlink(remote) != os.path.join(path, "lease")
            or stamp(image) != stamp(os.stat(remote))):
        raise AUTHORITY.unavailable()
    with open(f"/proc/{node}/fdinfo/{slot}", "r", encoding="ascii") as info:
        wire = info.read(8193)
    if len(wire) > 8192:
        raise AUTHORITY.unavailable()
    lines = wire.splitlines()
    flags = [line.split()[1] for line in lines if re.fullmatch(r"flags:\s+[0-7]+", line)]
    locks = [lock for line in lines if (lock := FLOCK.fullmatch(line))]
    mode = os.O_RDONLY if custody_ro else os.O_RDWR
    if (len(flags) != 1 or int(flags[0], 8) & (os.O_ACCMODE | os.O_PATH) != mode
            or len(locks) != 1):
        raise AUTHORITY.unavailable()
    major, minor, ino = locks[0].groups()
    if ((int(major, 16), int(minor, 16), int(ino)) != (os.major(image.st_dev), os.minor(image.st_dev), image.st_ino)
            or os.readlink(remote) != os.path.join(path, "lease")
            or stamp(image) != stamp(os.stat(remote))
            or stamp(image) != stamp(os.stat("lease", dir_fd=DIRECTORY, follow_symlinks=False))):
        raise AUTHORITY.unavailable()
    lease = {"path": os.path.join(path, "lease"), **pin_stat(image)}
    if custody_ro:
        lease["leaseProfile"] = CUSTODY_RO
    return lease, stamp(image)


def activation_chain(profile):
    path, directory = activation_dir(profile)
    intent, intent_sha, intent_stamp = read_artifact("activate-intent.json")
    terminal, terminal_sha, terminal_stamp = read_artifact("activate-terminal.json")
    lease, lease_stamp = observe_lease(profile, path)
    common = {"bindingInstance": profile["instance"], "profileSha256": profile["pin"]["profileSha256"]}
    terminal_fields = {"protocol", "intentSha256", "main", "mac", *common, "e2MaterialsSha256", "handoverSha256"}
    intent_fields = {"protocol", "lease", "genesisPin", "backupPin", "externalPin", "genesis", "mac",
                     *common, "e2MaterialsSha256", "handoverSha256"}
    custody_ro = profile["pin"].get("leaseProfile") == CUSTODY_RO
    if (set(intent) != intent_fields or set(terminal) != terminal_fields
            or intent["protocol"] != (INTENT_RO if custody_ro else INTENT)
            or terminal["protocol"] != (TERMINAL_RO if custody_ro else TERMINAL)
            or terminal["intentSha256"] != intent_sha or intent["lease"] != lease
            or any(item[field] != expected for item in (intent, terminal) for field, expected in common.items())
            or any(terminal[field] != intent[field] for field in ("e2MaterialsSha256", "handoverSha256"))):
        raise AUTHORITY.unavailable()
    main, genesis = terminal["main"], intent["genesisPin"]
    if (not isinstance(main, dict) or set(main) != set(PIN_FIELDS) or not isinstance(genesis, dict)
            or main["mode"] != str(stat.S_IFREG | 0o600) or genesis.get("mode") != str(stat.S_IFREG | 0o444)
            or any(main[field] != genesis.get(field) for field in ("dev", "ino", "uid", "gid", "nlink"))
            or (main["uid"], main["gid"], main["nlink"]) != (str(os.getuid()), str(os.getgid()), "1")):
        raise AUTHORITY.unavailable()
    winner = {"bindingSha256": terminal_sha, "mainDev": main["dev"], "mainIno": main["ino"],
              "e2MaterialsSha256": terminal["e2MaterialsSha256"], "handoverSha256": terminal["handoverSha256"]}
    AUTHORITY.valid_binding(winner)
    if activation_dir(profile) != (path, directory):
        raise AUTHORITY.unavailable()
    evidence = None
    if "compoundBinding" in profile:
        predecessor = intent["genesis"]
        AUTHORITY.valid_head(predecessor)
        if winner != profile["compoundBinding"] or predecessor != profile["compoundPredecessor"]:
            raise AUTHORITY.unavailable()
        evidence = {"scope": profile["scope"], "instance": profile["instance"], "binding": winner,
                    "intentSha256": intent_sha, "profileSha256": common["profileSha256"], "predecessor": predecessor}
    return winner, (directory, intent_stamp, terminal_stamp, lease_stamp), evidence


def attest_activation(observer, authority_cred, evidence, reprove):
    def exchange(op, **fields):
        reprove()
        request = {"protocol": AUTHORITY.ATTESTATION_PROTOCOL, "op": op, "challenge": secrets.token_hex(16),
                   **evidence, **fields}
        outgoing = AUTHORITY.canonical(request)
        if observer.send(outgoing) != len(outgoing):
            raise AUTHORITY.unavailable()
        reply = AUTHORITY.credentialled_packet(observer, authority_cred)
        if (set(reply) != {*request, "state", "transport", "witness"}
                or any(reply[key] != value for key, value in request.items())
                or reply["transport"] != "RESPONSE_RECEIVED"
                or reply["state"] != ("STAGED" if op == "stageActivation" else "FINALIZED")
                or not AUTHORITY.matches(AUTHORITY.HEX64, reply["witness"])):
            raise AUTHORITY.unavailable()
        reprove()
        return reply["witness"]

    witness = exchange("stageActivation")
    exchange("finalizeActivation", witness=witness)


def review_operation(profile):
    return {"instance": profile["instance"], "scope": profile["scope"],
            "binding": profile["compoundBinding"], "profileSha256": profile["pin"]["profileSha256"],
            "predecessor": profile["compoundPredecessor"], "seed": profile["compoundSeed"]}


def grant_review(request, profile, observer, authority_cred, reprove, review_write, review_approval=False):
    deadline = time.monotonic_ns() + REVIEW_TTL_MS * 1_000_000
    operation = review_operation(profile)
    authority_protocol = AUTHORITY.REVIEW_WRITE_PROTOCOL if review_write else AUTHORITY.OPERATION_PROTOCOL
    authority_op = "observeWriteReview" if review_write else "observeOperation"
    if review_approval:
        authority_protocol, authority_op = AUTHORITY.REVIEW_APPROVAL_PROTOCOL, "observeReview"
    observe = {"protocol": authority_protocol, "op": authority_op, "challenge": secrets.token_hex(16), **operation}
    outgoing = AUTHORITY.canonical(observe)
    if observer.send(outgoing) != len(outgoing):
        raise AUTHORITY.unavailable()
    observed = AUTHORITY.credentialled_packet(observer, authority_cred)
    expected = {**observe, "state": "PREPARED", "successor": None, "transport": "RESPONSE_RECEIVED",
                "simulatorOnly": True, "sqliteCommitVerified": False}
    if AUTHORITY.canonical(observed) != AUTHORITY.canonical(expected):
        raise AUTHORITY.unavailable()
    reprove()
    privilege = ({"inspectionOnly": False, "fixtureWriteOnly": True, "wallUnixNs": str(time.time_ns())}
                 if review_write else {"inspectionOnly": True})
    response = {**request, **operation, "grantId": secrets.token_hex(32), "kind": "campaign-revision",
                "ttlMs": REVIEW_TTL_MS, "scopeAvailable": False, **privilege}
    if time.monotonic_ns() >= deadline:
        raise AUTHORITY.unavailable()
    return response


def review_commit_reply(request, issued, profile, observer, authority_cred, reprove, approval_write):
    fields = {"protocol", "op", "scope", "challenge", "sessionId", "grantId", "successor", "proofDigest"}
    protocol = APPROVAL_WRITE_PROTOCOL if approval_write else REVIEW_WRITE_PROTOCOL
    ops = (("confirmCommittedApproval", "observeCommittedApproval") if approval_write
           else ("confirmCommittedReview", "observeCommittedReview"))
    if (set(request) != fields or request["protocol"] != protocol or request["op"] not in ops
            or any(request[field] != issued[field] for field in ("scope", "sessionId", "grantId"))
            or not AUTHORITY.matches(AUTHORITY.HEX32, request["challenge"])
            or not AUTHORITY.matches(AUTHORITY.HEX64, request["proofDigest"])):
        raise AUTHORITY.unavailable()
    successor = request["successor"]
    AUTHORITY.valid_head(successor)
    pre = profile["compoundPredecessor"]
    if (int(successor["position"]) != int(pre["position"]) + 1
            or int(successor["version"]) != int(pre["version"]) + 2):
        raise AUTHORITY.unavailable()
    reprove()
    confirm = {**review_operation(profile), "protocol": AUTHORITY.REVIEW_WRITE_PROTOCOL,
               "op": "confirmCommittedReview" if request["op"] == ops[0] else "observeCommittedReview",
               "challenge": secrets.token_hex(16), "sessionId": request["sessionId"],
               "grantId": request["grantId"], "successor": successor, "proofDigest": request["proofDigest"]}
    outgoing = AUTHORITY.canonical(confirm)
    if observer.send(outgoing) != len(outgoing):
        raise AUTHORITY.unavailable()
    result = AUTHORITY.credentialled_packet(observer, authority_cred)
    tags = {"state": "CONFIRMED", "transport": "RESPONSE_RECEIVED", "simulatorOnly": True, "sqliteCommitVerified": False}
    if AUTHORITY.canonical(result) != AUTHORITY.canonical({**confirm, **tags}):
        raise AUTHORITY.unavailable()
    reprove()
    return AUTHORITY.canonical({**request, **tags})


def review_approval_reply(request, issued, profile, observer, authority_cred, reprove, confirmed, prepared):
    fields = {"protocol", "op", "scope", "challenge", "sessionId", "grantId", "successor", "proofDigest"}
    op = request.get("op")
    if op == "confirmCommittedReview":
        fields.add("receipt")
    elif op not in ("observeCommittedReview", "prepareApproval") or confirmed is None:
        raise AUTHORITY.unavailable()
    if (set(request) != fields or request["protocol"] != REVIEW_APPROVAL_PROTOCOL
            or any(request[field] != issued[field] for field in ("scope", "sessionId", "grantId"))
            or not AUTHORITY.matches(AUTHORITY.HEX32, request["challenge"])
            or not AUTHORITY.matches(AUTHORITY.HEX64, request["proofDigest"])):
        raise AUTHORITY.unavailable()
    AUTHORITY.valid_head(request["successor"])
    proof = {field: request[field] for field in ("sessionId", "grantId", "successor", "proofDigest")}
    if confirmed is not None and any(confirmed[field] != value for field, value in proof.items()):
        raise AUTHORITY.unavailable()
    tags = {"state": "CONFIRMED", "transport": "RESPONSE_RECEIVED", "simulatorOnly": True, "sqliteCommitVerified": False}
    head = proof["successor"]
    if op == "prepareApproval":
        if prepared:
            raise AUTHORITY.unavailable()
        intent = profile["approvalIntent"]
        seed = AUTHORITY.derive_approval_seed(request["scope"], intent, confirmed["receipt"]["revision"])
        operation = review_operation(profile)
        prepare = {**operation, "protocol": AUTHORITY.REVIEW_APPROVAL_PROTOCOL, "op": "prepareApproval",
                   "challenge": secrets.token_hex(16), "sessionId": proof["sessionId"],
                   "parentReviewOperationId": intent["parentReviewOperationId"], "predecessor": head, "seed": seed}
        tags.update(state="PREPARED", scopeAvailable=False)
        exchange_review_approval(prepare, {**tags, "successor": None}, observer, authority_cred, reprove)
        return AUTHORITY.canonical({**request, **tags, "seed": seed}), confirmed, True
    if op == "confirmCommittedReview":
        proof["receipt"] = request["receipt"]
        if confirmed is not None and proof != confirmed:
            raise AUTHORITY.unavailable()
    else:
        observe = {**review_operation(profile), "protocol": AUTHORITY.REVIEW_APPROVAL_PROTOCOL,
                   "op": "observeReview", "challenge": secrets.token_hex(16)}
        exchange_review_approval(observe, {**tags, "successor": head}, observer, authority_cred, reprove)
        return AUTHORITY.canonical({**request, **tags}), confirmed, prepared
    confirm = {**review_operation(profile), **proof, "protocol": AUTHORITY.REVIEW_APPROVAL_PROTOCOL,
               "op": "confirmReview", "challenge": secrets.token_hex(16)}
    exchange_review_approval(confirm, tags, observer, authority_cred, reprove)
    return AUTHORITY.canonical({**request, **tags}), proof, prepared


def exchange_review_approval(request, tags, observer, authority_cred, reprove):
    reprove()
    outgoing = AUTHORITY.canonical(request)
    if observer.send(outgoing) != len(outgoing):
        raise AUTHORITY.unavailable()
    response = AUTHORITY.credentialled_packet(observer, authority_cred)
    if AUTHORITY.canonical(response) != AUTHORITY.canonical({**request, **tags}):
        raise AUTHORITY.unavailable()
    reprove()


def grant_prepared_approval(request, issued, profile, observer, authority_cred, reprove, confirmed):
    deadline = time.monotonic_ns() + APPROVAL_INSPECTION_TTL_MS * 1_000_000
    fields = {"protocol", "op", "scope", "challenge", "sessionId", "parentGrantId", "predecessor", "parentProofDigest"}
    mode = (request.get("protocol"), request.get("op"))
    write = mode == (APPROVAL_CONTINUATION_PROTOCOL, "beginPreparedApprovalWrite")
    if (set(request) != fields or (not write and mode != (APPROVAL_INSPECTION_PROTOCOL, "beginPreparedApprovalInspection"))
            or confirmed is None
            or request["scope"] != issued["scope"] or request["sessionId"] != issued["sessionId"]
            or request["parentGrantId"] != issued["grantId"]
            or request["predecessor"] != confirmed["successor"]
            or request["parentProofDigest"] != confirmed["proofDigest"]
            or not AUTHORITY.matches(AUTHORITY.HEX32, request["challenge"])):
        raise AUTHORITY.unavailable()
    intent = profile["approvalIntent"]
    seed = AUTHORITY.derive_approval_seed(request["scope"], intent, confirmed["receipt"]["revision"])
    grant_id = secrets.token_hex(32)
    if grant_id == issued["grantId"]:
        raise AUTHORITY.unavailable()
    observe = {**review_operation(profile), "protocol": AUTHORITY.REVIEW_APPROVAL_PROTOCOL,
               "op": "armApproval" if write else "observePreparedApproval",
               "challenge": secrets.token_hex(16), "seed": seed,
               **{field: request[field] for field in ("sessionId", "parentGrantId", "parentProofDigest", "predecessor")},
               **({"grantId": grant_id} if write else {})}
    tags = {"state": "PREPARED", "successor": None, "scopeAvailable": False, "transport": "RESPONSE_RECEIVED",
            "simulatorOnly": True, "sqliteCommitVerified": False}
    exchange_review_approval(observe, tags, observer, authority_cred, reprove)
    response = {**request, **tags, "grantId": grant_id, "seed": seed, "instance": profile["instance"],
                "binding": profile["compoundBinding"], "kind": "campaign-revision", "inspectionOnly": not write,
                "fixtureWriteOnly": write, "ttlMs": APPROVAL_INSPECTION_TTL_MS, "wallUnixNs": str(time.time_ns())}
    if time.monotonic_ns() >= deadline:
        raise AUTHORITY.unavailable()
    return response


def approval_continuation_reply(request, issued, profile, observer, authority_cred, reprove):
    fields = {"protocol", "op", "scope", "challenge", "sessionId", "grantId", "parentGrantId",
              "predecessor", "successor", "proofDigest", "receipt"}
    op = request.get("op")
    if (set(request) != fields or request["protocol"] != APPROVAL_CONTINUATION_PROTOCOL
            or op not in ("confirmCommittedApproval", "observeCommittedApproval")
            or any(request[field] != issued[field] for field in ("scope", "sessionId", "grantId", "parentGrantId", "predecessor"))
            or not AUTHORITY.matches(AUTHORITY.HEX32, request["challenge"])
            or not AUTHORITY.matches(AUTHORITY.HEX64, request["proofDigest"])):
        raise AUTHORITY.unavailable()
    proof = {**review_operation(profile), "protocol": AUTHORITY.REVIEW_APPROVAL_PROTOCOL,
             "op": "confirmApproval" if op == "confirmCommittedApproval" else "observeApproval",
             "challenge": secrets.token_hex(16), "parentProofDigest": issued["parentProofDigest"], "seed": issued["seed"],
             **{field: request[field] for field in ("sessionId", "grantId", "parentGrantId", "predecessor",
                                                    "successor", "proofDigest", "receipt")}}
    tags = {"state": "CONFIRMED", "scopeAvailable": False, "transport": "RESPONSE_RECEIVED",
            "simulatorOnly": True, "sqliteCommitVerified": False}
    exchange_review_approval(proof, tags, observer, authority_cred, reprove)
    return AUTHORITY.canonical({**request, **tags})


SELECTED = "POSTA_SELECTED_SNAPSHOT_FD6_V1"
UNIT = "posta-activated-e2-coordinator.service"


def selected_identity(profile, *, after_exec):
    """Derive the identity here. The request and the Node environment cannot select a release."""
    pid = profile["nodePid"]
    proc = Path("/proc") / str(pid)
    credentials = Path("/run/credentials") / UNIT
    if (not Path("/.dockerenv").is_file() or os.getuid() != 23101
            or profile["pin"].get("leaseProfile") != CUSTODY_RO or profile["pin"]["leaseSlot"] != 24
            or os.environ.get("CREDENTIALS_DIRECTORY") != str(credentials)):
        raise AUTHORITY.unavailable()
    result = subprocess.run(["/usr/bin/systemctl", "show", "--property=MainPID,InvocationID,ActiveState,"
                             "ControlGroup,FragmentPath,DropInPaths", UNIT], capture_output=True, text=True,
                            timeout=2, check=True, env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"})
    state = dict(line.split("=", 1) for line in result.stdout.splitlines())
    invocation = os.environ.get("INVOCATION_ID")
    group = "/system.slice/" + UNIT
    if (not AUTHORITY.matches(AUTHORITY.HEX32, invocation) or state != dict(
            MainPID=str(pid), InvocationID=invocation, ActiveState="active", ControlGroup=group,
            FragmentPath="/etc/systemd/system/" + UNIT, DropInPaths="")
            or any((p / "cgroup").read_text().splitlines() != ["0::" + group]
                   for p in (proc, Path("/proc/self"), Path("/proc") / str(profile["authorityPid"]),
                             Path("/proc") / str(os.getppid())))):
        raise AUTHORITY.unavailable()

    def credential(name):
        path = credentials / name
        info = path.lstat()
        if (info.st_mode != stat.S_IFREG | 0o400 or info.st_uid != 23101 or info.st_nlink != 1
                or not 0 < info.st_size <= 65536):
            raise AUTHORITY.unavailable()
        raw = path.read_bytes()
        return AUTHORITY.parse_frame(raw), hashlib.sha256(raw).hexdigest()

    pair, digest = credential("activation-pair")
    pin, _ = credential("activation-pin")
    selection, selection_hash = credential("posta-intake-coordinator-release-selection")
    role = pair["roles"]["coordinator"]
    manifest = selection["manifestSha256"]
    root = Path("/opt/posta/releases/activated-e2-coordinator") / ("sha256-" + manifest)
    metadata = (root / "release-manifest.json").read_bytes()
    if (pin != dict(protocol="POSTA_ACTIVATED_E2_PIN_V1", pairSha256=digest)
            or pair["protocol"] != "POSTA_ACTIVATED_E2_PAIR_V1"
            or not AUTHORITY.matches(AUTHORITY.HEX64, pair["generation"])
            or role["unit"] != UNIT or selection_hash != role["selectionSha256"]
            or manifest != role["manifestSha256"] or selection["releaseDir"] != str(root)
            or hashlib.sha256(metadata).hexdigest() != manifest
            or hashlib.sha256(Path(state["FragmentPath"]).read_bytes()).hexdigest() != role["unitSha256"]):
        raise AUTHORITY.unavailable()
    context = dict(pairSha256=digest, invocation=invocation, generation=pair["generation"],
                   manifestSha256=manifest, nodePid=pid, nodeStart=profile["nodeStart"],
                   supervisorPid=os.getpid(), supervisorStart=BRIDGE.process_start(os.getpid()))
    if "inspection" in pair:
        read = pair["inspection"]
        if (set(read) != {"actor", "tenantId", "ownerEmail", "sha256", "head"}
                or read["head"] != profile["compoundPredecessor"]
                or not AUTHORITY.matches(AUTHORITY.HEX64, read["sha256"])
                or (read["actor"], read["tenantId"], read["ownerEmail"]) !=
                ("actor", "tenant", "owner@example.invalid")):
            raise AUTHORITY.unavailable()
        context["inspection"] = read
    if after_exec:
        artifacts = json.loads(metadata)["artifacts"]
        files = ("bin/node", "app/intake-coordinator-context.mjs", "app/intake-loader.mjs", "app/intake-bootstrap.mjs")
        if set(artifacts) != set(files) or not os.path.samefile(proc / "exe", root / "bin/node"):
            raise AUTHORITY.unavailable()
        for number, name in enumerate(files, 19):
            path = proc / "fd" / str(number)
            if not os.path.samefile(path, root / name) or path.stat().st_mode & 0o222:
                raise AUTHORITY.unavailable()
        channel = (proc / "fd/6").stat()
        if not stat.S_ISSOCK(channel.st_mode):
            raise AUTHORITY.unavailable()
        context["channelIno"] = str(channel.st_ino)
    return context


def selected_mac(key, direction, payload):
    return hmac.digest(key, direction + b"\0" + AUTHORITY.canonical(payload), "sha256").hex()


def selected_observation(request, identity, profile, reader, observer, authority_cred, reprove):
    key, session, sequence = reader
    if (set(request) != {"protocol", "op", "challenge", "sessionId", "sequence", "digest", "mac"}
            or request["protocol"] != "POSTA_SELECTED_INSPECTION_FD6_V1" or request["op"] != "observeHead"
            or type(request["sequence"]) is not int or request["sequence"] != sequence + 1
            or request["sessionId"] != session or not AUTHORITY.matches(AUTHORITY.HEX32, request["challenge"])
            or not AUTHORITY.matches(AUTHORITY.HEX64, request["digest"])
            or not AUTHORITY.matches(AUTHORITY.HEX64, request["mac"])):
        raise AUTHORITY.unavailable()
    payload = {k: v for k, v in request.items() if k != "mac"}
    if (not hmac.compare_digest(selected_mac(key, b"QI", payload), request["mac"])
            or selected_identity(profile, after_exec=True) != identity):
        raise AUTHORITY.unavailable()
    reprove()
    query = dict(protocol=AUTHORITY.PROTOCOL, op="observeBinding", scope=profile["scope"],
                 challenge=secrets.token_hex(16))
    outgoing = AUTHORITY.canonical(query)
    if observer.send(outgoing) != len(outgoing):
        raise AUTHORITY.unavailable()
    reply = AUTHORITY.credentialled_packet(observer, authority_cred)
    if (reply != dict(**query, transport="RESPONSE_RECEIVED", state="ELECTED", winner=profile["compoundBinding"])
            or selected_identity(profile, after_exec=True) != identity):
        raise AUTHORITY.unavailable()
    reprove()
    result = dict(**payload, head=profile["compoundPredecessor"], scopeAvailable=False)
    result["mac"] = selected_mac(key, b"RI", result)
    return AUTHORITY.canonical(result)


def accept_selected(request, selection, key):
    if (set(request) != {"protocol", "op", "challenge", "sessionId", "scope", "selection", "mac"}
            or request["protocol"] != SELECTED or request["op"] != "hello"
            or not AUTHORITY.matches(AUTHORITY.HEX64, request["mac"])):
        raise AUTHORITY.unavailable()
    unsigned = {k: v for k, v in request.items() if k != "mac"}
    if not hmac.compare_digest(request["mac"], selected_mac(key, b"Q1", unsigned)):
        raise AUTHORITY.unavailable()
    if AUTHORITY.canonical(request["selection"]) != AUTHORITY.canonical(selection):
        print("POSTA_SELECTED_SNAPSHOT_IDENTITY_REFUSED", file=sys.stderr, flush=True)
        raise AUTHORITY.unavailable()
    return unsigned


def serve(observe_fd, ready_fd, signal_fd=None, review_write=False, approval_write=False, review_approval=False,
          selected=False):
    AUTHORITY.fixture_required()
    if (min(observe_fd, ready_fd) <= 2 or len({observe_fd, ready_fd, 6, DIRECTORY}) != 4
            or not stat.S_ISFIFO(os.fstat(0).st_mode) or not stat.S_ISFIFO(os.fstat(ready_fd).st_mode)):
        raise AUTHORITY.unavailable()
    compound = signal_fd is not None
    if (review_write and not compound) or (selected and (not compound or review_write)):
        raise AUTHORITY.unavailable()
    if compound and (signal_fd != BRIDGE.ACTIVATION_COMPLETE or signal_fd in (observe_fd, ready_fd)):
        raise AUTHORITY.unavailable()
    profile = startup_profile(compound, approval_write, review_approval)
    bridge_pid = os.getppid()
    with ExitStack() as owned:
        fd6 = owned.enter_context(socket.socket(fileno=6))
        observer = owned.enter_context(socket.socket(fileno=observe_fd))
        if (fd6.family != socket.AF_UNIX or fd6.type != socket.SOCK_STREAM
                or observer.family != socket.AF_UNIX or observer.type != socket.SOCK_SEQPACKET):
            raise AUTHORITY.unavailable()
        for connection in (fd6, observer):
            connection.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            connection.settimeout(2)

        peer_fds = []
        expected = ((profile["nodePid"], profile["nodeStart"]),
                    (profile["authorityPid"], profile["authorityStart"]),
                    (bridge_pid, profile["bridgeStart"]))
        for pid, start in expected:
            identity = os.pidfd_open(pid)
            owned.callback(os.close, identity)
            if BRIDGE.process_start(pid) != start:
                raise AUTHORITY.unavailable()
            peer_fds.append(identity)
        def check_peers():
            if (select.select(peer_fds, [], [], 0)[0]
                    or any(BRIDGE.process_start(pid) != start for pid, start in expected)):
                raise AUTHORITY.unavailable()

        path, _ = activation_dir(profile)
        observe_lease(profile, path)
        peers = [fd6, *peer_fds]
        node_cred = (profile["nodePid"], os.getuid(), os.getgid())
        authority_cred = (profile["authorityPid"], os.getuid(), os.getgid())
        completed = False
        reader = None
        issued_review = None
        confirmed_review = None
        approval_prepared = False
        approval_grant_started = False
        issued_approval = None
        signal = None
        if compound:
            signal = owned.enter_context(socket.socket(fileno=signal_fd))
            if signal.family != socket.AF_UNIX or signal.type != socket.SOCK_STREAM:
                raise AUTHORITY.unavailable()
            signal.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            signal.settimeout(2)
        with os.fdopen(ready_fd, "wb", buffering=0) as ready:
            check_peers()
            ready.write(b"1")
        completed_chain = None
        if signal is not None:
            with signal:
                readable, _, _ = select.select([signal, *peers], [], [])
                if readable != [signal]:
                    raise AUTHORITY.unavailable()
                completion = {"protocol": ACTIVATION_SIGNAL_PROTOCOL, "instance": profile["instance"],
                              "bindingSha256": profile["compoundBinding"]["bindingSha256"]}
                if (BRIDGE.peer_frame(signal, node_cred) != AUTHORITY.canonical(completion)
                        or BRIDGE.peer_frame(signal, node_cred) is not None):
                    raise AUTHORITY.unavailable()
                check_peers()
                completed_chain = activation_chain(profile)
                def reprove():
                    check_peers()
                    if activation_chain(profile) != completed_chain or select.select([fd6], [], [], 0)[0]:
                        raise AUTHORITY.unavailable()
                    check_peers()

                attest_activation(observer, authority_cred, completed_chain[2], reprove)
                secret = bytearray()
                if selected:
                    elected = selected_identity(profile, after_exec=False)
                    secret.extend(secrets.token_bytes(32))
                signal.sendall(AUTHORITY.canonical({**completion, "accepted": True}) + secret)
        while True:
            readable, _, _ = select.select(peers, [], [])
            if readable != [fd6]:
                raise AUTHORITY.unavailable()
            frame = BRIDGE.peer_frame(fd6, node_cred)
            if frame is None:
                return
            request = AUTHORITY.parse_frame(frame)
            if completed:
                if reader is not None:
                    response = selected_observation(request, identity, profile, reader, observer, authority_cred, reprove)
                    if len(response) > AUTHORITY.LIMIT:
                        raise AUTHORITY.unavailable()
                    reader[2] += 1
                    fd6.sendall(response)
                    print("POSTA_SELECTED_INSPECTION_OBSERVED", file=sys.stderr, flush=True)
                    continue
                if not review_write or issued_review is None:
                    raise AUTHORITY.unavailable()

                def reprove_commit():
                    check_peers()
                    if activation_chain(profile) != completed_chain or select.select([fd6], [], [], 0)[0]:
                        raise AUTHORITY.unavailable()
                    check_peers()

                approval_protocol = request.get("protocol")
                if approval_protocol == APPROVAL_CONTINUATION_PROTOCOL and issued_approval is not None:
                    response = approval_continuation_reply(request, issued_approval, profile, observer,
                                                           authority_cred, reprove_commit)
                elif approval_protocol in (APPROVAL_INSPECTION_PROTOCOL, APPROVAL_CONTINUATION_PROTOCOL):
                    if not review_approval or not approval_prepared or approval_grant_started:
                        raise AUTHORITY.unavailable()
                    approval_grant_started = True
                    grant = grant_prepared_approval(request, issued_review, profile, observer, authority_cred,
                                                    reprove_commit, confirmed_review)
                    if grant["fixtureWriteOnly"]:
                        issued_approval = grant
                    response = AUTHORITY.canonical(grant)
                elif review_approval:
                    response, confirmed_review, approval_prepared = review_approval_reply(
                        request, issued_review, profile, observer, authority_cred, reprove_commit,
                        confirmed_review, approval_prepared)
                else:
                    response = review_commit_reply(request, issued_review, profile, observer, authority_cred,
                                                   reprove_commit, approval_write)
                if len(response) > AUTHORITY.LIMIT:
                    raise AUTHORITY.unavailable()
                fd6.sendall(response)
                continue
            if selected:
                identity = selected_identity(profile, after_exec=True)
                if {k: v for k, v in identity.items() if k != "channelIno"} != elected:
                    raise AUTHORITY.unavailable()
                request = accept_selected(request, identity, secret)
            mode = (request.get("protocol"), request.get("op"))
            begin = ((APPROVAL_WRITE_PROTOCOL, "beginApprovalWrite") if approval_write
                     else (REVIEW_WRITE_PROTOCOL, "beginReviewWrite") if review_write else (REVIEW_PROTOCOL, "beginReview"))
            if review_approval:
                begin = (REVIEW_APPROVAL_PROTOCOL, "beginReviewWrite")
            review = mode == begin
            fields = {"protocol", "op", "challenge", "sessionId", "scope"}
            if selected:
                fields.add("selection")
            if (set(request) != fields
                    or (mode != (SELECTED if selected else PROTOCOL, "hello") and not (review and completed_chain is not None
                        and request["sessionId"] == profile["compoundSessionId"]))
                    or request["scope"] != profile["scope"]
                    or not AUTHORITY.matches(AUTHORITY.HEX32, request["challenge"])
                    or not AUTHORITY.matches(AUTHORITY.HEX32, request["sessionId"])):
                raise AUTHORITY.unavailable()
            completed = True
            check_peers()
            before = activation_chain(profile)
            expected_winner = before[0]
            if completed_chain is not None and completed_chain != before:
                raise AUTHORITY.unavailable()
            if review:
                def reprove_grant():
                    check_peers()
                    if activation_chain(profile) != before or select.select([fd6], [], [], 0)[0]:
                        raise AUTHORITY.unavailable()
                    check_peers()

                issued_review = grant_review(request, profile, observer, authority_cred, reprove_grant, review_write,
                                             review_approval)
                response = AUTHORITY.canonical(issued_review)
                if len(response) > AUTHORITY.LIMIT:
                    raise AUTHORITY.unavailable()
                fd6.sendall(response)
                continue
            observe = {"protocol": AUTHORITY.PROTOCOL, "op": "observeBinding",
                       "scope": profile["scope"], "challenge": secrets.token_hex(16)}
            outgoing = AUTHORITY.canonical(observe)
            if observer.send(outgoing) != len(outgoing):
                raise AUTHORITY.unavailable()
            result = AUTHORITY.credentialled_packet(observer, authority_cred)
            if (set(result) != {*observe, "transport", "state", "winner"}
                    or any(result.get(field) != value for field, value in observe.items())
                    or result["transport"] != "RESPONSE_RECEIVED" or result["state"] != "ELECTED"):
                raise AUTHORITY.unavailable()
            AUTHORITY.valid_binding(result["winner"])
            check_peers()
            if result["winner"] != expected_winner or activation_chain(profile) != before:
                raise AUTHORITY.unavailable()
            check_peers()
            payload = {
                **request, "instance": profile["instance"],
                "profile": PROFILE, "winner": result["winner"],
            }
            if selected:
                if selected_identity(profile, after_exec=True) != identity:
                    raise AUTHORITY.unavailable()
                reprove()
                payload["mac"] = selected_mac(secret, b"R1", payload)
                if "inspection" in identity:
                    reader = [bytes.fromhex(selected_mac(secret, b"INSPECT", request)), request["sessionId"], 0]
                secret[:] = bytes(len(secret))
            response = AUTHORITY.canonical(payload)
            if len(response) > AUTHORITY.LIMIT:
                raise AUTHORITY.unavailable()
            fd6.sendall(response)


if __name__ == "__main__":
    try:
        args = sys.argv[1:]
        review_write = len(args) == 4 and args[3] in ("--review-write", "--approval-write", "--review-approval")
        approval_write = review_write and args[3] == "--approval-write"
        review_approval = review_write and args[3] == "--review-approval"
        selected = len(args) == 4 and args[3] == "--selected-snapshot"
        if len(args) not in (2, 3) and not review_write and not selected:
            raise AUTHORITY.unavailable()
        serve(int(args[0]), int(args[1]), int(args[2]) if len(args) >= 3 else None,
              review_write, approval_write, review_approval, selected)
    except (IndexError, KeyError, OSError, ValueError, RuntimeError, RecursionError, subprocess.SubprocessError):
        sys.exit(1)
