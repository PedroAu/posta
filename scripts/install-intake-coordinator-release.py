#!/usr/bin/python3
"""Install one intake release without enabling or starting its manual unit."""

import ctypes
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys


ROOT = Path(__file__).resolve().parents[1]
PACKAGER_PATH = ROOT / "scripts/package-intake-coordinator-release.py"


def _root_linux_context():
    return (
        sys.platform == "linux"
        and os.getuid() == 0
        and os.geteuid() == 0
        and os.getgid() == 0
        and os.getegid() == 0
    )


if __name__ == "__main__" and not _root_linux_context():
    raise SystemExit(1)


SPEC = importlib.util.spec_from_file_location("posta_intake_packager", PACKAGER_PATH)
PACKAGER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PACKAGER)
LAUNCHER = PACKAGER.LAUNCHER

CANDIDATE_RELEASES = Path("/var/lib/posta-intake-release-build/releases")
CANDIDATE_LAUNCHER = Path("/var/lib/posta-intake-release-build/inputs/posta-intake-coordinator-openat.py")
CANDIDATE_UNIT = Path("/var/lib/posta-intake-release-build/inputs/posta-intake-coordinator.service")
RELEASES_ROOT = Path(LAUNCHER.RELEASES_ROOT)
FIXED_LAUNCHER = Path(LAUNCHER.FIXED_LAUNCHER)
FIXED_UNIT = Path(LAUNCHER.FIXED_UNIT)
SELECTION = Path("/etc/posta/intake/posta-intake-coordinator-release-selection.json")
PYTHON_RUNTIME = Path("/usr/bin/python3")
BUILDER_IDENTITY = PACKAGER.BUILDER_IDENTITY
EXPECTED_UNIT_SHA256 = "5f9693fb1fd913001a7c5190deb2ce410de4579ad29038fb88e40c2c1b2d2b90"
EXPECTED_CHECKPOINT_V4_UNIT_SHA256 = "2e2a8bb00c84fbd7cf72ea56bd37671f96433fe086119bbbdc2ae8ce9f9ac17c"
EXPECTED_CHECKPOINT_V3_UNIT_SHA256 = "6e9fe762e1516234ff37baf6837c71d91668bce5c64e4eebfc7b17f684de75fe"
EXPECTED_DIAGNOSTICS_UNIT_SHA256 = "590ab968e96a3e32f9ebe8d0ab125f884af0224583d4dca552c6f7039ab58de4"
EXPECTED_CERTIFICATE_UNIT_SHA256 = "7020a914b5262f05654282df0f989c598a84c4914cbdae967da950dea8663ca8"
# Policy 9 candidate unit: accepted only when the root-owned fixture marker below exists.
INGRESS_PROOF_FIXTURE_MARKER = "/etc/posta-fixture-ingress-proof-unit"
FIXTURE_ONLY_INGRESS_PROOF_UNIT_SHA256 = "b6fe36079de3ea9c184d4f66b157f6b0a7e1eaa99d9b89051169caf3d5a6cf6b"
EXPECTED_INGRESS_UNIT_SHA256 = "6d4d2e501ec2db9024acc929aa15d21736ae84340c2f4c78848f59bf9f6fa38c"
EXPECTED_LAUNCHER_SHA256 = "6e91ec9a85a8779ae2872de6643471eb7c323ebd80c0a7e7c5e14f928ad4f355"
RENAME_NOREPLACE = 1


def _unavailable():
    return RuntimeError("intake coordinator release install unavailable")


def _require(value):
    if not value:
        raise _unavailable()


def _sha256(value):
    return hashlib.sha256(value).hexdigest()


_RUNTIME_FIELDS = ('st_dev', 'st_ino', 'st_uid', 'st_gid', 'st_mode', 'st_nlink',
                   'st_size', 'st_mtime_ns', 'st_ctime_ns')
_RUNTIME_LIMIT = 256 * 1024 * 1024


def _runtime_identity(info):
    return tuple(getattr(info, field) for field in _RUNTIME_FIELDS)


