#!/usr/bin/env python3
"""Runtime release verifier for the V2 coordinator supervisor.

The V2 supervisor receives this object only after the entrypoint has captured
and hash-checked its own sources.  This module does not select a release and
does not read arbitrary paths: the existing ``posta_intake_coordinator_openat``
launcher and its protected reader are supplied by that entrypoint.
"""
import base64
import ctypes
import hashlib
import grp
import json
import os
import pwd
import platform
import re
import socket
import stat
import struct
import sys
import time
import types
from pathlib import Path


_HASH = re.compile(r"^[0-9a-f]{64}$")
_ANCHOR = re.compile(rb"^[0-9a-f]{64}\n$")
_MAX_PROCESS_BYTES = 256 * 1024 * 1024
_HELPER_PEERS = {
    "authority": "/run/posta-authority-v2-dispatch/control.sock",
    "witness": "/run/posta-witness-observe/control.sock",
}
SELECTION_PATH = "/etc/posta/intake/posta-intake-coordinator-release-selection.json"
_IDENTITY_FIELDS = (
    "st_dev", "st_ino", "st_uid", "st_gid", "st_mode", "st_nlink",
    "st_size", "st_mtime_ns", "st_ctime_ns",
)


def _fail():
    raise RuntimeError("supervisor release unavailable")


def _duplicate_helper_socket(pidfd):
    """Duplicate only the transient helper FD. Never retry a denied request."""
    libc = ctypes.CDLL(None, use_errno=True)
    wrapper = getattr(libc, 'pidfd_getfd', None)
    if wrapper is not None:
        return wrapper(pidfd, 3, 0)
    # Some Linux distributions expose pidfd_open but no pidfd_getfd symbol.
    # The native x86-64 and arm64 syscall tables both assign it number 438.
    if (sys.platform != 'linux' or platform.machine() not in ('x86_64', 'aarch64')
            or ctypes.sizeof(ctypes.c_void_p) != 8 or ctypes.sizeof(ctypes.c_long) != 8):
        _fail()
    syscall = getattr(libc, 'syscall', None)
    if syscall is None:
        _fail()
    syscall.restype = ctypes.c_long
    syscall.argtypes = [ctypes.c_long]
    return syscall(438, ctypes.c_int(pidfd), ctypes.c_int(3), ctypes.c_uint(0))


def _identity(info):
    return tuple(getattr(info, field) for field in _IDENTITY_FIELDS)


def _digest(value):
    if not isinstance(value, str) or _HASH.fullmatch(value) is None:
        _fail()
    return value


def _strict_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            _fail()
        result[key] = value
    return result


def _parse_json(raw):
    try:
        return json.loads(raw.decode("ascii"), object_pairs_hook=_strict_pairs,
                          parse_constant=lambda _value: _fail())
    except (UnicodeError, ValueError, TypeError):
        _fail()


def _pid(value):
    if not isinstance(value, int) or isinstance(value, bool) or value <= 1:
        _fail()
    return value


def _fd(value):
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        _fail()
    return value


