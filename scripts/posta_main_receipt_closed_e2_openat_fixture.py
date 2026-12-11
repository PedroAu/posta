"""Native pre-open gate for the disposable CLOSED E2 fixture."""

from contextlib import ExitStack, contextmanager
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import resource
import stat
import sys
from typing import NamedTuple


CONTROL = "/run/posta-closed-e2-control"
ORIGINALS = "/run/posta-closed-e2-originals"
SERVICE_CONTROL = "/run/posta-closed-e2-service-controls"
SERVICE_ORIGINALS = "/run/posta-closed-e2-service-originals"
SERVICE_UID = SERVICE_GID = 23101


class _Layout(NamedTuple):
    control: str
    originals: str
    owner: int
    group: int
    control_mode: int


_ROOT_LAYOUT = _Layout(CONTROL, ORIGINALS, 0, 0, 0o40700)
_SERVICE_LAYOUT = _Layout(SERVICE_CONTROL, SERVICE_ORIGINALS, SERVICE_UID, SERVICE_GID, 0o40550)
_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
_DIR_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_DIRECTORY
_NAMES = {"source": ("selected-source.sqlite", 9), "target": ("candidate-main.sqlite", 4)}
_INPUTS = {
    "declaration_pin": 512, "projection_pin": 512, "application_selection": 4096,
    "application_manifest": 65536, "coordinator_selection": 4096, "coordinator_manifest": 65536,
    "role_policy": 65536, "integrity_manifest": 65536,
}
_STAMP = {"dev": "st_dev", "ino": "st_ino", "uid": "st_uid", "gid": "st_gid", "mode": "st_mode",
          "nlink": "st_nlink", "size": "st_size", "mtimeNs": "st_mtime_ns", "ctimeNs": "st_ctime_ns"}
_ARTIFACTS = ("candidate-manifest.json", "candidate-evidence.json", "candidate-handover.json",
              "candidate-link.json", "candidate-seal.json", "candidate-anchor.json", "candidate-complete.json")
_HEAD = ("position", "version", "commitment", "snapshot")
_ID = ("installationId", "tenantId", "storeId", "generationId", "epochId", "policyVersion")
_PROJECTION = ("protocol", "version", "mode", "sourceSchemaVersion", "targetSchemaVersion", "planSha256",
               "source", "target", "handoverSha256", "externalPin", "materialDigests", "e2MaterialsSha256",
               "authorityCurrent", "selectionActive", "scopeAvailable", "activationPermitted")
if "_VERIFIED_PAIR_CONTRACT" in globals():
    _PAIR = _VERIFIED_PAIR_CONTRACT
else:
    _PAIR_SPEC = importlib.util.spec_from_file_location(
        "posta_native_closed_pair_contract", Path(__file__).with_name("posta_main_receipt_closed_pair_fixture.py"))
    _PAIR = importlib.util.module_from_spec(_PAIR_SPEC)
    _PAIR_SPEC.loader.exec_module(_PAIR)


def _require(condition, reason):
    if not condition:
        raise ValueError("CLOSED E2 pre-open: " + reason)


def _fixture():
    _require(sys.platform == "linux" and os.getuid() == os.geteuid() == 0 and Path("/.dockerenv").is_file(),
             "isolated root fixture required")


def _stamp(info):
    return {name: str(getattr(info, key)) for name, key in _STAMP.items()}


def _read_control(directory, name, limit):
    with os.fdopen(os.open(name + ".json", _FLAGS, dir_fd=directory), "rb") as stream:
        info = os.fstat(stream.fileno())
        _require((info.st_uid, info.st_gid, info.st_mode, info.st_nlink) == (0, 0, 0o100444, 1) and
                 0 < info.st_size <= limit, "unprotected control input")
        raw = stream.read(limit + 1)
        _require(len(raw) == info.st_size and _stamp(info) == _stamp(os.fstat(stream.fileno())) ==
                 _stamp(os.stat(name + ".json", dir_fd=directory, follow_symlinks=False)), "control input drifted")
        return raw, _stamp(info)


