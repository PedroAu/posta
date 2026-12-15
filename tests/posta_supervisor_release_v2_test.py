import base64
import hashlib
import importlib.util
import json
import os
import sys
import stat
import tempfile
import unittest
from contextlib import ExitStack, contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import call, patch


ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


RELEASE = load("posta_supervisor_release_v2_tested", ROOT / "scripts/posta_supervisor_release_v2.py")
LAUNCHER = load("posta_selected_launcher_tested", ROOT / "scripts/posta_intake_coordinator_openat.py")


def identity(mode, size, inode):
    return (1, inode, 0, 0, 0o100000 | mode, 1, size, inode, inode)


class ReleaseVerifierTest(unittest.TestCase):
    def test_release_rejects_exited_tasks_before_reusing_their_identity(self):
        verifier = RELEASE.ReleaseVerifier.__new__(RELEASE.ReleaseVerifier)
        for state in ('R', 'Z', 'X', 'x', '?'):
            raw = f'123 (node) {state} 42 '.encode() + b'0 ' * 17 + b'77\n'
            with patch.object(verifier, '_proc_bytes', return_value=raw):
                if state == 'R':
                    self.assertEqual(verifier._proc_stat(123), (42, 77))
                else:
                    with self.subTest(state=state), self.assertRaises(RuntimeError):
                        verifier._proc_stat(123)

    def fixture(self):
        source_path = str(ROOT / "scripts/posta_intake_coordinator_openat.py")
        source_bytes = (ROOT / "scripts/posta_intake_coordinator_openat.py").read_bytes()
        authority_path = "/opt/posta/libexec/posta-authority-v2-dispatch-unix-peer.py"
        witness_path = "/opt/posta/libexec/posta-witness-observe-peer.py"
        authority = b"authority-peer"
        witness = b"witness-peer"
        policy_path = "/opt/posta-supervisor/lib/posta-role-policy-v2.json"
        policy = {
            "helpers": {
                "authority": {
                    "parentUnit": "posta-intake-coordinator.service", "uid": 21001, "gid": 21002,
                    "argv": ["/proc/self/fd/24", "-I", "-B", "/proc/self/fd/25"],
                    "fdSet": [0, 1, 2, 23, 24, 25], "sourceFd": 25,
                    "source": authority_path, "sha256": hashlib.sha256(authority).hexdigest(),
                },
                "witness": {
                    "parentUnit": "posta-intake-coordinator.service", "uid": 21003, "gid": 21004,
                    "argv": ["/proc/self/fd/26", "-I", "-B", "/proc/self/fd/27"],
                    "fdSet": [0, 1, 2, 24, 26, 27], "sourceFd": 27,
                    "source": witness_path, "sha256": hashlib.sha256(witness).hexdigest(),
                },
            }
        }
        policy_bytes = json.dumps(policy, sort_keys=True, separators=(",", ":")).encode()
        policy_sha = hashlib.sha256(policy_bytes).hexdigest()
        artifacts = {
            "bin/node": b"node-runtime",
            "app/intake-bootstrap.mjs": b"bootstrap",
            "app/intake-coordinator-context.mjs": b"context",
            "app/intake-loader.mjs": b"loader",
        }
        release_manifest = {
            "artifacts": {
                key: {"mode": "0555" if key == "bin/node" else "0444",
                      "sha256": hashlib.sha256(value).hexdigest(), "size": len(value)}
                for key, value in sorted(artifacts.items())
            },
            "builderGid": 1000, "builderUid": 1000,
            "protocol": LAUNCHER.RELEASE_PROTOCOL,
            "requiredOwnerUid": 0,
            "runtimeArchitecture": LAUNCHER.platform.machine().lower(),
            "runtimePlatform": LAUNCHER.sys.platform.lower(), "version": 1,
        }
        manifest_bytes = LAUNCHER._canonical(release_manifest)
        manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()
        selection = {
            "launcherSha256": hashlib.sha256(source_bytes).hexdigest(),
            "manifestSha256": manifest_sha, "protocol": LAUNCHER.SELECTION_PROTOCOL,
            "pythonSha256": "a" * 64,
            "releaseDir": LAUNCHER.RELEASES_ROOT + "/sha256-" + manifest_sha,
            "unitSha256": hashlib.sha256(b"unit").hexdigest(), "version": 1,
        }
        selection_path = RELEASE.SELECTION_PATH
        release_dir = selection["releaseDir"]
        files = {
            selection_path: LAUNCHER._canonical(selection),
            LAUNCHER.FIXED_LAUNCHER: source_bytes,
            LAUNCHER.FIXED_UNIT: b"unit",
            release_dir + "/release-manifest.json": manifest_bytes,
            release_dir + "/bin/node": artifacts["bin/node"],
            release_dir + "/app/intake-bootstrap.mjs": artifacts["app/intake-bootstrap.mjs"],
            release_dir + "/app/intake-coordinator-context.mjs": artifacts["app/intake-coordinator-context.mjs"],
            release_dir + "/app/intake-loader.mjs": artifacts["app/intake-loader.mjs"],
            LAUNCHER.FIXED_AUTHORITY_V2_ANCHOR_PIN: b"b" * 64 + b"\n",
        }
        identities = {path: identity(0o444, len(raw), i + 10)
                      for i, (path, raw) in enumerate(files.items())}
        identities[LAUNCHER.FIXED_LAUNCHER] = identity(0o555, len(files[LAUNCHER.FIXED_LAUNCHER]), 2)
        identities[LAUNCHER.FIXED_UNIT] = identity(0o644, len(files[LAUNCHER.FIXED_UNIT]), 3)
        identities[release_dir + "/bin/node"] = identity(0o555, len(artifacts["bin/node"]), 4)
        captured = {
            source_path: source_bytes, policy_path: policy_bytes,
            authority_path: authority, witness_path: witness,
        }
        manifest = {
            "sources": {source_path: hashlib.sha256(source_bytes).hexdigest()},
            "rolePolicy": {"path": policy_path, "sha256": policy_sha},
        }
        def read(path, limit, *, capture=True):
            raw = files[path]
            if len(raw) > limit:
                raise RuntimeError("limit")
            return (raw if capture else None), identities[path]
        return read, manifest, captured

    def test_captures_existing_selection_and_refreshes_identity(self):
        read, manifest, captured = self.fixture()
        verifier = RELEASE.ReleaseVerifier(
            launcher=LAUNCHER, read_protected=read, manifest=manifest, captured=captured)
        self.assertEqual(verifier._selection["value"]["version"], 1)
        verifier._refresh_release()
        verifier.close()
        with self.assertRaises(RuntimeError):
            verifier._refresh_release()

    def test_refresh_still_reopens_each_artifact_and_rejects_late_identity_drift(self):
        read, manifest, captured = self.fixture()
        checked = []
        def drift(path, limit, *, capture=True):
            raw, observed = read(path, limit, capture=capture)
            if not capture:
                checked.append(path)
                if path.endswith('/bin/node'):
                    observed = (*observed[:-1], observed[-1] + 1)
            return raw, observed
        verifier = RELEASE.ReleaseVerifier(
            launcher=LAUNCHER, read_protected=drift, manifest=manifest, captured=captured)
        try:
            with self.assertRaises(RuntimeError):
                verifier._refresh_release()
            self.assertEqual(set(checked), {item['path'] for item in verifier._release['artifacts'].values()})
        finally:
            verifier.close()

    def test_helper_contract_checks_distinct_argv_and_python_fd_pin(self):
        read, manifest, captured = self.fixture()
        verifier = RELEASE.ReleaseVerifier(
            launcher=LAUNCHER, read_protected=read, manifest=manifest, captured=captured)
        with patch.object(verifier, "_proc_status_ids", return_value=(21001, 21002)), \
                patch.object(verifier, "_proc_stat", return_value=(42, 9)), \
                patch.object(verifier, "_verify_python_executable", return_value=(1, 2, 0, 0, 0o100555, 1, 1, 1, 1)), \
                patch.object(verifier, "_proc_cmdline", return_value=["/proc/self/fd/24", "-I", "-B", "/proc/self/fd/25"]), \
                patch("os.listdir", return_value=["0", "1", "2", "23", "24", "25"]), \
                patch.object(verifier, "_hashed_fd", side_effect=[
                    ((1, 2, 0, 0, 0o100555, 1, 1, 1, 1), b"python"),
                    ((1, 3, 0, 0, 0o100444, 1, 1, 1, 1), b"authority"),
                ]) as hashed:
            verifier._verify_helper("authority", 43, source_fd=25, parent_pid=42)
            self.assertEqual([call[0][1] for call in hashed.call_args_list], [24, 25])

        with patch.object(verifier, "_proc_status_ids", return_value=(21001, 21002)), \
                patch.object(verifier, "_proc_stat", return_value=(42, 9)), \
                patch.object(verifier, "_verify_python_executable", return_value=(1, 2, 0, 0, 0o100555, 1, 1, 1, 1)), \
                patch.object(verifier, "_proc_cmdline", return_value=["/wrong", "-I", "-B", "/proc/self/fd/25"]), \
                patch("os.listdir", return_value=["0", "1", "2", "23", "24", "25"]):
            with self.assertRaises(RuntimeError):
                verifier._verify_helper("authority", 43, source_fd=25, parent_pid=42)

    def test_helper_waits_for_exact_inherited_fd_set_after_authenticated_connections(self):
        read, manifest, captured = self.fixture()
        verifier = RELEASE.ReleaseVerifier(
            launcher=LAUNCHER, read_protected=read, manifest=manifest, captured=captured)
        idle = ["0", "1", "2", "23", "24", "25"]
        busy = idle + ["3"]
        sock = SimpleNamespace(st_mode=stat.S_IFSOCK, st_dev=1, st_ino=2)
        with patch("os.listdir", side_effect=[busy, busy, idle]), patch("os.stat", return_value=sock), \
                patch.object(verifier, "_check_peer_socket") as checked, patch.object(RELEASE.time, "sleep") as wait:
            self.assertEqual(verifier.helper_fd_set("authority", 43), {0, 1, 2, 23, 24, 25})
            self.assertEqual(wait.call_count, 2)
            checked.assert_called_once_with("authority", 43, sock)
        for label, samples, metadata, starting, times in [
            ("startup", [busy], [sock], True, [0]),
            ("extra", [busy + ["4"]], [sock], False, [0]),
            ("missing", [busy[1:]], [sock], False, [0]),
            ("file", [busy], [SimpleNamespace(st_mode=stat.S_IFREG)], False, [0, .1]),
            ("vanished before authentication", [busy], [FileNotFoundError()], False, [0]),
            ("vanished after pin", [busy, busy, idle], [sock, FileNotFoundError()], False, [0, .1]),
            ("persistent", [busy, busy], [sock], False, [0, 1]),
            ("late close", [busy, idle], [sock], False, [0, 1]),
        ]:
            with self.subTest(label=label), patch("os.listdir", side_effect=samples), \
                    patch("os.stat", side_effect=metadata), patch.object(RELEASE.time, "sleep"), \
                    patch.object(verifier, "_check_peer_socket"), \
                    patch.object(RELEASE.time, "monotonic", side_effect=[0, *times]), self.assertRaises(RuntimeError):
                verifier.helper_fd_set("authority", 43, starting=starting)

        with patch("os.listdir", return_value=idle), patch.object(RELEASE.time, "monotonic", side_effect=[5, 5.1]), \
                self.assertRaises(RuntimeError):
            verifier.helper_fd_set("authority", 43, deadline=5.1)
        other = SimpleNamespace(st_mode=stat.S_IFSOCK, st_dev=1, st_ino=3)
        for invalid in (False, True):
            with self.subTest(invalid=invalid), patch("os.listdir", side_effect=[busy, busy, idle]), \
                    patch("os.stat", side_effect=[sock, other]), patch.object(RELEASE.time, "sleep"), \
                    patch.object(verifier, "_check_peer_socket", side_effect=[None, RuntimeError() if invalid else None]) as checked:
                if invalid:
                    with self.assertRaises(RuntimeError):
                        verifier.helper_fd_set("authority", 43)
                else:
                    self.assertEqual(verifier.helper_fd_set("authority", 43), {0, 1, 2, 23, 24, 25})
                self.assertEqual(checked.call_args_list, [call("authority", 43, sock), call("authority", 43, other)])

    def test_missing_libc_wrapper_uses_only_native_linux_abis_and_fixed_helper_fd(self):
        for arch in ('aarch64', 'x86_64'):
            with self.subTest(arch=arch), patch.object(RELEASE.sys, 'platform', 'linux'), \
                    patch.object(RELEASE.platform, 'machine', return_value=arch), \
                    patch.object(RELEASE.ctypes, 'CDLL') as libc:
                del libc.return_value.pidfd_getfd
                syscall = libc.return_value.syscall
                syscall.return_value = 9
                self.assertEqual(RELEASE._duplicate_helper_socket(8), 9)
                self.assertEqual(syscall.call_count, 1)
                number, *args = syscall.call_args.args
                self.assertEqual(number, 438)
                self.assertEqual([value.value for value in args], [8, 3, 0])
                self.assertIs(syscall.restype, RELEASE.ctypes.c_long)

    def test_missing_wrapper_rejects_unknown_abi_and_missing_syscall(self):
        for system, arch, width in [('darwin','x86_64',8), ('linux','mips64',8), ('linux','x86_64',4)]:
            with self.subTest(arch=arch), patch.object(RELEASE.sys, 'platform', system), \
                    patch.object(RELEASE.platform, 'machine', return_value=arch), \
                    patch.object(RELEASE.ctypes, 'sizeof', return_value=width), \
                    patch.object(RELEASE.ctypes, 'CDLL') as libc:
                del libc.return_value.pidfd_getfd
                with self.assertRaises(RuntimeError):
                    RELEASE._duplicate_helper_socket(8)
                libc.return_value.syscall.assert_not_called()
        with patch.object(RELEASE.sys, 'platform', 'linux'), \
                patch.object(RELEASE.platform, 'machine', return_value='aarch64'), \
                patch.object(RELEASE.ctypes, 'CDLL', return_value=object()), self.assertRaises(RuntimeError):
            RELEASE._duplicate_helper_socket(8)

    def test_direct_kernel_refusal_closes_pidfd_without_inspecting_another_descriptor(self):
        with patch.object(RELEASE.sys, 'platform', 'linux'), \
                patch.object(RELEASE.platform, 'machine', return_value='aarch64'), \
                patch.object(RELEASE.ctypes, 'CDLL') as libc, patch('os.pidfd_open', create=True, return_value=8), \
                patch('os.close') as close, patch('os.fstat') as fstat:
            del libc.return_value.pidfd_getfd
            libc.return_value.syscall.return_value = -1
            with self.assertRaises(RuntimeError):
                RELEASE.ReleaseVerifier._check_peer_socket('authority', 43, None)
            close.assert_called_once_with(8)
            libc.return_value.syscall.assert_called_once()
            fstat.assert_not_called()

    def test_transient_helper_socket_requires_pinned_inode_type_credentials_and_exact_peer(self):
        info = SimpleNamespace(st_dev=1, st_ino=2)
        for kind, path in (("authority", "/run/posta-authority-v2-dispatch/control.sock"),
                           ("witness", "/run/posta-witness-observe/control.sock")):
            for invalid in (None, "pidfd", "inode", "family", "type", "passcred", "peer"):
                with self.subTest(kind=kind, invalid=invalid), patch("os.pidfd_open", create=True, return_value=8), \
                        patch("os.close") as close, patch("os.fstat", return_value=info), \
                        patch.object(RELEASE.ctypes, "CDLL") as libc, \
                        patch.object(RELEASE.socket, "SO_PASSCRED", create=True, new=16), \
                        patch.object(RELEASE.socket, "socket") as opened:
                    libc.return_value.pidfd_getfd.return_value = -1 if invalid == "pidfd" else 9
                    peer = opened.return_value
                    peer.family = RELEASE.socket.AF_INET if invalid == "family" else RELEASE.socket.AF_UNIX
                    peer.getsockopt.side_effect = [RELEASE.socket.SOCK_DGRAM if invalid == "type"
                                                   else RELEASE.socket.SOCK_STREAM, int(invalid != "passcred")]
                    peer.getpeername.return_value = path + ".other" if invalid == "peer" else path
                    if invalid is None:
                        RELEASE.ReleaseVerifier._check_peer_socket(kind, 43, info)
                    else:
                        pinned = SimpleNamespace(st_dev=1, st_ino=3) if invalid == "inode" else info
                        with self.assertRaises(RuntimeError):
                            RELEASE.ReleaseVerifier._check_peer_socket(kind, 43, pinned)
                    libc.return_value.pidfd_getfd.assert_called_once_with(8, 3, 0)
                    libc.return_value.syscall.assert_not_called()
                    close.assert_any_call(8)
                    if invalid == "inode":
                        close.assert_any_call(9)
                    elif invalid != "pidfd":
                        peer.__exit__.assert_called_once()

    def test_helper_rejects_python_fd_not_matching_executable_and_final_drift(self):
        read, manifest, captured = self.fixture()
        verifier = RELEASE.ReleaseVerifier(
            launcher=LAUNCHER, read_protected=read, manifest=manifest, captured=captured)
        python_identity = (1, 2, 0, 0, 0o100555, 1, 1, 1, 1)
        with patch.object(verifier, "_proc_status_ids", return_value=(21001, 21002)), \
                patch.object(verifier, "_proc_stat", return_value=(42, 9)), \
                patch.object(verifier, "_verify_python_executable", return_value=python_identity), \
                patch.object(verifier, "_proc_cmdline", return_value=["/proc/self/fd/24", "-I", "-B", "/proc/self/fd/25"]), \
                patch("os.listdir", return_value=["0", "1", "2", "23", "24", "25"]), \
                patch.object(verifier, "_hashed_fd", side_effect=[
                    ((1, 99, 0, 0, 0o100555, 1, 1, 1, 1), b"wrong-python"),
                    (python_identity, b"authority"),
                ]):
            with self.assertRaises(RuntimeError):
                verifier._verify_helper("authority", 43, source_fd=25, parent_pid=42)

        with patch.object(verifier, "_refresh_release", side_effect=[None, RuntimeError("drift")]), \
                patch.object(verifier, "_proc_stat", return_value=(42, 9)), \
                patch.object(verifier, "_verify_helper"):
            with self.assertRaises(RuntimeError):
                verifier.verify_helper_process("authority", 43, source_fd=25)

    @contextmanager
    def main_process_fixture(self):
        read, manifest, captured = self.fixture()
        verifier = RELEASE.ReleaseVerifier(
            launcher=LAUNCHER, read_protected=read, manifest=manifest, captured=captured)
        with tempfile.NamedTemporaryFile() as node, ExitStack() as stack:
            artifacts = verifier._release["artifacts"]
            artifacts["bin/node"]["identity"] = RELEASE._identity(os.fstat(node.fileno()))
            expected = {19: artifacts["bin/node"],
                        20: artifacts["app/intake-coordinator-context.mjs"],
                        21: artifacts["app/intake-loader.mjs"],
                        22: artifacts["app/intake-bootstrap.mjs"]}
            loader = b"loader"
            command = [
                "/proc/self/fd/19", "--no-addons", "--permission", "--allow-worker",
                "--allow-fs-read=/proc/self/fd/3",
                "--allow-fs-read=/proc/self/fd/4",
                "--allow-fs-read=/proc/self/fd/5",
                "--allow-fs-read=/proc/self/fdinfo/6",
                "--allow-fs-read=/etc/posta/intake/posta-intake-main-anchor.sha256",
            "--allow-fs-read=/proc/sys/kernel/random/boot_id",
                "--allow-fs-read=/var/lib/posta-intake-coordinator",
                "--allow-fs-read=/run/credentials/posta-intake-coordinator.service",
                "--allow-fs-read=/proc/self/fdinfo/23", "--allow-fs-read=/proc/self/fdinfo/24",
                "--allow-fs-read=/proc/self/fd/25", "--allow-fs-read=/proc/self/fd/20",
                "--allow-fs-read=/proc/self/fd/21", "--allow-fs-read=/proc/self/fd/22",
                "--allow-fs-write=/proc/self/fd/3",
                "--allow-fs-write=/proc/self/fd/4",
                "--allow-fs-write=/var/lib/posta-intake-coordinator/main.sqlite-wal",
                "--allow-fs-write=/var/lib/posta-intake-coordinator/main.sqlite-shm",
                "--allow-fs-write=/var/lib/posta-intake-coordinator/spool.sqlite-wal",
                "--allow-fs-write=/var/lib/posta-intake-coordinator/spool.sqlite-shm",
                "--experimental-loader=data:text/javascript;base64," + base64.b64encode(loader).decode("ascii"),
                "--import=posta:intake-bootstrap", "--input-type=module",
                "--eval=import 'posta:intake-entry';",
            ]
            def hashed(_pid, fd, digest, limit, **_kwargs):
                self.assertEqual(digest, expected[fd]["sha256"])
                self.assertEqual(limit, expected[fd]["size"])
                return expected[fd]["identity"], loader if fd == 21 else b"artifact"
            mocks = {}
            for name, kwargs in {
                "_refresh_release": {},
                "operation_scope_material": {"return_value": {}},
                "_proc_stat": {"return_value": (42, 9)},
                "_proc_status_ids": {"return_value": (21001, 22001)},
                "_regular_fd": {},
                "_hashed_fd": {"side_effect": hashed},
                "_open_proc_exe": {"side_effect": lambda _pid: os.dup(node.fileno())},
                "_socket_fd": {},
                "_proc_cmdline": {"return_value": command},
            }.items():
                mocks[name] = stack.enter_context(patch.object(verifier, name, **kwargs))
            stack.enter_context(patch.object(RELEASE.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=21001)))
            stack.enter_context(patch.object(RELEASE.grp, "getgrnam", return_value=SimpleNamespace(gr_gid=22001)))
            yield verifier, mocks, expected

    def test_main_positive_reaches_final_revalidation(self):
        with self.main_process_fixture() as (verifier, mocks, expected):
            self.assertTrue(verifier.verify_main_process(43))
            self.assertEqual(mocks["_refresh_release"].call_count, 2)
            self.assertEqual(mocks["_proc_stat"].call_count, 2)
            mocks["_open_proc_exe"].assert_called_once_with(43)
            self.assertEqual([c.args[1] for c in mocks["_regular_fd"].call_args_list],
                             [19, 20, 21, 22, 25])
            for fd, artifact in expected.items():
                self.assertIn(call(43, fd, expected_identity=artifact["identity"]),
                              mocks["_regular_fd"].call_args_list)

    def test_main_rejects_executable_not_equal_to_fd19(self):
        with self.main_process_fixture() as (verifier, mocks, _expected), tempfile.NamedTemporaryFile() as other:
            mocks["_open_proc_exe"].side_effect = lambda _pid: os.dup(other.fileno())
            with self.assertRaises(RuntimeError):
                verifier.verify_main_process(43)
            mocks["_open_proc_exe"].assert_called_once_with(43)
            mocks["_proc_cmdline"].assert_not_called()

    def test_main_rejects_each_artifact_fd_identity_after_hashing(self):
        for bad_fd in (19, 20, 21, 22):
            with self.subTest(fd=bad_fd), self.main_process_fixture() as (verifier, mocks, expected):
                original = mocks["_hashed_fd"].side_effect
                def changed(*args, **kwargs):
                    value, raw = original(*args, **kwargs)
                    if args[1] == bad_fd:
                        value = (value[0], value[1] + 100, *value[2:])
                    return value, raw
                mocks["_hashed_fd"].side_effect = changed
                with self.assertRaises(RuntimeError):
                    verifier.verify_main_process(43)
                self.assertEqual(mocks["_hashed_fd"].call_args.args[1], bad_fd)
                mocks["_open_proc_exe"].assert_not_called()

    def test_main_rejects_anchor_argv_and_final_process_drift(self):
        for failure in ("anchor", "argv", "pid", "uid", "release"):
            with self.subTest(failure=failure), self.main_process_fixture() as (verifier, mocks, _expected):
                if failure == "anchor":
                    def regular(_pid, fd, **_kwargs):
                        if fd == 25:
                            raise RuntimeError("anchor identity drift")
                    mocks["_regular_fd"].side_effect = regular
                elif failure == "argv":
                    mocks["_proc_cmdline"].return_value = ["/proc/self/fd/19", "--eval=unsafe"]
                elif failure == "pid":
                    mocks["_proc_stat"].side_effect = [(42, 9), (42, 10)]
                elif failure == "uid":
                    mocks["_proc_status_ids"].side_effect = [(21001, 22001), (21002, 22001)]
                else:
                    mocks["_refresh_release"].side_effect = [None, RuntimeError("release drift")]
                with self.assertRaises(RuntimeError):
                    verifier.verify_main_process(43)
                if failure == "anchor":
                    self.assertEqual(mocks["_regular_fd"].call_args.args[1], 25)
                    mocks["_proc_cmdline"].assert_not_called()
                else:
                    mocks["_proc_cmdline"].assert_called_once_with(43)

    def test_streamed_hash_covers_last_chunk_and_rejects_early_eof(self):
        raw = b"release" * 20000 + b"!"
        with tempfile.TemporaryFile() as stream:
            stream.write(raw)
            stream.flush()
            fd = stream.fileno()
            digest = hashlib.sha256()
            observed, identity = RELEASE.ReleaseVerifier._read_fd(fd, len(raw), hasher=digest)
            self.assertIsNone(observed)
            self.assertEqual(digest.digest(), hashlib.sha256(raw).digest())
            self.assertEqual(identity, RELEASE._identity(os.fstat(fd)))
            self.assertEqual(stream.tell(), len(raw))
            with patch.object(os, "pread", side_effect=[raw[:65536], b""]), self.assertRaises(RuntimeError):
                RELEASE.ReleaseVerifier._read_fd(fd, len(raw), hasher=hashlib.sha256())

    @unittest.skipUnless(sys.platform == "linux" and os.geteuid() == 0 and Path("/proc/self").exists(),
                         "requires root in isolated Linux procfs")
    def test_linux_proc_reader_and_real_fd_rejections(self):
        value = RELEASE.ReleaseVerifier.__new__(RELEASE.ReleaseVerifier)
        self.assertEqual(value._proc_stat(os.getpid())[0], os.getppid())
        self.assertTrue(value._proc_cmdline(os.getpid()))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "artifact"
            path.write_bytes(b"release-fd-proof")
            os.chmod(path, 0o444)
            with path.open("rb") as fixture:
                args = (os.getpid(), fixture.fileno(), hashlib.sha256(b"release-fd-proof").hexdigest(), 1024)
                observed_identity, observed_raw = value._hashed_fd(*args, mode=0o444)
                self.assertEqual(value._hashed_fd(*args, mode=0o444, capture=False), (observed_identity, None))
                with self.assertRaises(RuntimeError):
                    value._hashed_fd(args[0], args[1], "0" * 64, 1024, mode=0o444, capture=False)
                self.assertEqual(observed_raw, b"release-fd-proof")
                self.assertEqual(observed_identity, RELEASE._identity(os.fstat(fixture.fileno())))
                with self.assertRaises(RuntimeError):
                    value._hashed_fd(args[0], args[1], "0" * 64, 1024, mode=0o444)
                with self.assertRaises(RuntimeError):
                    value._regular_fd(args[0], args[1], expected_identity=(0,) * 9)
                os.chmod(path, 0o644)
                with self.assertRaises(RuntimeError):
                    value._hashed_fd(*args, mode=0o444)
                os.chmod(path, 0o444)
                os.link(path, Path(directory) / "extra-link")
                with self.assertRaises(RuntimeError):
                    value._hashed_fd(*args, mode=0o444)
                (Path(directory) / "extra-link").unlink()
                os.chown(path, 21001, 22001)
                with self.assertRaises(RuntimeError):
                    value._hashed_fd(*args, mode=0o444)


if __name__ == "__main__":
    unittest.main()