def _runtime_parts(base, target):
    _require(isinstance(target, str) and 0 < len(target) <= 4096)
    parts = [] if target.startswith('/') else list(base)
    for part in target.split('/'):
        if part in ('', '.'):
            continue
        if part == '..':
            # Resolve this only after earlier symlinks have been traversed.
            # Lexically collapsing "link/.." can select a different inode
            # from the path the kernel actually executes.
            parts.append(part)
        else:
            _require(re.fullmatch(r'[A-Za-z0-9._-]+', part) is not None)
            parts.append(part)
    _require(0 < len(parts) <= 64)
    return tuple(parts)


class _InterpreterCapture:
    """Pinned OS interpreter; alias handling is confined to this capture."""

    def __init__(self, root_fd, parts, kernel_fd, owner_uid, owner_gid):
        self._fds = []
        self._directories = []
        self._edges = []
        self._closed = False
        self._target = None
        self._owner = (owner_uid, owner_gid)
        try:
            self._root = self._keep(os.dup(root_fd))
            self._kernel = self._keep(os.dup(kernel_fd))
            self._directory(self._root)
            _require(isinstance(parts, tuple) and parts
                     and all(isinstance(part, str) and part not in ('.', '..')
                             and re.fullmatch(r'[A-Za-z0-9._-]+', part) for part in parts))
            pending, prefix, parent = list(parts), [], self._root
            links, visited = 0, set()
            while pending:
                name, pending = pending[0], pending[1:]
                if name == '..':
                    _require(prefix)
                    pending, prefix, parent = prefix[:-1] + pending, [], self._root
                    continue
                before = os.stat(name, dir_fd=parent, follow_symlinks=False)
                _require((before.st_uid, before.st_gid) == self._owner)
                identity = _runtime_identity(before)
                if stat.S_ISLNK(before.st_mode):
                    links += 1
                    _require(links <= 8 and before.st_nlink == 1)
                    target = os.readlink(name, dir_fd=parent)
                    _require(_runtime_identity(os.stat(name, dir_fd=parent, follow_symlinks=False)) == identity)
                    self._edges.append((parent, name, identity, target))
                    resolved = _runtime_parts(prefix, target)
                    next_parts = resolved + tuple(pending)
                    _require(next_parts not in visited and len(next_parts) <= 64)
                    visited.add(next_parts)
                    pending, prefix, parent = list(next_parts), [], self._root
                elif pending:
                    _require(stat.S_ISDIR(before.st_mode) and not before.st_mode & 0o022)
                    child = self._keep(os.open(name, os.O_RDONLY | os.O_DIRECTORY
                                              | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent))
                    _require(_runtime_identity(os.fstat(child)) == identity)
                    self._edges.append((parent, name, identity, None))
                    self._directory(child)
                    prefix.append(name)
                    parent = child
                else:
                    self._target = self._keep(os.open(name, os.O_RDONLY | os.O_NOFOLLOW
                                                     | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent))
                    _require(_runtime_identity(os.fstat(self._target)) == identity)
                    self._edges.append((parent, name, identity, None))
                    self.value, self._identity = self._read(self._target)
            self.revalidate()
        except BaseException:
            self.close()
            raise

    def _keep(self, fd):
        self._fds.append(fd)
        return fd

    def _directory(self, fd):
        info = os.fstat(fd)
        _require(stat.S_ISDIR(info.st_mode) and (info.st_uid, info.st_gid) == self._owner
                 and not info.st_mode & 0o022)
        self._directories.append((fd, _runtime_identity(info)))

    def _read(self, fd):
        before = os.fstat(fd)
        _require(stat.S_ISREG(before.st_mode) and (before.st_uid, before.st_gid) == self._owner
                 and before.st_nlink == 1 and stat.S_IMODE(before.st_mode) in (0o555, 0o755)
                 and 0 < before.st_size <= _RUNTIME_LIMIT)
        chunks, offset = [], 0
        while offset < before.st_size:
            chunk = os.pread(fd, min(65536, before.st_size - offset), offset)
            _require(chunk)
            chunks.append(chunk)
            offset += len(chunk)
        identity = _runtime_identity(before)
        _require(_runtime_identity(os.fstat(fd)) == identity)
        return b''.join(chunks), identity

    def _check_edges(self):
        for fd, identity in self._directories:
            _require(_runtime_identity(os.fstat(fd)) == identity)
        for parent, name, identity, link in self._edges:
            _require(_runtime_identity(os.stat(name, dir_fd=parent, follow_symlinks=False)) == identity)
            if link is not None:
                _require(os.readlink(name, dir_fd=parent) == link)
                _require(_runtime_identity(os.stat(name, dir_fd=parent, follow_symlinks=False)) == identity)

    def revalidate(self):
        _require(not self._closed and self._target is not None)
        self._check_edges()
        target, target_identity = self._read(self._target)
        kernel, kernel_identity = self._read(self._kernel)
        _require(target_identity == kernel_identity == self._identity
                 and target == kernel == self.value)
        self._check_edges()
        return True

    def close(self):
        self._closed = True
        for fd in reversed(self._fds):
            os.close(fd)
        self._fds.clear()

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.close()


