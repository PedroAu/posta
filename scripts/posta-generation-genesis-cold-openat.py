#!/usr/bin/python3
"""Open a selected content-addressed release and phase through dirfds.

This launcher is deliberately zero-argument.  It passes only already-open,
pinned descriptors to the cold loader and never serializes keys through argv,
the environment, stdout or stderr.

The launcher never follows a ``current`` symlink. A root-owned canonical
credential selects one immutable release directory and pins its manifest,
launcher and Python runtime before any recovery artifact is opened.
"""

import fcntl
import hashlib
import json
import os
import platform
import re
import stat
import sys


UNIT = "posta-coordinator-recovery-generation-genesis-cold-v2.service"
RELEASES_ROOT = "/opt/posta/releases/operational-recovery-generation-genesis-cold-v2"
FIXED_LAUNCHER = "/opt/posta/libexec/posta-generation-genesis-cold-openat.py"
FIXED_UNIT = "/etc/systemd/system/posta-coordinator-recovery-generation-genesis-cold-v2.service"
RUNTIME_TRUST = "/etc/posta/recovery/posta-node22-runtime-trust.json"
INSTALLATION_ROOT = "/var/lib/posta-recovery/generation-genesis-v2"
CREDENTIAL_DIRECTORY = f"/run/credentials/{UNIT}"
SELECTION = "posta-recovery-generation-genesis-release-selection"
REFERENCE = "posta-recovery-generation-genesis-phase-ref"
MAIN_KEY = "posta-recovery-generation-main-journal-key-v2"
SPOOL_KEY = "posta-recovery-generation-spool-journal-key-v2"
REFERENCE_PROTOCOL = "OPERATIONAL_RECOVERY_GENERATION_GENESIS_PHASE_REFERENCE_CLOSED_V2"
RELEASE_PROTOCOL = "POSTA_GENERATION_GENESIS_COLD_RELEASE_CANDIDATE_V1"
FIXTURE_RELEASE_PROTOCOL = "POSTA_GENERATION_GENESIS_COLD_RELEASE_FIXTURE_V1"
SELECTION_PROTOCOL = "POSTA_GENERATION_GENESIS_COLD_RELEASE_SELECTION_V1"
FIXTURE_SELECTION_PROTOCOL = (
    "POSTA_GENERATION_GENESIS_COLD_RELEASE_SELECTION_FIXTURE_V1"
)
RUNTIME_TRUST_PROTOCOL = "POSTA_NODE22_RUNTIME_TRUST_V1"
# Hash binding prevents substitution inside one selection. It does not prove
# that the selected digest is newer; monotonic antirollback remains external.
INSTALLED_ID = re.compile(r"^generation-genesis-v2-[A-Za-z0-9_-]{6,64}$")
HASH = re.compile(r"^[a-f0-9]{64}$")
INVOCATION = re.compile(r"^[a-f0-9]{32}$")
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK

FD_INSTALLATION_ROOT = 3
FD_CANDIDATE = 4
FD_REFERENCE = 5
FD_MAIN_KEY = 6
FD_SPOOL_KEY = 7
FD_MAIN = 8
FD_SPOOL = 9
FD_ARTIFACT_START = 10
FD_NODE = 19
FD_BUNDLE = 20
FD_LAST = 20