class ReleaseVerifier:
    """Verify the selected release against a live process without path cache."""

    def __init__(self, *, launcher, read_protected, manifest, captured):
        if launcher is None or not callable(read_protected):
            _fail()
        if not isinstance(manifest, dict) or not isinstance(captured, dict):
            _fail()
        self.launcher = launcher
        self.read_protected = read_protected
        self.manifest = manifest
        self.captured = dict(captured)
        self._closed = False
        self._selection = None
        self._release = None
        self._checkpoint_selection_pin = None
        self._normal_manifest_pin = None
        self._validate_captured_launcher()
        self._helpers = self._load_helper_contracts()
        self._capture_release()

    def close(self):
        normal = getattr(self, '_normal_manifest_pin', None)
        if normal is not None:
            os.close(normal[0])
            self._normal_manifest_pin = None
        pin = getattr(self, "_checkpoint_selection_pin", None)
        if pin is not None:
            os.close(pin[0])
            self._checkpoint_selection_pin = None
        self._closed = True
        self._selection = None
        self._release = None

    def _open_read(self, path, limit, *, capture=True):
        if self._closed:
            _fail()
        try:
            value = self.read_protected(path, limit) if capture else self.read_protected(path, limit, capture=False)
        except (OSError, RuntimeError, TypeError, ValueError):
            _fail()
        if not isinstance(value, tuple) or len(value) != 2:
            _fail()
        raw, identity = value
        if not capture:
            if raw is not None or not isinstance(identity, tuple):
                _fail()
            return None, identity
        if not isinstance(raw, (bytes, bytearray)) or not isinstance(identity, tuple):
            _fail()
        return bytes(raw), identity

    def _load_helper_contracts(self):
        role_policy = self.manifest.get("rolePolicy")
        if not isinstance(role_policy, dict) or set(role_policy) != {"path", "sha256"}:
            _fail()
        policy_path = role_policy["path"]
        _digest(role_policy["sha256"])
        raw = self.captured.get(policy_path)
        if not isinstance(raw, (bytes, bytearray)):
            _fail()
        raw = bytes(raw)
        if hashlib.sha256(raw).hexdigest() != role_policy["sha256"]:
            _fail()
        policy = _parse_json(raw)
        helpers = policy.get("helpers") if isinstance(policy, dict) else None
        if not isinstance(helpers, dict) or set(helpers) != {"authority", "witness"}:
            _fail()
        checked = {}
        for kind, value in helpers.items():
            if not isinstance(value, dict) or set(value) != {
                    "parentUnit", "uid", "gid", "argv", "fdSet", "sourceFd", "source", "sha256"}:
                _fail()
            if (value["parentUnit"] != "posta-intake-coordinator.service"
                    or type(value["uid"]) is not int or value["uid"] <= 0
                    or type(value["gid"]) is not int or value["gid"] <= 0):
                _fail()
            argv = value["argv"]
            fd_set = value["fdSet"]
            if (not isinstance(argv, list) or not argv or
                    not all(isinstance(item, str) and item for item in argv)
                    or not isinstance(fd_set, list) or fd_set != sorted(set(fd_set))
                    or not all(type(item) is int and item >= 0 for item in fd_set)
                    or type(value["sourceFd"]) is not int
                    or value["sourceFd"] not in fd_set):
                _fail()
            source = value["source"]
            if (not isinstance(source, str) or not source.startswith("/opt/")
                    or not isinstance(value["sha256"], str)
                    or _HASH.fullmatch(value["sha256"]) is None):
                _fail()
            source_raw = self.captured.get(source)
            if (not isinstance(source_raw, (bytes, bytearray))
                    or hashlib.sha256(bytes(source_raw)).hexdigest() != value["sha256"]):
                _fail()
            checked[kind] = {
                "uid": value["uid"], "gid": value["gid"],
                "argv": tuple(argv), "fdSet": tuple(fd_set),
                "sourceFd": value["sourceFd"], "source": source,
                "sha256": value["sha256"],
            }
        return checked

    def _validate_captured_launcher(self):
        path = getattr(self.launcher, "__file__", None)
        sources = self.manifest.get("sources")
        raw = self.captured.get(path) if isinstance(path, str) else None
        if (not isinstance(sources, dict) or not isinstance(path, str)
                or not isinstance(raw, (bytes, bytearray))
                or sources.get(path) != hashlib.sha256(bytes(raw)).hexdigest()):
            _fail()

    def _capture_release(self):
        launcher = self.launcher
        try:
            # The supervisor is root and deliberately reads the persistent
            # root-owned selection, not the service's private credentials
            # projection.  This is the existing selection, not a new alias.
            selection_path = getattr(self, "selection_path", SELECTION_PATH)
            selection_raw, selection_identity = self._open_read(selection_path, 4096)
            selection = launcher._strict_selection(selection_raw, launcher.RELEASES_ROOT, False)
            release_dir = selection["releaseDir"]
            release_name = release_dir.rsplit("/", 1)[-1]
            if release_name != "sha256-" + selection["manifestSha256"]:
                _fail()

            launcher_raw, launcher_identity = self._open_read(launcher.FIXED_LAUNCHER, 1024 * 1024)
            unit_raw, unit_identity = self._open_read(launcher.FIXED_UNIT, 1024 * 1024)
            if (hashlib.sha256(launcher_raw).hexdigest() != selection["launcherSha256"]
                    or hashlib.sha256(unit_raw).hexdigest() != selection["unitSha256"]
                    or stat.S_IMODE(launcher_identity[4]) != 0o555
                    or stat.S_IMODE(unit_identity[4]) != 0o644):
                _fail()

            manifest_path = release_dir + "/release-manifest.json"
            manifest_raw, manifest_identity = self._open_read(manifest_path, 65536)
            release_manifest = launcher._strict_manifest(
                manifest_raw, launcher.sys.platform, launcher.platform.machine(), False)
            if hashlib.sha256(manifest_raw).hexdigest() != selection["manifestSha256"]:
                _fail()

            artifacts = {}
            for relative, descriptor in release_manifest["artifacts"].items():
                path = release_dir + "/" + relative
                raw, identity = self._open_read(path, descriptor["size"])
                if (len(raw) != descriptor["size"]
                        or hashlib.sha256(raw).hexdigest() != descriptor["sha256"]
                        or stat.S_IMODE(identity[4]) != int(descriptor["mode"], 8)):
                    _fail()
                artifacts[relative] = {
                    "path": path, "identity": identity,
                    "sha256": descriptor["sha256"], "size": descriptor["size"],
                    "mode": descriptor["mode"],
                }
            self._selection = {
                "path": selection_path, "identity": selection_identity,
                "value": selection, "launcherIdentity": launcher_identity,
                "unitIdentity": unit_identity,
            }
            self._release = {
                "releaseDir": release_dir, "releaseName": release_name,
                "manifestPath": manifest_path, "manifestIdentity": manifest_identity,
                "manifest": release_manifest, "artifacts": artifacts,
            }
            # Close the initial selection/release race before exposing the
            # verifier to the supervisor.  A later call repeats the same
            # identity checks.
            selection_raw, selection_identity = self._open_read(selection_path, 4096)
            if (selection_identity != self._selection["identity"]
                    or launcher._strict_selection(selection_raw, launcher.RELEASES_ROOT, False)
                    != self._selection["value"]):
                _fail()
        except (AttributeError, KeyError, OSError, RuntimeError, TypeError, ValueError):
            _fail()

    def _recheck_checkpoint_selection(self):
        normal = getattr(self, '_normal_manifest_pin', None)
        if normal is not None:
            fd, expected, raw = normal
            current, actual = self.launcher._read_file(fd, (0,), 0o444, 262144)
            if actual != expected or current != raw or _identity(os.lstat(self.launcher.MIGRATION_DIRECTORY + '/normal-supervisor-manifest.json')) != _identity(os.fstat(fd)):
                _fail()
        pin = getattr(self, '_checkpoint_selection_pin', None)
        if pin is not None:
            fd, expected, raw = pin
            current, actual = self.launcher._read_file(fd, (0,), 0o444, 65536)
            if (actual != expected or current != raw or _identity(os.lstat(self.launcher.MIGRATION_DIRECTORY + '/selection.json')) != _identity(os.fstat(fd))):
                _fail()

    def _refresh_release(self):
        self._recheck_checkpoint_selection()
        """Revalidate selection/release identities; never trust a path cache."""
        if self._closed or self._selection is None or self._release is None:
            _fail()
        selection_raw, selection_identity = self._open_read(self._selection["path"], 4096)
        selection = self.launcher._strict_selection(selection_raw, self.launcher.RELEASES_ROOT, False)
        if selection != self._selection["value"] or selection_identity != self._selection["identity"]:
            _fail()
        release = self._release
        manifest_raw, manifest_identity = self._open_read(release["manifestPath"], 65536)
        if (manifest_identity != release["manifestIdentity"]
                or hashlib.sha256(manifest_raw).hexdigest() != selection["manifestSha256"]):
            _fail()
        for relative, expected in release["artifacts"].items():
            _raw, identity = self._open_read(expected["path"], expected["size"], capture=False)
            if identity != expected["identity"]:
                _fail()
        launcher_raw, launcher_identity = self._open_read(self.launcher.FIXED_LAUNCHER, 1024 * 1024)
        unit_raw, unit_identity = self._open_read(self.launcher.FIXED_UNIT, 1024 * 1024)
        if (launcher_identity != self._selection["launcherIdentity"]
                or unit_identity != self._selection["unitIdentity"]
                or hashlib.sha256(launcher_raw).hexdigest() != selection["launcherSha256"]
                or hashlib.sha256(unit_raw).hexdigest() != selection["unitSha256"]
                or stat.S_IMODE(launcher_identity[4]) != 0o555
                or stat.S_IMODE(unit_identity[4]) != 0o644):
            _fail()

    @staticmethod
    def _proc_path(pid, name):
        return f"/proc/{_pid(pid)}/{name}"

    def _proc_bytes(self, pid, name, limit):
        try:
            raw = Path(self._proc_path(pid, name)).read_bytes()
        except (OSError, ValueError):
            _fail()
        if not raw or len(raw) > limit:
            _fail()
        return raw

    def _proc_cmdline(self, pid):
        raw = self._proc_bytes(pid, "cmdline", 65536)
        if not raw.endswith(b"\0"):
            _fail()
        values = raw[:-1].split(b"\0")
        if not values or any(not value for value in values):
            _fail()
        try:
            return [value.decode("utf-8") for value in values]
        except UnicodeDecodeError:
            _fail()

    def _proc_stat(self, pid):
        raw = self._proc_bytes(pid, "stat", 8192).decode("ascii")
        close = raw.rfind(")")
        if close < 0:
            _fail()
        fields = raw[close + 2:].split()
        if len(fields) < 20 or fields[0] not in ("R", "S", "D", "T", "t", "I", "W"):
            _fail()
        try:
            return int(fields[1]), int(fields[19])
        except ValueError:
            _fail()

    def _proc_status_ids(self, pid):
        lines = self._proc_bytes(pid, "status", 65536).decode("ascii").splitlines()
        values = {}
        for line in lines:
            key, sep, value = line.partition(":")
            if sep and key in ("Uid", "Gid"):
                parts = value.split()
                if len(parts) != 4 or any(not item.isdigit() for item in parts):
                    _fail()
                values[key] = tuple(int(item) for item in parts)
        if ("Uid" not in values or "Gid" not in values
                or len(set(values["Uid"])) != 1 or len(set(values["Gid"])) != 1):
            _fail()
        return values["Uid"][0], values["Gid"][0]

    def _open_proc_fd(self, pid, fd):
        fd = _fd(fd)
        try:
            return os.open(self._proc_path(pid, f"fd/{fd}"), os.O_RDONLY | os.O_CLOEXEC | os.O_NONBLOCK)
        except OSError:
            _fail()

    def _open_proc_exe(self, pid):
        try:
            return os.open(self._proc_path(pid, "exe"), os.O_RDONLY | os.O_CLOEXEC)
        except OSError:
            _fail()

    @staticmethod
    def _read_fd(fd, limit, *, hasher=None):
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_size <= 0 or before.st_size > limit:
            _fail()
        chunks, offset = [], 0
        while offset < before.st_size:
            # Hash the complete executable while reducing syscall and lock
            # traffic among the independent verifier threads.
            block = 1024 * 1024 if hasher is not None else 65536
            chunk = os.pread(fd, min(block, before.st_size - offset), offset)
            if not chunk:
                _fail()
            if hasher is None:
                chunks.append(chunk)
            else:
                hasher.update(chunk)
            offset += len(chunk)
        if _identity(os.fstat(fd)) != _identity(before):
            _fail()
        return (b"".join(chunks) if hasher is None else None), _identity(before)

    def _hashed_fd(self, pid, fd, expected_hash, limit, mode=None, *, capture=True):
        hasher = None if capture else hashlib.sha256()
        descriptor = self._open_proc_fd(pid, fd)
        try:
            raw, identity = self._read_fd(descriptor, limit, hasher=hasher)
        finally:
            os.close(descriptor)
        digest = (hashlib.sha256(raw) if capture else hasher).hexdigest()
        if digest != expected_hash:
            _fail()
        if (identity[2] != 0 or identity[3] != 0 or identity[5] != 1
                or (mode is not None and stat.S_IMODE(identity[4]) != mode)):
            _fail()
        return identity, raw

    def _regular_fd(self, pid, fd, expected_identity=None, mode=None):
        descriptor = self._open_proc_fd(pid, fd)
        try:
            info = os.fstat(descriptor)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_gid != 0
                    or info.st_nlink != 1 or (mode is not None and stat.S_IMODE(info.st_mode) != mode)):
                _fail()
            identity = _identity(info)
        finally:
            os.close(descriptor)
        if expected_identity is not None and identity != expected_identity:
            _fail()
        return identity

    def _socket_fd(self, pid, fd):
        try:
            info = os.stat(self._proc_path(pid, f"fd/{_fd(fd)}"), follow_symlinks=True)
            if not stat.S_ISSOCK(info.st_mode):
                _fail()
        except OSError:
            _fail()

    def _verify_python_executable(self, pid):
        selection = self._selection["value"]
        descriptor = self._open_proc_exe(pid)
        try:
            raw, identity = self._read_fd(descriptor, _MAX_PROCESS_BYTES)
        finally:
            os.close(descriptor)
        if hashlib.sha256(raw).hexdigest() != selection["pythonSha256"]:
            _fail()
        if identity[2] != 0 or stat.S_IMODE(identity[4]) not in (0o555, 0o755) or identity[5] != 1:
            _fail()
        return identity

    def _verify_python_process(self, pid):
        identity = self._verify_python_executable(pid)
        if self._proc_cmdline(pid) != ["/usr/bin/python3", "-I", "-B", self.launcher.FIXED_LAUNCHER]:
            _fail()
        return identity

    @staticmethod
    def _check_peer_socket(kind, pid, info):
        # Inspect a duplicate of this exact open file description. A pathname
        # or /proc/.../fd symlink alone cannot identify the connected service.
        pidfd = os.pidfd_open(pid)
        try:
            duplicate = _duplicate_helper_socket(pidfd)
        finally:
            os.close(pidfd)
        if duplicate < 0:
            _fail()
        try:
            if not os.path.samestat(info, os.fstat(duplicate)):
                _fail()
            peer = socket.socket(fileno=duplicate)
            duplicate = -1  # peer owns the duplicate, never the helper's fd
            with peer:
                if (peer.family != socket.AF_UNIX
                        or peer.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_STREAM
                        or peer.getsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED) != 1
                        or peer.getpeername() != _HELPER_PEERS[kind]):
                    _fail()
        finally:
            if duplicate >= 0:
                os.close(duplicate)

    def helper_fd_set(self, kind, pid, *, starting=False, deadline=None):
        # Per ADR-018, each peer opens a short-lived Unix connection for
        # one request. FD 3 is the first unused descriptor. A scan can only
        # finish after that socket closes and the exact inherited set is
        # restored. No grant, watchdog ping or retry of an identity failure.
        expected = self._helpers[kind]["fdSet"]
        directory = self._proc_path(pid, "fd")
        started = time.monotonic()
        deadline = started + 1 if deadline is None else min(deadline, started + 1)
        pinned = None
        connections = 0
        try:
            while True:
                current = tuple(sorted(int(name) for name in os.listdir(directory)))
                if time.monotonic() >= deadline:
                    _fail()
                if current == expected:
                    if pinned is not None:
                        elapsed = int((time.monotonic() - started) * 1000)
                        print(f"helper idle role={kind} connections={connections} elapsedMs={elapsed}",
                              file=sys.stderr, flush=True)
                    return set(current)
                if starting or current != tuple(sorted((*expected, 3))):
                    _fail()
                info = os.stat(directory + "/3")
                if not stat.S_ISSOCK(info.st_mode):
                    _fail()
                # Each authority request has a separate connection. Authenticate
                # every new inode independently without extending the deadline.
                if pinned is None or not os.path.samestat(pinned, info):
                    self._check_peer_socket(kind, pid, info)
                    pinned = info
                    connections += 1
                time.sleep(.002)
        except (OSError, ValueError, AttributeError):
            _fail()

    def _verify_helper(self, kind, pid, source_fd=None, parent_pid=None, deadline=None):
        spec = self._helpers.get(kind)
        if spec is None:
            _fail()
        if source_fd is not None and source_fd != spec["sourceFd"]:
            _fail()
        if parent_pid is not None and self._proc_stat(pid)[0] != parent_pid:
            _fail()
        uid, gid = self._proc_status_ids(pid)
        if (uid, gid) != (spec["uid"], spec["gid"]):
            _fail()
        if self._proc_cmdline(pid) != list(spec["argv"]):
            _fail()
        executable_identity = self._verify_python_executable(pid)
        if self.helper_fd_set(kind, pid, starting=parent_pid is not None, deadline=deadline) != set(spec["fdSet"]):
            _fail()
        argv_python_fd = spec["argv"][0]
        if not argv_python_fd.startswith("/proc/self/fd/"):
            _fail()
        try:
            python_fd = int(argv_python_fd.rsplit("/", 1)[1], 10)
        except ValueError:
            _fail()
        python_identity, _raw = self._hashed_fd(
            pid, python_fd, self._selection["value"]["pythonSha256"], _MAX_PROCESS_BYTES)
        if python_identity != executable_identity:
            _fail()
        self._hashed_fd(pid, spec["sourceFd"], spec["sha256"], 1024 * 1024, mode=0o444)

    def verify_starting_process(self, pid, *, processes):
        """Validate the Python launcher phase and any already-started helpers."""
        self._refresh_release()
        pid = _pid(pid)
        if (not isinstance(processes, tuple) or not processes
                or tuple(sorted(set(processes))) != processes or pid not in processes
                or len(processes) > 3):
            _fail()
        starttimes = {item: self._proc_stat(item)[1] for item in processes}
        self._verify_python_process(pid)
        helper_pids = set(processes) - {pid}
        matched = set()
        for helper_pid in helper_pids:
            found = []
            for kind in self._helpers:
                try:
                    self._verify_helper(kind, helper_pid, parent_pid=pid)
                    found.append(kind)
                except RuntimeError:
                    continue
            if len(found) != 1 or found[0] in matched:
                _fail()
            matched.add(found[0])
        if any(self._proc_stat(item)[1] != start for item, start in starttimes.items()):
            _fail()
        self._refresh_release()
        return True

    def verify_helper_process(self, kind, pid, *, source_fd, deadline=None):
        self._refresh_release()
        pid = _pid(pid)
        start = self._proc_stat(pid)[1]
        self._verify_helper(kind, pid, source_fd=source_fd, deadline=deadline)
        if self._proc_stat(pid)[1] != start:
            _fail()
        self._refresh_release()
        return True

    def verify_main_process(self, pid, *, required_fds=(19, 20, 21, 22, 25)):
        self._refresh_release()
        pid = _pid(pid)
        if tuple(required_fds) != (19, 20, 21, 22, 25):
            _fail()
        start = self._proc_stat(pid)[1]
        try:
            expected_uid = pwd.getpwnam("posta-intake-coordinator").pw_uid
            expected_gid = grp.getgrnam("posta-intake-coordinator").gr_gid
        except KeyError:
            _fail()
        if self._proc_status_ids(pid) != (expected_uid, expected_gid):
            _fail()
        release = self._release
        artifacts = release["artifacts"]
        expected = {
            19: artifacts["bin/node"],
            20: artifacts["app/intake-coordinator-context.mjs"],
            21: artifacts["app/intake-loader.mjs"],
            22: artifacts["app/intake-bootstrap.mjs"],
        }
        for fd, artifact in expected.items():
            self._regular_fd(pid, fd, expected_identity=artifact["identity"])
            actual_identity, _raw = self._hashed_fd(pid, fd, artifact["sha256"], artifact["size"], capture=False)
            if actual_identity != artifact["identity"]:
                _fail()
        exe_descriptor = self._open_proc_exe(pid)
        try:
            exe_identity = _identity(os.fstat(exe_descriptor))
        finally:
            os.close(exe_descriptor)
        if exe_identity != expected[19]["identity"]:
            _fail()
        self._hashed_fd(pid, 19, expected[19]["sha256"], expected[19]["size"], capture=False)
        anchor_path = self.launcher.FIXED_AUTHORITY_V2_ANCHOR_PIN
        anchor_raw, anchor_identity = self._open_read(anchor_path, 65)
        if _ANCHOR.fullmatch(anchor_raw) is None:
            _fail()
        self._regular_fd(pid, 25, expected_identity=anchor_identity, mode=0o444)
        self._socket_fd(pid, 23)
        self._socket_fd(pid, 24)
        self.operation_scope_material(pid)
        _loader_identity, loader_raw = self._hashed_fd(pid, 21, artifacts["app/intake-loader.mjs"]["sha256"], artifacts["app/intake-loader.mjs"]["size"])
        expected_cmdline = [
            "/proc/self/fd/19", "--no-addons", "--permission", "--allow-worker",
            "--allow-fs-read=/proc/self/fd/3",
            "--allow-fs-read=/proc/self/fd/4",
            "--allow-fs-read=/proc/self/fd/5",
            "--allow-fs-read=/proc/self/fdinfo/6",
            *(("--allow-fs-read=/proc/self/fdinfo/7",) if getattr(self, 'domain_enabled', False) and not getattr(self, 'recovery_only', False) else ()),
            *(("--allow-fs-read=/proc/self/fdinfo/8",) if getattr(self, 'diagnostics_enabled', False) and not getattr(self, 'recovery_only', False) else ()),
            *(("--allow-fs-read=/proc/self/fdinfo/33",) if getattr(self, 'certificate_enabled', False) and not getattr(self, 'recovery_only', False) else ()),
            *(("--allow-fs-read=/proc/self/fd/9", "--allow-fs-read=/var/lib/posta-main-checkpoint-migration") if getattr(self, "main_checkpoint_v2", False) else ()),
            "--allow-fs-read=/etc/posta/intake/posta-intake-main-anchor.sha256",
            "--allow-fs-read=/proc/sys/kernel/random/boot_id",
            "--allow-fs-read=/var/lib/posta-intake-coordinator",
            "--allow-fs-read=/run/credentials/posta-intake-coordinator.service",
            "--allow-fs-read=/proc/self/fdinfo/23",
            "--allow-fs-read=/proc/self/fdinfo/24",
            "--allow-fs-read=/proc/self/fd/25",
            "--allow-fs-read=/proc/self/fd/20",
            "--allow-fs-read=/proc/self/fd/21",
            "--allow-fs-read=/proc/self/fd/22",
            "--allow-fs-write=/proc/self/fd/3",
            "--allow-fs-write=/proc/self/fd/4",
            "--allow-fs-write=/var/lib/posta-intake-coordinator/main.sqlite-wal",
            "--allow-fs-write=/var/lib/posta-intake-coordinator/main.sqlite-shm",
            "--allow-fs-write=/var/lib/posta-intake-coordinator/spool.sqlite-wal",
            "--allow-fs-write=/var/lib/posta-intake-coordinator/spool.sqlite-shm",
            "--experimental-loader=data:text/javascript;base64," + base64.b64encode(loader_raw).decode("ascii"),
            "--import=posta:intake-bootstrap", "--input-type=module",
            "--eval=import 'posta:intake-entry';",
        ]
        if self._proc_cmdline(pid) != expected_cmdline:
            _fail()
        if (self._proc_stat(pid)[1] != start
                or self._proc_status_ids(pid) != (expected_uid, expected_gid)):
            _fail()
        self._refresh_release()
        return True

    def _verify_migration_source(self, pid, anchor, gid, anchor_sha256):
        launcher = self.launcher
        path = launcher.MIGRATION_DIRECTORY
        directory = launcher._open_absolute_directory(path, (0,), (0o550,))
        try:
            before = _identity(os.fstat(directory))
            if os.fstat(directory).st_gid != gid:
                _fail()
            material = {}
            for name in ('source-manifest.json', 'link.json', 'seal.json', 'rebuild-evidence.json', 'finalization-evidence.json', 'anchor.json', 'prepared-selection.json', 'selection.json'):
                fd = launcher._open_at(directory, name, launcher.FILE_FLAGS)
                try:
                    raw, identity = launcher._read_file(fd, (0,), 0o444, 65536)
                    if identity[3] != gid:
                        _fail()
                    material[name] = raw
                finally:
                    os.close(fd)
            selected = launcher._checkpoint_selection_value(material['selection.json'], anchor, material, anchor_sha256)
            recovery_v3 = self.manifest.get('protocol') == 'POSTA_SUPERVISOR_V3_RECOVERY_V1'
            if recovery_v3:
                normal_path = path + '/normal-supervisor-manifest.json'
                fd = launcher._open_at(directory, 'normal-supervisor-manifest.json', launcher.FILE_FLAGS)
                try:
                    normal_raw, normal_identity = launcher._read_file(fd, (0,), 0o444, 262144)
                    normal = _parse_json(normal_raw)
                    expected = {**normal, 'protocol': 'POSTA_SUPERVISOR_V3_RECOVERY_V1',
                                **{key: self.manifest[key] for key in ('normalManifestSha256', 'selectionSha256', 'recoveryRequestSha256')}}
                    if (normal_identity[3] != gid or normal.get('protocol') != 'POSTA_SUPERVISOR_V3_SUCCESSION_V1'
                            or self.manifest != expected or self.captured.get(normal_path) != normal_raw
                            or hashlib.sha256(normal_raw).hexdigest() != self.manifest['normalManifestSha256']
                            or selected['supervisorManifestSha256'] != self.manifest['normalManifestSha256']
                            or hashlib.sha256(material['selection.json']).hexdigest() != self.manifest['selectionSha256']):
                        _fail()
                    if getattr(self, '_normal_manifest_pin', None) is None:
                        self._normal_manifest_pin = (fd, normal_identity, normal_raw)
                        fd = None
                finally:
                    if fd is not None:
                        os.close(fd)
            for field, fixed in (
                ('releaseSelectionSha256', SELECTION_PATH),
                ('supervisorManifestSha256', '/opt/posta-supervisor/lib/posta-supervisor-v2-integrity.json'),
                ('coordinatorUnitSha256', '/etc/systemd/system/posta-intake-coordinator.service'),
                ('rolePolicySha256', '/opt/posta-supervisor/lib/posta-role-policy-v2.json')):
                if field == 'supervisorManifestSha256' and recovery_v3:
                    continue
                raw, _ = self._open_read(fixed, 1048576)
                if hashlib.sha256(raw).hexdigest() != selected[field]:
                    _fail()
            self._recheck_checkpoint_selection()
            if getattr(self, '_checkpoint_selection_pin', None) is None:
                fd = launcher._open_at(directory, 'selection.json', launcher.FILE_FLAGS)
                try:
                    raw, selected_identity = launcher._read_file(fd, (0,), 0o444, 65536)
                    if raw != material['selection.json']:
                        _fail()
                    self._checkpoint_selection_pin = (fd, selected_identity, raw)
                    fd = None
                finally:
                    if fd is not None:
                        os.close(fd)
            cp = anchor.get('checkpoint', {})
            if (set(cp) != {'protocol', 'genesisRoot', 'schemaHash', 'indexCatalogHash', 'migrationSealSha256', 'migrationLinkSha256'}
                    or cp.get('protocol') != 'POSTA_MAIN_MERKLE_V2'
                    or any(not isinstance(cp[key], str) or _HASH.fullmatch(cp[key]) is None for key in set(cp) - {'protocol'})
                    or hashlib.sha256(material['link.json']).hexdigest() != cp['migrationLinkSha256']
                    or hashlib.sha256(material['seal.json']).hexdigest() != cp['migrationSealSha256']):
                _fail()
            manifest = _parse_json(material['source-manifest.json'])
            link = _parse_json(material['link.json'])
            seal = _parse_json(material['seal.json'])
            statement = link.get('statement', {})
            if (manifest.get('protocol') != 'POSTA_MAIN_CHECKPOINT_SOURCE_MANIFEST_V1'
                    or link.get('protocol') != 'POSTA_MAIN_CHECKPOINT_MIGRATION_LINK_V1'
                    or seal.get('protocol') != 'POSTA_MAIN_CHECKPOINT_MIGRATION_SEAL_V1'
                    or statement.get('sourceManifestSha256') != hashlib.sha256(material['source-manifest.json']).hexdigest()
                    or seal.get('rebuildEvidenceSha256') != hashlib.sha256(material['rebuild-evidence.json']).hexdigest()
                    or statement.get('authorityFinalizationSha256') != hashlib.sha256(material['finalization-evidence.json']).hexdigest()
                    or seal.get('migrationLinkSha256') != cp['migrationLinkSha256']):
                _fail()
            descriptor = self._open_proc_fd(pid, 9)
            try:
                info = os.fstat(descriptor)
                edge = os.stat('source.sqlite', dir_fd=directory, follow_symlinks=False)
                if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_gid != gid
                        or stat.S_IMODE(info.st_mode) != 0o444 or info.st_nlink != 1
                        or _identity(info) != _identity(edge)
                        or str(info.st_dev) != manifest.get('sourceArtifactDev')
                        or str(info.st_ino) != manifest.get('sourceArtifactIno')
                        or str(info.st_size) != manifest.get('sourceArtifactSize')
                        or statement.get('sourceArtifactSha256') != manifest.get('sourceArtifactSha256')):
                    _fail()
                flags = [line.split(':', 1)[1].strip() for line in Path(self._proc_path(pid, 'fdinfo/9')).read_text(encoding='ascii').splitlines() if line.startswith('flags:')]
                if len(flags) != 1 or int(flags[0], 8) & os.O_ACCMODE != os.O_RDONLY:
                    _fail()
            finally:
                os.close(descriptor)
            for suffix in ('-wal', '-shm', '-journal'):
                try:
                    os.stat('source.sqlite' + suffix, dir_fd=directory, follow_symlinks=False)
                except FileNotFoundError:
                    pass
                else:
                    _fail()
            if _identity(os.fstat(directory)) != before or _identity(os.stat(path, follow_symlinks=False)) != before:
                _fail()
        finally:
            os.close(directory)

    def requires_checkpoint_succession(self):
        raw, _ = self._open_read('/etc/posta/intake/posta-intake-main-anchor.json', 65536)
        anchor = _parse_json(raw)
        if anchor.get('protocol') not in ('POSTA_INTAKE_MAIN_ANCHOR_V1', 'POSTA_INTAKE_MAIN_ANCHOR_V2', 'POSTA_INTAKE_MAIN_ANCHOR_V3', 'POSTA_INTAKE_MAIN_ANCHOR_V4'):
            _fail()
        return anchor['protocol'] in ('POSTA_INTAKE_MAIN_ANCHOR_V3', 'POSTA_INTAKE_MAIN_ANCHOR_V4')

    def _verify_auth_key(self, anchor):
        if anchor.get('protocol') != 'POSTA_INTAKE_MAIN_ANCHOR_V4':
            if any(name in anchor for name in ('authFingerprintKeyId', 'authFingerprintKeySha256')):
                _fail()
            return
        binding = self.launcher._auth_fingerprint_binding(anchor)
        if binding is None:
            return
        raw, identity = self._open_read('/etc/posta/intake/posta-intake-auth-key', 32)
        if (len(raw) != 32 or identity[2:4] != (0, 0) or stat.S_IMODE(identity[4]) != 0o400
                or identity[5] != 1 or hashlib.sha256(raw).hexdigest() != binding[1]):
            _fail()
        pin = (binding, identity)
        if getattr(self, '_auth_key_pin', pin) != pin:
            _fail()
        self._auth_key_pin = pin

    def operation_scope_material(self, pid):
        """Read root-authenticated identity and match the live writable FDs.

        Database size/timestamps can change during a valid operation; device,
        inode, ownership, mode, link count and access flags cannot.
        """
        self._refresh_release()
        pid = _pid(pid)
        uid = pwd.getpwnam('posta-intake-coordinator').pw_uid
        gid = grp.getgrnam('posta-intake-coordinator').gr_gid
        pin_path = '/etc/posta/intake/posta-intake-main-anchor.sha256'
        anchor_path = '/etc/posta/intake/posta-intake-main-anchor.json'
        pin, pin_identity = self._open_read(pin_path, 65)
        raw, _anchor_identity = self._open_read(anchor_path, 16384)
        if _ANCHOR.fullmatch(pin) is None or hashlib.sha256(raw).hexdigest().encode('ascii') + b'\n' != pin:
            _fail()
        self._regular_fd(pid, 5, expected_identity=pin_identity, mode=0o444)
        anchor = _parse_json(raw)
        names = ('installationId', 'generationId', 'epochId', 'storeId')
        self.main_checkpoint_v2 = isinstance(anchor, dict) and anchor.get('protocol') in ('POSTA_INTAKE_MAIN_ANCHOR_V3', 'POSTA_INTAKE_MAIN_ANCHOR_V4')
        expected_protocol = (anchor['protocol'] if self.main_checkpoint_v2 else 'POSTA_INTAKE_MAIN_ANCHOR_V2') if getattr(self, 'domain_enabled', False) else 'POSTA_INTAKE_MAIN_ANCHOR_V1'
        if (not isinstance(anchor, dict) or anchor.get('protocol') != expected_protocol
                or anchor.get('storeId') != 'main'
                or anchor.get('mainPath') != '/var/lib/posta-intake-coordinator/main.sqlite'
                or any(not isinstance(anchor.get(key), str) or re.fullmatch('[A-Za-z0-9._-]{1,128}', anchor[key]) is None for key in names)):
            _fail()
        self._verify_auth_key(anchor)
        for fd, name in ((3, 'spool'), (4, 'main')):
            descriptor = self._open_proc_fd(pid, fd)
            try:
                info = os.fstat(descriptor)
                path = '/var/lib/posta-intake-coordinator/' + name + '.sqlite'
                edge = os.stat(path, follow_symlinks=False)
                keys = ('st_dev', 'st_ino', 'st_uid', 'st_gid', 'st_mode', 'st_nlink')
                if (not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_gid != gid
                        or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1
                        or any(getattr(info, key) != getattr(edge, key) for key in keys)):
                    _fail()
                flags = [line.split(':', 1)[1].strip() for line in Path(self._proc_path(pid, f'fdinfo/{fd}')).read_text(encoding='ascii').splitlines() if line.startswith('flags:')]
                if len(flags) != 1 or int(flags[0], 8) & os.O_ACCMODE != os.O_RDWR:
                    _fail()
                if name == 'main' and (str(info.st_dev) != anchor.get('mainDev') or str(info.st_ino) != anchor.get('mainIno')):
                    _fail()
            finally:
                os.close(descriptor)
        if self.main_checkpoint_v2:
            self._verify_migration_source(pid, anchor, gid, hashlib.sha256(raw).hexdigest())
        self._socket_fd(pid, 6)
        if getattr(self, 'domain_enabled', False) and not getattr(self, 'recovery_only', False):
            self._socket_fd(pid, 7)
        if getattr(self, 'diagnostics_enabled', False) and not getattr(self, 'recovery_only', False):
            self._socket_fd(pid, 8)
        if getattr(self, 'ingress_enabled', False) and not getattr(self, 'recovery_only', False):
            self._socket_fd(pid, 32)
        if getattr(self, 'certificate_enabled', False) and not getattr(self, 'recovery_only', False):
            self._socket_fd(pid, 33)
        return dict({key: anchor[key] for key in names}, mainDev=anchor['mainDev'], mainIno=anchor['mainIno'],
                    releaseSha256=self._selection['value']['manifestSha256'])



