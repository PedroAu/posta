#!/usr/bin/python3
"""Fail-closed installer candidate for the manual cold-genesis validator.

This never enables or starts systemd and never opens authority, ACK or send
gates.  The canonical selection is the publication boundary and is written
last.  Before that boundary only artifacts created by this invocation may be
rolled back; after rename is attempted the state is left for explicit verify.
"""

import argparse
import ctypes
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shutil
import stat
import sys


ROOT = Path(__file__).resolve().parents[1]
PACKAGER_PATH = ROOT / "scripts" / "package-generation-genesis-cold-release.py"
SPEC = importlib.util.spec_from_file_location("posta_cold_release_packager", PACKAGER_PATH)
PACKAGER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PACKAGER)

RELEASES_ROOT = Path("/opt/posta/releases/operational-recovery-generation-genesis-cold-v2")
FIXED_LAUNCHER = Path("/opt/posta/libexec/posta-generation-genesis-cold-openat.py")
FIXED_UNIT = Path("/etc/systemd/system/posta-coordinator-recovery-generation-genesis-cold-v2.service")
RUNTIME_TRUST = Path("/etc/posta/recovery/posta-node22-runtime-trust.json")
BUILDER_IDENTITY = Path("/etc/posta/recovery/posta-release-builder-identity.json")
SELECTION = Path("/etc/posta/recovery/posta-recovery-generation-genesis-release-selection.json")
PYTHON_RUNTIME = Path("/usr/bin/python3")
RENAME_NOREPLACE = 1
EXPECTED_UNIT_SHA256 = "4353a6f8870945598ee91fe01472f1fcb2682e052873ec5a84262676de8872ee"


def _unavailable():
    return RuntimeError("generation genesis cold release install unavailable")


def _require(value):
    if not value:
        raise _unavailable()


def _sha256(value):
    return hashlib.sha256(value).hexdigest()


def _canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def _layout(**overrides):
    result = {
        "releases_root": RELEASES_ROOT,
        "launcher": FIXED_LAUNCHER,
        "unit": FIXED_UNIT,
        "runtime_trust": RUNTIME_TRUST,
        "builder_identity": BUILDER_IDENTITY,
        "selection": SELECTION,
        "python_runtime": PYTHON_RUNTIME,
    }
    result.update({key: Path(value) for key, value in overrides.items()})
    return result


def _sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _open_parent(path, owner, production):
    _require(path.is_absolute() and path.name and path.parent != path)
    if not production:
        info = path.parent.lstat()
        _require(stat.S_ISDIR(info.st_mode) and info.st_uid == owner and not stat.S_IMODE(info.st_mode) & 0o022)
        return os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    descriptor = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        root = os.fstat(descriptor)
        _require(root.st_uid == 0 and not stat.S_IMODE(root.st_mode) & 0o022)
        for part in path.parent.parts[1:]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=descriptor)
            info = os.fstat(child)
            _require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not stat.S_IMODE(info.st_mode) & 0o022)
            os.close(descriptor)
            descriptor = child
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise


def _read_source(path, limit, owner, modes):
    value = PACKAGER._read_regular(Path(path), limit, (owner,))
    _require(stat.S_IMODE(Path(path).lstat().st_mode) in modes)
    return value


def _write_exclusive(path, value, mode, owner, production):
    parent_fd = _open_parent(path, owner, production)
    descriptor = os.open(path.name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=parent_fd)
    opened = os.fstat(descriptor)
    created = (opened.st_dev, opened.st_ino)
    complete = False
    try:
        offset = 0
        while offset < len(value):
            count = os.write(descriptor, value[offset:])
            _require(count > 0)
            offset += count
        if os.geteuid() == 0:
            os.fchown(descriptor, owner, owner)
        os.fchmod(descriptor, mode)
        os.fsync(descriptor)
        info = os.fstat(descriptor)
        _require(stat.S_ISREG(info.st_mode) and info.st_uid == owner and info.st_nlink == 1 and info.st_size == len(value) and stat.S_IMODE(info.st_mode) == mode)
        _require((info.st_dev, info.st_ino) == created)
        complete = True
        return (info.st_dev, info.st_ino)
    finally:
        os.close(descriptor)
        if not complete:
            try:
                current = os.stat(path.name, dir_fd=parent_fd, follow_symlinks=False)
                if (current.st_dev, current.st_ino) == created:
                    os.unlink(path.name, dir_fd=parent_fd)
                    os.fsync(parent_fd)
            except FileNotFoundError:
                pass
        os.close(parent_fd)