def _directory(stack, name, *, parent=None, identity=(0, 0, 0o40700)):
    fd = os.open(name, _DIR_FLAGS, dir_fd=parent)
    stack.callback(os.close, fd)
    info = os.fstat(fd)
    _require((info.st_uid, info.st_gid, info.st_mode) == identity, "unprotected directory")
    return fd


def _uint(value, maximum):
    _require(type(value) is str and re.fullmatch(r"0|[1-9][0-9]{0,19}", value) and int(value) <= maximum,
             "invalid projected integer")
    return int(value)


def _projection(raw, digest, layout):
    _require(hashlib.sha256(raw).hexdigest() == digest, "projection pin mismatch")
    value = _PAIR._parse(raw, 16384, sort_keys=False)
    _require(tuple(value) == _PROJECTION and value["protocol"] == "POSTA_MAIN_RECEIPT_CLOSED_PROJECTION_V1" and
             type(value["version"]) is int and value["version"] == 1 and value["mode"] == "CLOSED" and
             (value["sourceSchemaVersion"], value["targetSchemaVersion"]) == ("0018", "0019") and
             all(value[key] is False for key in _PROJECTION[-4:]), "invalid typed projection")
    for name in ("planSha256", "handoverSha256", "e2MaterialsSha256"):
        _PAIR._hash(value[name])
    external = value["externalPin"]
    _PAIR._fields(external, "protocol", "version", "completeSha256", "anchorSha256")
    _require(external["protocol"] == "POSTA_MAIN_RECEIPT_CANDIDATE_EXTERNAL_PIN_V1" and
             type(external["version"]) is int and external["version"] == 1, "invalid E2 external pin")
    artifacts = value["materialDigests"]
    _require(type(artifacts) is list and len(artifacts) == len(_ARTIFACTS), "invalid E2 inventory")
    for item, name in zip(artifacts, _ARTIFACTS):
        _PAIR._fields(item, "name", "sha256", "size")
        _require(item["name"] == name and type(item["size"]) is int and 0 < item["size"] <= 65536, "invalid E2 artifact")
        _PAIR._hash(item["sha256"])
    artifact_bytes = (json.dumps(artifacts, separators=(",", ":")) + "\n").encode("ascii")
    _require(hashlib.sha256(artifact_bytes).hexdigest() == value["e2MaterialsSha256"] and
             external["completeSha256"] == artifacts[-1]["sha256"] and
             external["anchorSha256"] == artifacts[-2]["sha256"], "E2 inventory does not match external pin")
    for side in _NAMES:
        record = value[side]
        _PAIR._fields(record, "identity", "file", "head", "schemaHash", "indexCatalogHash")
        _PAIR._fields(record["identity"], *_ID)
        _PAIR._fields(record["head"], *_HEAD)
        _PAIR._fields(record["file"], "path", "sha256", *_STAMP)
        for key in _ID:
            identity = record["identity"][key]
            _require(type(identity) is str and re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", identity), "invalid projected identity")
        for key in _STAMP:
            _uint(record["file"][key], 2**64 - 1)
        for key in _HEAD[:2]:
            _uint(record["head"][key], 2**64 - 1)
        for key in _HEAD[2:]:
            _PAIR._hash(record["head"][key])
        for item in (record["schemaHash"], record["indexCatalogHash"], record["file"]["sha256"]):
            _PAIR._hash(item)
        _require(record["identity"]["storeId"] == "main" and
                 tuple(record["file"][key] for key in ("uid", "gid", "mode", "nlink")) ==
                 (str(layout.owner), str(layout.group), str(0o100444), "1") and
                 512 <= int(record["file"]["size"]) <= 64 * 1024 * 1024,
                 "invalid sealed original")
    previous, current = value["source"], value["target"]
    _require(all(previous["identity"][key] == current["identity"][key] for key in ("installationId", "tenantId", "storeId")) and
             all(previous["identity"][key] != current["identity"][key] for key in ("generationId", "epochId")) and
             (previous["file"]["dev"], previous["file"]["ino"]) != (current["file"]["dev"], current["file"]["ino"]) and
             current["head"]["position"] == "0", "invalid E2 lineage")
    path = previous["file"]["path"]
    match = re.fullmatch(re.escape(layout.originals) + r"/(posta-main-v3-[A-Za-z0-9]{6})/selected-source\.sqlite", path) if type(path) is str else None
    _require(match is not None and current["file"]["path"] ==
             f"{layout.originals}/{match[1]}/candidate/candidate-main.sqlite", "unexpected original paths")
    return value, match[1]


def _authenticated(stack, layout, expected_inputs):
    control = _directory(stack, layout.control, identity=(0, layout.group, layout.control_mode))
    directory_stamp = _stamp(os.fstat(control))
    inputs = {}
    snapshot = {"directory": directory_stamp}
    for name, limit in (*_INPUTS.items(), ("declaration", 4096), ("projection", 16384)):
        raw, stamp = _read_control(control, name, limit)
        inputs[name] = raw
        snapshot[name] = (stamp, hashlib.sha256(raw).hexdigest())
    _require(_stamp(os.fstat(control)) == _stamp(os.stat(layout.control, follow_symlinks=False)) == directory_stamp,
             "protected control directory drifted")
    if expected_inputs is not None:
        _require(expected_inputs == {name: snapshot[name][1] for name in inputs},
                 "service controls differ from independent credential")
    raw, projection_raw = inputs.pop("declaration"), inputs.pop("projection")
    pair = _PAIR.verify_closed_e2_pair_fixture(raw, **inputs)
    projection, workspace = _projection(projection_raw, pair["projectionSha256"], layout)
    token = hashlib.sha256(json.dumps(snapshot, sort_keys=True, separators=(",", ":")).encode("ascii")).hexdigest()
    return projection, workspace, token


def _no_sidecars(directory, name):
    for suffix in ("-wal", "-shm", "-journal"):
        try:
            os.stat(name + suffix, dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            continue
        raise ValueError("CLOSED E2 pre-open: original has a sidecar")


def _verify_original(directory, name, fd, record):
    info = os.fstat(fd)
    flags = fcntl.fcntl(fd, fcntl.F_GETFL)
    _require(stat.S_ISREG(info.st_mode) and info.st_mode == 0o100444 and info.st_nlink == 1 and
             flags & os.O_ACCMODE == os.O_RDONLY, "original requires a sealed read-only descriptor")
    expected = {key: record[key] for key in _STAMP}
    _require(_stamp(info) == expected and _stamp(os.stat(name, dir_fd=directory, follow_symlinks=False)) == expected,
             "original inode or stamp mismatch")
    digest = hashlib.sha256()
    offset = 0
    while offset < info.st_size:
        block = os.pread(fd, min(65536, info.st_size - offset), offset)
        _require(block, "original ended early")
        digest.update(block)
        offset += len(block)
    _require(digest.hexdigest() == record["sha256"] and
             _stamp(os.fstat(fd)) == _stamp(os.stat(name, dir_fd=directory, follow_symlinks=False)) == expected,
             "original bytes or inode drifted")
    _no_sidecars(directory, name)


@contextmanager
def _closed_e2_originals(layout, *, expected_control=None, expected_inputs=None):
    with ExitStack() as stack:
        projection, workspace, control = _authenticated(stack, layout, expected_inputs)
        inherited = expected_control is not None
        if inherited:
            _require(control == expected_control, "protected controls differ after exec")
        identity = (layout.owner, layout.group, 0o40700)
        base = _directory(stack, layout.originals, identity=identity)
        source_dir = _directory(stack, workspace, parent=base, identity=identity)
        target_dir = _directory(stack, "candidate", parent=source_dir, identity=identity)
        directories = {"source": source_dir, "target": target_dir}
        edges = ((base, layout.originals, None), (source_dir, workspace, base), (target_dir, "candidate", source_dir))
        directory_stamps = [_stamp(os.fstat(fd)) for fd, _, _ in edges]
        opened = {}
        for role, (name, number) in _NAMES.items():
            directory = directories[role]
            _no_sidecars(directory, name)
            fd = number if inherited else os.open(name, _FLAGS, dir_fd=directory)
            if not inherited:
                stack.callback(os.close, fd)
                _require(fcntl.fcntl(fd, fcntl.F_GETFD) & fcntl.FD_CLOEXEC, "original descriptor must be close-on-exec")
            _verify_original(directory, name, fd, projection[role]["file"])
            opened[role] = fd
        after, _, after_control = _authenticated(stack, layout, expected_inputs)
        _require(projection == after and control == after_control, "protected control inputs changed during open")
        for role, (name, _) in _NAMES.items():
            _verify_original(directories[role], name, opened[role], projection[role]["file"])
        for (fd, name, parent), before in zip(edges, directory_stamps):
            _require(_stamp(os.fstat(fd)) == _stamp(os.stat(name, dir_fd=parent, follow_symlinks=False)) == before,
                     "original directory drifted")
        yield opened, control


def closed_e2_originals_fixture(*, expected_control=None):
    """Verify protected root fixture input before opening either original."""
    _fixture()
    return _closed_e2_originals(_ROOT_LAYOUT, expected_control=expected_control)


def closed_e2_service_originals_fixture(expected_inputs, *, expected_control=None):
    """Candidate service-owned layout, enabled only by the verified bootstrap."""
    _require("_VERIFIED_PAIR_CONTRACT" in globals() and sys.platform == "linux" and
             os.getuid() == os.geteuid() == SERVICE_UID and os.getgid() == os.getegid() == SERVICE_GID and
             Path("/.dockerenv").is_file() and type(expected_inputs) is dict, "isolated service fixture required")
    return _closed_e2_originals(_SERVICE_LAYOUT, expected_inputs=expected_inputs, expected_control=expected_control)


def exec_closed_e2_holder_fixture(source, target, control):
    """Duplicate before assigning either fixed destination; the child reproves them."""
    copies = []
    try:
        for fd in (source, target):
            copies.append(fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 10))
        os.dup2(copies[0], 9, inheritable=True)
        os.dup2(copies[1], 4, inheritable=True)
        for start, end in ((3, 4), (5, 9), (10, resource.getrlimit(resource.RLIMIT_NOFILE)[0])):
            os.closerange(start, end)
        os.execve(sys.executable, (sys.executable, "-I", "-B", str(Path(__file__).resolve()), "--holder", control),
                  {"PATH": "/usr/bin:/bin", "LC_ALL": "C"})
    finally:
        for fd in copies:
            try:
                os.close(fd)
            except OSError:
                pass


def main():
    if sys.argv[1:] == []:
        with closed_e2_originals_fixture() as (originals, control):
            exec_closed_e2_holder_fixture(originals["source"], originals["target"], control)
    elif len(sys.argv) == 3 and sys.argv[1] == "--holder":
        with closed_e2_originals_fixture(expected_control=_PAIR._hash(sys.argv[2])):
            pass
        fd_path = Path("/proc/self/fd")
        _require({name for name in os.listdir(fd_path) if os.path.lexists(fd_path / name)} == {"0", "1", "2", "4", "9"},
                 "unexpected inherited descriptor")
        print("POSTA_CLOSED_E2_FDS_READY", flush=True)
        _require(sys.stdin.buffer.read(1) == b"\n", "fixture observer did not release holder")
    else:
        raise ValueError("CLOSED E2 pre-open: unknown fixture command")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        sys.stderr.write(str(error) + "\n")
        sys.exit(1)