class ApplicationReleaseVerifier(ReleaseVerifier):
    """Pin the separately selected app and verify its single launcher/Node PID."""

    role_name = 'posta-application'
    launcher_name = 'posta-operational-application-openat.py'
    releases_name = 'operational-application'
    protocol_prefix = 'POSTA_APPLICATION'
    channel_fd = 7
    credentials_read = False
    channel_read_flags = ()

    def __init__(self, *, read_protected, manifest, captured):
        base_path = '/opt/posta/libexec/posta-intake-coordinator-openat.py'
        app_path = '/opt/posta/libexec/' + self.launcher_name
        base_raw = captured.get(base_path)
        if (not isinstance(base_raw, bytes)
                or manifest.get('sources', {}).get(base_path) != hashlib.sha256(base_raw).hexdigest()):
            _fail()
        launcher = types.ModuleType('posta_application_release_primitives')
        launcher.__file__ = base_path
        exec(compile(base_raw, base_path, 'exec'), launcher.__dict__)
        launcher.__file__ = app_path
        launcher.RELEASES_ROOT = '/opt/posta/releases/' + self.releases_name
        launcher.FIXED_LAUNCHER = app_path
        launcher.FIXED_UNIT = '/etc/systemd/system/' + self.role_name + '.service'
        launcher.RELEASE_PROTOCOL = self.protocol_prefix + '_RELEASE_V1'
        launcher.SELECTION_PROTOCOL = self.protocol_prefix + '_RELEASE_SELECTION_V1'
        self.selection_path = '/etc/posta/intake/' + self.role_name + '-release-selection.json'
        super().__init__(launcher=launcher, read_protected=read_protected,
                         manifest=manifest, captured=captured)

    def _load_helper_contracts(self):
        return {}

    def verify_application_process(self, pid, *, starting=False):
        self._refresh_release()
        pid = _pid(pid)
        start = self._proc_stat(pid)[1]
        try:
            expected_ids = (pwd.getpwnam(self.role_name).pw_uid,
                            grp.getgrnam(self.role_name).gr_gid)
        except KeyError:
            _fail()
        if self._proc_status_ids(pid) != expected_ids:
            _fail()
        if starting:
            self._verify_python_process(pid)
        else:
            artifacts = self._release['artifacts']
            for fd, name in ((19, 'bin/node'), (20, 'app/intake-coordinator-context.mjs'),
                             (21, 'app/intake-loader.mjs'), (22, 'app/intake-bootstrap.mjs')):
                artifact = artifacts[name]
                actual, _ = self._hashed_fd(pid, fd, artifact['sha256'], artifact['size'], capture=False)
                if actual != artifact['identity']:
                    _fail()
            descriptor = self._open_proc_exe(pid)
            try:
                if _identity(os.fstat(descriptor)) != artifacts['bin/node']['identity']:
                    _fail()
            finally:
                os.close(descriptor)
            self._socket_fd(pid, self.channel_fd)
            loader = artifacts['app/intake-loader.mjs']
            _, raw = self._hashed_fd(pid, 21, loader['sha256'], loader['size'])
            expected = ['/proc/self/fd/19', '--no-addons', '--permission', '--allow-worker',
                        '--allow-fs-read=/proc/self/fd/20', '--allow-fs-read=/proc/self/fd/22',
                        *self.channel_read_flags,
                        *(('--allow-fs-read=/run/credentials/' + self.role_name + '.service',) if self.credentials_read else ()),
                        '--experimental-loader=data:text/javascript;base64,' + base64.b64encode(raw).decode('ascii'),
                        '--import=posta:intake-bootstrap', '--input-type=module',
                        "--eval=import 'posta:intake-entry';"]
            if self._proc_cmdline(pid) != expected:
                _fail()
        if self._proc_stat(pid)[1] != start:
            _fail()
        self._refresh_release()
        return True