def _rename_no_replace(source, destination, fixture_only, owner):
    _require(source.parent == destination.parent)
    parent_fd = _open_parent(destination, owner, not fixture_only)
    if fixture_only:
        try:
            try:
                os.stat(destination.name, dir_fd=parent_fd, follow_symlinks=False)
            except FileNotFoundError:
                os.rename(source.name, destination.name, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
                return
            raise _unavailable()
        finally:
            os.close(parent_fd)
    try:
        _require(sys.platform == "linux")
        libc = ctypes.CDLL(None, use_errno=True)
        renameat2 = getattr(libc, "renameat2", None)
        _require(renameat2 is not None)
        result = renameat2(parent_fd, os.fsencode(source.name), parent_fd, os.fsencode(destination.name), RENAME_NOREPLACE)
        if result != 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error), str(destination))
    finally:
        os.close(parent_fd)


def _remove_created_file(path, pin):
    try:
        info = path.lstat()
        if stat.S_ISREG(info.st_mode) and (info.st_dev, info.st_ino) == pin:
            path.unlink()
            _sync_directory(path.parent)
    except FileNotFoundError:
        pass


def _remove_created_release(path, pin):
    try:
        info = path.lstat()
        if stat.S_ISDIR(info.st_mode) and (info.st_dev, info.st_ino) == pin:
            for directory in (path / "app", path / "bin", path / "scripts", path):
                if directory.exists():
                    os.chmod(directory, 0o700)
            shutil.rmtree(path)
            _sync_directory(path.parent)
    except FileNotFoundError:
        pass


def _verify_components(layout, expected_owner, fixture_only, expected):
    release = layout["releases_root"] / expected["release_id"]
    fact = PACKAGER.verify_candidate(release, expected_owner, fixture_only, expected["builder"])
    trust_bytes = PACKAGER._read_regular(layout["runtime_trust"], 65_536, (expected_owner,), 0o444)
    identity_bytes = PACKAGER._read_regular(layout["builder_identity"], 65_536, (expected_owner,), 0o444)
    launcher_bytes = PACKAGER._read_regular(layout["launcher"], 1024 * 1024, (expected_owner,), 0o555)
    unit_bytes = PACKAGER._read_regular(layout["unit"], 1024 * 1024, (expected_owner,), 0o644)
    python_bytes = PACKAGER._read_trusted_source(layout["python_runtime"], 256 * 1024 * 1024, expected_owner, (0o555, 0o755))
    _require(
        trust_bytes == expected["trust_bytes"]
        and identity_bytes == expected["identity_bytes"]
        and launcher_bytes == expected["launcher_bytes"]
        and unit_bytes == expected["unit_bytes"]
        and _sha256(launcher_bytes) == fact["artifacts"]["scripts/posta-generation-genesis-cold-openat.py"]["sha256"]
        and fact["artifacts"]["bin/node"]["sha256"] in expected["trust"]["sha256"]
    )
    return fact, launcher_bytes, python_bytes, unit_bytes


def _verify_selection(layout, expected_owner, selection, fact):
    installed_selection = PACKAGER._read_regular(layout["selection"], 65_536, (expected_owner,), 0o400)
    _require(installed_selection == selection)
    return {
        "installed": True,
        "alreadyInstalled": True,
        "releaseId": fact["releaseId"],
        "selectionSha256": _sha256(selection),
        "productionReady": False,
        "send": False,
        "ack": False,
    }


