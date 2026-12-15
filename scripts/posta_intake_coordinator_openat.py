#!/usr/bin/python3
"""Launch the CLOSED intake coordinator from one pinned release.

A root-owned canonical selection binds this launcher, its Python runtime, the
systemd unit and a content-addressed release. The spool is opened only after
the complete release contract passes.
"""

import base64
import errno
import fcntl
import hashlib
import json
import os
import platform
import re
import signal
import socket
import stat
import struct
import subprocess
import traceback
import sys
import types

UNIT = "posta-intake-coordinator.service"
CREDENTIAL_DIRECTORY = f"/run/credentials/{UNIT}"
SELECTION = "posta-intake-coordinator-release-selection"
RELEASES_ROOT = "/opt/posta/releases/operational-intake-coordinator"
FIXED_LAUNCHER = "/opt/posta/libexec/posta-intake-coordinator-openat.py"
FIXED_UNIT = "/etc/systemd/system/posta-intake-coordinator.service"
FIXED_AUTHORITY_V2_PEER = "/opt/posta/libexec/posta-authority-v2-dispatch-unix-peer.py"
AUTHORITY_V2_PEER_HASH = "posta-authority-v2-dispatch-unix-peer-sha256"
FIXED_WITNESS_OBSERVE_PEER = "/opt/posta/libexec/posta-witness-observe-peer.py"
FIXED_WITNESS_OBSERVE_CORE = "/opt/posta/libexec/posta-witness-observe-unix.py"
WITNESS_OBSERVE_PEER_HASH = "posta-witness-observe-peer-sha256"
WITNESS_OBSERVE_CORE_HASH = "posta-witness-observe-unix-sha256"
FIXED_AUTHORITY_V2_ANCHOR_PIN = "/etc/posta/intake/posta-authority-v2-anchor.sha256"
SPOOL_DIRECTORY = "/var/lib/posta-intake-coordinator"
SPOOL_NAME = "spool.sqlite"
MAIN_NAME = "main.sqlite"
FIXED_MAIN_ANCHOR_PIN = '/etc/posta/intake/posta-intake-main-anchor.sha256'
RELEASE_PROTOCOL = "POSTA_INTAKE_COORDINATOR_RELEASE_V1"
FIXTURE_RELEASE_PROTOCOL = "POSTA_INTAKE_COORDINATOR_RELEASE_FIXTURE_V1"
SELECTION_PROTOCOL = "POSTA_INTAKE_COORDINATOR_RELEASE_SELECTION_V1"
FIXTURE_SELECTION_PROTOCOL = "POSTA_INTAKE_COORDINATOR_RELEASE_SELECTION_FIXTURE_V1"
HASH = re.compile(r"^[a-f0-9]{64}$")
INVOCATION = re.compile(r"^[a-f0-9]{32}$")
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
SELF_EXEC_FLAGS = os.O_RDONLY | os.O_CLOEXEC | os.O_NONBLOCK
ARTIFACTS = {
    "app/intake-bootstrap.mjs": (0o444, 64 * 1024),
    "app/intake-coordinator-context.mjs": (0o444, 32 * 1024 * 1024),
    "app/intake-loader.mjs": (0o444, 64 * 1024),
    "bin/node": (0o555, 256 * 1024 * 1024),
}
RELEASE_NAMES = frozenset(("app", "bin", "release-manifest.json"))
RELEASE_DIRECTORIES = {
    "app": frozenset(("intake-bootstrap.mjs", "intake-coordinator-context.mjs", "intake-loader.mjs")),
    "bin": frozenset(("node",)),
}
SYSTEMD_OVERRIDE_ROOTS = (
    "/etc/systemd/system",
    "/run/systemd/system",
    "/usr/local/lib/systemd/system",
    "/usr/lib/systemd/system",
    "/lib/systemd/system",
    "/etc/systemd/system.control",
    "/run/systemd/system.control",
    "/etc/systemd/system.attached",
    "/run/systemd/system.attached",
    "/run/systemd/generator.early",
    "/run/systemd/generator",
    "/run/systemd/generator.late",
    "/run/systemd/transient",
)
GENERATOR_ROOTS = (
    "/run/systemd/generator.early",
    "/run/systemd/generator",
    "/run/systemd/generator.late",
)
ALTERNATE_UNIT_ROOTS = tuple(
    root for root in SYSTEMD_OVERRIDE_ROOTS if root != "/etc/systemd/system"
)
UNIT_DROPIN_NAMES = (
    "service.d",
    "posta-.service.d",
    "posta-intake-.service.d",
    f"{UNIT}.d",
)
UNIT_OVERRIDE_PATHS = (
    *(f"{root}/{name}" for root in SYSTEMD_OVERRIDE_ROOTS for name in UNIT_DROPIN_NAMES),
    *(f"{root}/{UNIT}" for root in ALTERNATE_UNIT_ROOTS),
)
FD_SPOOL = 3
FD_MAIN_MIGRATION_SOURCE = 9
MIGRATION_DIRECTORY = "/var/lib/posta-main-checkpoint-migration"
FD_MAIN = 4
FD_MAIN_ANCHOR_PIN = 5
FD_OPERATION_SCOPE = 6
FD_NODE = 19
FD_BUNDLE = 20
FD_LOADER = 21
FD_BOOTSTRAP = 22
FD_AUTHORITY_V2_CHANNEL = 23
FD_WITNESS_OBSERVE_CHANNEL = 24
FD_AUTHORITY_V2_ANCHOR_PIN = 25
FD_LAST = 25


def _scope_supervisor_identity():
    unit = 'posta-coordinator-supervisor.service'
    raw = subprocess.run([
        '/usr/bin/systemctl', '--system', 'show', '--all',
        '--property=MainPID,InvocationID,ControlGroup,ActiveState,Restart', unit,
    ], check=True, capture_output=True, text=True, timeout=5,
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}).stdout.splitlines()
    if any('=' not in line for line in raw):
        raise _unavailable()
    props = dict(line.split('=', 1) for line in raw)
    if (len(props) != len(raw) or set(props) != {'MainPID', 'InvocationID', 'ControlGroup', 'ActiveState', 'Restart'}
            or re.fullmatch('[1-9][0-9]*', props['MainPID']) is None
            or INVOCATION.fullmatch(props['InvocationID']) is None
            or props['ControlGroup'] != '/system.slice/' + unit
            or props['ActiveState'] != 'active' or props['Restart'] != 'no'):
        raise _unavailable()
    pid = int(props['MainPID'])
    with open(f'/proc/{pid}/stat', encoding='ascii') as stream:
        fields = stream.read().rsplit(')', 1)[1].split()
    with open(f'/proc/{pid}/cgroup', encoding='ascii') as stream:
        memberships = stream.read().splitlines()
    if len(fields) < 20 or memberships.count('0::' + props['ControlGroup']) != 1:
        raise _unavailable()
    return pid, props['InvocationID'], fields[19], props['ControlGroup']