class ProviderDiagnosticsReleaseVerifier(ApplicationReleaseVerifier):
    role_name = 'posta-provider-diagnostics'
    launcher_name = 'posta-provider-diagnostics-openat.py'
    releases_name = 'operational-provider-diagnostics'
    protocol_prefix = 'POSTA_PROVIDER_DIAGNOSTICS'
    channel_fd = 8
    credentials_read = True

    def verify_diagnostics_process(self, pid, *, starting=False):
        return self.verify_application_process(pid, starting=starting)


class OwnerSesReleaseVerifier(ApplicationReleaseVerifier):
    """Check a selected sender process. This peer-to-peer form is selected by no
    role profile; policy 11 (E1) selects SupervisedOwnerSesReleaseVerifier."""

    role_name = 'posta-owner-ses'
    launcher_name = 'posta-owner-ses-openat.py'
    releases_name = 'operational-owner-ses'
    protocol_prefix = 'POSTA_OWNER_SES'
    channel_fd = 34
    credentials_read = True
    channel_read_flags = ('--allow-fs-read=/proc/self/fdinfo/34',)

    def _load_helper_contracts(self):
        pins = {}
        for name in ('posta-intake-coordinator-openat.py', self.launcher_name,
                     'posta-intake-peer.py', 'posta_owner_ses_peer.py'):
            path = '/opt/posta/libexec/' + name
            raw, identity = self._open_read(path, 1024 * 1024)
            if (self.captured.get(path) != raw
                    or self.manifest['sources'].get(path) != hashlib.sha256(raw).hexdigest()
                    or stat.S_IMODE(identity[4]) != (0o555 if name.endswith('-openat.py') else 0o444)):
                _fail()
            pins[path] = identity
        return pins

    def _refresh_release(self):
        super()._refresh_release()
        if self._load_helper_contracts() != self._helpers:
            _fail()

    def _sender_socket(self, pid):
        try:
            info = os.stat(self._proc_path(pid, 'fd/34'))
            raw = self._proc_bytes(pid, 'fdinfo/34', 4096)
        except OSError:
            _fail()
        flags = re.findall(rb'^flags:\s+([0-7]+)$', raw, re.MULTILINE)
        inodes = re.findall(rb'^ino:\s+([0-9]+)$', raw, re.MULTILINE)
        if (not stat.S_ISSOCK(info.st_mode) or len(flags) != 1 or not int(flags[0], 8) & os.O_NONBLOCK
                or inodes != [str(info.st_ino).encode('ascii')]):
            _fail()
        return info.st_dev, info.st_ino

    def verify_sender_process(self, pid, *, starting=False):
        pid = _pid(pid)
        if type(starting) is not bool:
            _fail()
        if starting:
            if hasattr(self, '_sender_pin'):
                _fail()
            return self.verify_application_process(pid, starting=True)
        start = self._proc_stat(pid)[1]
        channel = self._sender_socket(pid)
        self.verify_application_process(pid)
        if self._sender_socket(pid) != channel or self._proc_stat(pid)[1] != start:
            _fail()
        current = (pid, start, channel)
        if getattr(self, '_sender_pin', current) != current:
            _fail()
        self._sender_pin = current
        return True

    @staticmethod
    def _inspect_channel(pid, expected, remote):
        # Never read, write or change the open file description. Unlike the
        # transient helper probe, this channel is fixed to the owner's FD34.
        handle = os.pidfd_open(pid)
        try:
            libc = ctypes.CDLL(None, use_errno=True)
            wrapper = getattr(libc, 'pidfd_getfd', None)
            if wrapper is not None:
                duplicate = wrapper(handle, 34, 0)
            elif (sys.platform == 'linux' and platform.machine() in ('x86_64', 'aarch64')
                  and ctypes.sizeof(ctypes.c_long) == ctypes.sizeof(ctypes.c_void_p) == 8):
                duplicate = libc.syscall(ctypes.c_long(438), ctypes.c_int(handle),
                                         ctypes.c_int(34), ctypes.c_uint(0))
            else:
                _fail()
            if duplicate < 0:
                _fail()
            try:
                info = os.fstat(duplicate)
                if not stat.S_ISSOCK(info.st_mode) or (info.st_dev, info.st_ino) != expected:
                    _fail()
                stream = socket.socket(fileno=duplicate)
                duplicate = -1
                with stream:
                    credentials = struct.Struct('3i')
                    if (stream.family != socket.AF_UNIX
                            or stream.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_STREAM
                            or credentials.unpack(stream.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED,
                                                                    credentials.size)) != remote):
                        _fail()
                    return stream.getsockname(), stream.getpeername()
            finally:
                if duplicate >= 0:
                    os.close(duplicate)
        finally:
            os.close(handle)

    def verify_sender_peer(self, sender_pid, coordinator_pid):
        """Require pinned MainPIDs from the supervisor. Does not select a profile."""
        sender, coordinator = _pid(sender_pid), _pid(coordinator_pid)
        if sender == coordinator:
            _fail()
        name = '/run/posta-owner-ses-peer/owner.sock'
        try:
            account = pwd.getpwnam('posta-intake-coordinator')
            owner = pwd.getpwnam(self.role_name)
            a, b = (owner.pw_uid, owner.pw_gid), (account.pw_uid, account.pw_gid)
            if min(*a, *b) <= 0 or a[0] == b[0] or a[1] == b[1]:
                _fail()
            def snapshot():
                if self._proc_status_ids(sender) != a or self._proc_status_ids(coordinator) != b:
                    _fail()
                return tuple((pid, self._proc_stat(pid)[1], self._sender_socket(pid))
                             for pid in (sender, coordinator))
            before = snapshot()
            if before[0][2] == before[1][2] or before != getattr(self, '_pair_pin', before):
                _fail()
            self.verify_sender_process(sender)
            # SO_PASSCRED before connect gives the Linux client an abstract
            # autobind address. Both views must identify the very same pair.
            local, server = self._inspect_channel(sender, before[0][2], (coordinator, *b))
            peer = self._inspect_channel(coordinator, before[1][2], (sender, *a))
            if (server != name or not isinstance(local, bytes)
                    or re.fullmatch(rb'\x00[0-9a-f]{5}', local) is None
                    or peer != (name, local) or before != snapshot()):
                _fail()
            self._pair_pin = before
            return True
        except (OSError, KeyError, AttributeError, ValueError, struct.error):
            _fail()