def _prepare(source_release, source_trust, source_identity, source_launcher, source_unit, layout, source_owner, target_owner, fixture_only):
    for path in layout.values():
        descriptor = _open_parent(path if path != layout["releases_root"] else path / "child", target_owner, not fixture_only)
        os.close(descriptor)
    identity_bytes = _read_source(source_identity, 65_536, source_owner, (0o444,))
    builder = PACKAGER._strict_builder_identity(identity_bytes)
    trust_bytes = _read_source(source_trust, 65_536, source_owner, (0o444,))
    trust = PACKAGER._strict_runtime_trust(trust_bytes)
    release_fact = PACKAGER.verify_candidate(source_release, builder["uid"], fixture_only, builder)
    launcher_bytes = _read_source(source_launcher, 1024 * 1024, source_owner, (0o555,))
    unit_bytes = _read_source(source_unit, 1024 * 1024, source_owner, (0o644,))
    python_bytes = PACKAGER._read_trusted_source(layout["python_runtime"], 256 * 1024 * 1024, target_owner, (0o555, 0o755))
    _require(
        _sha256(launcher_bytes) == release_fact["artifacts"]["scripts/posta-generation-genesis-cold-openat.py"]["sha256"]
        and release_fact["artifacts"]["bin/node"]["sha256"] in trust["sha256"]
        and _sha256(unit_bytes) == EXPECTED_UNIT_SHA256
    )
    return {
        "release_id": release_fact["releaseId"], "builder": builder, "trust": trust,
        "trust_bytes": trust_bytes, "identity_bytes": identity_bytes,
        "launcher_bytes": launcher_bytes, "unit_bytes": unit_bytes, "python_bytes": python_bytes,
        "source_release": Path(source_release),
    }


def _copy_release(source, destination, owner, fixture_only, published_callback):
    temporary = destination.parent / f".posta-install-{secrets.token_hex(12)}"
    os.mkdir(temporary, 0o700)
    try:
        for name in ("app", "bin", "scripts"):
            os.mkdir(temporary / name, 0o700)
        for relative, (mode, limit) in PACKAGER.ARTIFACTS.items():
            value = PACKAGER._read_regular(source / relative, limit, (source.lstat().st_uid,), mode)
            _write_exclusive(temporary / relative, value, mode, owner, not fixture_only)
        manifest = PACKAGER._read_regular(source / PACKAGER.MANIFEST, 65_536, (source.lstat().st_uid,), 0o444)
        _write_exclusive(temporary / PACKAGER.MANIFEST, manifest, 0o444, owner, not fixture_only)
        for name in ("app", "bin", "scripts"):
            if os.geteuid() == 0:
                os.chown(temporary / name, owner, owner)
            os.chmod(temporary / name, 0o555)
            _sync_directory(temporary / name)
        if os.geteuid() == 0:
            os.chown(temporary, owner, owner)
        os.chmod(temporary, 0o555)
        _sync_directory(temporary)
        _rename_no_replace(temporary, destination, fixture_only, owner)
        temporary = None
        info = destination.lstat()
        pin = (info.st_dev, info.st_ino)
        published_callback(pin)
        _sync_directory(destination.parent)
        return pin
    finally:
        if temporary is not None and temporary.exists():
            shutil.rmtree(temporary)


def _rollback_staged(state):
    if state["created_release"] is not None:
        _remove_created_release(*state["created_release"])
    for path, pin in reversed(state["created_files"]):
        _remove_created_file(path, pin)


