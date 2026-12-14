"""Pre-exec F1a byte projection for the offline 0019 launcher.

The caller supplies its authenticated E2 snapshot, the migration key material
and a live fence. No database access, publication or operational grant here.
"""
from contextlib import ExitStack
import fcntl
import hashlib
import importlib.util
import json
from pathlib import Path
import hmac
import os
import re
import struct
import sys
from typing import NamedTuple


_spec = importlib.util.spec_from_file_location("receipt_e2",
    Path(__file__).with_name("posta_main_receipt_closed_e2_openat_fixture.py"))
_e2 = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_e2)

_SCHEMA = "f4b3ee8336e76a7fded887699c9716589c6de3ccf6950dc7b92ebbef38bc7084"
_SCOPE = ("installationId", "storeId", "generationId", "epochId")
_IDENTITY = (*_SCOPE, "policyVersion")
_PIN = ("dev", "ino", "uid", "gid", "nlink", "mode")
_FILE = ("path", "dev", "ino", "uid", "gid", "mode", "nlink", "size", "mtimeNs", "ctimeNs", "sha256")
_HEAD = ("position", "version", "commitment", "snapshot")
_CUSTODY = "POSTA_CLOSED_E2_CUSTODY_RO_V1"
_INTENT = "POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_INTENT_V3"
_TERMINAL = "POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_TERMINAL_V3"


def _require(condition):
    if not condition:
        raise ValueError("offline F1a projection unavailable")


def _fixture():
    _require(sys.platform == "linux" and os.environ.get("NODE_ENV") == "test"
             and os.environ.get("POSTA_TEST_SLICE") == "1" and "AWS_LAMBDA_FUNCTION_NAME" not in os.environ)


def _frame(*parts):
    return b"".join(struct.pack(">I", len(part)) + part for part in parts)


def _migration_key(key, identity):
    _require(type(key) is bytes and len(key) == 32)
    values = [identity[k] for k in _IDENTITY]
    _require(all(type(v) is str and re.fullmatch(r"[A-Za-z0-9._-]{1,128}", v) for v in values))
    scope = _frame(*(v.encode("ascii") for v in values))
    info = _frame(b"posta/main-checkpoint/v2/derive", b"migration", scope)
    # HKDF-SHA256 with empty salt, a single 32-byte output block.
    prk = hmac.digest(bytes(32), key, "sha256")
    return hmac.digest(prk, info + b"\x01", "sha256")


def _sha(raw):
    return hashlib.sha256(raw).hexdigest()


def _signed(key, body):
    domain = ("posta/main-receipt-activation/" + body["protocol"]).encode("ascii")
    digest = hmac.digest(key, _frame(domain, _canonical(body)), "sha256").hex()
    return _canonical({**body, "mac": digest})


def _pick(value, fields):
    return {name: value[name] for name in fields}


def _inventory(directory, materials):
    """Pin both directories and each immutable file while still pre-activation."""
    owner = (os.geteuid(), os.getegid(), 0o40700)
    activation = directory + ".activation"
    with ExitStack() as stack:
        target = _e2._directory(stack, directory, identity=owner)
        control = _e2._directory(stack, activation, identity=owner)
        directories = [(target, directory), (control, activation)]
        stamps = [_e2._stamp(os.fstat(fd)) for fd, _ in directories]
        _require(set(os.listdir(control)) == {"lease"} and
                 set(os.listdir(target)) == {"candidate-main.sqlite", *_e2._ARTIFACTS})
        for record in materials:
            name = record["name"]
            fd = os.open(name, _e2._FLAGS, dir_fd=target)
            try:
                info = os.fstat(fd)
                _require((info.st_uid, info.st_gid, info.st_mode, info.st_nlink, info.st_size) ==
                         (*owner[:2], 0o100400, 1, record["size"]))
                pin = _e2._stamp(info)
                _require(_sha(os.pread(fd, info.st_size + 1, 0)) == record["sha256"]
                         and pin == _e2._stamp(os.fstat(fd)) ==
                         _e2._stamp(os.stat(name, dir_fd=target, follow_symlinks=False)))
                stamps.append(pin)
            finally:
                os.close(fd)
        for (fd, path), expected in zip(directories, stamps):
            _require(expected == _e2._stamp(os.fstat(fd)) == _e2._stamp(os.lstat(path)))
        return stamps


class Projection(NamedTuple):
    intent: bytes
    terminal: bytes
    profile_sha256: str

    @property
    def digests(self):
        return (self.profile_sha256, _sha(self.intent), _sha(self.terminal))


