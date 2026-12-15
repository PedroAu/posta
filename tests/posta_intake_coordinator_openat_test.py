import errno
import hashlib
import importlib.util
import json
import os
import platform
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest
from unittest import mock
from types import SimpleNamespace


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "scripts" / "posta_intake_coordinator_openat.py"
UNIT = ROOT / "infra/aws/candidates/paired/posta-intake-coordinator.service"
SPEC = importlib.util.spec_from_file_location("posta_intake_openat", SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class IntakeCoordinatorOpenatTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="posta-intake-release-")).resolve()
        self.credentials = self.root / "credentials"
        self.releases = self.root / "releases"
        self.launcher = self.root / "launcher.py"
        self.python = self.root / "python3"
        self.unit = self.root / "intake.service"
        self.credentials.mkdir(mode=0o700)
        self.releases.mkdir(mode=0o755)
        self._write(self.launcher, SOURCE.read_bytes(), 0o555)
        self._write(self.python, b"synthetic-python-runtime\n", 0o555)
        self._write(self.unit, UNIT.read_bytes(), 0o644)
        artifacts = {
            "app/intake-bootstrap.mjs": b"delete process.dlopen;\n",
            "app/intake-coordinator-context.mjs": b"process.exitCode = 1;\n",
            "app/intake-loader.mjs": b"export const closed = true;\n",
            "bin/node": b"synthetic-node-runtime\n",
        }
        manifest = {
            "version": 1,
            "protocol": MODULE.FIXTURE_RELEASE_PROTOCOL,
            "requiredOwnerUid": 0,
            "builderUid": os.geteuid(),
            "builderGid": os.getegid(),
            "runtimePlatform": sys.platform.lower(),
            "runtimeArchitecture": platform.machine().lower(),
            "artifacts": {
                name: {
                    "mode": f"{MODULE.ARTIFACTS[name][0]:04o}",
                    "sha256": hashlib.sha256(value).hexdigest(),
                    "size": len(value),
                }
                for name, value in artifacts.items()
            },
        }
        manifest_bytes = MODULE._canonical(manifest)
        self.release = self.releases / (
            "sha256-" + hashlib.sha256(manifest_bytes).hexdigest()
        )
        (self.release / "app").mkdir(parents=True, mode=0o755)
        (self.release / "bin").mkdir(mode=0o755)
        for name, value in artifacts.items():
            self._write(self.release / name, value, MODULE.ARTIFACTS[name][0])
        self._write(self.release / "release-manifest.json", manifest_bytes, 0o444)
        os.chmod(self.release / "app", 0o555)
        os.chmod(self.release / "bin", 0o555)
        os.chmod(self.release, 0o555)
        selection = {
            "version": 1,
            "protocol": MODULE.FIXTURE_SELECTION_PROTOCOL,
            "releaseDir": str(self.release),
            "manifestSha256": hashlib.sha256(manifest_bytes).hexdigest(),
            "launcherSha256": self._hash(self.launcher),
            "pythonSha256": self._hash(self.python),
            "unitSha256": self._hash(self.unit),
        }
        self.selection = self.credentials / MODULE.SELECTION
        self._write(self.selection, MODULE._canonical(selection), 0o400)
        os.chmod(self.credentials, 0o500)
        self.opened = []
        self.contract = None
        self.override_paths = (str(self.root / "missing-systemd-override"),)

    def tearDown(self):
        if self.contract is not None:
            MODULE.close_release_contract(self.contract)
        for fd in self.opened:
            try:
                os.close(fd)
            except OSError:
                pass
        for path in sorted(self.root.rglob("*"), key=lambda item: len(item.parts), reverse=True):
            try:
                if path.is_dir() and not path.is_symlink():
                    os.chmod(path, 0o700)
                elif not path.is_symlink():
                    os.chmod(path, 0o600)
            except OSError:
                pass
        shutil.rmtree(self.root)

    @staticmethod
    def _write(path, value, mode):
        path.write_bytes(value)
        os.chmod(path, mode)

    @staticmethod
    def _hash(path):
        return hashlib.sha256(path.read_bytes()).hexdigest()

    def _fds(self):
        values = [
            os.open(self.credentials, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW),
            os.open(self.releases, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW),
            os.open(self.launcher, os.O_RDONLY | os.O_NOFOLLOW),
            os.open(self.python, os.O_RDONLY | os.O_NOFOLLOW),
            os.open(self.unit, os.O_RDONLY | os.O_NOFOLLOW),
        ]
        self.opened.extend(values)
        return values

    def _prepare(self):
        values = self._fds()
        self.contract = MODULE.prepare_release_contract(
            *values,
            trusted_owner=os.geteuid(),
            releases_root=str(self.releases),
            runtime_platform=sys.platform,
            runtime_architecture=platform.machine(),
            fixture_only=True,
            launcher_path=str(self.launcher),
            python_path=str(self.python),
            unit_path=str(self.unit),
            override_paths=self.override_paths,
        )
        self.contract.update(
            {"credential_directory_fd": values[0], "releases_root_fd": values[1]}
        )
        return self.contract

    def _assert_rejected_child_closed(self, path, flags, open_absolute):
        # Supply a real child without trusting the permissions of a host tmpdir.
        child = os.open(path, flags)
        self.opened.append(child)
        with mock.patch.object(MODULE, "_open_at", return_value=child) as opened:
            with self.assertRaisesRegex(RuntimeError, "coordinator context unavailable"):
                open_absolute()
        opened.assert_called_once()
        parent = opened.call_args.args[0]
        for fd in (parent, child):
            with self.assertRaises(OSError) as closed:
                os.fstat(fd)
            self.assertEqual(closed.exception.errno, errno.EBADF)
        self.opened.remove(child)

    def test_absolute_file_closes_child_on_invalid_mode(self):
        self._assert_rejected_child_closed(
            self.launcher, MODULE.FILE_FLAGS,
            lambda: MODULE._open_absolute_file("/launcher.py", (os.geteuid(),), 0o444, 1 << 20),
        )

    def test_absolute_directory_closes_child_on_invalid_mode(self):
        self._assert_rejected_child_closed(
            self.credentials, MODULE.DIRECTORY_FLAGS,
            lambda: MODULE._open_absolute_directory("/credentials", (os.geteuid(),), (0o755,)),
        )

    def test_pins_content_addressed_release_manifest_unit_and_artifacts(self):
        contract = self._prepare()
        MODULE.revalidate_release_contract(contract, self.opened[0], self.opened[1])
        self.assertEqual(
            set(contract["artifact_fds"]),
            {"bin/node", "app/intake-bootstrap.mjs", "app/intake-coordinator-context.mjs", "app/intake-loader.mjs"},
        )

    def test_v2_channel_helper_is_hash_pinned_and_executed_only_by_descriptor(self):
        source = SOURCE.read_text()
        unit = UNIT.read_text()
        self.assertIn("socket.socketpair", source)
        self.assertIn("F_DUPFD_CLOEXEC", source)
        self.assertIn('peer = "/proc/self/fd/25"', source)
        self.assertIn('python = "/proc/self/fd/24"', source)
        self.assertIn("POSTA_AUTHORITY_V2_CHANNEL", source)
        self.assertIn("/proc/self/fdinfo/{FD_AUTHORITY_V2_CHANNEL}", source)
        self.assertIn("posta-authority-v2-dispatch-unix-peer-sha256", unit)
        self.assertIn("posta-authority-v2-dispatch-unix-config", unit)
        self.assertNotIn("posta-intake-authority-broker-peer-sha256", unit)

    def test_external_anchor_pin_requires_exact_regular_0444_hash_line(self):
        pin = self.root / "anchor.sha256"
        self._write(pin, b"a" * 64 + b"\n", 0o444)
        descriptor = os.open(pin, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            identity = MODULE._validate_anchor_pin_fd(
                descriptor, os.geteuid(), os.getegid()
            )
            self.assertEqual(identity, MODULE._identity(os.fstat(descriptor)))
            for value, mode in (
                (b"a" * 64, 0o444),
                (b"g" * 64 + b"\n", 0o444),
                (b"a" * 64 + b"\n", 0o644),
            ):
                os.close(descriptor)
                os.chmod(pin, 0o600)
                pin.write_bytes(value)
                os.chmod(pin, mode)
                descriptor = os.open(pin, os.O_RDONLY | os.O_NOFOLLOW)
                with self.assertRaisesRegex(RuntimeError, "unavailable"):
                    MODULE._validate_anchor_pin_fd(
                        descriptor, os.geteuid(), os.getegid()
                    )
        finally:
            os.close(descriptor)

    def test_exec_failure_terminates_both_started_helpers_in_reverse_order(self):
        original_impl = MODULE._exec_contract_impl
        original_terminate = MODULE._terminate_helper
        original_main = MODULE._open_main_material
        original_scope = MODULE._open_operation_scope
        original_domain = MODULE._open_domain_channel
        MODULE._open_main_material = lambda _: (-1, (), -1, ())
        MODULE._open_operation_scope = lambda: -1
        MODULE._open_domain_channel = lambda *_: None
        terminated = []

        def fail_after_start(*args, **_kwargs):
            args[12].extend((111, 222))
            raise RuntimeError("synthetic exec failure")

        MODULE._exec_contract_impl = fail_after_start
        MODULE._terminate_helper = terminated.append
        try:
            with self.assertRaisesRegex(RuntimeError, "synthetic exec failure"):
                MODULE._exec_contract(*([{}] + [None] * 11))
        finally:
            MODULE._exec_contract_impl = original_impl
            MODULE._terminate_helper = original_terminate
            MODULE._open_main_material = original_main
            MODULE._open_operation_scope = original_scope
            MODULE._open_domain_channel = original_domain
        self.assertEqual(terminated, [222, 111])

    def test_override_matrix_is_complete_and_any_present_entry_is_refused(self):
        roots = (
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
        dropins = (
            "service.d",
            "posta-.service.d",
            "posta-intake-.service.d",
            "posta-intake-coordinator.service.d",
        )
        expected = {
            *(f"{root}/{name}" for root in roots for name in dropins),
            *(f"{root}/posta-intake-coordinator.service" for root in roots if root != "/etc/systemd/system"),
        }
        self.assertEqual(set(MODULE.UNIT_OVERRIDE_PATHS), expected)
        self.assertEqual(len(MODULE.UNIT_OVERRIDE_PATHS), len(expected))
        parent = self.root / "override-parent"
        parent.mkdir(mode=0o700)
        present = parent / "service.d"
        present.mkdir(mode=0o700)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.assert_no_unit_overrides(
                (str(present),), trusted_owner=os.geteuid()
            )

    def test_merged_usr_alias_is_pinned_and_target_entries_still_checked(self):
        fields = dict(st_dev=1, st_ino=2, st_uid=0, st_gid=0, st_mode=stat.S_IFLNK | 0o777,
                      st_nlink=1, st_size=7, st_mtime_ns=1, st_ctime_ns=1)
        alias = SimpleNamespace(**fields)
        path = "/lib/systemd/system/service.d"
        with mock.patch.object(MODULE.os, "lstat", return_value=alias), mock.patch.object(MODULE.os, "readlink", return_value="usr/lib"), mock.patch.object(MODULE, "_assert_absent_absolute") as check:
            MODULE.assert_no_unit_overrides((path,))
            check.assert_called_once_with("/usr/lib/systemd/system/service.d", 0)
        for invalid in (SimpleNamespace(**{**fields, "st_uid": 1000}), SimpleNamespace(**{**fields, "st_gid": 1000})):
            with mock.patch.object(MODULE.os, "lstat", return_value=invalid), mock.patch.object(MODULE.os, "readlink", return_value="usr/lib"), self.assertRaises(RuntimeError):
                MODULE.assert_no_unit_overrides((path,))
        with mock.patch.object(MODULE.os, "lstat", return_value=alias), mock.patch.object(MODULE.os, "readlink", return_value="tmp/lib"), self.assertRaises(RuntimeError):
            MODULE.assert_no_unit_overrides((path,))
        changed = SimpleNamespace(**{**fields, "st_ino": 3})
        with mock.patch.object(MODULE.os, "lstat", side_effect=[alias, changed]), mock.patch.object(MODULE.os, "readlink", return_value="usr/lib"), mock.patch.object(MODULE, "_assert_absent_absolute"), self.assertRaises(RuntimeError):
            MODULE.assert_no_unit_overrides((path,))
        with mock.patch.object(MODULE.os, "lstat", return_value=alias), mock.patch.object(MODULE.os, "readlink", return_value="usr/lib"), mock.patch.object(MODULE, "_assert_absent_absolute", side_effect=RuntimeError("present override")), self.assertRaisesRegex(RuntimeError, "present override"):
            MODULE.assert_no_unit_overrides((path,))

    def test_selection_uses_service_identity_while_release_keeps_trusted_owner(self):
        original = MODULE._read_file
        observed = []
        def read(fd, owners, mode, limit):
            observed.append(owners)
            if len(observed) == 1:
                return original(fd, owners, mode, limit)
            raise RuntimeError("release boundary")
        with mock.patch.object(MODULE, "assert_no_unit_overrides"), mock.patch.object(MODULE, "_read_file", side_effect=read), self.assertRaisesRegex(RuntimeError, "release boundary"):
            MODULE.prepare_release_contract(*self._fds(), trusted_owner=0,
                                            releases_root=str(self.releases), fixture_only=True)
        self.assertEqual(observed, [(os.geteuid(),), (0,)])

    def test_substituted_selection_manifest_node_bundle_launcher_and_unit_fail(self):
        targets = [
            self.selection,
            self.release / "release-manifest.json",
            self.release / "bin/node",
            self.release / "app/intake-coordinator-context.mjs",
            self.launcher,
            self.unit,
        ]
        for target in targets:
            with self.subTest(target=target.name):
                original = target.read_bytes()
                mode = target.stat().st_mode & 0o777
                os.chmod(target, 0o600)
                target.write_bytes(original + b"x")
                os.chmod(target, mode)
                with self.assertRaisesRegex(RuntimeError, "unavailable"):
                    self._prepare()
                os.chmod(target, 0o600)
                target.write_bytes(original)
                os.chmod(target, mode)

    def test_symlink_hardlink_and_writable_directory_fail(self):
        bundle = self.release / "app/intake-coordinator-context.mjs"
        original = bundle.read_bytes()
        os.chmod(self.release, 0o755)
        os.chmod(bundle.parent, 0o755)
        bundle.unlink()
        bundle.symlink_to(self.launcher)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self._prepare()
        bundle.unlink()
        self._write(bundle, original, 0o444)
        os.chmod(bundle.parent, 0o555)
        os.chmod(self.release, 0o555)
        external = self.root / "hardlink"
        os.link(bundle, external)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self._prepare()
        external.unlink()
        descriptor = os.open(self.releases, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.chmod(self.releases, 0o777)
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                MODULE._directory(descriptor, (os.geteuid(),), (0o755, 0o777))
        finally:
            os.chmod(self.releases, 0o755)
            os.close(descriptor)

    def test_revalidation_rejects_inode_replacement(self):
        contract = self._prepare()
        node = self.release / "bin/node"
        value = node.read_bytes()
        os.chmod(self.release, 0o755)
        os.chmod(node.parent, 0o755)
        node.rename(node.with_suffix(".old"))
        self._write(node, value, 0o555)
        os.chmod(node.parent, 0o555)
        os.chmod(self.release, 0o555)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.revalidate_release_contract(contract, self.opened[0], self.opened[1])

    def test_revalidation_rejects_launcher_and_unit_edge_replacement(self):
        for target in (self.launcher, self.unit):
            with self.subTest(target=target.name):
                contract = self._prepare()
                value = target.read_bytes()
                mode = target.stat().st_mode & 0o777
                target.rename(target.with_suffix(target.suffix + ".old"))
                self._write(target, value, mode)
                with self.assertRaisesRegex(RuntimeError, "unavailable"):
                    MODULE.revalidate_release_contract(
                        contract, self.opened[-5], self.opened[-4]
                    )
                MODULE.close_release_contract(contract)
                self.contract = None
                target.unlink()
                target.with_suffix(target.suffix + ".old").rename(target)

    def test_descriptor_exec_uses_minimal_environment(self):
        program = textwrap.dedent(
            """
            import base64, fcntl, os, socket, stat
            with_domain = __WITH_DOMAIN__
            with_migration = __WITH_MIGRATION__
            from tests.posta_intake_coordinator_openat_test import IntakeCoordinatorOpenatTest, MODULE
            case = IntakeCoordinatorOpenatTest(methodName='test_pins_content_addressed_release_manifest_unit_and_artifacts')
            case.setUp()
            original_execve = MODULE.os.execve
            original_channel = MODULE._start_authority_v2_channel
            original_witness_channel = MODULE._start_witness_observe_channel
            try:
                padding = [os.open('/dev/null', os.O_RDONLY) for _ in range(32)]
                contract = case._prepare()
                migration_source_fd = None
                if with_migration:
                    migration_directory = case.root / 'migration'
                    migration_directory.mkdir(mode=0o750)
                    source_path = migration_directory / 'source.sqlite'
                    case._write(source_path, b'sealed-source-descriptor', 0o444)
                    migration_directory.chmod(0o550)
                    migration_source_fd = os.open(source_path, os.O_RDONLY | os.O_NOFOLLOW)
                    migration_directory_fd = os.open(migration_directory, os.O_RDONLY | os.O_DIRECTORY)
                    source_identity = MODULE._identity(os.fstat(migration_source_fd))
                    MODULE.MIGRATION_DIRECTORY = str(migration_directory)
                    contract['main_checkpoint_v2'] = True
                    contract['migration_pins'] = (migration_directory_fd, {}, source_identity, MODULE._identity(os.fstat(migration_directory_fd)))
                MODULE._open_main_migration_source = lambda _: migration_source_fd
                loader_bytes = os.pread(
                    contract['artifact_fds']['app/intake-loader.mjs'],
                    MODULE.ARTIFACTS['app/intake-loader.mjs'][1], 0,
                )
                loader_url = 'data:text/javascript;base64,' + base64.b64encode(loader_bytes).decode('ascii')
                spool_dir = case.root / 'spool'
                spool_dir.mkdir(mode=0o700)
                spool = spool_dir / MODULE.SPOOL_NAME
                case._write(spool, b'spool', 0o600)
                dfd = os.open(spool_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                sfd = os.open(spool, os.O_RDWR | os.O_NOFOLLOW)
                identity = MODULE._identity(os.fstat(sfd))
                os.environ['INVOCATION_ID'] = 'a' * 32
                os.environ['NODE_OPTIONS'] = '--require=/tmp/injected.js'
                os.environ['LD_PRELOAD'] = '/tmp/injected.so'
                os.dup2(padding[0], 18, inheritable=True)
                os.dup2(padding[0], 100, inheritable=True)
                channel, channel_peer = socket.socketpair()
                channel.setblocking(False)
                witness_channel, witness_channel_peer = socket.socketpair()
                witness_channel.setblocking(False)
                authority_source = channel.detach()
                witness_source = witness_channel.detach()
                os.dup2(authority_source, MODULE.FD_AUTHORITY_V2_CHANNEL, inheritable=True)
                os.dup2(witness_source, MODULE.FD_WITNESS_OBSERVE_CHANNEL, inheritable=True)
                if authority_source != MODULE.FD_AUTHORITY_V2_CHANNEL: os.close(authority_source)
                if witness_source != MODULE.FD_WITNESS_OBSERVE_CHANNEL: os.close(witness_source)
                MODULE._start_authority_v2_channel = lambda *_args: (MODULE.FD_AUTHORITY_V2_CHANNEL, None)
                MODULE._start_witness_observe_channel = lambda *_args: (MODULE.FD_WITNESS_OBSERVE_CHANNEL, None)
                anchor = case.root / 'authority-v2-anchor.sha256'
                case._write(anchor, b'a' * 64 + b'\\n', 0o444)
                anchor_fd = os.open(anchor, os.O_RDONLY | os.O_NOFOLLOW)
                os.dup2(anchor_fd, MODULE.FD_AUTHORITY_V2_ANCHOR_PIN, inheritable=True)
                if anchor_fd != MODULE.FD_AUTHORITY_V2_ANCHOR_PIN: os.close(anchor_fd)
                anchor_fd = MODULE.FD_AUTHORITY_V2_ANCHOR_PIN
                anchor_identity = MODULE._identity(os.fstat(anchor_fd))
                main = spool_dir / 'main.sqlite'
                case._write(main, b'main', 0o600)
                main_fd = os.open(main, os.O_RDWR | os.O_NOFOLLOW)
                main_identity = MODULE._identity(os.fstat(main_fd))
                pin_fd = os.dup(anchor_fd)
                scope, scope_peer = socket.socketpair()
                scope.setblocking(False)
                scope_fd = scope.detach()
                MODULE._open_main_material = lambda _: (main_fd, main_identity, pin_fd, anchor_identity)
                MODULE._open_operation_scope = lambda: scope_fd
                domain, domain_peer = socket.socketpair()
                domain.setblocking(False)
                domain_fd = domain.detach()
                domain_identity = MODULE._identity(os.fstat(domain_fd))
                MODULE._open_domain_channel = lambda *_: domain_fd if with_domain else None
                def reached(executable, argv, environment):
                    assert executable == f'/proc/self/fd/{MODULE.FD_NODE}'
                    assert argv == (
                        executable, '--no-addons', '--permission', '--allow-worker',
                        f'--allow-fs-read=/proc/self/fd/{MODULE.FD_SPOOL}',
                        f'--allow-fs-read=/proc/self/fd/{MODULE.FD_MAIN}',
                        f'--allow-fs-read=/proc/self/fd/{MODULE.FD_MAIN_ANCHOR_PIN}',
                        f'--allow-fs-read=/proc/self/fdinfo/{MODULE.FD_OPERATION_SCOPE}',
                        *(( '--allow-fs-read=/proc/self/fdinfo/7', ) if with_domain else ()),
                        *(( '--allow-fs-read=/proc/self/fd/9', '--allow-fs-read=' + MODULE.MIGRATION_DIRECTORY ) if with_migration else ()),
                        f'--allow-fs-read={MODULE.FIXED_MAIN_ANCHOR_PIN}',
                        '--allow-fs-read=/proc/sys/kernel/random/boot_id',
                        f'--allow-fs-read={MODULE.SPOOL_DIRECTORY}',
                        f'--allow-fs-read={MODULE.CREDENTIAL_DIRECTORY}',
                        f'--allow-fs-read=/proc/self/fdinfo/{MODULE.FD_AUTHORITY_V2_CHANNEL}',
                        f'--allow-fs-read=/proc/self/fdinfo/{MODULE.FD_WITNESS_OBSERVE_CHANNEL}',
                        f'--allow-fs-read=/proc/self/fd/{MODULE.FD_AUTHORITY_V2_ANCHOR_PIN}',
                        f'--allow-fs-read=/proc/self/fd/{MODULE.FD_BUNDLE}',
                        f'--allow-fs-read=/proc/self/fd/{MODULE.FD_LOADER}',
                        f'--allow-fs-read=/proc/self/fd/{MODULE.FD_BOOTSTRAP}',
                        f'--allow-fs-write=/proc/self/fd/{MODULE.FD_SPOOL}',
                        f'--allow-fs-write=/proc/self/fd/{MODULE.FD_MAIN}',
                        f'--allow-fs-write={MODULE.SPOOL_DIRECTORY}/{MODULE.MAIN_NAME}-wal',
                        f'--allow-fs-write={MODULE.SPOOL_DIRECTORY}/{MODULE.MAIN_NAME}-shm',
                        f'--allow-fs-write={MODULE.SPOOL_DIRECTORY}/{MODULE.SPOOL_NAME}-wal',
                        f'--allow-fs-write={MODULE.SPOOL_DIRECTORY}/{MODULE.SPOOL_NAME}-shm',
                        f'--experimental-loader={loader_url}',
                        '--import=posta:intake-bootstrap',
                        '--input-type=module',
                        "--eval=import 'posta:intake-entry';",
                    )
                    assert set(environment) == {'CREDENTIALS_DIRECTORY','INVOCATION_ID','NODE_ENV','POSTA_INTAKE_ROLE','POSTA_INTAKE_SPOOL_FD','POSTA_AUTHORITY_V2_CHANNEL','POSTA_WITNESS_OBSERVE_FD','POSTA_COORDINATOR_ANCHOR_FD','SYSTEMD_EXEC_PID'}
                    assert 'NODE_OPTIONS' not in environment and 'LD_PRELOAD' not in environment
                    assert MODULE._identity(os.fstat(MODULE.FD_SPOOL)) == identity
                    assert MODULE._identity(os.fstat(MODULE.FD_MAIN)) == main_identity
                    assert MODULE._identity(os.fstat(MODULE.FD_MAIN_ANCHOR_PIN)) == anchor_identity
                    assert stat.S_ISSOCK(os.fstat(MODULE.FD_OPERATION_SCOPE).st_mode)
                    if with_migration:
                        assert MODULE._identity(os.fstat(9)) == source_identity
                        assert fcntl.fcntl(9, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY
                    if with_domain:
                        assert stat.S_ISSOCK(os.fstat(7).st_mode)
                        assert MODULE._identity(os.fstat(7))[:2] == domain_identity[:2]
                    assert stat.S_ISSOCK(os.fstat(MODULE.FD_WITNESS_OBSERVE_CHANNEL).st_mode)
                    assert MODULE._identity(os.fstat(MODULE.FD_AUTHORITY_V2_ANCHOR_PIN)) == anchor_identity
                    for forbidden in (18, 100):
                        try:
                            os.fstat(forbidden)
                        except OSError:
                            pass
                        else:
                            raise AssertionError(f'fd {forbidden} survived')
                    raise RuntimeError('execve reached')
                MODULE.os.execve = reached
                try:
                    MODULE._exec_contract(
                        contract, dfd, sfd, identity,
                        padding[0], MODULE._identity(os.fstat(padding[0])),
                        padding[1], MODULE._identity(os.fstat(padding[1])),
                        padding[2], MODULE._identity(os.fstat(padding[2])),
                        anchor_fd, anchor_identity,
                        anchor_pin_path=str(anchor),
                        anchor_pin_uid=os.geteuid(), anchor_pin_gid=os.getegid(),
                    )
                except RuntimeError as error:
                    assert str(error) == 'execve reached'
                else:
                    raise AssertionError('execve not reached')
                case.contract = None
                try: channel_peer.close()
                except OSError: pass
                try: witness_channel_peer.close()
                except OSError: pass
            finally:
                MODULE.os.execve = original_execve
                MODULE._start_authority_v2_channel = original_channel
                MODULE._start_witness_observe_channel = original_witness_channel
                case.tearDown()
            """
        )
        for with_domain in (False, True):
            for with_migration in (False, True):
                with self.subTest(domain=with_domain, migration=with_migration):
                    source = program.replace('__WITH_DOMAIN__', repr(with_domain)).replace('__WITH_MIGRATION__', repr(with_migration))
                    result = subprocess.run(
                        [sys.executable, "-c", source],
                        cwd=ROOT, text=True, capture_output=True,
                        env={**os.environ, "NODE_OPTIONS": "marker"},
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