def _stage_components(prepared, layout, target_owner, fixture_only, crash_hook):
    release_target = layout["releases_root"] / prepared["release_id"]
    component_targets = (layout["runtime_trust"], layout["builder_identity"], release_target, layout["launcher"], layout["unit"])
    _require(not any(path.exists() or path.is_symlink() for path in component_targets))
    state = {"created_files": [], "created_release": None, "release_target": release_target}

    def boundary(name):
        if crash_hook is not None:
            crash_hook(name)

    try:
        for name, value, mode, boundary_name in (
            ("runtime_trust", prepared["trust_bytes"], 0o444, "after-trust-fsync"),
            ("builder_identity", prepared["identity_bytes"], 0o444, "after-builder-identity-fsync"),
        ):
            path = layout[name]
            pin = _write_exclusive(path, value, mode, target_owner, not fixture_only)
            state["created_files"].append((path, pin))
            _sync_directory(path.parent)
            boundary(boundary_name)
        def release_published(pin):
            state["created_release"] = (release_target, pin)
            boundary("release-renamed-before-directory-fsync")

        _copy_release(
            prepared["source_release"],
            release_target,
            target_owner,
            fixture_only,
            release_published,
        )
        PACKAGER.verify_candidate(release_target, target_owner, fixture_only, prepared["builder"])
        boundary("after-release-fsync")
        for name, value, mode, boundary_name in (
            ("launcher", prepared["launcher_bytes"], 0o555, "after-launcher-fsync"),
            ("unit", prepared["unit_bytes"], 0o644, "after-unit-fsync"),
        ):
            path = layout[name]
            pin = _write_exclusive(path, value, mode, target_owner, not fixture_only)
            state["created_files"].append((path, pin))
            _sync_directory(path.parent)
            boundary(boundary_name)
        fact, _launcher_bytes, _python_bytes, _unit_bytes = _verify_components(
            layout, target_owner, fixture_only, prepared
        )
        state["fact"] = fact
        return state
    except BaseException:
        _rollback_staged(state)
        raise


def _assert_staged_pins(state):
    for path, pin in state["created_files"]:
        info = path.lstat()
        _require((info.st_dev, info.st_ino) == pin)
    release_info = state["release_target"].lstat()
    _require(
        state["created_release"] is not None
        and (release_info.st_dev, release_info.st_ino)
        == state["created_release"][1]
    )


def _fixture_selection(layout, fact, prepared):
    """Test-only issuer; it cannot emit the production selection protocol."""
    return _canonical({
        "version": 1,
        "protocol": PACKAGER.FIXTURE_SELECTION_PROTOCOL,
        "releaseDir": str(layout["releases_root"] / fact["releaseId"]),
        "manifestSha256": fact["manifestSha256"],
        "launcherSha256": _sha256(prepared["launcher_bytes"]),
        "pythonSha256": _sha256(prepared["python_bytes"]),
        "unitSha256": _sha256(prepared["unit_bytes"]),
    })


def plan_candidate_test_fixture(**arguments):
    prepared = _prepare(fixture_only=True, **arguments)
    layout = arguments["layout"]
    release_target = layout["releases_root"] / prepared["release_id"]
    existing = [str(path) for path in (layout["runtime_trust"], layout["builder_identity"], release_target, layout["launcher"], layout["unit"], layout["selection"]) if path.exists() or path.is_symlink()]
    return {"releaseId": prepared["release_id"], "existing": existing, "wouldPublishSelectionLast": True, "productionReady": False, "send": False, "ack": False}


def install_candidate_test_fixture(*, crash_hook=None, **arguments):
    prepared = _prepare(fixture_only=True, **arguments)
    layout = arguments["layout"]
    owner = arguments["target_owner"]
    release_target = layout["releases_root"] / prepared["release_id"]
    targets = (layout["runtime_trust"], layout["builder_identity"], release_target, layout["launcher"], layout["unit"], layout["selection"])
    existing = tuple(path for path in targets if path.exists() or path.is_symlink())
    if layout["selection"] in existing:
        _require(len(existing) == len(targets))
        fact, _launcher, _python, _unit = _verify_components(layout, owner, True, prepared)
        return _verify_selection(layout, owner, _fixture_selection(layout, fact, prepared), fact)
    _require(not existing)
    state = _stage_components(prepared, layout, owner, True, crash_hook)
    selection = _fixture_selection(layout, state["fact"], prepared)
    pending = layout["selection"].parent / f".{layout['selection'].name}.pending-{secrets.token_hex(12)}"
    pending_pin = None
    publication_uncertain = False

    def boundary(name):
        if crash_hook is not None:
            crash_hook(name)

    try:
        pending_pin = _write_exclusive(pending, selection, 0o400, owner, False)
        _sync_directory(pending.parent)
        boundary("selection-written-before-publication")
        _verify_components(layout, owner, True, prepared)
        _assert_staged_pins(state)
        publication_uncertain = True
        _rename_no_replace(pending, layout["selection"], True, owner)
        pending = None
        boundary("selection-renamed-before-directory-fsync")
        _sync_directory(layout["selection"].parent)
        boundary("selection-published")
        result = _verify_selection(layout, owner, selection, state["fact"])
        result["alreadyInstalled"] = False
        return result
    except BaseException:
        if not publication_uncertain:
            if pending is not None and pending_pin is not None:
                _remove_created_file(pending, pending_pin)
            _rollback_staged(state)
        raise


