import importlib.util
import io
import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile
from threading import Barrier
import types
import unittest
from pathlib import Path
from unittest.mock import MagicMock, call, patch

spec = importlib.util.spec_from_file_location('posta_supervisor_bootstrap', Path(__file__).resolve().parents[1] / 'scripts/posta-supervisor-bootstrap.py')
bootstrap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bootstrap)


def candidate_role_policy():
    path = Path(__file__).resolve().parents[1] / 'infra/aws/candidates/paired/posta-role-policy.json'
    return bootstrap._validate_role_policy(json.loads(path.read_text(encoding='utf-8')))


ROLE_POLICY = candidate_role_policy()


def role_sandbox_properties(unit):
    data_paths = '/opt/posta/data /var/lib/posta-coordinator'
    read_write = data_paths if unit == 'posta-coordinator.service' else ''
    inaccessible = '' if unit == 'posta-coordinator.service' else data_paths
    return (
        'UMask=0077\nCapabilityBoundingSet=\nReadWritePaths=' + read_write + '\n' +
        'InaccessiblePaths=' + inaccessible + '\nPrivateTmp=yes\nPrivateDevices=yes\n' +
        'ProtectControlGroups=yes\nPrivateNetwork=yes\nProtectHome=yes\nProtectSystem=strict\n' +
        'NoNewPrivileges=yes\nRestrictAddressFamilies=AF_UNIX\n')