def _capture_python_interpreter(root_fd, parts, kernel_fd, owner_uid=0, owner_gid=0):
    return _InterpreterCapture(root_fd, parts, kernel_fd, owner_uid, owner_gid)


def _capture_production_python():
    _require(_root_linux_context() and PYTHON_RUNTIME == Path('/usr/bin/python3'))
    root_fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        # This one kernel-owned procfs alias identifies the executable already
        # running the installer; it is not resolved through a caller path.
        kernel_fd = os.open('/proc/self/exe', os.O_RDONLY | os.O_CLOEXEC)
        try:
            return _capture_python_interpreter(root_fd, ('usr', 'bin', 'python3'), kernel_fd)
        finally:
            os.close(kernel_fd)
    finally:
        os.close(root_fd)


def _python_bytes(layout, owner, fixture_only, captured):
    if fixture_only:
        _require(captured is None)
        return PACKAGER._read_regular(layout['python'], _RUNTIME_LIMIT, (owner,), (0o555, 0o755))
    _require(owner == 0 and layout['python'] == PYTHON_RUNTIME and isinstance(captured, _InterpreterCapture))
    captured.revalidate()
    return captured.value


def _layout(**overrides):
    result = {
        "releases_root": RELEASES_ROOT,
        "launcher": FIXED_LAUNCHER,
        "unit": FIXED_UNIT,
        "selection": SELECTION,
        "python": PYTHON_RUNTIME,
    }
    result.update({key: Path(value) for key, value in overrides.items()})
    return result


def _sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _write_exclusive(path, value, mode, owner):
    parent_fd = os.open(Path(path).parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    fd = None
    try:
        fd = os.open(Path(path).name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=parent_fd)
        offset = 0
        while offset < len(value):
            count = os.write(fd, value[offset:])
            _require(count > 0)
            offset += count
        if os.geteuid() == 0:
            os.fchown(fd, owner, owner)
        os.fchmod(fd, mode)
        os.fsync(fd)
        info = os.fstat(fd)
        _require(stat.S_ISREG(info.st_mode) and info.st_uid == owner and info.st_nlink == 1 and info.st_size == len(value) and stat.S_IMODE(info.st_mode) == mode)
    finally:
        if fd is not None:
            os.close(fd)
        os.close(parent_fd)


def _rename_no_replace(source, destination, fixture_only):
    _require(source.parent == destination.parent)
    if fixture_only:
        _require(not destination.exists() and not destination.is_symlink())
        os.rename(source, destination)
        return
    _require(sys.platform == "linux")
    parent_fd = os.open(source.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        renameat2 = getattr(libc, "renameat2", None)
        _require(renameat2 is not None)
        result = renameat2(parent_fd, os.fsencode(source.name), parent_fd, os.fsencode(destination.name), RENAME_NOREPLACE)
        if result != 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error), str(destination))
    finally:
        os.close(parent_fd)


def _copy_release(source, destination, owner, fixture_only, identity, boundary):
    source_owner = source.lstat().st_uid
    expected = {
        relative: PACKAGER._read_regular(source / relative, limit, (source_owner,), (mode,))
        for relative, (mode, limit) in LAUNCHER.ARTIFACTS.items()
    }
    expected[PACKAGER.MANIFEST] = PACKAGER._read_regular(source / PACKAGER.MANIFEST, 65_536, (source_owner,), (0o444,))
    temporary = destination.parent / f".{destination.name}.pending"
    _remove_safe_partial_release(temporary, expected, owner)
    os.mkdir(temporary, 0o700)
    try:
        for directory in ("app", "bin"):
            os.mkdir(temporary / directory, 0o700)
        for relative, (mode, limit) in LAUNCHER.ARTIFACTS.items():
            _write_exclusive(temporary / relative, expected[relative], mode, owner)
        _write_exclusive(temporary / PACKAGER.MANIFEST, expected[PACKAGER.MANIFEST], 0o444, owner)
        boundary("release-files-fsynced")
        for directory in ("app", "bin"):
            os.chmod(temporary / directory, 0o555)
            _sync_directory(temporary / directory)
        os.chmod(temporary, 0o555)
        _sync_directory(temporary)
        _rename_no_replace(temporary, destination, fixture_only)
        temporary = None
        boundary("release-renamed-before-directory-fsync")
        _sync_directory(destination.parent)
        boundary("release-published")
        return PACKAGER.verify_candidate(destination, owner, fixture_only, identity)
    finally:
        PACKAGER._remove_owned_temporary(temporary)