def install_candidate(source_release, source_trust, source_identity, source_launcher, source_unit):
    _require(sys.platform == "linux" and os.geteuid() == 0 and os.getuid() == 0)
    layout = _layout()
    prepared = _prepare(source_release, source_trust, source_identity, source_launcher, source_unit, layout, 0, 0, False)
    release_target = layout["releases_root"] / prepared["release_id"]
    targets = (layout["runtime_trust"], layout["builder_identity"], release_target, layout["launcher"], layout["unit"], layout["selection"])
    existing = tuple(path for path in targets if path.exists() or path.is_symlink())
    if layout["selection"] in existing:
        _require(len(existing) == len(targets))
        fact, _launcher, _python, _unit = _verify_components(layout, 0, False, prepared)
        selection = _canonical({
            "version": 1,
            "protocol": PACKAGER.SELECTION_PROTOCOL,
            "releaseDir": str(RELEASES_ROOT / fact["releaseId"]),
            "manifestSha256": fact["manifestSha256"],
            "launcherSha256": _sha256(prepared["launcher_bytes"]),
            "pythonSha256": _sha256(prepared["python_bytes"]),
            "unitSha256": EXPECTED_UNIT_SHA256,
        })
        return _verify_selection(layout, 0, selection, fact)
    _require(not existing)
    state = _stage_components(prepared, layout, 0, False, None)
    selection = _canonical({
        "version": 1,
        "protocol": PACKAGER.SELECTION_PROTOCOL,
        "releaseDir": str(RELEASES_ROOT / state["fact"]["releaseId"]),
        "manifestSha256": state["fact"]["manifestSha256"],
        "launcherSha256": _sha256(prepared["launcher_bytes"]),
        "pythonSha256": _sha256(prepared["python_bytes"]),
        "unitSha256": EXPECTED_UNIT_SHA256,
    })
    pending = SELECTION.parent / f".{SELECTION.name}.pending-{secrets.token_hex(12)}"
    pending_pin = None
    publication_uncertain = False
    try:
        pending_pin = _write_exclusive(pending, selection, 0o400, 0, True)
        _sync_directory(SELECTION.parent)
        _verify_components(layout, 0, False, prepared)
        _assert_staged_pins(state)
        publication_uncertain = True
        _rename_no_replace(pending, SELECTION, False, 0)
        pending = None
        _sync_directory(SELECTION.parent)
        result = _verify_selection(layout, 0, selection, state["fact"])
        result["alreadyInstalled"] = False
        return result
    except BaseException:
        if not publication_uncertain:
            if pending is not None and pending_pin is not None:
                _remove_created_file(pending, pending_pin)
            _rollback_staged(state)
        raise


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--release-root", required=True)
    parser.add_argument("--runtime-trust", required=True)
    parser.add_argument("--builder-identity", required=True)
    parser.add_argument("--launcher", required=True)
    parser.add_argument("--unit", required=True)
    arguments = parser.parse_args()
    fact = install_candidate(arguments.release_root, arguments.runtime_trust, arguments.builder_identity, arguments.launcher, arguments.unit)
    print(json.dumps(fact, sort_keys=True, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        print("generation genesis cold release install unavailable", file=sys.stderr)
        raise SystemExit(1)