def prepare_projection(*, raw, sha256, originals, backup, instance, key, lease_fd, source_fd, main_fd, backup_fd, check):
    """Return a local single-use projection. The wire contains no permit."""
    _fixture()
    _require(type(instance) is str and re.fullmatch("[0-9a-f]{64}", instance))
    layout = _e2._Layout("", originals, os.geteuid(), os.getegid(), 0o40700)
    snapshot, _ = _e2._projection(raw, sha256, layout)
    target = snapshot["target"]
    main = _pick(target["file"], _FILE)
    _require(type(backup) is dict and set(backup) == set(_FILE))
    backup = _pick(backup, _FILE)
    root = os.path.dirname(os.path.dirname(main["path"]))
    _require(backup["path"] == os.path.join(root, "candidate-backup.sqlite")
             and all(backup[k] == main[k] for k in ("sha256", "size", "uid", "gid", "mode", "nlink"))
             and all((backup["dev"], backup["ino"]) != (record["dev"], record["ino"])
                     for record in (main, snapshot["source"]["file"])))
    files = ((source_fd, snapshot["source"]["file"]), (main_fd, main), (backup_fd, backup))
    _require(len({lease_fd, source_fd, main_fd, backup_fd}) == 4)
    owner = os.getpid()
    directory = os.path.dirname(main["path"])
    _require(os.path.isabs(directory) and os.path.realpath(directory) == directory)
    inventory = _inventory(directory, snapshot["materialDigests"])
    lease_path = directory + ".activation/lease"
    initial = _e2._stamp(os.fstat(lease_fd))

    def fence():
        _fixture()
        _require(os.getpid() == owner and check() is True)
        for fd, expected in files:
            _require(os.path.realpath(expected["path"]) == expected["path"])
            _e2._verify_original(None, expected["path"], fd, expected)
        _require(inventory == _inventory(directory, snapshot["materialDigests"]))
        info = _open_fdinfo(lease_fd)
        _require(initial == _e2._stamp(os.fstat(lease_fd)) == _e2._stamp(os.lstat(lease_path))
                 and os.path.realpath(lease_path) == lease_path and os.readlink(f"/proc/self/fd/{lease_fd}") == lease_path
                 and (initial["uid"], initial["gid"], initial["mode"], initial["size"], initial["nlink"]) ==
                 (main["uid"], main["gid"], str(0o100600), "0", "1")
                 and fcntl.fcntl(lease_fd, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY
                 and re.search(r"^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+\d+\s+[0-9a-f]+:[0-9a-f]+:"
                               + initial["ino"] + r" 0 EOF$", info, re.M))

    fence()
    identity = _pick(target["identity"], (*_IDENTITY, "tenantId"))
    profile = dict(kind="MAIN", schemaVersion="0019", businessCatalogueSha256=_SCHEMA, **identity,
                   mainDev=main["dev"], mainIno=main["ino"], e2MaterialsSha256=snapshot["e2MaterialsSha256"])
    lease = dict(path=lease_path, **_pick(initial, _PIN), leaseProfile=_CUSTODY)
    fields = dict(profileSha256=_sha(_canonical(profile)), e2MaterialsSha256=profile["e2MaterialsSha256"],
                  handoverSha256=snapshot["handoverSha256"], bindingInstance=instance)
    signing_key = _migration_key(key, identity)
    intent = _signed(signing_key, dict(protocol=_INTENT, lease=lease, genesisPin=main, backupPin=backup,
                     profileSha256=fields["profileSha256"], e2MaterialsSha256=fields["e2MaterialsSha256"],
                     externalPin=_pick(snapshot["externalPin"], ("completeSha256", "anchorSha256")),
                     genesis=_pick(target["head"], _HEAD), handoverSha256=fields["handoverSha256"],
                     bindingInstance=instance))
    active = {**_pick(main, _PIN), "mode": str(0o100600)}
    terminal = _signed(signing_key, dict(protocol=_TERMINAL, intentSha256=_sha(intent), main=active, **fields))
    plan = Projection(intent, terminal, fields["profileSha256"])
    fence()
    pending = [plan]

    def consume(deliver):
        # Burn the local permit before a failed fence, reentry or lost reply.
        _require(pending)
        result = pending.pop()
        fence()
        value = deliver(result)
        fence()
        return value

    return plan.digests, consume


def _open_fdinfo(fd):
    with open(f"/proc/self/fdinfo/{fd}", encoding="ascii") as stream:
        return stream.read()


def _canonical(value):
    return (json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")