def _open_operation_scope():
    path = '/run/posta-supervisor/operation-scope.sock'
    directory = _open_absolute_directory('/run/posta-supervisor', (0,), (0o755,))
    channel = None
    try:
        edge = os.stat('operation-scope.sock', dir_fd=directory, follow_symlinks=False)
        if not stat.S_ISSOCK(edge.st_mode) or (edge.st_uid, edge.st_gid, stat.S_IMODE(edge.st_mode)) != (0, os.getegid(), 0o660):
            raise _unavailable()
        before = _scope_supervisor_identity()
        channel = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
        channel.settimeout(2)
        channel.connect(path)
        peer = struct.unpack('3i', channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
        if peer != (before[0], 0, 0) or _scope_supervisor_identity() != before or _identity(edge) != _identity(os.stat('operation-scope.sock', dir_fd=directory, follow_symlinks=False)):
            raise _unavailable()
        channel.setblocking(False)
        return channel.detach()
    finally:
        if channel is not None:
            channel.close()
        os.close(directory)


def _unavailable():
    return RuntimeError("operational writable coordinator context unavailable")


def _identity(info):
    return (
        info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode,
        info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns,
    )


def _sha256(value):
    return hashlib.sha256(value).hexdigest()


def _pairs(items):
    result = {}
    for key, value in items:
        if key in result:
            raise _unavailable()
        result[key] = value
    return result


def _canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def _strict_json(value):
    try:
        parsed = json.loads(value.decode("ascii"), object_pairs_hook=_pairs)
    except Exception as error:
        raise _unavailable() from error
    if _canonical(parsed) != value:
        raise _unavailable()
    return parsed


def _read_file(fd, owners, mode, limit):
    before = os.fstat(fd)
    if (
        not stat.S_ISREG(before.st_mode) or before.st_uid not in owners
        or before.st_nlink != 1 or stat.S_IMODE(before.st_mode) != mode
        or not 0 < before.st_size <= limit
    ):
        raise _unavailable()
    chunks = []
    offset = 0
    while offset < before.st_size:
        chunk = os.pread(fd, min(65_536, before.st_size - offset), offset)
        if not chunk:
            raise _unavailable()
        chunks.append(chunk)
        offset += len(chunk)
    if offset != before.st_size or _identity(os.fstat(fd)) != _identity(before):
        raise _unavailable()
    return b"".join(chunks), _identity(before)


def _open_at(directory_fd, name, flags):
    if not isinstance(name, str) or not name or name in (".", "..") or "/" in name or "\x00" in name:
        raise _unavailable()
    try:
        return os.open(name, flags, dir_fd=directory_fd)
    except OSError as error:
        raise _unavailable() from error


def _directory(fd, owners, modes):
    info = os.fstat(fd)
    if (
        not stat.S_ISDIR(info.st_mode) or info.st_uid not in owners
        or stat.S_IMODE(info.st_mode) not in modes
        or stat.S_IMODE(info.st_mode) & 0o022
    ):
        raise _unavailable()
    return _identity(info)


def _open_absolute_directory(path, owners, final_modes):
    if not isinstance(path, str) or not path.startswith("/") or "\x00" in path:
        raise _unavailable()
    parts = tuple(part for part in path.split("/") if part)
    fd = os.open("/", DIRECTORY_FLAGS)
    try:
        _directory(fd, (0,), (0o555, 0o755))
        for index, part in enumerate(parts):
            parent_fd = fd
            fd = _open_at(parent_fd, part, DIRECTORY_FLAGS)
            try:
                _directory(
                    fd,
                    owners if index == len(parts) - 1 else (0,),
                    final_modes if index == len(parts) - 1 else (0o555, 0o755),
                )
            finally:
                os.close(parent_fd)
        return fd
    except BaseException:
        os.close(fd)
        raise


def _open_absolute_file(path, owners, mode, limit):
    parent, name = path.rsplit("/", 1)
    parent_fd = _open_absolute_directory(parent or "/", (0,), (0o555, 0o755))
    fd = None
    try:
        try:
            fd = _open_at(parent_fd, name, FILE_FLAGS)
            _read_file(fd, owners, mode, limit)
        finally:
            os.close(parent_fd)
        return fd
    except BaseException:
        if fd is not None:
            os.close(fd)
        raise


def _validate_anchor_pin_fd(fd, expected_uid=0, expected_gid=0):
    value, identity = _read_file(fd, (expected_uid,), 0o444, 65)
    info = os.fstat(fd)
    if (
        info.st_gid != expected_gid
        or len(value) != 65
        or re.fullmatch(rb"[a-f0-9]{64}\n", value) is None
    ):
        raise _unavailable()
    return identity


def _open_authority_v2_anchor_pin(path=FIXED_AUTHORITY_V2_ANCHOR_PIN):
    fd = _open_absolute_file(path, (0,), 0o444, 65)
    try:
        identity = _validate_anchor_pin_fd(fd)
        if _identity(os.lstat(path)) != identity:
            raise _unavailable()
        return fd, identity
    except BaseException:
        os.close(fd)
        raise


def _revalidate_anchor_pin(
    fd, identity, path=FIXED_AUTHORITY_V2_ANCHOR_PIN,
    expected_uid=0, expected_gid=0,
):
    if (
        _validate_anchor_pin_fd(fd, expected_uid, expected_gid) != identity
        or _identity(os.lstat(path)) != identity
    ):
        raise _unavailable()


def _assert_absent_absolute(path, trusted_owner=0):
    if not isinstance(path, str) or not path.startswith("/") or "\x00" in path:
        raise _unavailable()
    parts = tuple(part for part in path.split("/") if part)
    if not parts:
        raise _unavailable()
    accepted = (0,) if trusted_owner == 0 else (0, trusted_owner)
    fd = os.open("/", DIRECTORY_FLAGS)
    try:
        root = os.fstat(fd)
        if root.st_uid != 0 or stat.S_IMODE(root.st_mode) & 0o022:
            raise _unavailable()
        for part in parts[:-1]:
            try:
                child = os.open(part, DIRECTORY_FLAGS, dir_fd=fd)
            except FileNotFoundError:
                return
            info = os.fstat(child)
            if (
                not stat.S_ISDIR(info.st_mode)
                or info.st_uid not in accepted
                or stat.S_IMODE(info.st_mode) & 0o022
            ):
                os.close(child)
                raise _unavailable()
            os.close(fd)
            fd = child
        try:
            os.stat(parts[-1], dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            return
        raise _unavailable()
    except OSError as error:
        raise _unavailable() from error
    finally:
        os.close(fd)


def assert_no_unit_overrides(paths=UNIT_OVERRIDE_PATHS, trusted_owner=0):
    if not isinstance(paths, tuple) or not paths:
        raise _unavailable()
    for path in paths:
        if not path.startswith("/lib/systemd/"):
            _assert_absent_absolute(path, trusted_owner)
            continue
        try:
            alias = os.lstat("/lib")
        except FileNotFoundError:
            continue
        if not stat.S_ISLNK(alias.st_mode):
            _assert_absent_absolute(path, trusted_owner)
            continue
        target = os.readlink("/lib")
        if alias.st_uid != 0 or alias.st_gid != 0 or alias.st_nlink != 1 or target not in ("usr/lib", "/usr/lib"):
            raise _unavailable()
        try:
            # Only the distro's fixed merged-/usr alias is recognized. The
            # destination hierarchy and every unit entry retain nofollow checks.
            _assert_absent_absolute("/usr" + path, trusted_owner)
        finally:
            if _identity(os.lstat("/lib")) != _identity(alias) or os.readlink("/lib") != target:
                raise _unavailable()


def _strict_selection(value, releases_root, fixture_only):
    parsed = _strict_json(value)
    fields = ("launcherSha256", "manifestSha256", "protocol", "pythonSha256", "releaseDir", "unitSha256", "version")
    if (
        not isinstance(parsed, dict) or tuple(parsed) != fields or parsed.get("version") != 1
        or parsed.get("protocol") != (FIXTURE_SELECTION_PROTOCOL if fixture_only else SELECTION_PROTOCOL)
        or any(not isinstance(parsed.get(field), str) or HASH.fullmatch(parsed[field]) is None for field in ("launcherSha256", "manifestSha256", "pythonSha256", "unitSha256"))
        or parsed.get("releaseDir") != f"{releases_root}/sha256-{parsed.get('manifestSha256', '')}"
    ):
        raise _unavailable()
    return parsed


def _strict_manifest(value, runtime_platform, runtime_architecture, fixture_only):
    parsed = _strict_json(value)
    fields = (
        "artifacts", "builderGid", "builderUid", "protocol",
        "requiredOwnerUid", "runtimeArchitecture", "runtimePlatform", "version",
    )
    if (
        not isinstance(parsed, dict) or tuple(parsed) != fields or parsed.get("version") != 1
        or parsed.get("protocol") != (FIXTURE_RELEASE_PROTOCOL if fixture_only else RELEASE_PROTOCOL)
        or parsed.get("requiredOwnerUid") != 0
        or not isinstance(parsed.get("builderUid"), int) or parsed["builderUid"] <= 0
        or not isinstance(parsed.get("builderGid"), int) or parsed["builderGid"] <= 0
        or parsed.get("runtimePlatform") != runtime_platform.lower()
        or parsed.get("runtimeArchitecture") != runtime_architecture.lower()
        or not isinstance(parsed.get("artifacts"), dict)
        or tuple(parsed["artifacts"]) != tuple(sorted(ARTIFACTS))
    ):
        raise _unavailable()
    for relative, (mode, limit) in ARTIFACTS.items():
        artifact = parsed["artifacts"].get(relative)
        if (
            not isinstance(artifact, dict) or tuple(artifact) != ("mode", "sha256", "size")
            or artifact.get("mode") != f"{mode:04o}"
            or not isinstance(artifact.get("sha256"), str) or HASH.fullmatch(artifact["sha256"]) is None
            or not isinstance(artifact.get("size"), int) or not 0 < artifact["size"] <= limit
        ):
            raise _unavailable()
    return parsed


def prepare_release_contract(
    credential_directory_fd, releases_root_fd, launcher_fd, python_fd, unit_fd,
    trusted_owner=0, releases_root=RELEASES_ROOT, runtime_platform=None,
    runtime_architecture=None, fixture_only=False, launcher_path=None,
    python_path=None, unit_path=None, override_paths=UNIT_OVERRIDE_PATHS,
):
    """Pin release bytes before opening the spool or secret credentials."""
    opened = []
    try:
        assert_no_unit_overrides(override_paths, trusted_owner)
        selection_fd = _open_at(credential_directory_fd, SELECTION, FILE_FLAGS)
        opened.append(selection_fd)
        selection_bytes, selection_identity = _read_file(selection_fd, (os.geteuid(),), 0o400, 4096)
        selection = _strict_selection(selection_bytes, releases_root, fixture_only)
        launcher_bytes, launcher_identity = _read_file(launcher_fd, (trusted_owner,), 0o555, 1024 * 1024)
        python_mode = stat.S_IMODE(os.fstat(python_fd).st_mode)
        if python_mode not in (0o555, 0o755):
            raise _unavailable()
        python_bytes, python_identity = _read_file(python_fd, (trusted_owner,), python_mode, 256 * 1024 * 1024)
        unit_bytes, unit_identity = _read_file(unit_fd, (trusted_owner,), 0o644, 1024 * 1024)
        if _sha256(launcher_bytes) != selection["launcherSha256"] or _sha256(python_bytes) != selection["pythonSha256"] or _sha256(unit_bytes) != selection["unitSha256"]:
            raise _unavailable()
        release_name = selection["releaseDir"].rsplit("/", 1)[-1]
        release_fd = _open_at(releases_root_fd, release_name, DIRECTORY_FLAGS)
        opened.append(release_fd)
        release_identity = _directory(release_fd, (trusted_owner,), (0o555,))
        if frozenset(os.listdir(release_fd)) != RELEASE_NAMES:
            raise _unavailable()
        directory_fds, directory_identities = {}, {}
        for name, expected_names in RELEASE_DIRECTORIES.items():
            child = _open_at(release_fd, name, DIRECTORY_FLAGS)
            opened.append(child)
            directory_fds[name] = child
            directory_identities[name] = _directory(child, (trusted_owner,), (0o555,))
            if frozenset(os.listdir(child)) != expected_names:
                raise _unavailable()
        manifest_fd = _open_at(release_fd, "release-manifest.json", FILE_FLAGS)
        opened.append(manifest_fd)
        manifest_bytes, manifest_identity = _read_file(manifest_fd, (trusted_owner,), 0o444, 65_536)
        manifest = _strict_manifest(manifest_bytes, runtime_platform or sys.platform, runtime_architecture or platform.machine(), fixture_only)
        if _sha256(manifest_bytes) != selection["manifestSha256"] or release_name != f"sha256-{selection['manifestSha256']}":
            raise _unavailable()
        artifact_fds, artifact_identities = {}, {}
        for relative, (mode, limit) in ARTIFACTS.items():
            directory, name = relative.split("/", 1)
            artifact_fd = _open_at(directory_fds[directory], name, FILE_FLAGS)
            opened.append(artifact_fd)
            artifact_fds[relative] = artifact_fd
            artifact_bytes, artifact_identity = _read_file(artifact_fd, (trusted_owner,), mode, limit)
            artifact_identities[relative] = artifact_identity
            expected = manifest["artifacts"][relative]
            if len(artifact_bytes) != expected["size"] or _sha256(artifact_bytes) != expected["sha256"]:
                raise _unavailable()
        contract = {
            "selection_fd": selection_fd, "selection_identity": selection_identity,
            "release_name": release_name, "release_fd": release_fd, "release_identity": release_identity,
            "directory_fds": directory_fds, "directory_identities": directory_identities,
            "manifest_fd": manifest_fd, "manifest_identity": manifest_identity,
            "artifact_fds": artifact_fds, "artifact_identities": artifact_identities,
            "launcher_fd": launcher_fd, "launcher_identity": launcher_identity,
            "launcher_path": launcher_path,
            "python_fd": python_fd, "python_identity": python_identity,
            "python_path": python_path,
            "unit_fd": unit_fd, "unit_identity": unit_identity,
            "unit_path": unit_path,
            "override_paths": override_paths,
            "trusted_owner": trusted_owner,
        }
        revalidate_release_contract(contract, credential_directory_fd, releases_root_fd)
        return contract
    except BaseException:
        for fd in reversed(opened):
            try: os.close(fd)
            except OSError: pass
        raise


def revalidate_release_contract(contract, credential_directory_fd, releases_root_fd):
    assert_no_unit_overrides(
        contract["override_paths"], contract["trusted_owner"]
    )
    if (
        _identity(os.fstat(contract["selection_fd"])) != contract["selection_identity"]
        or _identity(os.stat(SELECTION, dir_fd=credential_directory_fd, follow_symlinks=False)) != contract["selection_identity"]
        or _identity(os.fstat(contract["release_fd"])) != contract["release_identity"]
        or _identity(os.stat(contract["release_name"], dir_fd=releases_root_fd, follow_symlinks=False)) != contract["release_identity"]
        or frozenset(os.listdir(contract["release_fd"])) != RELEASE_NAMES
        or _identity(os.fstat(contract["launcher_fd"])) != contract["launcher_identity"]
        or _identity(os.fstat(contract["python_fd"])) != contract["python_identity"]
        or _identity(os.fstat(contract["unit_fd"])) != contract["unit_identity"]
        or (contract.get("launcher_path") is not None and _identity(os.lstat(contract["launcher_path"])) != contract["launcher_identity"])
        or (contract.get("python_path") is not None and _identity(os.stat(contract["python_path"])) != contract["python_identity"])
        or (contract.get("unit_path") is not None and _identity(os.lstat(contract["unit_path"])) != contract["unit_identity"])
        or _identity(os.fstat(contract["manifest_fd"])) != contract["manifest_identity"]
        or _identity(os.stat("release-manifest.json", dir_fd=contract["release_fd"], follow_symlinks=False)) != contract["manifest_identity"]
    ):
        raise _unavailable()
    for directory, descriptor in contract["directory_fds"].items():
        if _identity(os.fstat(descriptor)) != contract["directory_identities"][directory] or frozenset(os.listdir(descriptor)) != RELEASE_DIRECTORIES[directory]:
            raise _unavailable()
    for relative, descriptor in contract["artifact_fds"].items():
        directory, name = relative.split("/", 1)
        if _identity(os.fstat(descriptor)) != contract["artifact_identities"][relative] or _identity(os.stat(name, dir_fd=contract["directory_fds"][directory], follow_symlinks=False)) != contract["artifact_identities"][relative]:
            raise _unavailable()


def close_release_contract(contract):
    values = (*contract.get("artifact_fds", {}).values(), contract.get("manifest_fd"), *contract.get("directory_fds", {}).values(), contract.get("release_fd"), contract.get("selection_fd"))
    for fd in reversed(values):
        if isinstance(fd, int):
            try: os.close(fd)
            except OSError: pass


def _open_spool(owner):
    directory_fd = _open_absolute_directory(SPOOL_DIRECTORY, (owner,), (0o700,))
    try:
        spool_fd = _open_at(directory_fd, SPOOL_NAME, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
        pinned = os.fstat(spool_fd)
        edge = os.stat(SPOOL_NAME, dir_fd=directory_fd, follow_symlinks=False)
        if not stat.S_ISREG(pinned.st_mode) or pinned.st_nlink != 1 or pinned.st_uid != owner or pinned.st_gid != os.getegid() or stat.S_IMODE(pinned.st_mode) != 0o600 or _identity(pinned) != _identity(edge):
            raise _unavailable()
        return directory_fd, spool_fd, _identity(pinned)
    except BaseException:
        os.close(directory_fd)
        raise


def _open_main_material(directory_fd):
    descriptors = []
    try:
        main_fd = _open_at(directory_fd, MAIN_NAME, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
        descriptors.append(main_fd)
        info = os.fstat(main_fd)
        edge = os.stat(MAIN_NAME, dir_fd=directory_fd, follow_symlinks=False)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (os.geteuid(), os.getegid(), 0o600)
                or _identity(info) != _identity(edge)):
            raise _unavailable()
        pin_fd = _open_absolute_file(FIXED_MAIN_ANCHOR_PIN, (0,), 0o444, 65)
        descriptors.append(pin_fd)
        pin, pin_identity = _read_file(pin_fd, (0,), 0o444, 65)
        if re.fullmatch(rb'[0-9a-f]{64}\n', pin) is None or os.fstat(pin_fd).st_gid != 0:
            raise _unavailable()
        return main_fd, _identity(info), pin_fd, pin_identity
    except BaseException:
        for fd in descriptors:
            os.close(fd)
        raise


def _startup_supervisor_mode(scope_fd, contract):
    before = _scope_supervisor_identity()
    request = {'protocol': 'POSTA_SUPERVISOR_OPERATION_SCOPE_V1', 'op': 'mode',
               'phase': 'launcher', 'requestId': os.urandom(16).hex()}
    channel = socket.socket(fileno=scope_fd)
    try:
        channel.settimeout(15)
        peer = struct.unpack('3i', channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
        if peer != (before[0], 0, 0):
            raise _unavailable()
        channel.sendall(_canonical(request))
        raw = channel.recv(4097)
        value = _strict_json(raw)
        certificate = isinstance(value, dict) and value.get('protocol') == 'POSTA_SUPERVISOR_OPERATION_SCOPE_V4'
        ingress = certificate or isinstance(value, dict) and value.get('protocol') == 'POSTA_SUPERVISOR_OPERATION_SCOPE_V3'
        modern = certificate or isinstance(value, dict) and value.get('protocol') in ('POSTA_SUPERVISOR_OPERATION_SCOPE_V2', 'POSTA_SUPERVISOR_OPERATION_SCOPE_V3')
        fields = {*request, 'mode', 'recoveryRequestSha256', 'identity'} | ({'providerDiagnosticsConfigured'} if modern else set()) | ({'ingressConfigured'} if ingress else set()) | ({'certificateConfigured'} if certificate else set())
        if (_canonical(value) != raw or len(raw) > 4096 or not isinstance(value, dict)
                or set(value) != fields
                or value.get('protocol') != ('POSTA_SUPERVISOR_OPERATION_SCOPE_V4' if certificate else 'POSTA_SUPERVISOR_OPERATION_SCOPE_V3' if ingress else 'POSTA_SUPERVISOR_OPERATION_SCOPE_V2' if modern else request['protocol'])
                or any(value.get(key) != item for key, item in request.items() if key != 'protocol')
                or value['mode'] not in ('normal', 'recovery')
                or (modern and (type(value['providerDiagnosticsConfigured']) is not bool
                    or value['providerDiagnosticsConfigured'] != (value['mode'] == 'normal')))
                or (ingress and (type(value['ingressConfigured']) is not bool or value['ingressConfigured'] != (value['mode'] == 'normal')))
                or (certificate and (type(value['certificateConfigured']) is not bool or value['certificateConfigured'] != (value['mode'] == 'normal')))):
            raise _unavailable()
        identity = value['identity']
        with open('/proc/sys/kernel/random/boot_id', encoding='ascii') as stream:
            boot = stream.read().strip()
        if (not isinstance(identity, dict) or set(identity) != {'localGeneration', 'bootId',
                'supervisorInvocationId', 'coordinatorInvocationId', 'releaseSha256'}
                or not isinstance(identity['localGeneration'], str) or not 1 <= len(identity['localGeneration']) <= 128
                or identity['bootId'] != boot or identity['supervisorInvocationId'] != before[1]
                or identity['coordinatorInvocationId'] != os.environ.get('INVOCATION_ID')
                or identity['releaseSha256'] != contract['release_name'].removeprefix('sha256-')
                or _scope_supervisor_identity() != before):
            raise _unavailable()
        digest = value['recoveryRequestSha256']
        if ((value['mode'] == 'normal' and digest is not None)
                or (value['mode'] == 'recovery' and (not isinstance(digest, str) or HASH.fullmatch(digest) is None))):
            raise _unavailable()
        contract['provider_diagnostics_configured'] = value.get('providerDiagnosticsConfigured', False)
        contract['ingress_configured'] = value.get('ingressConfigured', False)
        contract['certificate_configured'] = value.get('certificateConfigured', False)
        contract['supervisor_session_identity'] = dict(identity)
        return value['mode']
    finally:
        channel.setblocking(False)
        channel.detach()


def _open_domain_channel(contract, main_pin_fd, scope_fd):
    anchor_fd = _open_at(contract['credential_directory_fd'], 'posta-intake-main-anchor', FILE_FLAGS)
    try:
        anchor_raw, _ = _read_file(anchor_fd, (os.geteuid(),), 0o400, 16384)
        pin, _ = _read_file(main_pin_fd, (0,), 0o444, 65)
        if hashlib.sha256(anchor_raw).hexdigest().encode('ascii') + b'\n' != pin:
            raise _unavailable()
        anchor = json.loads(anchor_raw)
        if anchor.get('protocol') == 'POSTA_INTAKE_MAIN_ANCHOR_V1':
            return None
        if anchor.get('protocol') not in ('POSTA_INTAKE_MAIN_ANCHOR_V2', 'POSTA_INTAKE_MAIN_ANCHOR_V3', 'POSTA_INTAKE_MAIN_ANCHOR_V4') or not isinstance(anchor.get('ownerEmail'), str):
            raise _unavailable()
        contract['main_checkpoint_v2'] = anchor.get('protocol') in ('POSTA_INTAKE_MAIN_ANCHOR_V3', 'POSTA_INTAKE_MAIN_ANCHOR_V4')
        _pin_auth_credential(contract, anchor)
        if contract['main_checkpoint_v2']:
            contract['migration_anchor'] = anchor
            contract['migration_anchor_sha256'] = hashlib.sha256(anchor_raw).hexdigest()
    finally:
        os.close(anchor_fd)
    if _startup_supervisor_mode(scope_fd, contract) == 'recovery':
        return None
    return _open_pinned_peer_channel(contract, ('posta_operational_domain_peer.py', 'posta-domain-peer-sha256'))


def _auth_fingerprint_binding(anchor):
    names = ('authFingerprintKeyId', 'authFingerprintKeySha256')
    if anchor.get('protocol') != 'POSTA_INTAKE_MAIN_ANCHOR_V4':
        if any(name in anchor for name in names):
            raise _unavailable()
        return None
    key_id, digest = (anchor.get(name) for name in names)
    if (not isinstance(key_id, str) or re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,127}', key_id) is None
            or not isinstance(digest, str) or HASH.fullmatch(digest) is None):
        raise _unavailable()
    return key_id, digest


def _pin_auth_credential(contract, anchor):
    binding = _auth_fingerprint_binding(anchor)
    if binding is None:
        return
    fd = _open_at(contract['credential_directory_fd'], 'posta-intake-auth-key', FILE_FLAGS)
    try:
        raw, identity = _read_file(fd, (os.geteuid(),), 0o400, 32)
        if len(raw) != 32 or identity[3] not in (0, os.getegid()) or hashlib.sha256(raw).hexdigest() != binding[1]:
            raise _unavailable()
        pin = (binding, identity)
        if 'auth_credential_pin' in contract and contract['auth_credential_pin'] != pin:
            raise _unavailable()
        if _identity(os.stat('posta-intake-auth-key', dir_fd=contract['credential_directory_fd'], follow_symlinks=False)) != identity:
            raise _unavailable()
        contract['auth_credential_pin'] = pin
    finally:
        os.close(fd)



def _migration_json(raw):
    # Migration schemas use their specified insertion order, unlike the sorted
    # supervisor JSON format. Preserve bytes and reject duplicate/nonfinite data.
    try:
        value = json.loads(raw.decode('utf-8'), object_pairs_hook=_pairs,
                           parse_constant=lambda _value: (_ for _ in ()).throw(_unavailable()))
        if (json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':')) + '\n').encode('utf-8') != raw:
            raise _unavailable()
        return value
    except (UnicodeError, ValueError, TypeError):
        raise _unavailable() from None


def _checkpoint_selection_value(raw, anchor, material, anchor_sha256):
    value = _strict_json(raw)
    hashes = {'preparedSelectionSha256', 'mainAnchorSha256', 'migrationLinkSha256', 'migrationSealSha256',
              'sourceManifestSha256', 'rebuildEvidenceSha256', 'finalizationEvidenceSha256',
              'releaseSelectionSha256', 'supervisorManifestSha256', 'coordinatorUnitSha256', 'rolePolicySha256', 'handoverSha256'}
    if (not isinstance(value, dict) or set(value) != hashes | {'version', 'protocol', 'selectionId', 'target', 'identity', 'head'}
            or value['version'] != 1 or type(value['version']) is not int
            or value['protocol'] != 'POSTA_MAIN_CHECKPOINT_ADMINISTRATIVE_SELECTION_V1'
            or re.fullmatch(r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}', str(value['selectionId'])) is None
            or any(not isinstance(value[key], str) or HASH.fullmatch(value[key]) is None for key in hashes)):
        raise _unavailable()
    if (value['target'] != {'path': SPOOL_DIRECTORY + '/' + MAIN_NAME, 'dev': anchor.get('mainDev'), 'ino': anchor.get('mainIno')}
            or value['identity'] != {key: anchor.get(key) for key in ('installationId', 'storeId', 'generationId', 'epochId', 'policyVersion')}
            or value['head'] != anchor.get('genesis') or value['mainAnchorSha256'] != anchor_sha256):
        raise _unavailable()
    names = {'preparedSelectionSha256': 'prepared-selection.json', 'mainAnchorSha256': 'anchor.json',
             'migrationLinkSha256': 'link.json', 'migrationSealSha256': 'seal.json',
             'sourceManifestSha256': 'source-manifest.json', 'rebuildEvidenceSha256': 'rebuild-evidence.json',
             'finalizationEvidenceSha256': 'finalization-evidence.json'}
    if any(hashlib.sha256(material[name]).hexdigest() != value[key] for key, name in names.items()):
        raise _unavailable()
    prepared = _migration_json(material['prepared-selection.json'])
    if (prepared.get('protocol') != 'POSTA_MAIN_CHECKPOINT_PREPARED_SELECTION_V1'
            or set(prepared) != {'protocol', 'files', 'authorityCurrent', 'admission', 'send'}
            or any(prepared[key] is not False for key in ('authorityCurrent', 'admission', 'send'))
            or prepared['files'].get('target.sqlite', {}).get('dev') != anchor.get('mainDev')
            or prepared['files'].get('target.sqlite', {}).get('ino') != anchor.get('mainIno')
            or _migration_json(material['link.json']).get('statement', {}).get('handoverSha256') != value['handoverSha256']):
        raise _unavailable()
    expected_names = {'source.sqlite', 'target.sqlite', 'source-manifest.json', 'rebuild-evidence.json', 'finalization-evidence.json', 'link.json', 'seal.json', 'anchor.json'}
    if not isinstance(prepared['files'], dict) or set(prepared['files']) != expected_names:
        raise _unavailable()
    for name, item in prepared['files'].items():
        if (not isinstance(item, dict) or set(item) != {'sha256', 'size', 'dev', 'ino'}
                or not isinstance(item['sha256'], str) or HASH.fullmatch(item['sha256']) is None
                or any(not isinstance(item[key], str) or re.fullmatch(r'0|[1-9][0-9]{0,19}', item[key]) is None or int(item[key]) >= 2**64 for key in ('size', 'dev', 'ino'))
                or int(item['size']) == 0
                or (name in material and hashlib.sha256(material[name]).hexdigest() != item['sha256'])):
            raise _unavailable()
    source = _migration_json(material['source-manifest.json'])
    if prepared['files']['source.sqlite'] != {'sha256': source.get('sourceArtifactSha256'), 'size': source.get('sourceArtifactSize'), 'dev': source.get('sourceArtifactDev'), 'ino': source.get('sourceArtifactIno')}:
        raise _unavailable()
    return value


def _open_main_migration_source(contract):
    if contract.get('main_checkpoint_v2', False) is not True:
        return None
    anchor = contract['migration_anchor']
    checkpoint = anchor.get('checkpoint')
    fields = {'protocol', 'genesisRoot', 'schemaHash', 'indexCatalogHash', 'migrationSealSha256', 'migrationLinkSha256'}
    if (not isinstance(checkpoint, dict) or set(checkpoint) != fields
            or checkpoint['protocol'] != 'POSTA_MAIN_MERKLE_V2'
            or any(not isinstance(checkpoint[key], str) or HASH.fullmatch(checkpoint[key]) is None for key in fields - {'protocol'})):
        raise _unavailable()
    directory = _open_absolute_directory(MIGRATION_DIRECTORY, (0,), (0o550,))
    opened = []
    try:
        if os.fstat(directory).st_gid != os.getegid():
            raise _unavailable()
        records = {}
        for name in ('source-manifest.json', 'link.json', 'seal.json', 'rebuild-evidence.json', 'finalization-evidence.json', 'anchor.json', 'prepared-selection.json', 'selection.json'):
            fd = _open_at(directory, name, FILE_FLAGS)
            opened.append(fd)
            raw, identity = _read_file(fd, (0,), 0o444, 65536)
            if os.fstat(fd).st_gid != os.getegid():
                raise _unavailable()
            records[name] = (raw, identity, fd)
        if (hashlib.sha256(records['link.json'][0]).hexdigest() != checkpoint['migrationLinkSha256']
                or hashlib.sha256(records['seal.json'][0]).hexdigest() != checkpoint['migrationSealSha256']):
            raise _unavailable()
        selected = _checkpoint_selection_value(records['selection.json'][0], anchor,
            {name: record[0] for name, record in records.items()}, contract['migration_anchor_sha256'])
        release_raw, _ = _read_file(contract['selection_fd'], (os.geteuid(),), 0o400, 4096)
        unit_raw, _ = _read_file(contract['unit_fd'], (0,), 0o644, 1048576)
        if (hashlib.sha256(release_raw).hexdigest() != selected['releaseSelectionSha256']
                or hashlib.sha256(unit_raw).hexdigest() != selected['coordinatorUnitSha256']):
            raise _unavailable()
        link = _migration_json(records['link.json'][0])
        seal = _migration_json(records['seal.json'][0])
        manifest = _migration_json(records['source-manifest.json'][0])
        statement = link.get('statement', {})
        if (link.get('protocol') != 'POSTA_MAIN_CHECKPOINT_MIGRATION_LINK_V1'
                or seal.get('protocol') != 'POSTA_MAIN_CHECKPOINT_MIGRATION_SEAL_V1'
                or manifest.get('protocol') != 'POSTA_MAIN_CHECKPOINT_SOURCE_MANIFEST_V1'
                or statement.get('sourceManifestSha256') != hashlib.sha256(records['source-manifest.json'][0]).hexdigest()
                or seal.get('rebuildEvidenceSha256') != hashlib.sha256(records['rebuild-evidence.json'][0]).hexdigest()
                or statement.get('authorityFinalizationSha256') != hashlib.sha256(records['finalization-evidence.json'][0]).hexdigest()
                or seal.get('migrationLinkSha256') != checkpoint['migrationLinkSha256']):
            raise _unavailable()
        fd = _open_at(directory, 'source.sqlite', FILE_FLAGS)
        opened.append(fd)
        info = os.fstat(fd)
        edge = os.stat('source.sqlite', dir_fd=directory, follow_symlinks=False)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_gid != os.getegid()
                or stat.S_IMODE(info.st_mode) != 0o444 or info.st_nlink != 1 or info.st_size <= 0
                or _identity(info) != _identity(edge)
                or str(info.st_dev) != manifest.get('sourceArtifactDev')
                or str(info.st_ino) != manifest.get('sourceArtifactIno')
                or str(info.st_size) != manifest.get('sourceArtifactSize')
                or statement.get('sourceArtifactSha256') != manifest.get('sourceArtifactSha256')):
            raise _unavailable()
        for suffix in ('-wal', '-shm', '-journal'):
            try:
                os.stat('source.sqlite' + suffix, dir_fd=directory, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                raise _unavailable()
        key_fd = _open_at(contract['credential_directory_fd'], 'posta-intake-main-migration-source-key', FILE_FLAGS)
        try:
            key_info = os.fstat(key_fd)
            if (not stat.S_ISREG(key_info.st_mode) or key_info.st_uid != os.geteuid()
                    or key_info.st_gid not in (0, os.getegid()) or stat.S_IMODE(key_info.st_mode) != 0o400
                    or key_info.st_nlink != 1 or key_info.st_size != 32):
                raise _unavailable()
        finally:
            os.close(key_fd)
        contract['migration_pins'] = (directory, records, _identity(info), _identity(os.fstat(directory)))
        opened.remove(fd)
        return fd
    except BaseException:
        os.close(directory)
        raise
    finally:
        for item in opened:
            os.close(item)


def _revalidate_main_migration_source(contract, source_fd):
    if source_fd is None:
        if contract.get('main_checkpoint_v2', False):
            raise _unavailable()
        return
    directory, records, expected, directory_identity = contract['migration_pins']
    if _identity(os.fstat(directory)) != directory_identity or _identity(os.stat(MIGRATION_DIRECTORY, follow_symlinks=False)) != directory_identity:
        raise _unavailable()
    if (_identity(os.fstat(source_fd)) != expected
            or _identity(os.stat('source.sqlite', dir_fd=directory, follow_symlinks=False)) != expected
            or fcntl.fcntl(source_fd, fcntl.F_GETFL) & os.O_ACCMODE != os.O_RDONLY):
        raise _unavailable()
    for name, (raw, identity, _fd) in records.items():
        reopened = _open_at(directory, name, FILE_FLAGS)
        try:
            current, current_identity = _read_file(reopened, (0,), 0o444, 65536)
            if current != raw or current_identity != identity:
                raise _unavailable()
        finally:
            os.close(reopened)

def _open_pinned_peer_channel(contract, helper):
    modules = []
    for filename, credential in (('posta-intake-peer.py', 'posta-intake-peer-sha256'), helper):
        source_path = '/opt/posta/libexec/' + filename
        fd = _open_absolute_file(source_path, (0,), 0o444, 1024 * 1024)
        hash_fd = _open_at(contract['credential_directory_fd'], credential, FILE_FLAGS)
        try:
            raw, source_identity = _read_file(fd, (0,), 0o444, 1024 * 1024)
            digest, _ = _read_file(hash_fd, (os.geteuid(),), 0o400, 65)
            if re.fullmatch(rb'[0-9a-f]{64}\n?', digest) is None or hashlib.sha256(raw).hexdigest().encode() != digest.strip():
                raise _unavailable()
            code = compile(raw, source_path, 'exec')
            if _identity(os.fstat(fd)) != source_identity or _identity(os.lstat(source_path)) != source_identity:
                raise _unavailable()
            module = types.ModuleType(filename.removesuffix('.py').replace('-', '_'))
            module.__file__ = source_path
            exec(code, module.__dict__)
            modules.append(module)
        finally:
            os.close(hash_fd)
            os.close(fd)
    return modules[1].accept_coordinator(modules[0]).detach()


def _open_diagnostics_channel(contract):
    configured = contract.get('provider_diagnostics_configured', False)
    if type(configured) is not bool:
        raise _unavailable()
    if not configured:
        return None
    return _open_pinned_peer_channel(contract,
        ('posta_provider_diagnostics_peer.py', 'posta-diagnostics-peer-sha256'))


def _open_ingress_channel(contract):
    configured = contract.get('ingress_configured', False)
    if type(configured) is not bool:
        raise _unavailable()
    if not configured:
        return None
    if _identity(os.fstat(32)) != contract.get('ingress_slot_identity'):
        raise _unavailable()
    source = '/opt/posta/libexec/posta_ingress_pair_peer.py'
    fd = _open_absolute_file(source, (0,), 0o444, 1024 * 1024)
    digest_fd = _open_at(contract['credential_directory_fd'], 'posta-ingress-pair-peer-sha256', FILE_FLAGS)
    try:
        raw, identity = _read_file(fd, (0,), 0o444, 1024 * 1024)
        digest, _ = _read_file(digest_fd, (os.geteuid(),), 0o400, 65)
        if re.fullmatch(rb'[a-f0-9]{64}\n?', digest) is None or hashlib.sha256(raw).hexdigest().encode() != digest.strip():
            raise _unavailable()
        helper = types.ModuleType('posta_ingress_pair_peer')
        helper.__file__ = source
        exec(compile(raw, source, 'exec'), helper.__dict__)
        if _identity(os.fstat(fd)) != identity or _identity(os.lstat(source)) != identity:
            raise _unavailable()
        base = types.SimpleNamespace(_open_absolute_directory=_open_absolute_directory,
            _scope_supervisor_identity=_scope_supervisor_identity, _identity=_identity)
        os.close(32)
        return helper.acquire_ingress_descriptor(base, 'coordinator', contract['release_name'].removeprefix('sha256-'))
    finally:
        os.close(fd); os.close(digest_fd)


def _open_certificate_channel(contract):
    configured = contract.get('certificate_configured', False)
    if type(configured) is not bool:
        raise _unavailable()
    if not configured:
        return None
    if _identity(os.fstat(33)) != contract.get('certificate_slot_identity'):
        raise _unavailable()
    source = '/opt/posta/libexec/posta_sns_certificate_pair_peer.py'
    fd = _open_absolute_file(source, (0,), 0o444, 1024 * 1024)
    digest_fd = _open_at(contract['credential_directory_fd'], 'posta-sns-certificate-pair-sha256', FILE_FLAGS)
    try:
        raw, identity = _read_file(fd, (0,), 0o444, 1024 * 1024)
        digest, _ = _read_file(digest_fd, (os.geteuid(),), 0o400, 65)
        if re.fullmatch(rb'[a-f0-9]{64}\n?', digest) is None or hashlib.sha256(raw).hexdigest().encode() != digest.strip():
            raise _unavailable()
        helper = types.ModuleType('posta_sns_certificate_pair_peer')
        helper.__file__ = source
        exec(compile(raw, source, 'exec'), helper.__dict__)
        if _identity(os.fstat(fd)) != identity or _identity(os.lstat(source)) != identity:
            raise _unavailable()
        base = types.SimpleNamespace(_open_absolute_directory=_open_absolute_directory,
            _scope_supervisor_identity=_scope_supervisor_identity, _identity=_identity)
        os.close(33)
        descriptor, session = helper.acquire_certificate_descriptor(base, 'coordinator', contract['release_name'].removeprefix('sha256-'))
        expected = contract['supervisor_session_identity']
        if descriptor != 33 or session != {key: expected[key] for key in ('localGeneration', 'bootId', 'supervisorInvocationId')}:
            os.close(descriptor)
            raise _unavailable()
        return descriptor
    finally:
        os.close(fd); os.close(digest_fd)


def _close_unlisted_fds(allowed, descriptor_directory=None):
    if not isinstance(allowed, frozenset) or allowed not in (
        frozenset((0, 1, 2, 3, 19, 20, 21, 22, 23)),
        frozenset((0, 1, 2, 7, 19, 20, 21, 22)),
        frozenset((0, 1, 2, 8, 19, 20, 21, 22)),
        frozenset((0, 1, 2, 3, 19, 20, 21, 22, 32)),
        frozenset((0, 1, 2, 3, 4, 5, 6, 7, 8, 19, 20, 21, 22, 23, 24, 25, 32, 33)),
        frozenset((0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 19, 20, 21, 22, 23, 24, 25, 32, 33)),
        frozenset((0, 1, 2, 23, 24, 25)),
        frozenset((0, 1, 2, 24, 26, 27)),
        frozenset((0, 1, 2, 3, 19, 20, 21, 22, 23, 24, 25)),
        frozenset((0, 1, 2, 3, 4, 5, 6, 19, 20, 21, 22, 23, 24, 25)),
        frozenset((0, 1, 2, 3, 4, 5, 6, 7, 19, 20, 21, 22, 23, 24, 25)),
        frozenset((0, 1, 2, 3, 4, 5, 6, 7, 8, 19, 20, 21, 22, 23, 24, 25)),
        frozenset((0, 1, 2, 3, 4, 5, 6, 9, 19, 20, 21, 22, 23, 24, 25)),
        frozenset((0, 1, 2, 3, 4, 5, 6, 7, 9, 19, 20, 21, 22, 23, 24, 25)),
        frozenset((0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 19, 20, 21, 22, 23, 24, 25)),
        frozenset((0, 1, 2, 3, 4, 5, 6, 7, 8, 19, 20, 21, 22, 23, 24, 25, 32)),
        frozenset((0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 19, 20, 21, 22, 23, 24, 25, 32)),
    ):
        raise _unavailable()
    root = descriptor_directory or (
        "/proc/self/fd" if sys.platform == "linux" else "/dev/fd"
    )
    try:
        descriptors = tuple(
            int(name) for name in os.listdir(root) if name.isdigit()
        )
    except OSError as error:
        raise _unavailable() from error
    for fd in descriptors:
        if fd not in allowed:
            try:
                os.close(fd)
            except OSError:
                pass
    for fd in allowed:
        try:
            os.fstat(fd)
        except OSError as error:
            if fd > 2:
                raise _unavailable() from error


def _start_authority_v2_channel(contract, credential_directory_fd, helper_fd, helper_identity):
    hash_fd = _open_at(credential_directory_fd, AUTHORITY_V2_PEER_HASH, FILE_FLAGS)
    parent = child = None
    duplicates = []
    pid = None
    try:
        expected_hash, _identity_hash = _read_file(hash_fd, (os.geteuid(),), 0o400, 64)
        helper_bytes, current_identity = _read_file(helper_fd, (0,), 0o444, 1024 * 1024)
        if (
            current_identity != helper_identity
            or _identity(os.lstat(FIXED_AUTHORITY_V2_PEER)) != helper_identity
            or HASH.fullmatch(expected_hash.decode("ascii", "strict")) is None
            or _sha256(helper_bytes) != expected_hash.decode("ascii")
        ):
            raise _unavailable()
        parent, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
        parent.setblocking(False)
        duplicates = [
            fcntl.fcntl(contract["python_fd"], fcntl.F_DUPFD_CLOEXEC, 64),
            fcntl.fcntl(helper_fd, fcntl.F_DUPFD_CLOEXEC, 64),
            fcntl.fcntl(child.fileno(), fcntl.F_DUPFD_CLOEXEC, 64),
        ]
        child.close()
        child = None
        pid = os.fork()
        if pid == 0:
            try:
                parent.close()
                os.dup2(duplicates[2], FD_AUTHORITY_V2_CHANNEL, inheritable=True)
                os.dup2(duplicates[0], 24, inheritable=True)
                os.dup2(duplicates[1], 25, inheritable=True)
                _close_unlisted_fds(frozenset((0, 1, 2, 23, 24, 25)))
                python = "/proc/self/fd/24"
                peer = "/proc/self/fd/25"
                os.execve(
                    python,
                    (python, "-I", "-B", peer),
                    {
                        "NODE_ENV": "production",
                        "POSTA_PROCESS_ROLE": "intake-coordinator-authority-v2-channel",
                    },
                )
            except BaseException:
                os._exit(70)
        return parent.detach(), pid
    except BaseException:
        if pid not in (None, 0):
            try: os.kill(pid, signal.SIGKILL)
            except OSError: pass
            try: os.waitpid(pid, 0)
            except OSError: pass
        raise
    finally:
        try: os.close(hash_fd)
        except OSError: pass
        for descriptor in duplicates:
            try: os.close(descriptor)
            except OSError: pass
        if parent is not None:
            try: parent.close()
            except OSError: pass
        if child is not None:
            try: child.close()
            except OSError: pass


def _start_witness_observe_channel(
    contract, credential_directory_fd, peer_fd, peer_identity, core_fd, core_identity,
):
    peer_hash_fd = _open_at(credential_directory_fd, WITNESS_OBSERVE_PEER_HASH, FILE_FLAGS)
    core_hash_fd = _open_at(credential_directory_fd, WITNESS_OBSERVE_CORE_HASH, FILE_FLAGS)
    parent = child = None
    duplicates = []
    pid = None
    try:
        peer_hash, _ = _read_file(peer_hash_fd, (os.geteuid(),), 0o400, 64)
        core_hash, _ = _read_file(core_hash_fd, (os.geteuid(),), 0o400, 64)
        peer_bytes, current_peer_identity = _read_file(peer_fd, (0,), 0o444, 1024 * 1024)
        core_bytes, current_core_identity = _read_file(core_fd, (0,), 0o444, 1024 * 1024)
        if (
            current_peer_identity != peer_identity
            or current_core_identity != core_identity
            or _identity(os.lstat(FIXED_WITNESS_OBSERVE_PEER)) != peer_identity
            or _identity(os.lstat(FIXED_WITNESS_OBSERVE_CORE)) != core_identity
            or HASH.fullmatch(peer_hash.decode("ascii", "strict")) is None
            or HASH.fullmatch(core_hash.decode("ascii", "strict")) is None
            or _sha256(peer_bytes) != peer_hash.decode("ascii")
            or _sha256(core_bytes) != core_hash.decode("ascii")
        ):
            raise _unavailable()
        parent, child = socket.socketpair(
            socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC
        )
        parent.setblocking(False)
        duplicates = [
            fcntl.fcntl(contract["python_fd"], fcntl.F_DUPFD_CLOEXEC, 64),
            fcntl.fcntl(peer_fd, fcntl.F_DUPFD_CLOEXEC, 64),
            fcntl.fcntl(child.fileno(), fcntl.F_DUPFD_CLOEXEC, 64),
        ]
        child.close()
        child = None
        pid = os.fork()
        if pid == 0:
            try:
                parent.close()
                if (
                    _identity(os.lstat(FIXED_WITNESS_OBSERVE_PEER)) != peer_identity
                    or _identity(os.lstat(FIXED_WITNESS_OBSERVE_CORE)) != core_identity
                ):
                    raise _unavailable()
                os.dup2(duplicates[2], FD_WITNESS_OBSERVE_CHANNEL, inheritable=True)
                os.dup2(duplicates[0], 26, inheritable=True)
                os.dup2(duplicates[1], 27, inheritable=True)
                _close_unlisted_fds(frozenset((0, 1, 2, 24, 26, 27)))
                python = "/proc/self/fd/26"
                peer = "/proc/self/fd/27"
                os.execve(
                    python,
                    (python, "-I", "-B", peer),
                    {
                        "NODE_ENV": "production",
                        "POSTA_PROCESS_ROLE":
                            "intake-coordinator-witness-observe-channel",
                    },
                )
            except BaseException:
                os._exit(70)
        return parent.detach(), pid
    except BaseException:
        if pid not in (None, 0):
            try: os.kill(pid, signal.SIGKILL)
            except OSError: pass
            try: os.waitpid(pid, 0)
            except OSError: pass
        raise
    finally:
        for descriptor in (peer_hash_fd, core_hash_fd, *duplicates):
            try: os.close(descriptor)
            except OSError: pass
        if parent is not None:
            try: parent.close()
            except OSError: pass
        if child is not None:
            try: child.close()
            except OSError: pass


def _loader_data_url(contract):
    descriptor = contract["artifact_fds"]["app/intake-loader.mjs"]
    value, identity = _read_file(
        descriptor,
        (contract["trusted_owner"],),
        0o444,
        ARTIFACTS["app/intake-loader.mjs"][1],
    )
    if identity != contract["artifact_identities"]["app/intake-loader.mjs"]:
        raise _unavailable()
    return "data:text/javascript;base64," + base64.b64encode(value).decode("ascii")


def _exec_contract_impl(
    contract, spool_directory_fd, spool_fd, spool_identity,
    helper_fd, helper_identity, witness_peer_fd, witness_peer_identity,
    witness_core_fd, witness_core_identity, anchor_pin_fd, anchor_pin_identity,
    helper_pids, main_fd, main_identity, main_pin_fd, main_pin_identity, scope_fd,
    anchor_pin_path=FIXED_AUTHORITY_V2_ANCHOR_PIN,
    anchor_pin_uid=0, anchor_pin_gid=0,
    domain_fd=None, diagnostics_fd=None, migration_source_fd=None, ingress_fd=None, certificate_fd=None,
):
    revalidate_release_contract(contract, contract["credential_directory_fd"], contract["releases_root_fd"])
    loader_url = _loader_data_url(contract)
    if _identity(os.fstat(spool_fd)) != spool_identity or _identity(os.stat(SPOOL_NAME, dir_fd=spool_directory_fd, follow_symlinks=False)) != spool_identity:
        raise _unavailable()
    channel_fd = None
    witness_channel_fd = None
    helper_pid = None
    witness_helper_pid = None
    channel_fd, helper_pid = _start_authority_v2_channel(
        contract, contract["credential_directory_fd"], helper_fd, helper_identity
    )
    helper_pids.append(helper_pid)
    witness_channel_fd, witness_helper_pid = _start_witness_observe_channel(
        contract, contract["credential_directory_fd"],
        witness_peer_fd, witness_peer_identity, witness_core_fd, witness_core_identity,
    )
    helper_pids.append(witness_helper_pid)
    _revalidate_anchor_pin(
        anchor_pin_fd, anchor_pin_identity, anchor_pin_path,
        anchor_pin_uid, anchor_pin_gid,
    )
    sources = (
        main_fd, main_pin_fd, scope_fd,
        spool_fd,
        contract["artifact_fds"]["bin/node"],
        contract["artifact_fds"]["app/intake-coordinator-context.mjs"],
        contract["artifact_fds"]["app/intake-loader.mjs"],
        contract["artifact_fds"]["app/intake-bootstrap.mjs"],
        channel_fd,
        witness_channel_fd,
        anchor_pin_fd,
    )
    if domain_fd is not None:
        sources += (domain_fd,)
    if diagnostics_fd is not None:
        if domain_fd is None:
            raise _unavailable()
        sources += (diagnostics_fd,)
    if migration_source_fd is not None:
        sources += (migration_source_fd,)
    if ingress_fd is not None:
        if diagnostics_fd is None or domain_fd is None:
            raise _unavailable()
        sources += (ingress_fd,)
    if certificate_fd is not None:
        if ingress_fd is None:
            raise _unavailable()
        sources += (certificate_fd,)
    duplicates = []
    try:
        duplicates = [fcntl.fcntl(source, fcntl.F_DUPFD_CLOEXEC, 64) for source in sources]
        revalidate_release_contract(contract, contract["credential_directory_fd"], contract["releases_root_fd"])
        if _identity(os.fstat(spool_fd)) != spool_identity:
            raise _unavailable()
        if (_identity(os.fstat(main_fd)) != main_identity
                or _identity(os.stat(MAIN_NAME, dir_fd=spool_directory_fd, follow_symlinks=False)) != main_identity
                or _identity(os.fstat(main_pin_fd)) != main_pin_identity):
            raise _unavailable()
        _revalidate_anchor_pin(
            anchor_pin_fd, anchor_pin_identity, anchor_pin_path,
            anchor_pin_uid, anchor_pin_gid,
        )
        _revalidate_main_migration_source(contract, migration_source_fd)
        if contract.get('migration_anchor') is not None:
            _pin_auth_credential(contract, contract['migration_anchor'])
        if migration_source_fd is not None:
            os.close(contract["migration_pins"][0])
        close_release_contract(contract)
        for name in ("credential_directory_fd", "releases_root_fd", "launcher_fd", "python_fd", "unit_fd"):
            os.close(contract[name])
        for descriptor in (helper_fd, witness_peer_fd, witness_core_fd, anchor_pin_fd, main_fd, main_pin_fd, scope_fd):
            os.close(descriptor)
        if domain_fd is not None:
            os.close(domain_fd)
        if diagnostics_fd is not None:
            os.close(diagnostics_fd)
        if migration_source_fd is not None:
            os.close(migration_source_fd)
        if ingress_fd is not None:
            os.close(ingress_fd)
        if certificate_fd is not None:
            os.close(certificate_fd)
        os.close(spool_fd)
        os.close(spool_directory_fd)
        os.close(channel_fd)
        channel_fd = None
        os.close(witness_channel_fd)
        witness_channel_fd = None
        targets = (
            FD_MAIN, FD_MAIN_ANCHOR_PIN, FD_OPERATION_SCOPE,
            FD_SPOOL, FD_NODE, FD_BUNDLE, FD_LOADER, FD_BOOTSTRAP,
            FD_AUTHORITY_V2_CHANNEL, FD_WITNESS_OBSERVE_CHANNEL,
            FD_AUTHORITY_V2_ANCHOR_PIN,
        ) + ((7,) if domain_fd is not None else ()) + ((8,) if diagnostics_fd is not None else ()) + ((FD_MAIN_MIGRATION_SOURCE,) if migration_source_fd is not None else ()) + ((32,) if ingress_fd is not None else ()) + ((33,) if certificate_fd is not None else ())
        for source, target in zip(duplicates, targets):
            os.dup2(source, target, inheritable=True)
    finally:
        for fd in duplicates:
            try: os.close(fd)
            except OSError: pass
        if channel_fd is not None:
            try: os.close(channel_fd)
            except OSError: pass
        if witness_channel_fd is not None:
            try: os.close(witness_channel_fd)
            except OSError: pass
    if _identity(os.fstat(FD_SPOOL)) != spool_identity or _identity(os.fstat(FD_NODE)) != contract["artifact_identities"]["bin/node"] or _identity(os.fstat(FD_BUNDLE)) != contract["artifact_identities"]["app/intake-coordinator-context.mjs"] or _identity(os.fstat(FD_LOADER)) != contract["artifact_identities"]["app/intake-loader.mjs"] or _identity(os.fstat(FD_BOOTSTRAP)) != contract["artifact_identities"]["app/intake-bootstrap.mjs"] or not stat.S_ISSOCK(os.fstat(FD_AUTHORITY_V2_CHANNEL).st_mode) or not stat.S_ISSOCK(os.fstat(FD_WITNESS_OBSERVE_CHANNEL).st_mode) or _identity(os.fstat(FD_AUTHORITY_V2_ANCHOR_PIN)) != anchor_pin_identity:
        raise _unavailable()
    invocation = os.environ.get("INVOCATION_ID", "")
    if (_identity(os.fstat(FD_MAIN)) != main_identity
            or _identity(os.fstat(FD_MAIN_ANCHOR_PIN)) != main_pin_identity
            or not stat.S_ISSOCK(os.fstat(FD_OPERATION_SCOPE).st_mode)):
        raise _unavailable()
    if INVOCATION.fullmatch(invocation) is None:
        raise _unavailable()
    environment = {
        "CREDENTIALS_DIRECTORY": CREDENTIAL_DIRECTORY, "INVOCATION_ID": invocation,
        "NODE_ENV": "production", "POSTA_INTAKE_ROLE": "coordinator",
        "POSTA_INTAKE_SPOOL_FD": str(FD_SPOOL), "POSTA_AUTHORITY_V2_CHANNEL": "1",
        "POSTA_WITNESS_OBSERVE_FD": str(FD_WITNESS_OBSERVE_CHANNEL),
        "POSTA_COORDINATOR_ANCHOR_FD": str(FD_AUTHORITY_V2_ANCHOR_PIN),
        "SYSTEMD_EXEC_PID": str(os.getpid()),
    }
    assert_no_unit_overrides(
        contract["override_paths"], contract["trusted_owner"]
    )
    inherited = frozenset((0, 1, 2, FD_SPOOL, FD_MAIN, FD_MAIN_ANCHOR_PIN, FD_OPERATION_SCOPE, FD_NODE, FD_BUNDLE, FD_LOADER, FD_BOOTSTRAP, FD_AUTHORITY_V2_CHANNEL, FD_WITNESS_OBSERVE_CHANNEL, FD_AUTHORITY_V2_ANCHOR_PIN))
    if domain_fd is not None:
        if not stat.S_ISSOCK(os.fstat(7).st_mode):
            raise _unavailable()
        inherited |= {7}
    if diagnostics_fd is not None:
        if not stat.S_ISSOCK(os.fstat(8).st_mode):
            raise _unavailable()
        inherited |= {8}
    if migration_source_fd is not None:
        if (_identity(os.fstat(FD_MAIN_MIGRATION_SOURCE)) != contract["migration_pins"][2]
                or fcntl.fcntl(FD_MAIN_MIGRATION_SOURCE, fcntl.F_GETFL) & os.O_ACCMODE != os.O_RDONLY):
            raise _unavailable()
        inherited |= {FD_MAIN_MIGRATION_SOURCE}
    if ingress_fd is not None:
        if not stat.S_ISSOCK(os.fstat(32).st_mode):
            raise _unavailable()
        inherited |= {32}
    if certificate_fd is not None:
        if not stat.S_ISSOCK(os.fstat(33).st_mode):
            raise _unavailable()
        inherited |= {33}
    _close_unlisted_fds(inherited)
    node, bundle, loader, bootstrap = f"/proc/self/fd/{FD_NODE}", f"/proc/self/fd/{FD_BUNDLE}", f"/proc/self/fd/{FD_LOADER}", f"/proc/self/fd/{FD_BOOTSTRAP}"
    os.execve(node, (
        node, "--no-addons", "--permission", "--allow-worker",
        f"--allow-fs-read=/proc/self/fd/{FD_SPOOL}",
        f"--allow-fs-read=/proc/self/fd/{FD_MAIN}",
        f"--allow-fs-read=/proc/self/fd/{FD_MAIN_ANCHOR_PIN}",
        f"--allow-fs-read=/proc/self/fdinfo/{FD_OPERATION_SCOPE}",
        *(("--allow-fs-read=/proc/self/fdinfo/7",) if domain_fd is not None else ()),
        *(("--allow-fs-read=/proc/self/fdinfo/8",) if diagnostics_fd is not None else ()),
        *(("--allow-fs-read=/proc/self/fdinfo/33",) if certificate_fd is not None else ()),
        *(("--allow-fs-read=/proc/self/fd/9", "--allow-fs-read=" + MIGRATION_DIRECTORY) if migration_source_fd is not None else ()),
        f"--allow-fs-read={FIXED_MAIN_ANCHOR_PIN}",
        "--allow-fs-read=/proc/sys/kernel/random/boot_id",
        f"--allow-fs-read={SPOOL_DIRECTORY}",
        f"--allow-fs-read={CREDENTIAL_DIRECTORY}",
        f"--allow-fs-read=/proc/self/fdinfo/{FD_AUTHORITY_V2_CHANNEL}",
        f"--allow-fs-read=/proc/self/fdinfo/{FD_WITNESS_OBSERVE_CHANNEL}",
        f"--allow-fs-read=/proc/self/fd/{FD_AUTHORITY_V2_ANCHOR_PIN}",
        f"--allow-fs-read={bundle}", f"--allow-fs-read={loader}", f"--allow-fs-read={bootstrap}",
        f"--allow-fs-write=/proc/self/fd/{FD_SPOOL}",
        f"--allow-fs-write=/proc/self/fd/{FD_MAIN}",
        f"--allow-fs-write={SPOOL_DIRECTORY}/{MAIN_NAME}-wal",
        f"--allow-fs-write={SPOOL_DIRECTORY}/{MAIN_NAME}-shm",
        f"--allow-fs-write={SPOOL_DIRECTORY}/{SPOOL_NAME}-wal",
        f"--allow-fs-write={SPOOL_DIRECTORY}/{SPOOL_NAME}-shm",
        f"--experimental-loader={loader_url}", "--import=posta:intake-bootstrap",
        "--input-type=module", "--eval=import 'posta:intake-entry';",
    ), environment)


def _terminate_helper(pid):
    if not isinstance(pid, int) or pid <= 1:
        return
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        os.waitpid(pid, 0)
    except ChildProcessError:
        pass


def _exec_contract(
    contract, spool_directory_fd, spool_fd, spool_identity,
    helper_fd, helper_identity, witness_peer_fd, witness_peer_identity,
    witness_core_fd, witness_core_identity, anchor_pin_fd, anchor_pin_identity,
    anchor_pin_path=FIXED_AUTHORITY_V2_ANCHOR_PIN,
    anchor_pin_uid=0, anchor_pin_gid=0,
):
    helper_pids = []
    owned = []
    try:
        main_fd, main_identity, main_pin_fd, main_pin_identity = _open_main_material(spool_directory_fd)
        owned.extend((main_fd, main_pin_fd))
        scope_fd = _open_operation_scope()
        owned.append(scope_fd)
        domain_fd = _open_domain_channel(contract, main_pin_fd, scope_fd)
        if domain_fd is not None:
            owned.append(domain_fd)
        migration_source_fd = _open_main_migration_source(contract)
        if migration_source_fd is not None:
            owned.extend((migration_source_fd, contract["migration_pins"][0]))
        diagnostics_fd = _open_diagnostics_channel(contract)
        if diagnostics_fd is not None:
            owned.append(diagnostics_fd)
        ingress_fd = _open_ingress_channel(contract)
        if ingress_fd is not None:
            owned.append(ingress_fd)
        certificate_fd = _open_certificate_channel(contract)
        if certificate_fd is not None:
            owned.append(certificate_fd)
        return _exec_contract_impl(
            contract, spool_directory_fd, spool_fd, spool_identity,
            helper_fd, helper_identity, witness_peer_fd, witness_peer_identity,
            witness_core_fd, witness_core_identity, anchor_pin_fd,
            anchor_pin_identity, helper_pids, main_fd, main_identity,
            main_pin_fd, main_pin_identity, scope_fd, anchor_pin_path,
            anchor_pin_uid, anchor_pin_gid, domain_fd=domain_fd, diagnostics_fd=diagnostics_fd, migration_source_fd=migration_source_fd, ingress_fd=ingress_fd, certificate_fd=certificate_fd,
        )
    except BaseException:
        for pid in reversed(helper_pids):
            _terminate_helper(pid)
        raise
    finally:
        for fd in owned:
            try: os.close(fd)
            except OSError: pass


def main():
    if sys.platform != "linux" or len(sys.argv) != 1 or os.geteuid() <= 0 or os.getuid() != os.geteuid() or os.getgid() != os.getegid() or os.environ.get("CREDENTIALS_DIRECTORY") != CREDENTIAL_DIRECTORY:
        raise _unavailable()
    try:
        os.fstat(32)
    except OSError as error:
        if error.errno != errno.EBADF:
            raise
    else:
        raise _unavailable()
    os.dup2(0, 32, inheritable=False)
    ingress_slot_identity = _identity(os.fstat(32))
    try:
        os.fstat(33)
    except OSError as error:
        if error.errno != errno.EBADF:
            raise
    else:
        raise _unavailable()
    os.dup2(0, 33, inheritable=False)
    certificate_slot_identity = _identity(os.fstat(33))
    owner = os.geteuid()
    credential_directory_fd = _open_absolute_directory(CREDENTIAL_DIRECTORY, (0, owner), (0o500, 0o700))
    releases_root_fd = _open_absolute_directory(RELEASES_ROOT, (0,), (0o555,))
    launcher_fd = _open_absolute_file(FIXED_LAUNCHER, (0,), 0o555, 1024 * 1024)
    unit_fd = _open_absolute_file(FIXED_UNIT, (0,), 0o644, 1024 * 1024)
    helper_fd = _open_absolute_file(FIXED_AUTHORITY_V2_PEER, (0,), 0o444, 1024 * 1024)
    helper_identity = _identity(os.fstat(helper_fd))
    witness_peer_fd = _open_absolute_file(
        FIXED_WITNESS_OBSERVE_PEER, (0,), 0o444, 1024 * 1024
    )
    witness_peer_identity = _identity(os.fstat(witness_peer_fd))
    witness_core_fd = _open_absolute_file(
        FIXED_WITNESS_OBSERVE_CORE, (0,), 0o444, 1024 * 1024
    )
    witness_core_identity = _identity(os.fstat(witness_core_fd))
    anchor_pin_fd, anchor_pin_identity = _open_authority_v2_anchor_pin()
    # /proc/self/exe is a kernel-owned magic link; O_NOFOLLOW would reject it
    # before the release contract can pin the opened executable identity.
    python_fd = os.open("/proc/self/exe", SELF_EXEC_FLAGS)
    contract = None
    descriptors = [
        credential_directory_fd, releases_root_fd, launcher_fd, python_fd, unit_fd,
        helper_fd, witness_peer_fd, witness_core_fd, anchor_pin_fd,
    ]
    try:
        contract = prepare_release_contract(
            credential_directory_fd, releases_root_fd, launcher_fd, python_fd, unit_fd,
            launcher_path=FIXED_LAUNCHER, python_path="/proc/self/exe",
            unit_path=FIXED_UNIT,
        )
        contract.update({"credential_directory_fd": credential_directory_fd, "releases_root_fd": releases_root_fd,
                         "ingress_slot_identity": ingress_slot_identity, "certificate_slot_identity": certificate_slot_identity})
        spool_directory_fd, spool_fd, spool_identity = _open_spool(owner)
        descriptors.extend((spool_directory_fd, spool_fd))
        _exec_contract(
            contract, spool_directory_fd, spool_fd, spool_identity,
            helper_fd, helper_identity, witness_peer_fd, witness_peer_identity,
            witness_core_fd, witness_core_identity, anchor_pin_fd,
            anchor_pin_identity,
        )
    finally:
        if contract is not None:
            close_release_contract(contract)
        for fd in descriptors:
            try: os.close(fd)
            except OSError: pass
        for slot in (32,33):
            try: os.close(slot)
            except OSError: pass


if __name__ == "__main__":
    try: main()
    except BaseException as error:
        frames = [{'file': os.path.basename(frame.filename), 'function': frame.name, 'line': frame.lineno}
                  for frame in traceback.extract_tb(error.__traceback__)]
        sys.stderr.write(json.dumps({'coordinatorLauncherFailure': type(error).__name__, 'frames': frames}, sort_keys=True) + '\n')
        sys.exit(1)