def _ingress_proof_fixture_marker():
    try:
        info = os.lstat(INGRESS_PROOF_FIXTURE_MARKER)
    except OSError:
        return False
    return stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not stat.S_IMODE(info.st_mode) & 0o022


def _assert_production_control_plane(launcher_bytes, unit_bytes, ingress_proof_fixture=False):
    _require(
        _sha256(unit_bytes) in ((FIXTURE_ONLY_INGRESS_PROOF_UNIT_SHA256,) if ingress_proof_fixture is True else ()) + (EXPECTED_UNIT_SHA256, EXPECTED_DIAGNOSTICS_UNIT_SHA256, EXPECTED_CHECKPOINT_V3_UNIT_SHA256, EXPECTED_CHECKPOINT_V4_UNIT_SHA256, EXPECTED_INGRESS_UNIT_SHA256, EXPECTED_CERTIFICATE_UNIT_SHA256)
        and _sha256(launcher_bytes) == EXPECTED_LAUNCHER_SHA256
    )


def _remove_safe_partial_file(path, expected, owner):
    parent_fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    fd = None
    try:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent_fd)
        before = os.fstat(fd)
        _require(stat.S_ISREG(before.st_mode) and before.st_uid == owner and before.st_nlink == 1 and stat.S_IMODE(before.st_mode) == 0o600 and before.st_size <= len(expected))
        value = b""
        while len(value) < before.st_size:
            chunk = os.read(fd, before.st_size - len(value))
            _require(chunk)
            value += chunk
        edge = os.stat(path.name, dir_fd=parent_fd, follow_symlinks=False)
        _require(PACKAGER._same(before, os.fstat(fd)) and PACKAGER._same(before, edge) and expected.startswith(value))
        os.close(fd)
        fd = None
        os.unlink(path.name, dir_fd=parent_fd)
        os.fsync(parent_fd)
    finally:
        if fd is not None:
            os.close(fd)
        os.close(parent_fd)


def _ensure_exact_file(path, value, mode, owner, boundary, boundary_name):
    if path.exists() or path.is_symlink():
        try:
            existing = PACKAGER._read_regular(path, len(value), (owner,), (mode,))
        except RuntimeError:
            _remove_safe_partial_file(path, value, owner)
        else:
            _require(existing == value)
            return
    _write_exclusive(path, value, mode, owner)
    _sync_directory(path.parent)
    boundary(boundary_name)


def _ensure_release(candidate, destination, owner, fixture_only, identity, boundary):
    if destination.exists() or destination.is_symlink():
        return PACKAGER.verify_candidate(destination, owner, fixture_only, identity)
    return _copy_release(candidate, destination, owner, fixture_only, identity, boundary)


