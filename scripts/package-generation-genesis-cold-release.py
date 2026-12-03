#!/usr/bin/python3
"""Build and verify a content-addressed cold-reopen release candidate.

This is a packaging contract, not an installer.  It never changes the active
release, systemd, AWS, authority or operational gates.  A production consumer
must additionally require ``verify_candidate(..., expected_uid=0)`` before it
opens any artifact for execution.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import stat
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
ENTRYPOINT = ROOT / "scripts" / "posta-coordinator-recovery-generation-genesis-cold-v2.mjs"
ESBUILD = (ROOT / "node_modules" / ".bin" / "esbuild").resolve()
PROTOCOL = "POSTA_GENERATION_GENESIS_COLD_RELEASE_CANDIDATE_V1"
FIXTURE_PROTOCOL = "POSTA_GENERATION_GENESIS_COLD_RELEASE_FIXTURE_V1"
SELECTION_PROTOCOL = "POSTA_GENERATION_GENESIS_COLD_RELEASE_SELECTION_V1"
FIXTURE_SELECTION_PROTOCOL = (
    "POSTA_GENERATION_GENESIS_COLD_RELEASE_SELECTION_FIXTURE_V1"
)
SELECTION_DESTINATION = Path(
    "/etc/posta/recovery/posta-recovery-generation-genesis-release-selection.json"
)
RUNTIME_TRUST = Path(
    "/etc/posta/recovery/posta-node22-runtime-trust.json"
)
RUNTIME_TRUST_PROTOCOL = "POSTA_NODE22_RUNTIME_TRUST_V1"
BUILDER_IDENTITY = Path(
    "/etc/posta/recovery/posta-release-builder-identity.json"
)
BUILDER_IDENTITY_PROTOCOL = "POSTA_RELEASE_BUILDER_IDENTITY_V1"
TARGET = "node22"
RELEASE_PREFIX = "sha256-"
HASH = re.compile(r"^[a-f0-9]{64}$")
LOCAL_IMPORT = re.compile(
    rb"(?:\bfrom\s*|\bimport\s*\(?\s*)[\"'](?:\.{1,2}/|/)"
)
ARTIFACTS = {
    "app/cold-reopen.mjs": (0o444, 16 * 1024 * 1024),
    "bin/node": (0o555, 256 * 1024 * 1024),
    "scripts/posta-generation-genesis-cold-openat.py": (0o555, 1024 * 1024),
}
DIRECTORIES = {
    ".": 0o555,
    "app": 0o555,
    "bin": 0o555,
    "scripts": 0o555,
}
MANIFEST = "release-manifest.json"
MANIFEST_FIELDS = (
    "version",
    "protocol",
    "target",
    "runtimePlatform",
    "runtimeArchitecture",
    "requiredOwnerUid",
    "artifacts",
    "builderGid",
    "builderUid",
)
ARTIFACT_FIELDS = ("sha256", "size", "mode")
SELECTION_FIELDS = (
    "launcherSha256",
    "manifestSha256",
    "protocol",
    "pythonSha256",
    "releaseDir",
    "unitSha256",
    "version",
)
STABLE = (
    "st_dev",
    "st_ino",
    "st_uid",
    "st_gid",
    "st_mode",
    "st_nlink",
    "st_size",
    "st_mtime_ns",
    "st_ctime_ns",
)
RUNTIME_TRUST_FIELDS = ("major", "protocol", "sha256", "version")
BUILDER_IDENTITY_FIELDS = ("gid", "protocol", "uid", "version")
_CAPABILITY_FIELDS = ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")


def _unavailable():
    return RuntimeError("generation genesis cold release candidate unavailable")


def _require(value):
    if not value:
        raise _unavailable()


def _canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode(
        "ascii"
    )


def _sha256(value):
    return hashlib.sha256(value).hexdigest()


def _parse_linux_status(value):
    try:
        text = value.decode("ascii")
    except UnicodeDecodeError as error:
        raise _unavailable() from error
    fields = {}
    for line in text.splitlines():
        if ":" not in line:
            continue
        name, item = line.split(":", 1)
        if name in {"Uid", "Gid", "Groups", "NoNewPrivs", *_CAPABILITY_FIELDS}:
            _require(name not in fields)
            fields[name] = item.strip()
    _require(
        set(fields)
        == {"Uid", "Gid", "Groups", "NoNewPrivs", *_CAPABILITY_FIELDS}
    )
    try:
        uids = tuple(int(item, 10) for item in fields["Uid"].split())
        gids = tuple(int(item, 10) for item in fields["Gid"].split())
        groups = tuple(int(item, 10) for item in fields["Groups"].split())
        capabilities = tuple(int(fields[name], 16) for name in _CAPABILITY_FIELDS)
        no_new_privileges = int(fields["NoNewPrivs"], 10)
    except ValueError as error:
        raise _unavailable() from error
    _require(len(uids) == 4 and len(gids) == 4)
    return uids, gids, groups, capabilities, no_new_privileges


def _validate_linux_build_status(value, identity):
    uids, gids, groups, capabilities, no_new_privileges = _parse_linux_status(
        value
    )
    _require(
        identity["uid"] > 0
        and identity["gid"] > 0
        and uids == (identity["uid"],) * 4
        and gids == (identity["gid"],) * 4
        and set(groups).issubset({identity["gid"]})
        and set(identity["groups"]).issubset({identity["gid"]})
        and set(groups) == set(identity["groups"])
        and not any(capabilities)
        and no_new_privileges == 1
    )


def _assert_production_build_context(builder_identity):
    _require(sys.platform == "linux")
    identity = {
        "uid": os.getuid(),
        "gid": os.getgid(),
        "groups": tuple(os.getgroups()),
    }
    _require(
        identity["uid"] == builder_identity["uid"]
        and os.geteuid() == builder_identity["uid"]
        and identity["gid"] == builder_identity["gid"]
        and os.getegid() == builder_identity["gid"]
        and set(identity["groups"]).issubset({builder_identity["gid"]})
    )
    descriptor = os.open(
        "/proc/self/status", os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
    )
    try:
        value = bytearray()
        while len(value) <= 65_536:
            chunk = os.read(descriptor, 65_537 - len(value))
            if not chunk:
                break
            value.extend(chunk)
        _require(0 < len(value) <= 65_536)
        _validate_linux_build_status(bytes(value), identity)
    finally:
        os.close(descriptor)
    return None


def _assert_test_build_context():
    """Explicit local fixture: never reachable from the production CLI."""
    _require(
        os.getuid() > 0
        and os.geteuid() > 0
        and os.getgid() > 0
        and os.getegid() > 0
        and all(item > 0 for item in os.getgroups())
    )
    return None


def _same(left, right):
    return all(getattr(left, field) == getattr(right, field) for field in STABLE)


def _pairs(items):
    value = {}
    for key, item in items:
        _require(key not in value)
        value[key] = item
    return value


def _read_regular(path, limit, owners=None, mode=None):
    descriptor = os.open(
        path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
    )
    value = bytearray()
    try:
        before = os.fstat(descriptor)
        _require(
            stat.S_ISREG(before.st_mode)
            and before.st_nlink == 1
            and 0 < before.st_size <= limit
            and (owners is None or before.st_uid in owners)
            and (mode is None or stat.S_IMODE(before.st_mode) == mode)
        )
        while len(value) <= limit:
            chunk = os.read(descriptor, min(65_536, limit + 1 - len(value)))
            if not chunk:
                break
            value.extend(chunk)
        after = os.fstat(descriptor)
        current = os.lstat(path)
        _require(
            len(value) == before.st_size
            and len(value) <= limit
            and _same(before, after)
            and _same(after, current)
        )
        return bytes(value)
    finally:
        value[:] = b"\0" * len(value)
        os.close(descriptor)


def _read_trusted_source(path, limit, expected_uid, modes):
    value = _read_regular(path, limit, (expected_uid,))
    info = os.lstat(path)
    _require(stat.S_IMODE(info.st_mode) in modes)
    return value


def _write_exclusive(path, value, mode):
    descriptor = os.open(
        path,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
        0o600,
    )
    try:
        offset = 0
        while offset < len(value):
            count = os.write(descriptor, value[offset:])
            _require(count > 0)
            offset += count
        os.fchmod(descriptor, mode)
        os.fsync(descriptor)
        info = os.fstat(descriptor)
        _require(
            stat.S_ISREG(info.st_mode)
            and info.st_nlink == 1
            and info.st_size == len(value)
            and stat.S_IMODE(info.st_mode) == mode
        )
    finally:
        os.close(descriptor)


def _sync_directory(path):
    descriptor = os.open(
        path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    )
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _remove_temporary(path, parent):
    _require(
        path.parent == parent
        and path.name.startswith(".posta-cold-release-")
        and path.is_dir()
        and not path.is_symlink()
    )
    for directory in (path / "app", path / "bin", path / "scripts", path):
        if directory.exists():
            os.chmod(directory, 0o700)
    shutil.rmtree(path)


def _artifact(value, mode):
    return {"sha256": _sha256(value), "size": len(value), "mode": f"{mode:04o}"}


def _validate_node22_runtime(node_path, node_bytes, bundle_path, bundle_bytes):
    info = os.lstat(node_path)
    _require(
        stat.S_ISREG(info.st_mode)
        and not node_path.is_symlink()
        and info.st_mode & 0o111
    )
    environment = {
        "PATH": "/usr/bin:/bin",
        "LC_ALL": "C",
        "TZ": "UTC",
        "NODE_ENV": "production",
        "NODE_NO_WARNINGS": "1",
    }

    def run(arguments, output_limit=4096):
        result = subprocess.run(
            [str(node_path), *arguments],
            check=False,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=15,
            env=environment,
        )
        _require(
            result.returncode == 0
            and len(result.stdout) <= output_limit
            and len(result.stderr) <= output_limit
            and not result.stderr
        )
        return result.stdout

    version_output = run(["--version"])
    match = re.fullmatch(rb"v(22\.[0-9]+\.[0-9]+)\n", version_output)
    _require(match is not None)
    inspected = run(
        [
            "--input-type=module",
            "--eval",
            "process.stdout.write(JSON.stringify({node:process.versions.node,modules:process.versions.modules}))",
        ]
    )
    try:
        versions = json.loads(inspected.decode("ascii"), object_pairs_hook=_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise _unavailable() from error
    _require(
        isinstance(versions, dict)
        and tuple(versions) == ("node", "modules")
        and versions["node"] == match.group(1).decode("ascii")
        and isinstance(versions["modules"], str)
        and versions["modules"].isdigit()
    )
    _require(run(["--check", str(bundle_path)]) == b"")
    closed = subprocess.run(
        [str(node_path), str(bundle_path)],
        check=False,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=15,
        env=environment,
    )
    _require(
        closed.returncode == 1
        and closed.stdout == b""
        and closed.stderr == b""
    )
    _require(_read_regular(node_path, ARTIFACTS["bin/node"][1]) == node_bytes)
    _require(
        _read_regular(bundle_path, ARTIFACTS["app/cold-reopen.mjs"][1])
        == bundle_bytes
    )


def _strict_manifest(value, fixture_only=False):
    try:
        parsed = json.loads(value.decode("ascii"), object_pairs_hook=_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise _unavailable() from error
    _require(
        isinstance(parsed, dict)
        and tuple(parsed) == tuple(sorted(MANIFEST_FIELDS))
        and parsed.get("version") == 1
        and parsed.get("protocol")
        == (FIXTURE_PROTOCOL if fixture_only else PROTOCOL)
        and parsed.get("target") == TARGET
        and isinstance(parsed.get("runtimePlatform"), str)
        and re.fullmatch(r"[a-z0-9._-]{1,32}", parsed["runtimePlatform"])
        and isinstance(parsed.get("runtimeArchitecture"), str)
        and re.fullmatch(r"[a-z0-9._-]{1,32}", parsed["runtimeArchitecture"])
        and parsed.get("requiredOwnerUid") == 0
        and isinstance(parsed.get("builderUid"), int)
        and parsed["builderUid"] > 0
        and isinstance(parsed.get("builderGid"), int)
        and parsed["builderGid"] > 0
        and isinstance(parsed.get("artifacts"), dict)
        and tuple(parsed["artifacts"]) == tuple(sorted(ARTIFACTS))
        and _canonical(parsed) == value
    )
    for name, expected_mode in ((name, config[0]) for name, config in ARTIFACTS.items()):
        artifact = parsed["artifacts"].get(name)
        _require(
            isinstance(artifact, dict)
            and tuple(artifact) == tuple(sorted(ARTIFACT_FIELDS))
            and isinstance(artifact.get("sha256"), str)
            and HASH.fullmatch(artifact["sha256"])
            and isinstance(artifact.get("size"), int)
            and 0 < artifact["size"] <= ARTIFACTS[name][1]
            and artifact.get("mode") == f"{expected_mode:04o}"
        )
    return parsed


def _strict_runtime_trust(value):
    try:
        parsed = json.loads(value.decode("ascii"), object_pairs_hook=_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise _unavailable() from error
    _require(
        isinstance(parsed, dict)
        and tuple(parsed) == RUNTIME_TRUST_FIELDS
        and _canonical(parsed) == value
        and parsed.get("version") == 1
        and parsed.get("protocol") == RUNTIME_TRUST_PROTOCOL
        and parsed.get("major") == 22
        and isinstance(parsed.get("sha256"), list)
        and 0 < len(parsed["sha256"]) <= 32
        and parsed["sha256"] == sorted(set(parsed["sha256"]))
        and all(isinstance(item, str) and HASH.fullmatch(item) for item in parsed["sha256"])
    )
    return parsed


def _strict_builder_identity(value):
    try:
        parsed = json.loads(value.decode("ascii"), object_pairs_hook=_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise _unavailable() from error
    _require(
        isinstance(parsed, dict)
        and tuple(parsed) == BUILDER_IDENTITY_FIELDS
        and _canonical(parsed) == value
        and parsed.get("version") == 1
        and parsed.get("protocol") == BUILDER_IDENTITY_PROTOCOL
        and isinstance(parsed.get("uid"), int)
        and parsed["uid"] > 0
        and isinstance(parsed.get("gid"), int)
        and parsed["gid"] > 0
    )
    return parsed


def _read_runtime_trust_fixture(path, expected_uid):
    trust_path = Path(path)
    value = _read_regular(trust_path, 65_536, (expected_uid,), 0o444)
    return value, _strict_runtime_trust(value)


def _read_fixed_root_owned(path, parser):
    _require(path.is_absolute())
    parent_fd = _open_root_owned_parent(path)
    descriptor = None
    try:
        descriptor = os.open(
            path.name,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK,
            dir_fd=parent_fd,
        )
        before = os.fstat(descriptor)
        _require(
            stat.S_ISREG(before.st_mode)
            and before.st_uid == 0
            and before.st_nlink == 1
            and stat.S_IMODE(before.st_mode) == 0o444
            and 0 < before.st_size <= 65_536
        )
        value = bytearray()
        while len(value) < before.st_size:
            chunk = os.read(descriptor, before.st_size - len(value))
            _require(chunk)
            value.extend(chunk)
        after = os.fstat(descriptor)
        current = os.stat(
            path.name, dir_fd=parent_fd, follow_symlinks=False
        )
        _require(_same(before, after) and _same(after, current))
        result = bytes(value)
        return result, parser(result)
    finally:
        if descriptor is not None:
            os.close(descriptor)
        os.close(parent_fd)


def _read_current_runtime_trust():
    return _read_fixed_root_owned(RUNTIME_TRUST, _strict_runtime_trust)


def _read_current_builder_identity():
    return _read_fixed_root_owned(BUILDER_IDENTITY, _strict_builder_identity)


def _read_production_runtime_trust():
    """Compatibility name; production build and selection use the fixed store."""
    return _read_current_runtime_trust()


def verify_candidate(
    release_root, expected_uid=0, fixture_only=False, expected_builder=None
):
    """Verify one immutable candidate.  Nonzero expected_uid is test-only."""
    root = Path(release_root)
    _require(
        root.is_absolute()
        and not root.is_symlink()
        and root.resolve() == root
        and isinstance(expected_uid, int)
        and expected_uid >= 0
    )
    root_info = root.lstat()
    _require(
        stat.S_ISDIR(root_info.st_mode)
        and root_info.st_uid == expected_uid
        and stat.S_IMODE(root_info.st_mode) == DIRECTORIES["."]
        and re.fullmatch(r"sha256-[a-f0-9]{64}", root.name)
        and set(os.listdir(root)) == {"app", "bin", "scripts", MANIFEST}
    )
    for relative, mode in DIRECTORIES.items():
        if relative == ".":
            continue
        directory = root / relative
        info = directory.lstat()
        _require(
            stat.S_ISDIR(info.st_mode)
            and not directory.is_symlink()
            and info.st_uid == expected_uid
            and stat.S_IMODE(info.st_mode) == mode
        )
    manifest_bytes = _read_regular(
        root / MANIFEST, 65_536, (expected_uid,), 0o444
    )
    manifest = _strict_manifest(manifest_bytes, fixture_only)
    if expected_builder is not None:
        _require(
            manifest["builderUid"] == expected_builder["uid"]
            and manifest["builderGid"] == expected_builder["gid"]
        )
    manifest_sha256 = _sha256(manifest_bytes)
    _require(root.name == f"{RELEASE_PREFIX}{manifest_sha256}")
    pins = {}
    for relative, (mode, limit) in ARTIFACTS.items():
        value = _read_regular(root / relative, limit, (expected_uid,), mode)
        expected = manifest["artifacts"][relative]
        _require(
            len(value) == expected["size"] and _sha256(value) == expected["sha256"]
        )
        info = (root / relative).lstat()
        pins[relative] = {
            "sha256": expected["sha256"],
            "device": str(info.st_dev),
            "inode": str(info.st_ino),
            "size": expected["size"],
        }
    return {
        "protocol": manifest["protocol"],
        "fixtureOnly": fixture_only,
        "releaseId": root.name,
        "manifestSha256": manifest_sha256,
        "rootOwnershipValidated": expected_uid == 0,
        "runtimeTrustExternallyValidated": False,
        "antiRollbackExternallyEnforced": False,
        "effectiveUnitPropertiesObserved": False,
        "supervisorObserved": False,
        "artifacts": pins,
        "productionReady": False,
        "send": False,
        "ack": False,
    }


def _prepare_candidate_artifacts(
    output_parent,
    node_runtime,
    launcher,
    runtime_platform=None,
    runtime_architecture=None,
    runtime_trust=None,
):
    """Build and validate bytes only; this helper cannot emit a manifest."""
    _require(
        os.getuid() > 0
        and os.geteuid() > 0
        and os.getgid() > 0
        and os.getegid() > 0
        and all(item > 0 for item in os.getgroups())
    )
    parent = Path(output_parent)
    node_path = Path(node_runtime)
    launcher_path = Path(launcher)
    _require(
        parent.is_absolute()
        and parent.is_dir()
        and not parent.is_symlink()
        and parent.resolve() == parent
        and node_path.is_absolute()
        and launcher_path.is_absolute()
        and ESBUILD.is_file()
        and ENTRYPOINT.is_file()
    )
    platform_name = (runtime_platform or platform.system()).lower()
    architecture = (runtime_architecture or platform.machine()).lower()
    _require(
        re.fullmatch(r"[a-z0-9._-]{1,32}", platform_name)
        and re.fullmatch(r"[a-z0-9._-]{1,32}", architecture)
    )
    node_bytes = _read_regular(node_path, ARTIFACTS["bin/node"][1])
    _require(
        isinstance(runtime_trust, dict)
        and _sha256(node_bytes) in runtime_trust["sha256"]
    )
    launcher_bytes = _read_regular(
        launcher_path,
        ARTIFACTS["scripts/posta-generation-genesis-cold-openat.py"][1],
    )
    temporary = Path(tempfile.mkdtemp(prefix=".posta-cold-release-", dir=parent))
    try:
        temporary_info = temporary.lstat()
        _require(
            stat.S_ISDIR(temporary_info.st_mode)
            and temporary_info.st_uid == os.geteuid()
            and stat.S_IMODE(temporary_info.st_mode) == 0o700
        )
        runtime_copy = temporary / "node-runtime"
        _write_exclusive(runtime_copy, node_bytes, 0o555)
        bundle_path = temporary / "bundle.mjs"
        result = subprocess.run(
            [
                str(ESBUILD),
                str(ENTRYPOINT),
                "--bundle",
                "--platform=node",
                f"--target={TARGET}",
                "--format=esm",
                "--main-fields=module,main",
                "--legal-comments=none",
                "--charset=utf8",
                "--tree-shaking=true",
                "--log-level=error",
                f"--outfile={bundle_path}",
            ],
            cwd=ROOT,
            check=False,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=60,
            env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "TZ": "UTC"},
        )
        _require(result.returncode == 0 and not result.stdout and not result.stderr)
        bundle_bytes = _read_regular(bundle_path, ARTIFACTS["app/cold-reopen.mjs"][1])
        _require(LOCAL_IMPORT.search(bundle_bytes) is None)
        _validate_node22_runtime(
            runtime_copy, node_bytes, bundle_path, bundle_bytes
        )
        values = {
            "app/cold-reopen.mjs": bundle_bytes,
            "bin/node": node_bytes,
            "scripts/posta-generation-genesis-cold-openat.py": launcher_bytes,
        }
        shutil.rmtree(temporary)
        temporary = None
        return parent, platform_name, architecture, values
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        raise _unavailable() from error
    finally:
        if temporary is not None and temporary.exists():
            _remove_temporary(temporary, parent)


def _materialize_fixture_candidate(
    parent, platform_name, architecture, values, builder_identity
):
    """Test-only writer: its protocol is fixed and cannot be promoted."""
    temporary = Path(tempfile.mkdtemp(prefix=".posta-cold-release-", dir=parent))
    try:
        for name in ("app", "bin", "scripts"):
            os.mkdir(temporary / name, 0o700)
        manifest = {
            "version": 1,
            "protocol": FIXTURE_PROTOCOL,
            "target": TARGET,
            "runtimePlatform": platform_name,
            "runtimeArchitecture": architecture,
            "requiredOwnerUid": 0,
            "builderUid": builder_identity["uid"],
            "builderGid": builder_identity["gid"],
            "artifacts": {
                name: _artifact(values[name], ARTIFACTS[name][0])
                for name in sorted(values)
            },
        }
        manifest_bytes = _canonical(manifest)
        release_id = f"{RELEASE_PREFIX}{_sha256(manifest_bytes)}"
        for relative, value in values.items():
            _write_exclusive(temporary / relative, value, ARTIFACTS[relative][0])
        _write_exclusive(temporary / MANIFEST, manifest_bytes, 0o444)
        for name in ("app", "bin", "scripts"):
            os.chmod(temporary / name, DIRECTORIES[name])
            _sync_directory(temporary / name)
        os.chmod(temporary, DIRECTORIES["."])
        _sync_directory(temporary)
        final = parent / release_id
        if final.exists():
            fact = verify_candidate(final, os.geteuid(), True, builder_identity)
            _remove_temporary(temporary, parent)
            temporary = None
            return fact
        os.rename(temporary, final)
        temporary = None
        _sync_directory(parent)
        return verify_candidate(final, os.geteuid(), True, builder_identity)
    except (OSError, RuntimeError) as error:
        raise _unavailable() from error
    finally:
        if temporary is not None and temporary.exists():
            _remove_temporary(temporary, parent)


def build_candidate(
    output_parent,
    node_runtime,
    launcher,
    runtime_platform=None,
    runtime_architecture=None,
):
    """Production builder: the runtime trust location is not configurable."""
    _builder_bytes, builder_identity = _read_current_builder_identity()
    _assert_production_build_context(builder_identity)
    _trust_bytes, trust = _read_production_runtime_trust()
    parent, platform_name, architecture, values = _prepare_candidate_artifacts(
        output_parent,
        node_runtime,
        launcher,
        runtime_platform,
        runtime_architecture,
        trust,
    )
    # Production materialization deliberately lives inside the asserted entrypoint.
    # No global helper accepts a flag/token/protocol that can reach this branch.
    temporary = Path(tempfile.mkdtemp(prefix=".posta-cold-release-", dir=parent))
    try:
        for name in ("app", "bin", "scripts"):
            os.mkdir(temporary / name, 0o700)
        manifest = {
            "version": 1,
            "protocol": PROTOCOL,
            "target": TARGET,
            "runtimePlatform": platform_name,
            "runtimeArchitecture": architecture,
            "requiredOwnerUid": 0,
            "builderUid": builder_identity["uid"],
            "builderGid": builder_identity["gid"],
            "artifacts": {
                name: _artifact(values[name], ARTIFACTS[name][0])
                for name in sorted(values)
            },
        }
        manifest_bytes = _canonical(manifest)
        release_id = f"{RELEASE_PREFIX}{_sha256(manifest_bytes)}"
        for relative, value in values.items():
            _write_exclusive(temporary / relative, value, ARTIFACTS[relative][0])
        _write_exclusive(temporary / MANIFEST, manifest_bytes, 0o444)
        for name in ("app", "bin", "scripts"):
            os.chmod(temporary / name, DIRECTORIES[name])
            _sync_directory(temporary / name)
        os.chmod(temporary, DIRECTORIES["."])
        _sync_directory(temporary)
        final = parent / release_id
        if final.exists():
            fact = verify_candidate(final, os.geteuid(), False, builder_identity)
            _remove_temporary(temporary, parent)
            temporary = None
            return fact
        os.rename(temporary, final)
        temporary = None
        _sync_directory(parent)
        return verify_candidate(final, os.geteuid(), False, builder_identity)
    except (OSError, RuntimeError) as error:
        raise _unavailable() from error
    finally:
        if temporary is not None and temporary.exists():
            _remove_temporary(temporary, parent)


def build_candidate_test_fixture(
    output_parent,
    node_runtime,
    launcher,
    runtime_trust_path,
    expected_uid,
    runtime_platform=None,
    runtime_architecture=None,
):
    """Test-only seam; it cannot change the production CLI trust location."""
    _trust_bytes, trust = _read_runtime_trust_fixture(
        runtime_trust_path, expected_uid
    )
    _assert_test_build_context()
    builder_identity = {"uid": os.geteuid(), "gid": os.getegid()}
    parent, platform_name, architecture, values = _prepare_candidate_artifacts(
        output_parent,
        node_runtime,
        launcher,
        runtime_platform,
        runtime_architecture,
        trust,
    )
    return _materialize_fixture_candidate(
        parent, platform_name, architecture, values, builder_identity
    )


def _validate_selection_inputs(
    release_root,
    launcher,
    python_runtime,
    unit,
    expected_uid,
    fixture_only,
    runtime_trust,
    builder_identity,
):
    root = Path(release_root)
    fact = verify_candidate(
        root, expected_uid, fixture_only, builder_identity
    )
    launcher_bytes = _read_trusted_source(
        Path(launcher), 1024 * 1024, expected_uid, (0o555,)
    )
    python_bytes = _read_trusted_source(
        Path(python_runtime),
        256 * 1024 * 1024,
        expected_uid,
        (0o555, 0o755),
    )
    unit_bytes = _read_trusted_source(
        Path(unit), 1024 * 1024, expected_uid, (0o644,)
    )
    manifest = _strict_manifest(
        _read_regular(root / MANIFEST, 65_536, (expected_uid,), 0o444),
        fixture_only,
    )
    launcher_sha256 = _sha256(launcher_bytes)
    _require(
        launcher_sha256
        == manifest["artifacts"][
            "scripts/posta-generation-genesis-cold-openat.py"
        ]["sha256"]
        and manifest["artifacts"]["bin/node"]["sha256"]
        in runtime_trust["sha256"]
        and manifest["builderUid"] == builder_identity["uid"]
        and manifest["builderGid"] == builder_identity["gid"]
    )
    return {
        "releaseDir": str(root),
        "manifestSha256": fact["manifestSha256"],
        "launcherSha256": launcher_sha256,
        "pythonSha256": _sha256(python_bytes),
        "unitSha256": _sha256(unit_bytes),
    }


def create_selection(
    release_root, launcher, python_runtime, unit, expected_uid=0
):
    """Production selection revalidates current root-owned trust and builder."""
    _require(expected_uid == 0 and os.geteuid() == 0)
    _trust_bytes, runtime_trust = _read_current_runtime_trust()
    _builder_bytes, builder_identity = _read_current_builder_identity()
    fields = _validate_selection_inputs(
        release_root,
        launcher,
        python_runtime,
        unit,
        expected_uid,
        False,
        runtime_trust,
        builder_identity,
    )
    return _canonical({"version": 1, "protocol": SELECTION_PROTOCOL, **fields})


def create_selection_test_fixture(
    release_root,
    launcher,
    python_runtime,
    unit,
    runtime_trust_path,
    expected_uid,
):
    """Local-only selection with an unambiguously non-production protocol."""
    _trust_bytes, runtime_trust = _read_runtime_trust_fixture(
        runtime_trust_path, expected_uid
    )
    fields = _validate_selection_inputs(
        release_root,
        launcher,
        python_runtime,
        unit,
        expected_uid,
        True,
        runtime_trust,
        {"uid": os.geteuid(), "gid": os.getegid()},
    )
    return _canonical(
        {"version": 1, "protocol": FIXTURE_SELECTION_PROTOCOL, **fields}
    )


def _open_root_owned_parent(path):
    _require(path.is_absolute() and path.name and path.parent != path)
    descriptor = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        root = os.fstat(descriptor)
        _require(root.st_uid == 0 and not stat.S_IMODE(root.st_mode) & 0o022)
        for part in path.parent.parts[1:]:
            child = os.open(
                part,
                os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                dir_fd=descriptor,
            )
            info = os.fstat(child)
            _require(
                stat.S_ISDIR(info.st_mode)
                and info.st_uid == 0
                and not stat.S_IMODE(info.st_mode) & 0o022
            )
            os.close(descriptor)
            descriptor = child
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise


def write_production_selection(value, destination=SELECTION_DESTINATION):
    """Write only the one reviewed production selection path, never overwrite."""
    path = Path(destination)
    _require(os.geteuid() == 0 and path == SELECTION_DESTINATION)
    parent_fd = _open_root_owned_parent(path)
    descriptor = None
    created = None
    complete = False
    try:
        descriptor = os.open(
            path.name,
            os.O_WRONLY
            | os.O_CREAT
            | os.O_EXCL
            | os.O_NOFOLLOW
            | os.O_CLOEXEC,
            0o400,
            dir_fd=parent_fd,
        )
        created = os.fstat(descriptor)
        _require(
            stat.S_ISREG(created.st_mode)
            and created.st_uid == 0
            and created.st_nlink == 1
            and stat.S_IMODE(created.st_mode) == 0o400
        )
        offset = 0
        while offset < len(value):
            count = os.write(descriptor, value[offset:])
            _require(count > 0)
            offset += count
        os.fsync(descriptor)
        final = os.fstat(descriptor)
        _require(
            all(
                getattr(created, field) == getattr(final, field)
                for field in ("st_dev", "st_ino", "st_uid", "st_gid", "st_mode", "st_nlink")
            )
            and final.st_size == len(value)
        )
        current = os.stat(path.name, dir_fd=parent_fd, follow_symlinks=False)
        _require(
            final.st_dev == current.st_dev
            and final.st_ino == current.st_ino
            and final.st_size == len(value)
        )
        os.fsync(parent_fd)
        complete = True
    finally:
        if descriptor is not None:
            os.close(descriptor)
        if not complete and created is not None:
            try:
                current = os.stat(path.name, dir_fd=parent_fd, follow_symlinks=False)
                if current.st_dev == created.st_dev and current.st_ino == created.st_ino:
                    os.unlink(path.name, dir_fd=parent_fd)
                    os.fsync(parent_fd)
            except OSError:
                pass
        os.close(parent_fd)


def main():
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)
    build = subparsers.add_parser("build")
    build.add_argument("--output-parent", required=True)
    build.add_argument("--node-runtime", required=True)
    build.add_argument("--launcher", required=True)
    build.add_argument("--runtime-platform", required=True)
    build.add_argument("--runtime-architecture", required=True)
    verify = subparsers.add_parser("verify")
    verify.add_argument("--release-root", required=True)
    selection = subparsers.add_parser("selection")
    selection.add_argument("--release-root", required=True)
    selection.add_argument("--launcher", required=True)
    selection.add_argument("--python-runtime", required=True)
    selection.add_argument("--unit", required=True)
    arguments = parser.parse_args()
    if arguments.command == "build":
        fact = build_candidate(
            arguments.output_parent,
            arguments.node_runtime,
            arguments.launcher,
            arguments.runtime_platform,
            arguments.runtime_architecture,
        )
    elif arguments.command == "verify":
        fact = verify_candidate(arguments.release_root, 0)
    else:
        _require(os.geteuid() == 0)
        value = create_selection(
            arguments.release_root,
            arguments.launcher,
            arguments.python_runtime,
            arguments.unit,
            0,
        )
        write_production_selection(value)
        fact = {
            "protocol": SELECTION_PROTOCOL,
            "selectionSha256": _sha256(value),
            "rootOwnershipValidated": True,
            "runtimeTrustExternallyValidated": False,
            "antiRollbackExternallyEnforced": False,
            "effectiveUnitPropertiesObserved": False,
            "supervisorObserved": False,
            "productionReady": False,
            "send": False,
            "ack": False,
        }
    print(json.dumps(fact, sort_keys=True, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
        print("generation genesis cold release candidate unavailable", file=sys.stderr)
        raise SystemExit(1)