class SupervisedOwnerSesReleaseVerifier(OwnerSesReleaseVerifier):
    """Policy 11 (E1): the sender whose FD34 is created only by the supervisor.

    Same release, selection, unit and process checks as the parent. Only the
    launcher differs: it receives FD34 from the supervisor broker instead of
    meeting the coordinator, so the pinned helper set is the base launcher,
    this launcher and the broker peer. There is no coordinator peer in E1 and
    the sender is inert; nothing here selects or enables a transport.
    """

    launcher_name = 'posta-owner-ses-supervised-openat.py'
    helper_names = ('posta-intake-coordinator-openat.py', 'posta-owner-ses-supervised-openat.py',
                    'posta_owner_ses_pair_peer.py')

    def _load_helper_contracts(self):
        pins = {}
        for name in self.helper_names:
            path = '/opt/posta/libexec/' + name
            raw, identity = self._open_read(path, 1024 * 1024)
            if (self.captured.get(path) != raw
                    or self.manifest['sources'].get(path) != hashlib.sha256(raw).hexdigest()
                    or stat.S_IMODE(identity[4]) != (0o555 if name.endswith('-openat.py') else 0o444)):
                _fail()
            pins[path] = identity
        return pins

    def verify_sender_peer(self, sender_pid, coordinator_pid):
        # E1 has no coordinator end on FD34; refuse rather than half-check.
        _fail()