RELEASE_ARTIFACTS = {
    "app/cold-reopen.mjs": (0o444, 16 * 1024 * 1024),
    "bin/node": (0o555, 256 * 1024 * 1024),
    "scripts/posta-generation-genesis-cold-openat.py": (0o555, 1024 * 1024),
}
RELEASE_NAMES = frozenset(("app", "bin", "scripts", "release-manifest.json"))
RELEASE_DIRECTORIES = {"app": "cold-reopen.mjs", "bin": "node", "scripts": "posta-generation-genesis-cold-openat.py"}
SYSTEMD_DROPIN_ROOTS = (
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
_unit_stem = UNIT.removesuffix(".service")
_unit_parts = _unit_stem.split("-")
UNIT_DROPIN_NAMES = (
    "service.d",
    *(f"{'-'.join(_unit_parts[:index])}-.service.d" for index in range(1, len(_unit_parts))),
    f"{UNIT}.d",
)
UNIT_OVERRIDE_PATHS = (
    *(f"{root}/{name}" for root in SYSTEMD_DROPIN_ROOTS for name in UNIT_DROPIN_NAMES),
    f"/run/systemd/transient/{UNIT}",
    *(f"{root}/{UNIT}" for root in GENERATOR_ROOTS),
)

FILES = (
    ("main.sqlite", 536_870_912, 0o600),
    ("spool.sqlite", 536_870_912, 0o600),
    ("generation-installation.dirty", 65_536, 0o400),
    ("cold-reopen.required", 65_536, 0o400),
    ("reconciliation.required", 65_536, 0o400),
    ("authority-finalization.required", 65_536, 0o400),
    ("genesis-installation.started", 65_536, 0o400),
    ("main-genesis.installed", 65_536, 0o400),
    ("spool-genesis.installed", 65_536, 0o400),
    ("genesis-installation.validated", 65_536, 0o400),
    ("generation-genesis.validated.sealed", 65_536, 0o400),
)
EXPECTED_NAMES = frozenset(name for name, _limit, _mode in FILES)


def _unavailable():
    return RuntimeError("generation genesis cold openat unavailable")


def _identity(info):
    return (
        info.st_dev,
        info.st_ino,
        info.st_uid,
        info.st_gid,
        info.st_mode,
        info.st_nlink,
        info.st_size,
        info.st_mtime_ns,
        info.st_ctime_ns,
    )


def _directory(fd, owners, mode):
    info = os.fstat(fd)
    accepted = owners if isinstance(owners, tuple) else (owners,)
    if (
        not stat.S_ISDIR(info.st_mode)
        or info.st_uid not in accepted
        or stat.S_IMODE(info.st_mode) != mode
    ):
        raise _unavailable()
    return _identity(info)


def _read_file(fd, owners, mode, limit):
    before = os.fstat(fd)
    if (
        not stat.S_ISREG(before.st_mode)
        or before.st_uid not in owners
        or before.st_nlink != 1
        or stat.S_IMODE(before.st_mode) != mode
        or not 0 < before.st_size <= limit
    ):
        raise _unavailable()
    chunks = []
    total = 0
    while total < before.st_size:
        chunk = os.pread(fd, min(65_536, before.st_size - total), total)
        if not chunk:
            raise _unavailable()
        chunks.append(chunk)
        total += len(chunk)
    if total != before.st_size or _identity(os.fstat(fd)) != _identity(before):
        raise _unavailable()
    return b"".join(chunks), _identity(before)


def _read_executable(fd, owners, limit):
    info = os.fstat(fd)
    mode = stat.S_IMODE(info.st_mode)
    if mode not in (0o555, 0o755):
        raise _unavailable()
    return _read_file(fd, owners, mode, limit)


def _sha256(value):
    return hashlib.sha256(value).hexdigest()


def _pairs(items):
    result = {}
    for key, item in items:
        if key in result:
            raise _unavailable()
        result[key] = item
    return result


def _strict_json(value):
    try:
        parsed = json.loads(value.decode("ascii"), object_pairs_hook=_pairs)
    except Exception as error:
        raise _unavailable() from error
    canonical = json.dumps(parsed, sort_keys=True, separators=(",", ":")) + "\n"
    if canonical.encode("ascii") != value:
        raise _unavailable()
    return parsed


def _strict_runtime_trust(value):
    parsed = _strict_json(value)
    if (
        not isinstance(parsed, dict)
        or tuple(parsed) != ("major", "protocol", "sha256", "version")
        or parsed["version"] != 1
        or parsed["protocol"] != RUNTIME_TRUST_PROTOCOL
        or parsed["major"] != 22
        or not isinstance(parsed["sha256"], list)
        or not parsed["sha256"]
        or len(parsed["sha256"]) > 32
        or parsed["sha256"] != sorted(set(parsed["sha256"]))
        or any(not isinstance(item, str) or not HASH.fullmatch(item) for item in parsed["sha256"])
    ):
        raise _unavailable()
    return parsed


def _strict_reference(value):
    try:
        text = value.decode("utf-8", "strict")
        parsed = json.loads(text, object_pairs_hook=_pairs)
    except Exception as error:
        raise _unavailable() from error
    fields = ("version", "protocol", "installedCandidateId", "phaseSealSha256")
    if (
        not isinstance(parsed, dict)
        or tuple(parsed) != fields
        or parsed["version"] != 2
        or parsed["protocol"] != REFERENCE_PROTOCOL
        or not isinstance(parsed["installedCandidateId"], str)
        or not INSTALLED_ID.fullmatch(parsed["installedCandidateId"])
        or not isinstance(parsed["phaseSealSha256"], str)
        or not HASH.fullmatch(parsed["phaseSealSha256"])
    ):
        raise _unavailable()
    canonical = json.dumps(parsed, ensure_ascii=False, separators=(",", ":")) + "\n"
    if canonical.encode("utf-8") != value:
        raise _unavailable()
    return parsed


def _open_at(parent, name, flags):
    if (
        not isinstance(name, str)
        or not name
        or name in (".", "..")
        or "/" in name
        or "\x00" in name
    ):
        raise _unavailable()
    try:
        return os.open(name, flags, dir_fd=parent)
    except OSError as error:
        raise _unavailable() from error


def _open_absolute(path, owner, mode):
    if not isinstance(path, str) or not path.startswith("/"):
        raise _unavailable()
    parts = tuple(part for part in path.split("/") if part)
    fd = os.open("/", DIRECTORY_FLAGS)
    try:
        for part in parts:
            child = _open_at(fd, part, DIRECTORY_FLAGS)
            os.close(fd)
            fd = child
        _directory(fd, owner, mode)
        return fd
    except BaseException:
        os.close(fd)
        raise


def _open_root_owned_file(path, mode):
    if not isinstance(path, str) or not path.startswith("/"):
        raise _unavailable()
    parts = tuple(part for part in path.split("/") if part)
    if not parts:
        raise _unavailable()
    fd = os.open("/", DIRECTORY_FLAGS)
    result = None
    try:
        root = os.fstat(fd)
        if root.st_uid != 0 or stat.S_IMODE(root.st_mode) & 0o022:
            raise _unavailable()
        for part in parts[:-1]:
            child = _open_at(fd, part, DIRECTORY_FLAGS)
            info = os.fstat(child)
            if (
                not stat.S_ISDIR(info.st_mode)
                or info.st_uid != 0
                or stat.S_IMODE(info.st_mode) & 0o022
            ):
                os.close(child)
                raise _unavailable()
            os.close(fd)
            fd = child
        result = _open_at(fd, parts[-1], FILE_FLAGS)
        _read_file(result, (0,), mode, 1024 * 1024)
        return result
    except BaseException:
        if result is not None:
            os.close(result)
        raise
    finally:
        os.close(fd)


def _open_root_owned_directory(path, mode):
    if not isinstance(path, str) or not path.startswith("/"):
        raise _unavailable()
    parts = tuple(part for part in path.split("/") if part)
    fd = os.open("/", DIRECTORY_FLAGS)
    try:
        root = os.fstat(fd)
        if root.st_uid != 0 or stat.S_IMODE(root.st_mode) & 0o022:
            raise _unavailable()
        for part in parts:
            child = _open_at(fd, part, DIRECTORY_FLAGS)
            info = os.fstat(child)
            if (
                not stat.S_ISDIR(info.st_mode)
                or info.st_uid != 0
                or stat.S_IMODE(info.st_mode) & 0o022
            ):
                os.close(child)
                raise _unavailable()
            os.close(fd)
            fd = child
        if stat.S_IMODE(os.fstat(fd).st_mode) != mode:
            raise _unavailable()
        return fd
    except BaseException:
        os.close(fd)
        raise


def _assert_absent_absolute(path, trusted_owner=0):
    if not isinstance(path, str) or not path.startswith("/"):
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
    # This proves path absence only. Effective manager properties and the real
    # supervisor state are still not observed by this closed launcher.
    if not isinstance(paths, tuple) or not paths:
        raise _unavailable()
    for path in paths:
        _assert_absent_absolute(path, trusted_owner)


def _strict_selection(value, releases_root=RELEASES_ROOT, fixture_only=False):
    parsed = _strict_json(value)
    fields = (
        "launcherSha256",
        "manifestSha256",
        "protocol",
        "pythonSha256",
        "releaseDir",
        "unitSha256",
        "version",
    )
    if (
        not isinstance(parsed, dict)
        or tuple(parsed) != fields
        or parsed["version"] != 1
        or parsed["protocol"]
        != (FIXTURE_SELECTION_PROTOCOL if fixture_only else SELECTION_PROTOCOL)
        or not HASH.fullmatch(parsed.get("launcherSha256", ""))
        or not HASH.fullmatch(parsed.get("manifestSha256", ""))
        or not HASH.fullmatch(parsed.get("pythonSha256", ""))
        or not HASH.fullmatch(parsed.get("unitSha256", ""))
        or not isinstance(parsed.get("releaseDir"), str)
    ):
        raise _unavailable()
    expected = f"{releases_root}/sha256-{parsed['manifestSha256']}"
    if parsed["releaseDir"] != expected:
        raise _unavailable()
    return parsed


def _strict_release_manifest(
    value,
    expected_platform=None,
    expected_architecture=None,
    fixture_only=False,
):
    parsed = _strict_json(value)
    runtime_platform = (expected_platform or sys.platform).lower()
    runtime_architecture = (
        expected_architecture or platform.machine()
    ).lower()
    fields = (
        "artifacts",
        "builderGid",
        "builderUid",
        "protocol",
        "requiredOwnerUid",
        "runtimeArchitecture",
        "runtimePlatform",
        "target",
        "version",
    )
    if (
        not isinstance(parsed, dict)
        or tuple(parsed) != fields
        or parsed["version"] != 1
        or parsed["protocol"]
        != (FIXTURE_RELEASE_PROTOCOL if fixture_only else RELEASE_PROTOCOL)
        or not isinstance(parsed["builderUid"], int)
        or parsed["builderUid"] <= 0
        or not isinstance(parsed["builderGid"], int)
        or parsed["builderGid"] <= 0
        or parsed["requiredOwnerUid"] != 0
        or parsed["target"] != "node22"
        or not isinstance(parsed["runtimePlatform"], str)
        or re.fullmatch(r"[a-z0-9._-]{1,32}", parsed["runtimePlatform"]) is None
        or not isinstance(parsed["runtimeArchitecture"], str)
        or re.fullmatch(r"[a-z0-9._-]{1,32}", parsed["runtimeArchitecture"])
        is None
        or parsed["runtimePlatform"] != runtime_platform
        or parsed["runtimeArchitecture"] != runtime_architecture
        or not isinstance(parsed["artifacts"], dict)
        or tuple(parsed["artifacts"]) != tuple(sorted(RELEASE_ARTIFACTS))
    ):
        raise _unavailable()
    for name, (mode, limit) in RELEASE_ARTIFACTS.items():
        artifact = parsed["artifacts"].get(name)
        if (
            not isinstance(artifact, dict)
            or tuple(artifact) != ("mode", "sha256", "size")
            or artifact.get("mode") != f"{mode:04o}"
            or not HASH.fullmatch(artifact.get("sha256", ""))
            or not isinstance(artifact.get("size"), int)
            or not 0 < artifact["size"] <= limit
        ):
            raise _unavailable()
    return parsed


def prepare_release_contract(
    credential_directory_fd,
    releases_root_fd,
    launcher_fd,
    python_fd,
    unit_fd,
    trusted_owner=0,
    launcher_path=None,
    python_path="/proc/self/exe",
    unit_path=None,
    releases_root_path=RELEASES_ROOT,
    expected_runtime_platform=None,
    expected_runtime_architecture=None,
    override_paths=UNIT_OVERRIDE_PATHS,
    fixture_only=False,
    runtime_trust_fd=None,
):
    """Open and pin the selected immutable release without path fallback."""
    opened = []
    try:
        assert_no_unit_overrides(override_paths, trusted_owner)
        selection_fd = _open_at(credential_directory_fd, SELECTION, FILE_FLAGS)
        opened.append(selection_fd)
        selection_bytes, selection_identity = _read_file(
            selection_fd, (trusted_owner,), 0o400, 4096
        )
        selection = _strict_selection(
            selection_bytes, releases_root_path, fixture_only
        )
        launcher_bytes, launcher_identity = _read_file(
            launcher_fd, (trusted_owner,), 0o555, 1024 * 1024
        )
        python_bytes, python_identity = _read_executable(
            python_fd, (trusted_owner,), 256 * 1024 * 1024
        )
        unit_bytes, unit_identity = _read_file(
            unit_fd, (trusted_owner,), 0o644, 1024 * 1024
        )
        if (
            _sha256(launcher_bytes) != selection["launcherSha256"]
            or _sha256(python_bytes) != selection["pythonSha256"]
            or _sha256(unit_bytes) != selection["unitSha256"]
        ):
            raise _unavailable()
        release_name = selection["releaseDir"].rsplit("/", 1)[-1]
        release_fd = _open_at(releases_root_fd, release_name, DIRECTORY_FLAGS)
        opened.append(release_fd)
        release_identity = _directory(release_fd, trusted_owner, 0o555)
        if frozenset(os.listdir(release_fd)) != RELEASE_NAMES:
            raise _unavailable()
        directory_fds = {}
        directory_identities = {}
        for name, expected_file in RELEASE_DIRECTORIES.items():
            descriptor = _open_at(release_fd, name, DIRECTORY_FLAGS)
            opened.append(descriptor)
            directory_fds[name] = descriptor
            directory_identities[name] = _directory(
                descriptor, trusted_owner, 0o555
            )
            if tuple(os.listdir(descriptor)) != (expected_file,):
                raise _unavailable()
        manifest_fd = _open_at(release_fd, "release-manifest.json", FILE_FLAGS)
        opened.append(manifest_fd)
        manifest_bytes, manifest_identity = _read_file(
            manifest_fd, (trusted_owner,), 0o444, 65_536
        )
        manifest = _strict_release_manifest(
            manifest_bytes,
            expected_runtime_platform,
            expected_runtime_architecture,
            fixture_only,
        )
        if not isinstance(runtime_trust_fd, int):
            raise _unavailable()
        runtime_trust_bytes, runtime_trust_identity = _read_file(
            runtime_trust_fd, (trusted_owner,), 0o444, 65_536
        )
        runtime_trust = _strict_runtime_trust(runtime_trust_bytes)
        if (
            _sha256(manifest_bytes) != selection["manifestSha256"]
            or release_name != f"sha256-{selection['manifestSha256']}"
        ):
            raise _unavailable()
        artifact_fds = {}
        artifact_identities = {}
        artifact_bytes = {}
        for relative, (mode, limit) in RELEASE_ARTIFACTS.items():
            directory, name = relative.split("/", 1)
            descriptor = _open_at(directory_fds[directory], name, FILE_FLAGS)
            opened.append(descriptor)
            artifact_fds[relative] = descriptor
            value, identity = _read_file(
                descriptor, (trusted_owner,), mode, limit
            )
            artifact_bytes[relative] = value
            artifact_identities[relative] = identity
            expected = manifest["artifacts"][relative]
            if len(value) != expected["size"] or _sha256(value) != expected["sha256"]:
                raise _unavailable()
        release_launcher = artifact_bytes[
            "scripts/posta-generation-genesis-cold-openat.py"
        ]
        if (
            _sha256(release_launcher) != selection["launcherSha256"]
            or release_launcher != launcher_bytes
            or _sha256(artifact_bytes["bin/node"])
            not in runtime_trust["sha256"]
        ):
            raise _unavailable()
        contract = {
            "selection_fd": selection_fd,
            "selection_identity": selection_identity,
            "release_name": release_name,
            "release_fd": release_fd,
            "release_identity": release_identity,
            "directory_fds": directory_fds,
            "directory_identities": directory_identities,
            "manifest_fd": manifest_fd,
            "manifest_identity": manifest_identity,
            "artifact_fds": artifact_fds,
            "artifact_identities": artifact_identities,
            "launcher_fd": launcher_fd,
            "launcher_identity": launcher_identity,
            "launcher_path": launcher_path,
            "python_fd": python_fd,
            "python_identity": python_identity,
            "python_path": python_path,
            "unit_fd": unit_fd,
            "unit_identity": unit_identity,
            "unit_path": unit_path,
            "runtime_trust_fd": runtime_trust_fd,
            "runtime_trust_identity": runtime_trust_identity,
            "runtime_sha256": _sha256(artifact_bytes["bin/node"]),
            "trusted_owner": trusted_owner,
            "credential_directory_fd": credential_directory_fd,
            "releases_root_fd": releases_root_fd,
            "override_paths": override_paths,
        }
        revalidate_release_contract(contract, credential_directory_fd, releases_root_fd)
        return contract
    except BaseException:
        for fd in reversed(opened):
            try:
                os.close(fd)
            except OSError:
                pass
        raise


def revalidate_release_contract(contract, credential_directory_fd, releases_root_fd):
    assert_no_unit_overrides(
        contract["override_paths"], contract["trusted_owner"]
    )
    if (
        _identity(os.fstat(contract["selection_fd"]))
        != contract["selection_identity"]
        or _identity(
            os.stat(SELECTION, dir_fd=credential_directory_fd, follow_symlinks=False)
        )
        != contract["selection_identity"]
        or _identity(os.fstat(contract["release_fd"]))
        != contract["release_identity"]
        or _identity(
            os.stat(
                contract["release_name"],
                dir_fd=releases_root_fd,
                follow_symlinks=False,
            )
        )
        != contract["release_identity"]
        or frozenset(os.listdir(contract["release_fd"])) != RELEASE_NAMES
        or _identity(os.fstat(contract["launcher_fd"]))
        != contract["launcher_identity"]
        or _identity(os.fstat(contract["python_fd"])) != contract["python_identity"]
        or _identity(os.fstat(contract["unit_fd"])) != contract["unit_identity"]
        or _identity(os.fstat(contract["runtime_trust_fd"]))
        != contract["runtime_trust_identity"]
        or (
            contract.get("launcher_path") is not None
            and _identity(os.lstat(contract["launcher_path"]))
            != contract["launcher_identity"]
        )
        or _identity(os.stat(contract["python_path"]))
        != contract["python_identity"]
        or (
            contract.get("unit_path") is not None
            and _identity(os.lstat(contract["unit_path"]))
            != contract["unit_identity"]
        )
        or _identity(os.fstat(contract["manifest_fd"]))
        != contract["manifest_identity"]
        or _identity(
            os.stat(
                "release-manifest.json",
                dir_fd=contract["release_fd"],
                follow_symlinks=False,
            )
        )
        != contract["manifest_identity"]
    ):
        raise _unavailable()
    runtime_trust_bytes, runtime_trust_identity = _read_file(
        contract["runtime_trust_fd"],
        (contract["trusted_owner"],),
        0o444,
        65_536,
    )
    if (
        runtime_trust_identity != contract["runtime_trust_identity"]
        or contract["runtime_sha256"]
        not in _strict_runtime_trust(runtime_trust_bytes)["sha256"]
    ):
        raise _unavailable()
    for directory, descriptor in contract["directory_fds"].items():
        if (
            _identity(os.fstat(descriptor))
            != contract["directory_identities"][directory]
            or _identity(
                os.stat(
                    directory,
                    dir_fd=contract["release_fd"],
                    follow_symlinks=False,
                )
            )
            != contract["directory_identities"][directory]
            or tuple(os.listdir(descriptor))
            != (RELEASE_DIRECTORIES[directory],)
        ):
            raise _unavailable()
    for relative, descriptor in contract["artifact_fds"].items():
        directory, name = relative.split("/", 1)
        if (
            _identity(os.fstat(descriptor))
            != contract["artifact_identities"][relative]
            or _identity(
                os.stat(
                    name,
                    dir_fd=contract["directory_fds"][directory],
                    follow_symlinks=False,
                )
            )
            != contract["artifact_identities"][relative]
        ):
            raise _unavailable()


def close_release_contract(contract):
    values = (
        *contract.get("artifact_fds", {}).values(),
        contract.get("manifest_fd"),
        *contract.get("directory_fds", {}).values(),
        contract.get("release_fd"),
        contract.get("selection_fd"),
    )
    for descriptor in reversed(values):
        if isinstance(descriptor, int):
            try:
                os.close(descriptor)
            except OSError:
                pass


def _revalidate_release_fixed(contract):
    for descriptor, relative in (
        (FD_NODE, "bin/node"),
        (FD_BUNDLE, "app/cold-reopen.mjs"),
    ):
        if (
            _identity(os.fstat(descriptor))
            != contract["artifact_identities"][relative]
        ):
            raise _unavailable()


def prepare_contract(installation_root_fd, credential_directory_fd, owner):
    """Internal dirfd seam used by the Linux launcher and local unit tests."""
    opened = []
    try:
        installation_identity = _directory(installation_root_fd, owner, 0o700)
        credential_identity = _directory(
            credential_directory_fd, (0, owner), 0o500
        )
        reference_fd = _open_at(credential_directory_fd, REFERENCE, FILE_FLAGS)
        opened.append(reference_fd)
        reference_bytes, reference_identity = _read_file(
            reference_fd, (0, owner), 0o400, 4096
        )
        reference = _strict_reference(reference_bytes)
        main_key_fd = _open_at(credential_directory_fd, MAIN_KEY, FILE_FLAGS)
        opened.append(main_key_fd)
        main_key, main_key_identity = _read_file(main_key_fd, (0, owner), 0o400, 32)
        spool_key_fd = _open_at(credential_directory_fd, SPOOL_KEY, FILE_FLAGS)
        opened.append(spool_key_fd)
        spool_key, spool_key_identity = _read_file(spool_key_fd, (0, owner), 0o400, 32)
        if len(main_key) != 32 or len(spool_key) != 32 or main_key == spool_key:
            raise _unavailable()

        candidate_name = reference["installedCandidateId"]
        candidate_fd = _open_at(installation_root_fd, candidate_name, DIRECTORY_FLAGS)
        opened.append(candidate_fd)
        candidate_identity = _directory(candidate_fd, owner, 0o700)
        if frozenset(os.listdir(candidate_fd)) != EXPECTED_NAMES:
            raise _unavailable()

        file_fds = []
        file_identities = {}
        for name, limit, mode in FILES:
            fd = _open_at(candidate_fd, name, FILE_FLAGS)
            opened.append(fd)
            _bytes, identity = _read_file(fd, (owner,), mode, limit)
            file_fds.append(fd)
            file_identities[name] = identity

        contract = {
            "owner": owner,
            "installation_root_fd": installation_root_fd,
            "installation_identity": installation_identity,
            "credential_directory_fd": credential_directory_fd,
            "credential_identity": credential_identity,
            "candidate_name": candidate_name,
            "candidate_fd": candidate_fd,
            "candidate_identity": candidate_identity,
            "reference_fd": reference_fd,
            "reference_identity": reference_identity,
            "main_key_fd": main_key_fd,
            "main_key_identity": main_key_identity,
            "spool_key_fd": spool_key_fd,
            "spool_key_identity": spool_key_identity,
            "file_fds": tuple(file_fds),
            "file_identities": file_identities,
        }
        revalidate_contract(contract)
        return contract
    except BaseException:
        for fd in reversed(opened):
            try:
                os.close(fd)
            except OSError:
                pass
        raise


def revalidate_contract(contract):
    if _identity(os.fstat(contract["installation_root_fd"])) != contract[
        "installation_identity"
    ]:
        raise _unavailable()
    if _identity(os.fstat(contract["credential_directory_fd"])) != contract[
        "credential_identity"
    ]:
        raise _unavailable()
    candidate_path = os.stat(
        contract["candidate_name"],
        dir_fd=contract["installation_root_fd"],
        follow_symlinks=False,
    )
    if (
        _identity(candidate_path) != contract["candidate_identity"]
        or _identity(os.fstat(contract["candidate_fd"]))
        != contract["candidate_identity"]
        or frozenset(os.listdir(contract["candidate_fd"])) != EXPECTED_NAMES
    ):
        raise _unavailable()
    for name, fd in zip((name for name, _limit, _mode in FILES), contract["file_fds"]):
        expected = contract["file_identities"][name]
        if (
            _identity(os.fstat(fd)) != expected
            or _identity(os.stat(name, dir_fd=contract["candidate_fd"], follow_symlinks=False))
            != expected
        ):
            raise _unavailable()
    for name, fd, expected in (
        (REFERENCE, contract["reference_fd"], contract["reference_identity"]),
        (MAIN_KEY, contract["main_key_fd"], contract["main_key_identity"]),
        (SPOOL_KEY, contract["spool_key_fd"], contract["spool_key_identity"]),
    ):
        if (
            _identity(os.fstat(fd)) != expected
            or _identity(
                os.stat(
                    name,
                    dir_fd=contract["credential_directory_fd"],
                    follow_symlinks=False,
                )
            )
            != expected
        ):
            raise _unavailable()


def close_contract(contract):
    for fd in reversed(
        (
            *contract.get("file_fds", ()),
            contract.get("candidate_fd"),
            contract.get("spool_key_fd"),
            contract.get("main_key_fd"),
            contract.get("reference_fd"),
        )
    ):
        if isinstance(fd, int):
            try:
                os.close(fd)
            except OSError:
                pass


def _revalidate_fixed(contract):
    if _identity(os.fstat(FD_INSTALLATION_ROOT)) != contract[
        "installation_identity"
    ]:
        raise _unavailable()
    if _identity(os.fstat(FD_CANDIDATE)) != contract["candidate_identity"]:
        raise _unavailable()
    candidate_path = os.stat(
        contract["candidate_name"],
        dir_fd=FD_INSTALLATION_ROOT,
        follow_symlinks=False,
    )
    if (
        _identity(candidate_path) != contract["candidate_identity"]
        or frozenset(os.listdir(FD_CANDIDATE)) != EXPECTED_NAMES
    ):
        raise _unavailable()
    for fd, expected in (
        (FD_REFERENCE, contract["reference_identity"]),
        (FD_MAIN_KEY, contract["main_key_identity"]),
        (FD_SPOOL_KEY, contract["spool_key_identity"]),
    ):
        if _identity(os.fstat(fd)) != expected:
            raise _unavailable()
    for index, (name, _limit, _mode) in enumerate(FILES):
        fd = FD_MAIN + index
        expected = contract["file_identities"][name]
        if (
            _identity(os.fstat(fd)) != expected
            or _identity(os.stat(name, dir_fd=FD_CANDIDATE, follow_symlinks=False))
            != expected
        ):
            raise _unavailable()


def _exec_contract(contract, release_contract):
    revalidate_contract(contract)
    revalidate_release_contract(
        release_contract,
        release_contract["credential_directory_fd"],
        release_contract["releases_root_fd"],
    )
    sources = (
        contract["installation_root_fd"],
        contract["candidate_fd"],
        contract["reference_fd"],
        contract["main_key_fd"],
        contract["spool_key_fd"],
        *contract["file_fds"],
        release_contract["artifact_fds"]["bin/node"],
        release_contract["artifact_fds"]["app/cold-reopen.mjs"],
    )
    duplicates = []
    try:
        for fd in sources:
            duplicates.append(fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 64))
        revalidate_contract(contract)
        revalidate_release_contract(
            release_contract,
            release_contract["credential_directory_fd"],
            release_contract["releases_root_fd"],
        )
        close_contract(contract)
        close_release_contract(release_contract)
        os.close(contract["installation_root_fd"])
        os.close(contract["credential_directory_fd"])
        os.close(release_contract["releases_root_fd"])
        os.close(release_contract["launcher_fd"])
        os.close(release_contract["python_fd"])
        os.close(release_contract["unit_fd"])
        for target, source in enumerate(duplicates, FD_INSTALLATION_ROOT):
            os.dup2(source, target, inheritable=True)
    finally:
        for fd in duplicates:
            os.close(fd)
    _revalidate_fixed(contract)
    _revalidate_release_fixed(release_contract)
    for fd in tuple(int(name) for name in os.listdir("/proc/self/fd") if name.isdigit()):
        if fd > FD_LAST:
            try:
                os.close(fd)
            except OSError:
                pass
    invocation = os.environ.get("INVOCATION_ID", "")
    if not INVOCATION.fullmatch(invocation):
        raise _unavailable()
    environment = {
        "NODE_ENV": "production",
        "NODE_NO_WARNINGS": "1",
        "CREDENTIALS_DIRECTORY": CREDENTIAL_DIRECTORY,
        "SYSTEMD_EXEC_PID": str(os.getpid()),
        "INVOCATION_ID": invocation,
    }
    node = f"/proc/self/fd/{FD_NODE}"
    bundle = f"/proc/self/fd/{FD_BUNDLE}"
    os.execve(node, (node, bundle), environment)