class BootstrapTest(unittest.TestCase):
    def test_recovery_containment_refuses_active_unit_before_claim(self):
        profile = types.SimpleNamespace(allowed_generation_units=('posta-intake-coordinator.service',),
            generation_slice_path=bootstrap.GENERATION_SLICE)
        with patch.object(bootstrap.sys, 'platform', 'linux'), \
                patch.object(bootstrap.os, 'geteuid', return_value=0), \
                patch.object(bootstrap, '_load_role_policy'), \
                patch.object(bootstrap.subprocess, 'run', return_value=types.SimpleNamespace(
                    stdout='LoadState=loaded\nActiveState=active\nMainPID=42\nControlPID=0\nControlGroup=/system.slice/system-posta.slice/posta-intake-coordinator.service\n')):
            with self.assertRaisesRegex(RuntimeError, 'recovery containment'):
                bootstrap.prove_recovery_containment(profile)

    def test_allowlisted_slice_rejects_unknown_group_before_role_observation(self):
        identity = ('boot', 'invocation', '7', bootstrap.GROUP)
        directory = types.SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_dev=1, st_ino=2)
        def observed(path, *args, **kwargs):
            return directory if path in (bootstrap.GENERATION_SLICE, 'rogue.service') else None
        with patch.object(bootstrap, 'identity', return_value=identity), \
                patch.object(bootstrap.os, 'open', return_value=9), \
                patch.object(bootstrap.os, 'close'), \
                patch.object(bootstrap.os, 'fstat', return_value=directory), \
                patch.object(bootstrap.os, 'stat', side_effect=observed), \
                patch.object(bootstrap.os, 'listdir', return_value=['rogue.service']):
            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap.inspect_allowlisted_generation(identity)

    def test_allowlisted_slice_observes_only_populated_fixed_roles(self):
        identity = ('boot', 'invocation', '7', bootstrap.GROUP)
        directory = types.SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_dev=1, st_ino=2)
        unit = bootstrap.ALLOWED_GENERATION_UNITS[0]
        def observed(path, *args, **kwargs):
            if path in (bootstrap.GENERATION_SLICE, unit): return directory
            raise AssertionError(path)
        with patch.object(bootstrap, 'identity', return_value=identity), \
                patch.object(bootstrap.os, 'open', side_effect=[9, 10]), \
                patch.object(bootstrap.os, 'close'), \
                patch.object(bootstrap.os, 'fstat', return_value=directory), \
                patch.object(bootstrap.os, 'stat', side_effect=observed), \
                patch.object(bootstrap.os, 'listdir', side_effect=[[unit], [unit]]), \
                patch.object(bootstrap, '_read_events', side_effect=['populated 1\n', '11\n', '11\n']), \
                patch.object(bootstrap, '_load_role_policy', return_value=(ROLE_POLICY, 'a' * 64)), \
                patch.object(bootstrap, '_verify_host_role_processes', return_value=True) as host_processes, \
                patch.object(bootstrap, '_role_identity', return_value=(unit, 11, 'a' * 32, '/expected')) as role:
            self.assertEqual(bootstrap.inspect_allowlisted_generation(identity), ((unit, 11, 'a' * 32, '/expected'),))
        role.assert_called_once_with(unit, cgroup_processes=frozenset((11,)), stopping=False,
                                     allow_starting=True, policy=ROLE_POLICY)
        host_processes.assert_called_once_with({unit: (11, '/system.slice/system-posta.slice/' + unit)})

    def test_allowlisted_slice_rejects_process_change_between_snapshots(self):
        identity = ('boot', 'invocation', '7', bootstrap.GROUP)
        directory = types.SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_dev=1, st_ino=2)
        unit = bootstrap.ALLOWED_GENERATION_UNITS[0]
        def observed(path, *args, **kwargs):
            if path in (bootstrap.GENERATION_SLICE, unit): return directory
            raise AssertionError(path)
        with patch.object(bootstrap, 'identity', return_value=identity), \
                patch.object(bootstrap.os, 'open', side_effect=[9, 10]), \
                patch.object(bootstrap.os, 'close'), \
                patch.object(bootstrap.os, 'fstat', return_value=directory), \
                patch.object(bootstrap.os, 'stat', side_effect=observed), \
                patch.object(bootstrap.os, 'listdir', return_value=[unit]), \
                patch.object(bootstrap, '_read_events', side_effect=['populated 1\n', '11\n', '11\n12\n']), \
                patch.object(bootstrap, '_load_role_policy', return_value=(ROLE_POLICY, 'a' * 64)), \
                patch.object(bootstrap, '_role_identity', return_value=(unit, 11, 'a' * 32, '/expected')):
            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap.inspect_allowlisted_generation(identity)

    def test_startup_settling_accepts_only_expected_additions_within_one_second(self):
        units = {'app.service', 'witness.service'}
        first = {'app.service'}
        partial = {'app.service': frozenset((11,))}
        previous = {**partial, 'witness.service': frozenset((12,))}
        stable = {**partial, 'witness.service': frozenset((13,))}
        with patch.object(bootstrap, '_slice_directories', return_value=units) as scan, patch.object(
                bootstrap, '_starting_population', side_effect=[partial, previous, stable, stable]), patch.object(
                bootstrap.time, 'sleep') as sleep:
            self.assertEqual(bootstrap._settle_starting_groups(4, first, units), units)
            self.assertEqual(scan.call_args_list, [call(4)] * 4)
            self.assertEqual(sleep.call_count, 4)
        readiness = iter((False, True, True))
        with patch.object(bootstrap, '_slice_directories', return_value=units), patch.object(
                bootstrap, '_starting_population', return_value=stable), patch.object(
                bootstrap.time, 'sleep') as sleep:
            self.assertEqual(bootstrap._settle_starting_groups(4, first, units, lambda _: next(readiness)), units)
            self.assertEqual(sleep.call_count, 3)
        with patch.object(bootstrap, '_slice_directories', return_value=first) as scan, patch.object(
                bootstrap.time, 'sleep'), patch.object(bootstrap.time, 'monotonic', side_effect=[0, .1, 1]):
            self.assertEqual(bootstrap._settle_starting_groups(4, first, units), first)
            scan.assert_called_once()
        for observed in (set(), {'witness.service'}, {'app.service', 'other.service'}):
            with self.subTest(observed=observed), patch.object(
                    bootstrap, '_slice_directories', return_value=observed), patch.object(
                    bootstrap.time, 'sleep'), self.assertRaises(RuntimeError):
                bootstrap._settle_starting_groups(4, first, units)

    def test_parallel_role_inspections_join_before_host_and_reject_process_drift(self):
        identity = ('boot', 'invocation', '7', bootstrap.GROUP)
        units = ('first.service', 'second.service')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for index, unit in enumerate(units):
                (root / unit).mkdir()
                (root / unit / 'cgroup.events').write_text('populated 1\n')
                (root / unit / 'cgroup.procs').write_text(f'{11 + index}\n')
            for fault in ('none', 'replaced', 'failed'):
                with self.subTest(fault=fault):
                    barrier = Barrier(2, timeout=5)
                    checked = []
                    def role(unit, **kwargs):
                        barrier.wait()
                        checked.append(unit)
                        if unit == units[1]:
                            if fault == 'failed':
                                raise RuntimeError('process unavailable')
                            if fault == 'replaced':
                                (root / unit / 'cgroup.procs').write_text('99\n')
                        return (unit, next(iter(kwargs['cgroup_processes'])))
                    profile = types.SimpleNamespace(
                        generation_slice_path=root, allowed_generation_units=units,
                        role_identity=role, load_policy=lambda _: ROLE_POLICY)
                    with patch.object(bootstrap, 'identity', return_value=identity), patch.object(
                            bootstrap, '_verify_host_role_processes') as host:
                        if fault == 'none':
                            self.assertEqual(bootstrap.inspect_allowlisted_generation(
                                identity, profile=profile, require_all=True), ((units[0], 11), (units[1], 12)))
                            host.assert_called_once()
                        else:
                            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                                bootstrap.inspect_allowlisted_generation(identity, profile=profile, require_all=True)
                            host.assert_not_called()
                        self.assertEqual(sorted(checked), list(units))

    def test_egress_child_appearing_between_snapshots_fails_and_logs_unit_and_counts(self):
        identity = ('boot', 'invocation', '7', bootstrap.GROUP)
        unit = 'posta-witness-egress-main.service'
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / unit).mkdir()
            (root / unit / 'cgroup.events').write_text('populated 1\n')
            (root / unit / 'cgroup.procs').write_text('11\n')

            def role(name, **kwargs):
                self.assertEqual(kwargs['cgroup_processes'], frozenset((11,)))
                (root / name / 'cgroup.procs').write_text('11\n12\n')
                return (name, 11)

            profile = types.SimpleNamespace(
                generation_slice_path=root, allowed_generation_units=(unit,),
                role_identity=role, load_policy=lambda _: ROLE_POLICY)
            with patch.object(bootstrap, 'identity', return_value=identity), patch.object(
                    bootstrap, '_verify_host_role_processes') as host, patch.object(
                    bootstrap.sys, 'stderr', new_callable=io.StringIO) as stderr, \
                    self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap.inspect_allowlisted_generation(identity, profile=profile, require_all=True)
            host.assert_not_called()
            self.assertIn(f'unit={unit} before=1 after=2', stderr.getvalue())

    def test_allowlisted_role_accepts_only_exact_control_pid_during_bounded_startup(self):
        unit = bootstrap.ALLOWED_GENERATION_UNITS[-1]
        group = '/system.slice/system-posta.slice/' + unit
        user, role_group = bootstrap.ROLE_UNIT_IDENTITY[unit]
        response = types.SimpleNamespace(stdout=(
            'MainPID=0\nControlPID=123\nControlGroup=' + group + '\n' +
            'InvocationID=' + 'a' * 32 + '\nActiveState=activating\nRestart=no\n' +
            'LoadState=loaded\nFragmentPath=/etc/systemd/system/' + unit + '\nDropInPaths=\n' +
            'NeedDaemonReload=no\nUser=' + user + '\nGroup=' + role_group + '\nSlice=system-posta.slice\n' +
            role_sandbox_properties(unit)))
        with patch.object(bootstrap.sys, 'platform', 'linux'), \
                patch.object(bootstrap.os, 'geteuid', return_value=0), \
                patch.object(bootstrap.subprocess, 'run', return_value=response), \
                patch.object(bootstrap, '_load_role_policy', return_value=(ROLE_POLICY, 'a' * 64)), \
                patch.object(bootstrap, '_effective_role_commands', return_value=ROLE_POLICY['units'][unit]), \
                patch.object(Path, 'read_text', return_value='0::' + group + '\n'):
            self.assertIsNone(bootstrap._role_identity(unit, cgroup_processes=frozenset((123,)),
                                                       allow_starting=True))
            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap._role_identity(unit, cgroup_processes=frozenset((123,)))
            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap._role_identity(unit, cgroup_processes=frozenset((123, 124)),
                                         allow_starting=True)
        with patch.object(bootstrap.sys, 'platform', 'linux'), \
                patch.object(bootstrap.os, 'geteuid', return_value=0), \
                patch.object(bootstrap.subprocess, 'run', return_value=response), \
                patch.object(bootstrap, '_load_role_policy', return_value=(ROLE_POLICY, 'a' * 64)), \
                patch.object(bootstrap, '_effective_role_commands', return_value=ROLE_POLICY['units'][unit]), \
                patch.object(Path, 'read_text', return_value='0::/other\n'):
            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap._role_identity(unit, cgroup_processes=frozenset((123,)),
                                         allow_starting=True)

    def test_allowlisted_role_rejects_alternate_fragment_identity_or_dropin(self):
        unit = bootstrap.ALLOWED_GENERATION_UNITS[0]
        group = '/system.slice/system-posta.slice/' + unit
        user, role_group = bootstrap.ROLE_UNIT_IDENTITY[unit]
        base = (
            'MainPID=123\nControlPID=0\nControlGroup=' + group + '\n' +
            'InvocationID=' + 'a' * 32 + '\nActiveState=active\nRestart=no\n' +
            'LoadState=loaded\nFragmentPath=/etc/systemd/system/' + unit + '\nDropInPaths=\n' +
            'NeedDaemonReload=no\nUser=' + user + '\nGroup=' + role_group + '\nSlice=system-posta.slice\n' +
            role_sandbox_properties(unit))
        changes = (
            ('FragmentPath=/etc/systemd/system/' + unit, 'FragmentPath=/run/systemd/system/' + unit),
            ('DropInPaths=', 'DropInPaths=/etc/systemd/system/' + unit + '.d/override.conf'),
            ('NeedDaemonReload=no', 'NeedDaemonReload=yes'),
            ('User=' + user, 'User=root'),
            ('Group=' + role_group, 'Group=root'),
            ('Slice=system-posta.slice', 'Slice=system.slice'),
        )
        for old, new in changes:
            with self.subTest(change=new), \
                    patch.object(bootstrap.sys, 'platform', 'linux'), \
                    patch.object(bootstrap.os, 'geteuid', return_value=0), \
                    patch.object(bootstrap.subprocess, 'run', return_value=types.SimpleNamespace(stdout=base.replace(old, new))), \
                    patch.object(bootstrap, '_load_role_policy', return_value=(ROLE_POLICY, 'a' * 64)), \
                    patch.object(bootstrap, '_effective_role_commands', return_value=ROLE_POLICY['units'][unit]), \
                    patch.object(Path, 'read_text', return_value='0::' + group + '\n'):
                with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                    bootstrap._role_identity(unit, cgroup_processes=frozenset((123,)))

    def test_allowlisted_role_rejects_weakened_effective_sandbox(self):
        unit = bootstrap.ALLOWED_GENERATION_UNITS[0]
        group = '/system.slice/system-posta.slice/' + unit
        user, role_group = bootstrap.ROLE_UNIT_IDENTITY[unit]
        base = (
            'MainPID=123\nControlPID=0\nControlGroup=' + group + '\n' +
            'InvocationID=' + 'a' * 32 + '\nActiveState=active\nRestart=no\n' +
            'LoadState=loaded\nFragmentPath=/etc/systemd/system/' + unit + '\nDropInPaths=\n' +
            'NeedDaemonReload=no\nUser=' + user + '\nGroup=' + role_group + '\nSlice=system-posta.slice\n' +
            role_sandbox_properties(unit))
        changes = (
            ('UMask=0077', 'UMask=0022'),
            ('CapabilityBoundingSet=', 'CapabilityBoundingSet=cap_net_raw'),
            ('ReadWritePaths=' + bootstrap._ROLE_DATA_PATHS, 'ReadWritePaths=/'),
            ('PrivateTmp=yes', 'PrivateTmp=no'),
            ('PrivateDevices=yes', 'PrivateDevices=no'),
            ('ProtectControlGroups=yes', 'ProtectControlGroups=no'),
            ('PrivateNetwork=yes', 'PrivateNetwork=no'),
            ('ProtectHome=yes', 'ProtectHome=no'),
            ('ProtectSystem=strict', 'ProtectSystem=no'),
            ('NoNewPrivileges=yes', 'NoNewPrivileges=no'),
            ('RestrictAddressFamilies=AF_UNIX', 'RestrictAddressFamilies=AF_UNIX AF_INET'),
        )
        for old, new in changes:
            with self.subTest(change=new), \
                    patch.object(bootstrap.sys, 'platform', 'linux'), \
                    patch.object(bootstrap.os, 'geteuid', return_value=0), \
                    patch.object(bootstrap.subprocess, 'run', return_value=types.SimpleNamespace(stdout=base.replace(old, new))), \
                    patch.object(bootstrap, '_load_role_policy', return_value=(ROLE_POLICY, 'a' * 64)), \
                    patch.object(bootstrap, '_effective_role_commands', return_value=ROLE_POLICY['units'][unit]), \
                    patch.object(Path, 'read_text', return_value='0::' + group + '\n'):
                with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                    bootstrap._role_identity(unit, cgroup_processes=frozenset((123,)))

    def test_allowlisted_role_rejects_effective_command_or_hook_not_in_root_policy(self):
        unit = bootstrap.ALLOWED_GENERATION_UNITS[0]
        group = '/system.slice/system-posta.slice/' + unit
        user, role_group = bootstrap.ROLE_UNIT_IDENTITY[unit]
        response = types.SimpleNamespace(stdout=(
            'MainPID=123\nControlPID=0\nControlGroup=' + group + '\n' +
            'InvocationID=' + 'a' * 32 + '\nActiveState=active\nRestart=no\n' +
            'LoadState=loaded\nFragmentPath=/etc/systemd/system/' + unit + '\nDropInPaths=\n' +
            'NeedDaemonReload=no\nUser=' + user + '\nGroup=' + role_group + '\nSlice=system-posta.slice\n' +
            role_sandbox_properties(unit)))
        unexpected = {hook: tuple(entries) for hook, entries in ROLE_POLICY['units'][unit].items()}
        unexpected['ExecStartPost'] = (('/usr/bin/touch', ('/usr/bin/touch', '/tmp/unsafe'), False),)
        with patch.object(bootstrap.sys, 'platform', 'linux'), \
                patch.object(bootstrap.os, 'geteuid', return_value=0), \
                patch.object(bootstrap.subprocess, 'run', return_value=response), \
                patch.object(bootstrap, '_load_role_policy', return_value=(ROLE_POLICY, 'a' * 64)), \
                patch.object(bootstrap, '_effective_role_commands', return_value=unexpected), \
                patch.object(Path, 'read_text', return_value='0::' + group + '\n'):
            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap._role_identity(unit, cgroup_processes=frozenset((123,)))

    def test_allowlisted_role_rejects_additional_processes_after_convergence(self):
        unit = bootstrap.ALLOWED_GENERATION_UNITS[0]
        group = '/system.slice/system-posta.slice/' + unit
        user, role_group = bootstrap.ROLE_UNIT_IDENTITY[unit]
        response = types.SimpleNamespace(stdout=(
            'MainPID=123\nControlPID=0\nControlGroup=' + group + '\n' +
            'InvocationID=' + 'a' * 32 + '\nActiveState=active\nRestart=no\n' +
            'LoadState=loaded\nFragmentPath=/etc/systemd/system/' + unit + '\nDropInPaths=\n' +
            'NeedDaemonReload=no\nUser=' + user + '\nGroup=' + role_group + '\nSlice=system-posta.slice\n' +
            role_sandbox_properties(unit)))
        common = (
            patch.object(bootstrap.sys, 'platform', 'linux'),
            patch.object(bootstrap.os, 'geteuid', return_value=0),
            patch.object(bootstrap.subprocess, 'run', return_value=response),
            patch.object(bootstrap, '_load_role_policy', return_value=(ROLE_POLICY, 'a' * 64)),
            patch.object(bootstrap, '_effective_role_commands', return_value=ROLE_POLICY['units'][unit]),
            patch.object(Path, 'read_text', return_value='0::' + group + '\n'),
        )
        for context in common: context.start()
        try:
            self.assertEqual(bootstrap._role_identity(unit, cgroup_processes=frozenset((123,))),
                             (unit, 123, 'a' * 32, group))
            for processes in (frozenset((123, 124)), frozenset((124,))):
                with self.subTest(processes=processes), self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                    bootstrap._role_identity(unit, cgroup_processes=processes)
        finally:
            for context in reversed(common): context.stop()

    def test_cgroup_process_snapshot_is_exact_and_bounded(self):
        self.assertEqual(bootstrap._parse_cgroup_processes('123\n456\n'), frozenset((123, 456)))
        for value in ('', '0\n', '1\n', '01\n', '123\n123\n', 'abc\n', '2\n' * 2050):
            with self.subTest(value=value[:20]), self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap._parse_cgroup_processes(value)

    def test_host_role_process_scan_accepts_only_the_expected_pid_and_cgroup(self):
        units = bootstrap.ALLOWED_GENERATION_UNITS
        uids = {bootstrap.ROLE_UNIT_IDENTITY[unit][0]: 2001 + index for index, unit in enumerate(units)}
        expected = {}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for index, unit in enumerate(units):
                pid = 301 + index
                group = '/system.slice/system-posta.slice/' + unit
                expected[unit] = (pid, group)
                process = root / str(pid)
                process.mkdir()
                uid = uids[bootstrap.ROLE_UNIT_IDENTITY[unit][0]]
                (process / 'status').write_text(f'Name:\tfixture\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\n', encoding='ascii')
                (process / 'cgroup').write_text('0::' + group + '\n', encoding='ascii')
            lookup = lambda user: types.SimpleNamespace(pw_uid=uids[user])
            self.assertTrue(bootstrap._verify_host_role_processes(expected, proc_root=root, user_lookup=lookup))

            rogue = root / '999'
            rogue.mkdir()
            uid = uids[bootstrap.ROLE_UNIT_IDENTITY[units[0]][0]]
            (rogue / 'status').write_text(f'Uid:\t{uid}\t{uid}\t{uid}\t{uid}\n', encoding='ascii')
            (rogue / 'cgroup').write_text('0::/system.slice/rogue.service\n', encoding='ascii')
            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap._verify_host_role_processes(expected, proc_root=root, user_lookup=lookup)

    def test_host_role_process_scan_rejects_missing_role_mixed_uid_and_malformed_status(self):
        units = bootstrap.ALLOWED_GENERATION_UNITS
        uids = {bootstrap.ROLE_UNIT_IDENTITY[unit][0]: 2101 + index for index, unit in enumerate(units)}
        lookup = lambda user: types.SimpleNamespace(pw_uid=uids[user])
        unit = units[0]
        group = '/system.slice/system-posta.slice/' + unit
        expected = {unit: (401, group)}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            process = root / '401'; process.mkdir()
            uid = uids[bootstrap.ROLE_UNIT_IDENTITY[unit][0]]
            status = process / 'status'; cgroup = process / 'cgroup'
            status.write_text(f'Uid:\t{uid}\t{uid}\t{uid}\t{uid}\n', encoding='ascii')
            cgroup.write_text('0::' + group + '\n', encoding='ascii')
            self.assertTrue(bootstrap._verify_host_role_processes(expected, proc_root=root, user_lookup=lookup))
            status.write_text(f'Uid:\t{uid}\t0\t{uid}\t{uid}\n', encoding='ascii')
            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap._verify_host_role_processes(expected, proc_root=root, user_lookup=lookup)
            status.write_text('Uid:\tnot-a-number\n', encoding='ascii')
            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap._verify_host_role_processes(expected, proc_root=root, user_lookup=lookup)
            status.write_text(f'Uid:\t{uid}\t{uid}\t{uid}\t{uid}\n', encoding='ascii')
            process.rename(root / '402')
            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap._verify_host_role_processes(expected, proc_root=root, user_lookup=lookup)

    def test_role_policy_schema_rejects_unknown_units_commands_and_ignored_failures(self):
        source = json.loads((Path(__file__).resolve().parents[1] / 'infra/aws/candidates/paired/posta-role-policy.json').read_text())
        cases = []
        extra = json.loads(json.dumps(source)); extra['units']['rogue.service'] = extra['units'][bootstrap.ALLOWED_GENERATION_UNITS[0]]; cases.append(extra)
        relative = json.loads(json.dumps(source)); relative['units'][bootstrap.ALLOWED_GENERATION_UNITS[0]]['ExecStart'][0]['path'] = 'python3'; cases.append(relative)
        ignored = json.loads(json.dumps(source)); ignored['units'][bootstrap.ALLOWED_GENERATION_UNITS[0]]['ExecStart'][0]['ignoreFailure'] = True; cases.append(ignored)
        hook = json.loads(json.dumps(source)); hook['units'][bootstrap.ALLOWED_GENERATION_UNITS[0]]['ExecStartPost'] = [{'path': '/bin/true', 'argv': ['/bin/true'], 'ignoreFailure': False}] * 5; cases.append(hook)
        missing = json.loads(json.dumps(source)); missing['artifacts'].pop(next(iter(missing['artifacts']))); cases.append(missing)
        unpinned = json.loads(json.dumps(source)); unpinned['artifacts'][next(iter(unpinned['artifacts']))] = '0' * 64; cases.append(unpinned)
        extra_artifact = json.loads(json.dumps(source)); extra_artifact['artifacts']['/opt/posta-runtime/roles/extra.py'] = 'a' * 64; cases.append(extra_artifact)
        missing_fragment = json.loads(json.dumps(source)); missing_fragment['fragments'].pop(bootstrap.ALLOWED_GENERATION_UNITS[0]); cases.append(missing_fragment)
        extra_fragment = json.loads(json.dumps(source)); extra_fragment['fragments']['rogue.service'] = 'a' * 64; cases.append(extra_fragment)
        zero_fragment = json.loads(json.dumps(source)); zero_fragment['fragments'][bootstrap.ALLOWED_GENERATION_UNITS[0]] = '0' * 64; cases.append(zero_fragment)
        for payload in cases:
            with self.subTest(payload=list(payload['units'])), self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap._validate_role_policy(payload)

    def test_effective_command_parser_accepts_typed_arrays_and_rejects_malformed_output(self):
        unit = bootstrap.ALLOWED_GENERATION_UNITS[0]
        expected = ROLE_POLICY['units'][unit]
        lines = []
        for hook in bootstrap._SERVICE_HOOKS:
            entries = [[path, list(argv), ignored, 0, 0, 0, 0, 0, 0, 0]
                       for path, argv, ignored in expected[hook]]
            lines.append(json.dumps({'type': 'a(sasbttttuii)', 'data': entries}))
        with patch.object(bootstrap.subprocess, 'run', return_value=types.SimpleNamespace(stdout='\n'.join(lines) + '\n')):
            self.assertEqual(bootstrap._effective_role_commands(unit), expected)
        malformed = lines[:-1] + [json.dumps({'type': 's', 'data': []})]
        with patch.object(bootstrap.subprocess, 'run', return_value=types.SimpleNamespace(stdout='\n'.join(malformed) + '\n')):
            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap._effective_role_commands(unit)

    def test_role_artifact_digest_uses_protected_descriptor_and_rejects_changed_bytes(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(bootstrap, '_OWNER', os.getuid()):
            root = Path(directory)
            artifact = root / 'roles' / 'role.py'
            artifact.parent.mkdir(mode=0o700)
            artifact.write_bytes(b'print("pinned")\n')
            artifact.chmod(0o500)
            digest = hashlib.sha256(artifact.read_bytes()).hexdigest()
            root_fd = os.open(root, bootstrap._DIR_FLAGS)
            try:
                self.assertTrue(bootstrap._verify_role_artifacts_from(root_fd, {'/roles/role.py': digest}))
                artifact.chmod(0o600)
                artifact.write_bytes(b'print("changed")\n')
                artifact.chmod(0o500)
                with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                    bootstrap._verify_role_artifacts_from(root_fd, {'/roles/role.py': digest})
            finally:
                os.close(root_fd)

    def test_role_fragment_digest_uses_fixed_protected_paths_and_rejects_changed_bytes(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(bootstrap, '_OWNER', os.getuid()):
            root = Path(directory)
            fragments = {}
            for unit in bootstrap.PINNED_UNIT_FRAGMENTS:
                target = root / 'etc' / 'systemd' / 'system' / unit
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(('unit:' + unit + '\n').encode())
                target.chmod(0o600)
                fragments[unit] = hashlib.sha256(target.read_bytes()).hexdigest()
            root_fd = os.open(root, bootstrap._DIR_FLAGS)
            try:
                self.assertTrue(bootstrap._verify_role_fragments_from(root_fd, fragments))
                changed = root / 'etc' / 'systemd' / 'system' / bootstrap.PINNED_UNIT_FRAGMENTS[-1]
                changed.write_bytes(b'changed\n')
                with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                    bootstrap._verify_role_fragments_from(root_fd, fragments)
            finally:
                os.close(root_fd)

    def test_supervisor_chain_manifest_pins_interpreter_entry_bootstrap_and_ledger(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(bootstrap, '_OWNER', os.getuid()):
            root = Path(directory)
            paths = (*bootstrap._SUPERVISOR_SOURCES, *bootstrap._CONTROL_FRAGMENTS, '/usr/bin/python3.11')
            for path in paths:
                target = root / path[1:]
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(('pinned:' + path + '\n').encode())
                target.chmod(0o500)
            manifest_path = root / '/'.join(bootstrap._INTEGRITY_PARTS)
            manifest_path.parent.mkdir(parents=True, exist_ok=True)
            payload = {
                'version': 1,
                'interpreter': {
                    'path': '/usr/bin/python3.11',
                    'sha256': hashlib.sha256((root / 'usr/bin/python3.11').read_bytes()).hexdigest(),
                },
                'sources': {
                    path: hashlib.sha256((root / path[1:]).read_bytes()).hexdigest()
                    for path in bootstrap._SUPERVISOR_SOURCES
                },
                'fragments': {
                    path: hashlib.sha256((root / path[1:]).read_bytes()).hexdigest()
                    for path in bootstrap._CONTROL_FRAGMENTS
                },
            }
            manifest_path.write_text(json.dumps(payload), encoding='utf-8')
            manifest_path.chmod(0o400)
            root_fd = os.open(root, bootstrap._DIR_FLAGS)
            try:
                self.assertEqual(bootstrap._verify_supervisor_chain_from(root_fd),
                                 bootstrap._validate_integrity_manifest(payload))
                ledger = root / bootstrap._SUPERVISOR_SOURCES[-1][1:]
                ledger.chmod(0o600)
                ledger.write_bytes(b'changed\n')
                ledger.chmod(0o500)
                with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                    bootstrap._verify_supervisor_chain_from(root_fd)
            finally:
                os.close(root_fd)

    def test_supervisor_chain_manifest_rejects_missing_extra_or_zero_pins(self):
        payload = {
            'version': 1,
            'interpreter': {'path': '/usr/bin/python3.11', 'sha256': 'a' * 64},
            'sources': {path: 'b' * 64 for path in bootstrap._SUPERVISOR_SOURCES},
            'fragments': {path: 'c' * 64 for path in bootstrap._CONTROL_FRAGMENTS},
        }
        cases = []
        missing = json.loads(json.dumps(payload)); missing['sources'].pop(bootstrap._SUPERVISOR_SOURCES[0]); cases.append(missing)
        extra = json.loads(json.dumps(payload)); extra['sources']['/opt/extra.py'] = 'c' * 64; cases.append(extra)
        zero = json.loads(json.dumps(payload)); zero['interpreter']['sha256'] = '0' * 64; cases.append(zero)
        relative = json.loads(json.dumps(payload)); relative['interpreter']['path'] = 'python3'; cases.append(relative)
        for candidate in cases:
            with self.subTest(candidate=candidate), self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap._validate_integrity_manifest(candidate)

    def test_allowlisted_slice_requires_every_populated_role_for_watchdog(self):
        identity = ('boot', 'invocation', '7', bootstrap.GROUP)
        directory = types.SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_dev=1, st_ino=2)
        unit = bootstrap.ALLOWED_GENERATION_UNITS[0]
        with patch.object(bootstrap, 'identity', return_value=identity), \
                patch.object(bootstrap.os, 'open', return_value=9), \
                patch.object(bootstrap.os, 'close'), \
                patch.object(bootstrap.os, 'fstat', return_value=directory), \
                patch.object(bootstrap.os, 'stat', return_value=directory), \
                patch.object(bootstrap.os, 'listdir', return_value=[unit]):
            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap.inspect_allowlisted_generation(identity, require_all=True)

    def test_allowlisted_lifecycle_notifies_only_after_pin_and_retires_on_stop(self):
        identity = ('boot', 'invocation', '7', bootstrap.GROUP)
        stop = MagicMock()
        stop.is_set.return_value = False
        stop.wait.side_effect = [False, True]
        pin = MagicMock(); pin.check.return_value = True
        notify = MagicMock(return_value=True)
        with patch.object(bootstrap, 'identity', return_value=identity), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_pin_generation', return_value=pin), \
                patch.object(bootstrap, 'inspect_allowlisted_generation', return_value=()) as inspect, \
                patch.object(bootstrap, '_retire_slice_if_present', return_value=True) as retire:
            self.assertEqual(bootstrap.supervise_allowlisted(stop, notify, interval=.1),
                             {'stopped': True, 'admission': False, 'ack': False, 'send': False})
        self.assertEqual(notify.call_args_list, [
            call('READY=1\nSTATUS=authority and application admission remain closed'),
            call('WATCHDOG=1')])
        self.assertIn(call(identity, require_all=False), inspect.call_args_list)
        self.assertEqual(inspect.call_args_list[-1], call(identity, stopping=True))
        retire.assert_called_once_with(identity)
        pin.close.assert_called_once()

    def test_allowlisted_lifecycle_allows_bounded_partial_start_then_requires_all_roles(self):
        identity = ('boot', 'invocation', '7', bootstrap.GROUP)
        stop = MagicMock(); stop.is_set.return_value = False
        stop.wait.side_effect = [False, False, False, True]
        pin = MagicMock(); pin.check.return_value = True
        notify = MagicMock(return_value=True)
        partial = (('posta-coordinator.service', 11, 'a' * 32, '/coordinator'),)
        complete = tuple((unit, 11 + index, chr(97 + index) * 32, '/' + unit)
                         for index, unit in enumerate(bootstrap.ALLOWED_GENERATION_UNITS))
        with patch.object(bootstrap, 'identity', return_value=identity), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_pin_generation', return_value=pin), \
                patch.object(bootstrap, 'inspect_allowlisted_generation', side_effect=[(), partial, complete, complete, complete]) as inspect, \
                patch.object(bootstrap, '_retire_slice_if_present', return_value=False), \
                patch.object(bootstrap.time, 'monotonic', side_effect=[100, 101]):
            self.assertEqual(bootstrap.supervise_allowlisted(stop, notify, interval=1, startup_timeout=5),
                             {'stopped': True, 'admission': False, 'ack': False, 'send': False})
        self.assertEqual(inspect.call_args_list, [
            call(identity),
            call(identity, require_all=False),
            call(identity, require_all=False),
            call(identity, require_all=True),
            call(identity, stopping=True),
        ])
        self.assertEqual(notify.call_count, 4)
        self.assertEqual(stop.wait.call_args_list, [call(0), call(1), call(1), call(1)])

    def test_allowlisted_lifecycle_expires_partial_startup_and_retires(self):
        identity = ('boot', 'invocation', '7', bootstrap.GROUP)
        stop = MagicMock(); stop.is_set.return_value = False; stop.wait.return_value = False
        pin = MagicMock(); pin.check.return_value = True
        notify = MagicMock(return_value=True)
        with patch.object(bootstrap, 'identity', return_value=identity), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_pin_generation', return_value=pin), \
                patch.object(bootstrap, 'inspect_allowlisted_generation', return_value=()) as inspect, \
                patch.object(bootstrap, '_note_reconciliation', return_value=True), \
                patch.object(bootstrap, '_retire_slice_if_present', return_value=False) as retire, \
                patch.object(bootstrap.time, 'monotonic', side_effect=[100, 101, 103]):
            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap.supervise_allowlisted(stop, notify, interval=1, startup_timeout=2)
        self.assertEqual(notify.call_args_list, [
            call('READY=1\nSTATUS=authority and application admission remain closed'),
            call('WATCHDOG=1'),
        ])
        self.assertEqual(inspect.call_args_list, [call(identity), call(identity, require_all=False), call(identity, require_all=False)])
        retire.assert_called_once_with(identity)
        pin.close.assert_called_once()

    def test_allowlisted_lifecycle_rejects_unbounded_or_invalid_startup_window(self):
        stop = MagicMock()
        for interval, timeout in [(1, 0), (1, 26), (2, 1), (True, 20), (1, True), (1, float('nan'))]:
            with self.subTest(interval=interval, timeout=timeout), self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap.supervise_allowlisted(stop, MagicMock(), interval=interval, startup_timeout=timeout)

    def test_allowlisted_lifecycle_notification_failure_records_reconciliation_and_retires(self):
        identity = ('boot', 'invocation', '7', bootstrap.GROUP)
        stop = MagicMock(); stop.is_set.return_value = False
        pin = MagicMock(); pin.check.return_value = True
        with patch.object(bootstrap, 'identity', return_value=identity), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_pin_generation', return_value=pin), \
                patch.object(bootstrap, 'inspect_allowlisted_generation', return_value=()), \
                patch.object(bootstrap, '_note_reconciliation', return_value=True) as note, \
                patch.object(bootstrap, '_retire_slice_if_present', return_value=False) as retire:
            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap.supervise_allowlisted(stop, MagicMock(return_value=False))
        note.assert_called_once()
        retire.assert_called_once_with(identity)
        pin.close.assert_called_once()

    def test_v2_preflight_rejects_legacy_before_record_or_retire(self):
        identity = ('boot', 'invocation', '7', bootstrap.GROUP)
        stop = MagicMock(); stop.is_set.return_value = False
        profile = MagicMock()
        with patch.object(bootstrap, 'identity', return_value=identity), \
                patch.object(bootstrap, 'inspect_allowlisted_generation', side_effect=RuntimeError('supervisor unavailable')) as inspect, \
                patch.object(bootstrap, 'prepare') as prepare, \
                patch.object(bootstrap, '_retire_slice_if_present') as retire:
            with self.assertRaisesRegex(RuntimeError, 'supervisor unavailable'):
                bootstrap.supervise_allowlisted(stop, MagicMock(), profile=profile)
        inspect.assert_called_once_with(identity, profile=profile)
        prepare.assert_not_called()
        retire.assert_not_called()

    def test_scope_close_failure_still_contains_slice_before_releasing_pin(self):
        identity = ('boot', 'invocation', '7', bootstrap.GROUP)
        events = []
        stop = MagicMock(); stop.is_set.return_value = False; stop.wait.return_value = True
        pin = MagicMock(); pin.check.return_value = True
        pin.close.side_effect = lambda: events.append('pin-close')
        scope = MagicMock()
        def fail_close():
            events.append('scope-close')
            raise RuntimeError('close failed')
        scope.close.side_effect = fail_close
        profile = types.SimpleNamespace(operation_scope_server_class=MagicMock(return_value=scope))
        with patch.object(bootstrap, 'identity', return_value=identity), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_pin_generation', return_value=pin), \
                patch.object(bootstrap, 'inspect_allowlisted_generation', return_value=()), \
                patch.object(bootstrap, '_retire_slice_if_present', side_effect=lambda _: events.append('retire')):
            with self.assertRaisesRegex(RuntimeError, 'close failed'):
                bootstrap.supervise_allowlisted(stop, MagicMock(return_value=True), profile=profile)
        self.assertEqual(events, ['scope-close', 'retire', 'pin-close'])

    def test_role_inspection_duration_counts_toward_the_next_poll_without_extra_heartbeat(self):
        identity = ('boot', 'invocation', '7', bootstrap.GROUP)
        role = ('posta-intake-coordinator.service', 11, 'a' * 32, '/coordinator')
        stop = MagicMock()
        stop.is_set.return_value = False
        stop.wait.side_effect = [False, False, True]
        pin = MagicMock()
        pin.check.return_value = True
        notify = MagicMock(return_value=True)
        profile = types.SimpleNamespace(
            operation_scope_server_class=MagicMock(), allowed_generation_units=(role[0],))
        with patch.object(bootstrap, 'identity', return_value=identity), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_pin_generation', return_value=pin), \
                patch.object(bootstrap, 'inspect_allowlisted_generation', side_effect=[(), (), (role,), (role,), ()]), \
                patch.object(bootstrap.time, 'monotonic_ns', side_effect=[0, 250000000, 1000000000, 2100000000]), \
                patch.object(bootstrap, '_retire_slice_if_present'):
            bootstrap.supervise_allowlisted(stop, notify, profile=profile)
        self.assertEqual(stop.wait.call_args_list, [call(0), call(.75), call(0)])
        self.assertEqual(notify.call_count, 5)
        self.assertEqual(notify.call_args_list[1:], [call('WATCHDOG=1')] * 4)

    def test_scope_watchdog_checkpoint_requires_inspection_and_never_masks_scope_failure(self):
        identity = ('boot', 'invocation', '7', bootstrap.GROUP)
        role = ('posta-intake-coordinator.service', 11, 'a' * 32, '/coordinator')
        for failed_stage in ('outer-inspection', 'scope-inspection'):
            with self.subTest(failed_stage=failed_stage):
                events = []
                stop = MagicMock(); stop.is_set.return_value = False; stop.wait.return_value = False
                pin = MagicMock(); pin.check.return_value = True
                pin.close.side_effect = lambda: events.append('pin-close')
                scope = MagicMock()
                def poll(**kwargs):
                    events.append('scope-poll')
                    raise RuntimeError('scope inspection failed')
                scope.poll.side_effect = poll
                scope.close.side_effect = lambda: events.append('scope-close')
                profile = types.SimpleNamespace(
                    operation_scope_server_class=MagicMock(return_value=scope),
                    allowed_generation_units=(role[0],))
                scans = [(), (), RuntimeError('outer inspection failed') if failed_stage == 'outer-inspection' else (role,)]
                def notify(message):
                    events.append(message)
                    return True
                with patch.object(bootstrap, 'identity', return_value=identity), \
                        patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                        patch.object(bootstrap, '_pin_generation', return_value=pin), \
                        patch.object(bootstrap, 'inspect_allowlisted_generation', side_effect=scans), \
                        patch.object(bootstrap, '_note_reconciliation', return_value=True) as note, \
                        patch.object(bootstrap, '_retire_slice_if_present', side_effect=lambda _: events.append('retire')):
                    with self.assertRaisesRegex(RuntimeError, 'inspection failed'):
                        bootstrap.supervise_allowlisted(stop, notify, profile=profile)
                note.assert_called_once()
                ready = 'READY=1\nSTATUS=authority and application admission remain closed'
                expected = [ready]
                if failed_stage == 'scope-inspection':
                    expected += ['WATCHDOG=1', 'scope-poll']
                expected += ['scope-close', 'retire', 'pin-close']
                self.assertEqual(events, expected)

    def test_event_read_is_bounded_and_refuses_symlink(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'events'
            target.write_bytes(b'x' * 4097)
            with self.assertRaises(RuntimeError): bootstrap._read_events(target)
            target.write_bytes(b'populated 0\n')
            link = Path(directory) / 'link'
            link.symlink_to(target)
            with self.assertRaises(OSError): bootstrap._read_events(link)
            fifo = Path(directory) / 'fifo'
            os.mkfifo(fifo, 0o600)
            with self.assertRaises(RuntimeError): bootstrap._read_events(fifo)
            writer = os.open(fifo, os.O_RDWR | os.O_NONBLOCK)
            try:
                os.write(writer, b'populated 0\n')
                with self.assertRaises(RuntimeError): bootstrap._read_events(fifo)
            finally: os.close(writer)

    def test_ledger_source_fifo_fails_without_waiting_for_writer(self):
        script = '''
import importlib.util, os, sys, tempfile
from pathlib import Path
spec = importlib.util.spec_from_file_location('posta_bootstrap', sys.argv[1])
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
with tempfile.TemporaryDirectory() as directory:
    os.mkfifo(Path(directory) / 'ledger', 0o600)
    module._LEDGER_PARTS = ('ledger',); module._OWNER = os.getuid()
    root = os.open(directory, module._DIR_FLAGS)
    try:
        try: module._open_ledger_from(root)
        except RuntimeError: pass
        else: raise AssertionError('FIFO was accepted')
    finally: os.close(root)
    assert (Path(directory) / 'ledger').is_fifo()
'''
        result = subprocess.run([sys.executable, '-c', script, str(Path(bootstrap.__file__))],
                                capture_output=True, text=True, timeout=3)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_deactivating_identity_only_accepted_during_stop_with_pins(self):
        values = {'MainPID': '7', 'ControlGroup': bootstrap.GROUP, 'InvocationID': 'a' * 32,
                  'ActiveState': 'deactivating', 'Delegate': 'yes', 'Restart': 'no'}
        boot = '00000000-0000-4000-8000-000000000001'
        def read(path, **_kwargs):
            return '0::' + bootstrap.GROUP + '\n' if str(path) == '/proc/self/cgroup' else boot + '\n'
        def exercise(properties, stopping):
            response = types.SimpleNamespace(stdout=''.join(f'{k}={v}\n' for k, v in properties.items()))
            with patch.object(bootstrap.sys, 'platform', 'linux'), patch.object(bootstrap.os, 'geteuid', return_value=0), \
                    patch.object(bootstrap.os, 'getpid', return_value=7), \
                    patch.object(bootstrap.subprocess, 'run', return_value=response), \
                    patch.object(Path, 'read_text', new=read), \
                    patch.dict(bootstrap.os.environ, {'INVOCATION_ID': 'a' * 32}):
                return bootstrap.identity(stopping=stopping)
        with self.assertRaises(RuntimeError):
            exercise(values, False)
        self.assertEqual(exercise(values, True), (boot, 'a' * 32, '7', bootstrap.GROUP))
        for key, invalid in [('MainPID', '8'), ('ControlGroup', '/other'), ('Delegate', 'no'),
                             ('Restart', 'always'), ('InvocationID', 'b' * 32)]:
            with self.subTest(key=key), self.assertRaises(RuntimeError):
                exercise({**values, key: invalid}, True)

    def test_stop_during_prepare_does_not_create_child(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        child = MagicMock()
        stop = MagicMock()
        stop.is_set.return_value = False
        def prepare(_generation):
            stop.is_set.return_value = True
            return {'recorded': True, 'admission': False, 'ack': False}
        with patch.object(bootstrap, 'identity', return_value=ident), \
                patch.object(bootstrap, 'prepare', side_effect=prepare) as prepared, \
                patch.object(bootstrap, '_retire_residual_child', return_value=False), \
                patch.object(bootstrap, 'CHILD_GROUP', child):
            with self.assertRaises(RuntimeError):
                bootstrap.supervise_closed(stop)
        prepared.assert_called_once()
        child.mkdir.assert_not_called()

    def test_closed_lifecycle_never_admits_and_removes_empty_child(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        child = MagicMock()
        (child / 'cgroup.events').read_text.return_value = 'populated 0\nfrozen 0\n'
        stop = MagicMock(); stop.is_set.return_value = False; stop.wait.return_value = True
        with patch.object(bootstrap, 'identity', return_value=ident), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_pin_generation', return_value=types.SimpleNamespace(check=lambda: True, close=lambda: None)), \
                patch.object(bootstrap, '_retire_child_group', return_value=False), \
                patch.object(bootstrap, '_retire_residual_child', return_value=False), \
                patch.object(bootstrap, 'CHILD_GROUP', child), \
                patch.object(bootstrap, '_read_events', return_value='populated 0\nfrozen 0\n'):
            self.assertEqual(bootstrap.supervise_closed(stop), {'stopped': True, 'admission': False, 'ack': False})
        child.mkdir.assert_called_once(); child.rmdir.assert_called_once()

    def test_closed_lifecycle_refuses_populated_child_and_stop_before_create(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        child = MagicMock()
        (child / 'cgroup.events').read_text.return_value = 'populated 1\n'
        stop = MagicMock(); stop.is_set.return_value = False
        with patch.object(bootstrap, 'identity', return_value=ident), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_pin_generation', return_value=types.SimpleNamespace(check=lambda: True, close=lambda: None)), \
                patch.object(bootstrap, '_retire_child_group', return_value=True), \
                patch.object(bootstrap, '_retire_residual_child', return_value=False), \
                patch.object(bootstrap, 'CHILD_GROUP', child), \
                patch.object(bootstrap, '_read_events', return_value='populated 1\n'):
            with self.assertRaises(RuntimeError): bootstrap.supervise_closed(stop)
            child.rmdir.assert_called_once()
            child.reset_mock(); stop.is_set.return_value = True
            with self.assertRaises(RuntimeError): bootstrap.supervise_closed(stop)
            child.mkdir.assert_not_called()

    def test_live_monitor_rejects_duplicate_populated_even_if_last_is_zero(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        child = MagicMock()
        (child / 'cgroup.events').read_text.return_value = 'populated 1\npopulated 0\n'
        stop = MagicMock(); stop.is_set.return_value = False
        pin = types.SimpleNamespace(check=lambda: True, close=lambda: None)
        with patch.object(bootstrap, 'identity', return_value=ident), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_pin_generation', return_value=pin), \
                patch.object(bootstrap, '_retire_slice_if_present', return_value=False), \
                patch.object(bootstrap, '_retire_child_group', return_value=False), \
                patch.object(bootstrap, 'CHILD_GROUP', child), \
                patch.object(bootstrap, '_read_events', return_value='populated 1\npopulated 0\n'):
            with self.assertRaises(RuntimeError): bootstrap.supervise_closed(stop)
        stop.wait.assert_not_called()
        child.rmdir.assert_called_once()

    def test_unexpected_member_at_shutdown_never_reports_clean_stop(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        child = MagicMock()
        (child / 'cgroup.events').read_text.return_value = 'populated 0\nfrozen 0\n'
        stop = MagicMock(); stop.is_set.return_value = False; stop.wait.return_value = True
        with patch.object(bootstrap, 'identity', return_value=ident), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_pin_generation', return_value=types.SimpleNamespace(check=lambda: True, close=lambda: None)), \
                patch.object(bootstrap, '_retire_child_group', return_value=True), \
                patch.object(bootstrap, '_retire_residual_child', return_value=False), \
                patch.object(bootstrap, 'CHILD_GROUP', child), \
                patch.object(bootstrap, '_read_events', return_value='populated 0\nfrozen 0\n'):
            with self.assertRaises(RuntimeError): bootstrap.supervise_closed(stop)
        child.rmdir.assert_called_once()

    def test_changed_generation_pin_fails_closed_and_is_closed(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        child = MagicMock()
        pin = MagicMock()
        pin.check.side_effect = [True, True, False]
        stop = MagicMock(); stop.is_set.return_value = False
        with patch.object(bootstrap, 'identity', return_value=ident), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_pin_generation', return_value=pin), \
                patch.object(bootstrap, '_retire_child_group', return_value=False), \
                patch.object(bootstrap, '_retire_slice_if_present', return_value=False), \
                patch.object(bootstrap, '_retire_residual_child', return_value=False), \
                patch.object(bootstrap, 'CHILD_GROUP', child):
            with self.assertRaises(RuntimeError): bootstrap.supervise_closed(stop)
        child.rmdir.assert_called_once()
        pin.close.assert_called_once()

    def test_pin_failure_before_child_still_retires_slice(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        stop = MagicMock(); stop.is_set.return_value = False
        with patch.object(bootstrap, 'identity', return_value=ident), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_pin_generation', side_effect=RuntimeError('pin failed')), \
                patch.object(bootstrap, '_retire_slice_if_present', return_value=True) as retire:
            with self.assertRaisesRegex(RuntimeError, 'pin failed'): bootstrap.supervise_closed(stop)
            retire.assert_called_once_with(ident)

    def test_pin_failure_retires_existing_child_group(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        stop = MagicMock(); stop.is_set.return_value = False
        with tempfile.TemporaryDirectory() as tmp, patch.object(bootstrap, 'CHILD_GROUP', Path(tmp)), \
                patch.object(bootstrap, 'identity', return_value=ident), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_pin_generation', side_effect=RuntimeError('pin failed')), \
                patch.object(bootstrap, '_retire_slice_if_present', return_value=False), \
                patch.object(bootstrap, '_retire_child_group', return_value=True) as retire:
            with self.assertRaisesRegex(RuntimeError, 'pin failed'): bootstrap.supervise_closed(stop)
            retire.assert_called_once_with(ident)

    def test_existing_child_group_on_mkdir_failure_is_retired(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        stop = MagicMock(); stop.is_set.return_value = False
        with tempfile.TemporaryDirectory() as tmp, patch.object(bootstrap, 'CHILD_GROUP', Path(tmp)), \
                patch.object(bootstrap, 'identity', return_value=ident), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_pin_generation', return_value=types.SimpleNamespace(check=lambda: True, close=lambda: None)), \
                patch.object(bootstrap, '_retire_slice_if_present', return_value=False), \
                patch.object(bootstrap, '_retire_child_group', return_value=True) as retire:
            with self.assertRaises(RuntimeError): bootstrap.supervise_closed(stop)
            retire.assert_called_once_with(ident)

    def test_supervisor_failure_attempts_generation_bound_reconciliation_record(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        stop = MagicMock(); stop.is_set.return_value = False
        pin = MagicMock(); pin.check.return_value = True
        with patch.object(bootstrap, 'identity', return_value=ident), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}) as prepare, \
                patch.object(bootstrap, '_pin_generation', return_value=pin), \
                patch.object(bootstrap, '_supervise_with_pin', side_effect=RuntimeError('synthetic failure')), \
                patch.object(bootstrap, '_note_reconciliation', return_value=True) as note:
            with self.assertRaisesRegex(RuntimeError, 'synthetic failure'): bootstrap.supervise_closed(stop)
            generation = prepare.call_args.args[0]
            note.assert_called_once_with(generation, ident, 'supervisor_failure')
            pin.close.assert_called_once()

    def test_retirement_refuses_malformed_events_and_timeout(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        with tempfile.TemporaryDirectory() as tmp, patch.object(bootstrap, 'CHILD_GROUP', Path(tmp)), \
                patch.object(bootstrap, 'identity', return_value=ident):
            events = Path(tmp) / 'cgroup.events'
            events.write_text('populated 0\npopulated 0\n')
            with self.assertRaises(RuntimeError): bootstrap._retire_child_group(ident)
            events.write_text('populated 1\n')
            (Path(tmp) / 'cgroup.kill').write_text('')
            with self.assertRaises(RuntimeError): bootstrap._retire_child_group(ident, timeout=0)

    def test_retirement_refuses_replaced_group_before_declaring_empty(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as other:
            child = Path(tmp)
            (child / 'cgroup.events').write_text('populated 0\nfrozen 0\n')
            replacement = Path(other).stat()
            with patch.object(bootstrap, 'CHILD_GROUP', child), \
                    patch.object(bootstrap, 'identity', return_value=ident), \
                    patch.object(bootstrap.os, 'stat', return_value=replacement):
                with self.assertRaises(RuntimeError): bootstrap._retire_child_group(ident)

    def test_slice_retirement_is_fixed_and_rejects_other_groups(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        with patch.object(bootstrap, '_retire_group', return_value=True) as retire:
            self.assertTrue(bootstrap._retire_generation_slice(ident))
            retire.assert_called_once_with(Path('/sys/fs/cgroup/system.slice/system-posta.slice'), ident, timeout=10, missing_ok=False)
        with patch.object(bootstrap, 'identity', return_value=ident), patch.object(bootstrap.os, 'open') as opened:
            with self.assertRaises(RuntimeError): bootstrap._retire_group(Path('/sys/fs/cgroup/system.slice/other.slice'), ident)
            opened.assert_not_called()

    def test_empty_slice_is_observed_without_killing_other_groups(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        with tempfile.TemporaryDirectory() as tmp, patch.object(bootstrap, 'GENERATION_SLICE', Path(tmp)), \
                patch.object(bootstrap, 'identity', return_value=ident):
            (Path(tmp) / 'cgroup.events').write_text('populated 0\nfrozen 0\n')
            self.assertFalse(bootstrap._retire_generation_slice(ident))
            self.assertFalse((Path(tmp) / 'cgroup.kill').exists())

    def test_closed_supervisor_retires_unexpected_slice_and_fails(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        child = MagicMock()
        stop = MagicMock(); stop.is_set.return_value = False
        with patch.object(bootstrap, 'identity', return_value=ident), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_pin_generation', return_value=types.SimpleNamespace(check=lambda: True, close=lambda: None)), \
                patch.object(bootstrap, 'CHILD_GROUP', child), \
                patch.object(bootstrap, '_retire_slice_if_present', side_effect=[True, False]) as retire, \
                patch.object(bootstrap, '_retire_child_group', return_value=False):
            with self.assertRaises(RuntimeError): bootstrap.supervise_closed(stop)
            self.assertEqual(retire.call_count, 2)
            child.rmdir.assert_called_once()

    def test_missing_events_is_not_mistaken_for_missing_slice(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        with tempfile.TemporaryDirectory() as tmp, patch.object(bootstrap, 'GENERATION_SLICE', Path(tmp)), \
                patch.object(bootstrap, 'identity', return_value=ident):
            with self.assertRaises(FileNotFoundError): bootstrap._retire_slice_if_present(ident)

    def test_identity_rejects_wrong_systemd_or_cgroup_properties(self):
        values = {'MainPID': '7', 'ControlGroup': bootstrap.GROUP, 'InvocationID': 'a' * 32,
                  'ActiveState': 'active', 'Delegate': 'yes', 'Restart': 'no'}
        boot = '00000000-0000-4000-8000-000000000001'
        def read(path, **_kwargs):
            return '0::' + bootstrap.GROUP + '\n' if str(path) == '/proc/self/cgroup' else boot + '\n'
        def exercise(properties, membership=None, env=None):
            response = types.SimpleNamespace(stdout=''.join(f'{k}={v}\n' for k, v in properties.items()))
            with patch.object(bootstrap.sys, 'platform', 'linux'), patch.object(bootstrap.os, 'geteuid', return_value=0), \
                    patch.object(bootstrap.os, 'getpid', return_value=7), \
                    patch.object(bootstrap.subprocess, 'run', return_value=response), \
                    patch.object(Path, 'read_text', new=membership or read), \
                    patch.dict(bootstrap.os.environ, {'INVOCATION_ID': env or 'a' * 32}):
                return bootstrap.identity()
        self.assertEqual(exercise(values), (boot, 'a' * 32, '7', bootstrap.GROUP))
        for key, invalid in [('MainPID', '8'), ('ControlGroup', '/other'), ('Delegate', 'no'),
                             ('Restart', 'always'), ('ActiveState', 'failed'), ('InvocationID', 'b' * 32)]:
            with self.subTest(key=key), self.assertRaises(RuntimeError):
                exercise({**values, key: invalid})
        with self.assertRaises(RuntimeError):
            exercise(values, membership=lambda *_args, **_kwargs: '0::/other\n')

    def test_prepare_records_only_with_stable_identity_and_never_admits(self):
        ident = ('00000000-0000-4000-8000-000000000001', 'a' * 32, '7', bootstrap.GROUP)
        recorded = []
        def record(generation, invocation):
            recorded.append((generation, invocation))
            return {'recorded': True, 'admission': False, 'ack': False}
        with patch.object(bootstrap, 'identity', side_effect=[ident, ident, ident]), \
                patch.object(bootstrap, '_load_ledger', return_value=types.SimpleNamespace(record_generation=record)):
            self.assertEqual(bootstrap.prepare(), {'recorded': True, 'admission': False, 'ack': False})
        self.assertEqual(len(recorded), 1)
        self.assertEqual(recorded[0][1], ident[1])

    def test_identity_change_after_record_stays_refused(self):
        first = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        second = ('other', 'a' * 32, '7', bootstrap.GROUP)
        recorded = []
        def record(*args):
            recorded.append(args)
            return {'recorded': True, 'admission': False, 'ack': False}
        with patch.object(bootstrap, 'identity', side_effect=[first, first, second]), \
                patch.object(bootstrap, '_load_ledger', return_value=types.SimpleNamespace(record_generation=record)):
            with self.assertRaises(RuntimeError): bootstrap.prepare()
        self.assertEqual(len(recorded), 1)

    def test_identity_change_before_record_never_calls_ledger(self):
        first = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        second = ('other', 'a' * 32, '7', bootstrap.GROUP)
        recorded = []
        with patch.object(bootstrap, 'identity', side_effect=[first, second]), \
                patch.object(bootstrap, '_load_ledger', return_value=types.SimpleNamespace(record_generation=lambda *args: recorded.append(args))):
            with self.assertRaises(RuntimeError): bootstrap.prepare()
        self.assertEqual(recorded, [])

    def test_opened_source_stays_pinned_across_path_replacement(self):
        with tempfile.TemporaryDirectory(prefix='posta-ledger-source-') as tmp:
            root = Path(tmp); directory = root / 'scripts'; directory.mkdir(mode=0o700)
            source = directory / 'ledger.py'; source.write_text('original')
            root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            try:
                with patch.object(bootstrap, '_LEDGER_PARTS', ('scripts', 'ledger.py')), patch.object(bootstrap, '_OWNER', os.getuid()):
                    fd = bootstrap._open_ledger_from(root_fd)
                    try:
                        source.rename(directory / 'old.py'); source.write_text('replacement')
                        self.assertEqual(os.read(fd, 64), b'original')
                    finally: os.close(fd)
            finally: os.close(root_fd)

    def test_rejects_symlinks_hardlinks_and_writable_source(self):
        with tempfile.TemporaryDirectory(prefix='posta-ledger-source-') as tmp:
            root = Path(tmp); directory = root / 'scripts'; directory.mkdir(mode=0o700)
            source = directory / 'ledger.py'; source.write_text('original')
            root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            try:
                with patch.object(bootstrap, '_LEDGER_PARTS', ('scripts', 'ledger.py')), patch.object(bootstrap, '_OWNER', os.getuid()):
                    source.chmod(0o666)
                    with self.assertRaises(RuntimeError): bootstrap._open_ledger_from(root_fd)
                    source.chmod(0o600); os.link(source, directory / 'alias')
                    with self.assertRaises(RuntimeError): bootstrap._open_ledger_from(root_fd)
                    (directory / 'alias').unlink(); source.rename(directory / 'original'); source.symlink_to('original')
                    with self.assertRaises(OSError): bootstrap._open_ledger_from(root_fd)
                    source.unlink(); (directory / 'original').rename(source)
                    directory.chmod(0o777)
                    with self.assertRaises(RuntimeError): bootstrap._open_ledger_from(root_fd)
                    directory.chmod(0o700); directory.rename(root / 'actual'); directory.symlink_to('actual', target_is_directory=True)
                    with self.assertRaises(OSError): bootstrap._open_ledger_from(root_fd)
            finally: os.close(root_fd)

    def test_source_change_during_compilation_is_refused_before_execution(self):
        with tempfile.TemporaryDirectory(prefix='posta-ledger-change-') as tmp:
            source = Path(tmp) / 'ledger.py'; source.write_text('original')
            def changed(_loader, _name):
                source.write_text('source changed before execution')
                return compile("raise RuntimeError('executed')", '<synthetic>', 'exec')
            with patch.object(bootstrap, '_open_ledger', side_effect=lambda: os.open(source, os.O_RDONLY)), \
                    patch.object(bootstrap, '_verify_supervisor_chain', return_value={
                        'sources': {'/opt/posta-supervisor/lib/posta_generation_ledger.py': hashlib.sha256(b'original').hexdigest()}}), \
                    patch.object(bootstrap.importlib.machinery.SourceFileLoader, 'get_code', new=changed):
                with self.assertRaisesRegex(RuntimeError, '^supervisor unavailable$'):
                    bootstrap._load_ledger()


if __name__ == '__main__': unittest.main()