class SupervisedOwnerSesV11ReleaseVerifier(SupervisedOwnerSesReleaseVerifier):
    """Policy 11 lot S4b-3b: the v11 sender (FD34 plus the fd 35 writer handoff).

    Lab only and referenced by no role profile, catalog or manifest yet (S4b-4
    wires it). Compared with the parent it pins, by digest, the v11 sender
    launcher, the handoff-pair client, the writer launcher, the writer and the
    two supervisor modules that custody the writer end (veto owner and handoff
    receiver), and it also measures fd 35 of the live sender. The helper set is
    exact: every path is measured by the manifest, captured, a regular root-owned
    single-link file with exactly the listed mode (a symlink or any other type is
    refused). Nothing here selects a transport or enables the writer.
    """

    launcher_name = 'posta-owner-ses-v11-supervised-openat.py'
    handoff_fd = 35
    channel_read_flags = ('--allow-fs-read=/proc/self/fdinfo/34', '--allow-fs-read=/proc/self/fdinfo/35',
                          '--allow-fs-read=/proc/net/unix', '--allow-fs-read=/proc/self/net',
                          '--allow-fs-read=/sys/class/net')
    # (path, exact mode). The two writer files keep the modes the separate
    # writer process verifier already requires of the same files.
    helper_pins = (
        ('/opt/posta/libexec/posta-intake-coordinator-openat.py', 0o555),
        ('/opt/posta/libexec/posta-owner-ses-v11-supervised-openat.py', 0o555),
        ('/opt/posta/libexec/posta_owner_ses_pair_peer.py', 0o444),
        ('/opt/posta/libexec/posta_owner_ses_handoff_pair.py', 0o444),
        ('/opt/posta/libexec/posta-owner-ses-writer-openat.py', 0o444),
        ('/opt/posta/libexec/posta_owner_ses_tls_writer.py', 0o444),
        ('/opt/posta-supervisor/lib/posta_supervisor_owner_ses_veto.py', 0o444),
        ('/opt/posta-supervisor/lib/posta_supervisor_owner_ses_handoff.py', 0o444),
    )
    helper_names = tuple(path.rsplit('/', 1)[1] for path, _ in helper_pins if path.startswith('/opt/posta/libexec/'))

    def _load_helper_contracts(self):
        sources = self.manifest.get('sources')
        if not isinstance(sources, dict):
            _fail()
        pins = {}
        for path, mode in self.helper_pins:
            raw, identity = self._open_read(path, 1024 * 1024)
            if (path in pins or not isinstance(identity, tuple) or len(identity) < 6
                    or self.captured.get(path) != raw or sources.get(path) != hashlib.sha256(raw).hexdigest()
                    or stat.S_IFMT(identity[4]) != stat.S_IFREG or stat.S_IMODE(identity[4]) != mode
                    or identity[2:4] != (0, 0) or identity[5] != 1):
                _fail()
            pins[path] = identity
        if len(pins) != len(self.helper_pins):
            _fail()
        return pins

    def _handoff_socket(self, pid):
        """fd 35 is one connected nonblocking SEQPACKET of the sender's netns, and the only SEQPACKET the sender holds."""
        number = self.handoff_fd
        try:
            info = os.stat(self._proc_path(pid, f'fd/{number}'))
            raw = self._proc_bytes(pid, f'fdinfo/{number}', 4096)
            listing = self._proc_bytes(pid, 'net/unix', 4 * 1024 * 1024).decode('ascii').split('\n')
            names = os.listdir(self._proc_path(pid, 'fd'))
            holders = []
            sockets = {}
            for name in names:
                if not name.isdecimal():
                    _fail()
                try:
                    other = os.stat(self._proc_path(pid, 'fd/' + name))
                except FileNotFoundError:
                    continue
                if stat.S_ISSOCK(other.st_mode):
                    sockets[int(name)] = other.st_ino
                    if (other.st_dev, other.st_ino) == (info.st_dev, info.st_ino):
                        holders.append(int(name))
        except (OSError, UnicodeError):
            _fail()
        flags = re.findall(rb'^flags:\s+([0-7]+)$', raw, re.MULTILINE)
        inodes = re.findall(rb'^ino:\s+([0-9]+)$', raw, re.MULTILINE)
        listed = set()
        if not listing or not listing[0].startswith('Num '):
            _fail()
        for line in listing[1:]:
            fields = line.split()
            if len(fields) >= 7 and fields[4] == '0005' and fields[5] == '03' and fields[6].isdigit():
                listed.add(int(fields[6]))
        if (not stat.S_ISSOCK(info.st_mode) or len(flags) != 1 or not int(flags[0], 8) & os.O_NONBLOCK
                or inodes != [str(info.st_ino).encode('ascii')] or info.st_ino not in listed
                or holders != [number]
                # Defence in depth: no other fd of the sender may be a listed SEQPACKET (a writer end kept
                # at another fd). The peer itself is not proven here (UNIX_DIAG_PEER stays in S4b-4).
                or [fd for fd, inode in sockets.items() if inode in listed] != [number]):
            _fail()
        return info.st_dev, info.st_ino

    def verify_sender_process(self, pid, *, starting=False):
        pid = _pid(pid)
        if type(starting) is not bool:
            _fail()
        if starting:
            return super().verify_sender_process(pid, starting=True)
        start = self._proc_stat(pid)[1]
        handoff = self._handoff_socket(pid)
        super().verify_sender_process(pid)
        if self._handoff_socket(pid) != handoff or self._proc_stat(pid)[1] != start:
            _fail()
        current = (pid, start, handoff)
        try:
            pinned = self._handoff_pin
        except AttributeError:
            pinned = current
        if pinned != current:
            _fail()
        self._handoff_pin = current
        return True