def main():
    if sys.platform != "linux" or len(sys.argv) != 1 or os.geteuid() <= 0:
        raise _unavailable()
    if os.environ.get("CREDENTIALS_DIRECTORY") != CREDENTIAL_DIRECTORY:
        raise _unavailable()
    installation_root_fd = _open_absolute(INSTALLATION_ROOT, os.geteuid(), 0o700)
    credential_directory_fd = _open_absolute(
        CREDENTIAL_DIRECTORY, (0, os.geteuid()), 0o500
    )
    releases_root_fd = _open_root_owned_directory(RELEASES_ROOT, 0o555)
    launcher_fd = _open_root_owned_file(FIXED_LAUNCHER, 0o555)
    unit_fd = _open_root_owned_file(FIXED_UNIT, 0o644)
    runtime_trust_fd = _open_root_owned_file(RUNTIME_TRUST, 0o444)
    python_fd = os.open("/proc/self/exe", os.O_RDONLY | os.O_CLOEXEC)
    _read_executable(python_fd, (0,), 256 * 1024 * 1024)
    contract = None
    release_contract = None
    try:
        release_contract = prepare_release_contract(
            credential_directory_fd,
            releases_root_fd,
            launcher_fd,
            python_fd,
            unit_fd,
            0,
            FIXED_LAUNCHER,
            "/proc/self/exe",
            FIXED_UNIT,
            runtime_trust_fd=runtime_trust_fd,
        )
        contract = prepare_contract(
            installation_root_fd, credential_directory_fd, os.geteuid()
        )
        _exec_contract(contract, release_contract)
    finally:
        if contract is not None:
            close_contract(contract)
        if release_contract is not None:
            close_release_contract(release_contract)
        for fd in (
            installation_root_fd,
            credential_directory_fd,
            releases_root_fd,
            launcher_fd,
            python_fd,
            unit_fd,
            runtime_trust_fd,
        ):
            try:
                os.close(fd)
            except OSError:
                pass


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        sys.exit(1)