def _remove_safe_partial_release(path, expected, owner):
    if not (path.exists() or path.is_symlink()):
        return
    info = path.lstat()
    _require(stat.S_ISDIR(info.st_mode) and not path.is_symlink() and info.st_uid == owner and stat.S_IMODE(info.st_mode) in (0o700, 0o555))
    _require(set(os.listdir(path)).issubset({"app", "bin", PACKAGER.MANIFEST}))
    for directory in ("app", "bin"):
        child = path / directory
        if not child.exists() and not child.is_symlink():
            continue
        child_info = child.lstat()
        _require(stat.S_ISDIR(child_info.st_mode) and not child.is_symlink() and child_info.st_uid == owner and stat.S_IMODE(child_info.st_mode) in (0o700, 0o555))
        allowed = {Path(name).name for name in LAUNCHER.ARTIFACTS if Path(name).parent.name == directory}
        _require(set(os.listdir(child)).issubset(allowed))
    for relative, value in expected.items():
        target = path / relative
        if not target.exists() and not target.is_symlink():
            continue
        target_info = target.lstat()
        final_mode = 0o444 if relative == PACKAGER.MANIFEST else LAUNCHER.ARTIFACTS[relative][0]
        _require(stat.S_ISREG(target_info.st_mode) and target_info.st_uid == owner and target_info.st_nlink == 1 and stat.S_IMODE(target_info.st_mode) in (0o600, final_mode) and target_info.st_size <= len(value))
        descriptor = os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
        try:
            opened = os.fstat(descriptor)
            _require(PACKAGER._same(target_info, opened))
            observed = b""
            while len(observed) < opened.st_size:
                chunk = os.read(descriptor, opened.st_size - len(observed))
                _require(chunk)
                observed += chunk
            _require(PACKAGER._same(opened, os.fstat(descriptor)) and PACKAGER._same(opened, target.lstat()))
        finally:
            os.close(descriptor)
        _require((stat.S_IMODE(target_info.st_mode) == 0o600 and value.startswith(observed)) or observed == value)
    for directory in (path / "app", path / "bin", path):
        if directory.exists():
            os.chmod(directory, 0o700)
    shutil.rmtree(path)
    _sync_directory(path.parent)


def _selection(release, launcher, python, unit, fixture_only):
    manifest = PACKAGER._read_regular(release / PACKAGER.MANIFEST, 65_536, (release.lstat().st_uid,), (0o444,))
    value = {
        "version": 1,
        "protocol": LAUNCHER.FIXTURE_SELECTION_PROTOCOL if fixture_only else LAUNCHER.SELECTION_PROTOCOL,
        "releaseDir": str(release),
        "manifestSha256": _sha256(manifest),
        "launcherSha256": _sha256(launcher),
        "pythonSha256": _sha256(python),
        "unitSha256": _sha256(unit),
    }
    encoded = PACKAGER._canonical(value)
    LAUNCHER._strict_selection(encoded, str(release.parent), fixture_only)
    return encoded


def _release_root(layout, owner, seal=False):
    path = layout["releases_root"]
    descriptor = PACKAGER._open_parent_chain(path / "child", (owner,))
    try:
        info = os.fstat(descriptor)
        _require(stat.S_ISDIR(info.st_mode) and info.st_uid == owner
                 and (owner != 0 or info.st_gid == 0)
                 and stat.S_IMODE(info.st_mode) in ((0o500, 0o555, 0o700, 0o755) if seal else (0o555,)))
        _require(PACKAGER._same(info, path.lstat()))
        if seal:
            os.fchmod(descriptor, 0o555)
            os.fsync(descriptor)
        sealed = os.fstat(descriptor)
        _require(stat.S_IMODE(sealed.st_mode) == 0o555 and PACKAGER._same(sealed, path.lstat()))
    finally:
        os.close(descriptor)


def _verify_installed(layout, selection_bytes, owner, fixture_only, identity, python_capture=None):
    _release_root(layout, owner)
    installed = PACKAGER._read_regular(layout["selection"], 4096, (owner,), (0o400,))
    _require(installed == selection_bytes)
    parsed = LAUNCHER._strict_selection(installed, str(layout["releases_root"]), fixture_only)
    release = Path(parsed["releaseDir"])
    PACKAGER.verify_candidate(release, owner, fixture_only, identity)
    launcher = PACKAGER._read_regular(layout["launcher"], 1024 * 1024, (owner,), (0o555,))
    unit = PACKAGER._read_regular(layout["unit"], 1024 * 1024, (owner,), (0o644,))
    python = _python_bytes(layout, owner, fixture_only, python_capture)
    _require(_sha256(launcher) == parsed["launcherSha256"] and _sha256(unit) == parsed["unitSha256"] and _sha256(python) == parsed["pythonSha256"])
    return {"selectionSha256": _sha256(installed), "releaseDir": str(release), "fixtureOnly": fixture_only}


def _install(candidate, launcher_source, unit_source, layout, owner, fixture_only, identity, boundary=lambda _name: None):
    if fixture_only:
        return _install_with_python(candidate, launcher_source, unit_source, layout, owner,
                                    fixture_only, identity, boundary, None)
    with _capture_production_python() as captured:
        return _install_with_python(candidate, launcher_source, unit_source, layout, owner,
                                    fixture_only, identity, boundary, captured)


def _install_with_python(candidate, launcher_source, unit_source, layout, owner, fixture_only, identity, boundary, python_capture):
    candidate = Path(candidate)
    _require(candidate.is_absolute() and not candidate.is_symlink() and candidate.resolve() == candidate)
    _require(candidate.lstat().st_uid == identity["uid"])
    PACKAGER.verify_candidate(candidate, identity["uid"], fixture_only, identity)
    launcher_bytes = PACKAGER._read_regular(launcher_source, 1024 * 1024, (Path(launcher_source).lstat().st_uid,), (0o555,))
    unit_bytes = PACKAGER._read_regular(unit_source, 1024 * 1024, (Path(unit_source).lstat().st_uid,), (0o644,))
    python_bytes = _python_bytes(layout, owner, fixture_only, python_capture)
    if not fixture_only:
        _assert_production_control_plane(launcher_bytes, unit_bytes, _ingress_proof_fixture_marker())
    destination = layout["releases_root"] / candidate.name
    if layout["selection"].exists():
        expected_selection = _selection(destination, launcher_bytes, python_bytes, unit_bytes, fixture_only)
        return _verify_installed(layout, expected_selection, owner, fixture_only, identity, python_capture)
    _ensure_release(candidate, destination, owner, fixture_only, identity, boundary)
    _ensure_exact_file(layout["launcher"], launcher_bytes, 0o555, owner, boundary, "launcher-fsynced")
    _ensure_exact_file(layout["unit"], unit_bytes, 0o644, owner, boundary, "unit-fsynced")
    _release_root(layout, owner, seal=True)
    boundary("release-root-sealed")
    boundary("before-selection")
    expected_selection = _selection(destination, launcher_bytes, python_bytes, unit_bytes, fixture_only)
    pending = layout["selection"].parent / f".{layout['selection'].name}.pending"
    _ensure_exact_file(pending, expected_selection, 0o400, owner, boundary, "selection-fsynced")
    PACKAGER.verify_candidate(destination, owner, fixture_only, identity)
    _require(PACKAGER._read_regular(layout["launcher"], len(launcher_bytes), (owner,), (0o555,)) == launcher_bytes)
    _require(PACKAGER._read_regular(layout["unit"], len(unit_bytes), (owner,), (0o644,)) == unit_bytes)
    _require(_python_bytes(layout, owner, fixture_only, python_capture) == python_bytes)
    _rename_no_replace(pending, layout["selection"], fixture_only)
    boundary("selection-renamed-before-directory-fsync")
    _sync_directory(layout["selection"].parent)
    boundary("selection-published")
    return _verify_installed(layout, expected_selection, owner, fixture_only, identity, python_capture)


def install_candidate_test_fixture(candidate, launcher_source, unit_source, layout, boundary=lambda _name: None):
    _require(os.environ.get("NODE_ENV") == "test" and os.environ.get("POSTA_TEST_SLICE") == "1")
    identity = {"uid": os.geteuid(), "gid": os.getegid()}
    return _install(candidate, launcher_source, unit_source, layout, os.geteuid(), True, identity, boundary)


def install():
    _require(_root_linux_context() and len(sys.argv) == 1)
    _identity_bytes, identity = PACKAGER._read_fixed_root_owned(BUILDER_IDENTITY, 4096, (0o444,), PACKAGER._strict_identity)
    candidates = tuple(CANDIDATE_RELEASES.iterdir())
    _require(len(candidates) == 1 and candidates[0].name.startswith(PACKAGER.RELEASE_PREFIX))
    layout = _layout()
    for path in (layout["releases_root"], layout["launcher"].parent, layout["unit"].parent, layout["selection"].parent):
        descriptor = PACKAGER._open_parent_chain(path / "child", (0,))
        try:
            info = os.fstat(descriptor)
            _require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not stat.S_IMODE(info.st_mode) & 0o022)
        finally:
            os.close(descriptor)
    return _install(candidates[0], CANDIDATE_LAUNCHER, CANDIDATE_UNIT, layout, 0, False, identity)


if __name__ == "__main__":
    try:
        print(json.dumps(install(), sort_keys=True, separators=(",", ":")))
    except BaseException:
        sys.exit(1)
