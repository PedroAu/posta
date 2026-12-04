"""Synthetic Linux /proc, Docker and systemd fixtures; never inspect a live host."""

import importlib.util
import builtins
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


M = load('post_p1_host_collector', 'infra/aws/candidates/post-p1/collector.py')
P0 = load('post_p1_existing_queries', 'infra/aws/candidates/source-p0/collector.py')
HOST = load('post_p1_existing_proc_inventory', 'scripts/posta_host_inventory.py')


class FixtureInventory:
    PROCESS_SCAN_SECONDS = HOST.PROCESS_SCAN_SECONDS

    def __init__(self):
        self.calls = []
        self.container_suffix = {'app': '1', 'caddy': '2'}
        self.started_at = '2026-12-04T00:00:00Z'
        self.unit_dependencies = 'docker.service posta-backup.timer'

    read_proc_text = staticmethod(HOST.read_proc_text)
    process_inventory = staticmethod(HOST.process_inventory)
    boot_identity = staticmethod(HOST.boot_identity)
    _process_start_tick = staticmethod(HOST._process_start_tick)

    def query(self, argv, *, timeout, output_limit):
        self.calls.append(tuple(argv))
        if argv[:3] == list(P0.DOCKER):
            if argv[3] == 'ps':
                role = 'app' if 'label=com.docker.compose.service=app' in argv else 'caddy'
                return {'value': self.container_suffix[role] * 64 + '\n', 'reason': None}
            if argv[3] == 'inspect':
                role = 'app' if argv[-1] == '1' * 64 else 'caddy'
                if argv[-2] == P0.MOUNT_FORMAT:
                    mounts = [{'Type': 'bind', 'Source': '/opt/posta/data',
                               'Destination': '/app/data', 'RW': True}] if role == 'app' else []
                    return {'value': '\n'.join(json.dumps(item) for item in mounts), 'reason': None}
                value = {'id': argv[-1], 'imageId': 'sha256:' + 'a' * 64,
                         'imageRef': 'PRIVATE_REGISTRY_TOKEN/posta:latest',
                         'pid': 100 if role == 'app' else 200,
                         'startedAt': self.started_at, 'status': 'running',
                         'restart': 'unless-stopped', 'project': 'aws', 'service': role,
                         'workingDir': '/opt/posta/app/infra/aws'}
                return {'value': json.dumps(value), 'reason': None}
        if argv[0] == '/usr/bin/systemctl':
            properties = argv[-2].removeprefix('--property=').split(',')
            values = {name: '' for name in P0.PROPERTIES}
            values.update(LoadState='loaded', ActiveState='active', SubState='running',
                          MainPID='100', ControlGroup='/private/secret-cgroup',
                          FragmentPath='/private/secret-unit', Restart='no',
                          NeedDaemonReload='no', Requires=self.unit_dependencies)
            return {'value': '\n'.join(f'{name}={values[name]}' for name in properties) + '\n',
                    'reason': None}
        raise AssertionError('unexpected query')


class PostP1CollectorTest(unittest.TestCase):
    def setUp(self):
        if not sys.platform.startswith(('linux', 'darwin')):
            self.skipTest('fixture requires POSIX /proc-style symlinks')
        self.temp = tempfile.TemporaryDirectory(prefix='posta-post-p1-fixture-', dir='/private/tmp' if Path('/private/tmp').exists() else None)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.data = self.root / 'data'
        self.data.mkdir()
        self.db = self.data / 'posta.sqlite'
        self.db.write_bytes(b'SYNTHETIC_SQLITE_BYTES_NEVER_READ')
        self.proc = self.root / 'proc'
        process = self.proc / '101'
        (process / 'fd').mkdir(parents=True)
        (process / 'fd' / '7').symlink_to(self.db)
        (process / 'status').write_text('Name:\tPRIVATE_PROCESS_NAME\nPPid:\t100\nUid:\t1000\nGid:\t1000\n')
        (process / 'stat').write_text('101 (PRIVATE_PROCESS_NAME) S ' + '0 ' * 18 + '42\n')
        (process / 'exe').symlink_to('/usr/bin/node')
        (process / 'ns').mkdir()
        for name in M.NAMESPACES:
            (process / 'ns' / name).symlink_to(f'{name}:[4026531993]')
        (process / 'cgroup').write_text('0::/private/secret-cgroup\n')
        (process / 'cmdline').write_text('PRIVATE_COMMAND_TOKEN')
        (process / 'environ').write_text('SEND_ENABLED=true\0PRIVATE_ENV_TOKEN')
        (self.proc / 'self').mkdir()
        (self.proc / 'self' / 'mountinfo').write_text('1 0 8:1 / / rw - ext4 /dev/private-disk rw\n')
        (self.proc / 'sys/kernel/random').mkdir(parents=True)
        (self.proc / 'sys/kernel/random/boot_id').write_text('12345678-1234-1234-1234-123456789abc\n')
        self.inventory = FixtureInventory()
        self.patchers = [patch.object(M, 'SOURCE_DIR', str(self.data)),
                         patch.object(M, 'PROC_ROOT', str(self.proc))]
        for patcher in self.patchers:
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_fixed_projection_uses_metadata_and_redacts_secrets(self):
        actual_open = builtins.open

        def no_database_open(path, *args, **kwargs):
            if str(path).startswith(str(self.data)):
                raise AssertionError('collector opened source file content')
            return actual_open(path, *args, **kwargs)

        with patch('builtins.open', side_effect=no_database_open):
            result = M.collect(self.inventory, P0)
        self.assertFalse(result['ready'])
        self.assertFalse(result['migrationSourceEligible'])
        self.assertFalse(result['sendPermitted'])
        self.assertFalse(result['externalBackupVerified'])
        self.assertEqual(result['sourcePaths']['value']['files']['database']['value']['size'],
                         len(b'SYNTHETIC_SQLITE_BYTES_NEVER_READ'))
        self.assertEqual(result['runtimeGates']['SEND_ENABLED']['reason'], 'environment_not_read')
        self.assertEqual(result['processes']['rows'][0]['databaseFdCounts']['database'], 1)
        self.assertEqual(result['processes']['rows'][0]['procMetadata']['value']['namespaceIds']['pid'], '4026531993')
        self.assertEqual(result['containers']['app']['value']['restart'], 'unless-stopped')
        serialized = M.render_stdout(result)
        self.assertLessEqual(len(serialized.encode()), M.MAX_STDOUT_BYTES)
        for secret in ('PRIVATE_REGISTRY_TOKEN', 'PRIVATE_PROCESS_NAME', 'PRIVATE_COMMAND_TOKEN',
                       'PRIVATE_ENV_TOKEN', 'secret-cgroup', 'secret-unit', 'private-disk',
                       'SYNTHETIC_SQLITE_BYTES_NEVER_READ'):
            self.assertNotIn(secret, serialized)
        self.assertTrue(all(call[0] in ('/usr/bin/docker', '/usr/bin/systemctl') for call in self.inventory.calls))
        self.assertFalse(any('exec' in call or 'stop' in call or 'update' in call for call in self.inventory.calls))
        self.assertFalse(any('Config.Env' in str(call) for call in self.inventory.calls))

    def test_symlink_leaf_is_unavailable_and_no_content_read(self):
        self.db.rename(self.data / 'target')
        self.db.symlink_to('target')
        source, identities = M.source_chain()
        self.assertEqual(source['value']['files']['database']['reason'], 'not_single_link_regular_file')
        self.assertEqual(identities, {})

    def test_symlink_ancestor_and_oversized_cgroup_remain_unknown(self):
        alias = self.root / 'alias'
        alias.symlink_to(self.data, target_is_directory=True)
        with patch.object(M, 'SOURCE_DIR', str(alias)):
            source, identities = M.source_chain()
        self.assertEqual(source['reason'], 'ancestor_symlink_or_unavailable')
        self.assertEqual(identities, {})
        (self.proc / '101' / 'cgroup').write_text('PRIVATE_CGROUP_SECRET' * 300)
        result = M.collect(self.inventory, P0)
        self.assertEqual(result['processes']['rows'][0]['procMetadata']['reason'], 'cgroup_over_limit')
        self.assertNotIn('PRIVATE_CGROUP_SECRET', M.render_stdout(result))

    def test_vanished_descriptor_is_partial(self):
        (self.proc / '101' / 'fd' / '8').symlink_to(self.root / 'vanished')
        result = M.collect(self.inventory, P0)
        self.assertEqual(result['processes']['visibilityReason'], 'partial_proc_visibility')
        self.assertGreater(result['processes']['unavailableObservations'], 0)
        self.assertFalse(result['processes']['completeHostInventory'])

    def test_missing_namespace_is_reported_partial(self):
        (self.proc / '101' / 'ns' / 'mnt').unlink()
        result = M.collect(self.inventory, P0)
        self.assertEqual(result['processes']['rows'][0]['procMetadata']['reason'], 'namespace_partial')
        self.assertIsNone(result['processes']['rows'][0]['procMetadata']['value']['namespaceIds']['mnt'])

    def test_unknown_posta_dependency_name_is_counted_without_echo(self):
        self.inventory.unit_dependencies = 'posta-backup.timer postaPRIVATE_TOKEN.service'
        result = M.collect(self.inventory, P0)
        serialized = M.render_stdout(result)
        self.assertNotIn('postaPRIVATE_TOKEN.service', serialized)
        unit = result['units']['posta.service']['value']
        self.assertEqual(unit['activationDependencies']['Requires'], ['posta-backup.timer'])
        self.assertEqual(unit['otherDependencyCounts']['Requires'], 1)

    def test_started_at_is_canonical_or_unavailable(self):
        self.inventory.started_at = '2026-12-04T00:00:00.120000000Z'
        canonical = M.collect(self.inventory, P0)
        self.assertEqual(canonical['containers']['app']['value']['startedAt'],
                         '2026-12-04T00:00:00.12Z')
        self.inventory.started_at = 'PRIVATE_DOCKER_TOKEN'
        invalid = M.collect(self.inventory, P0)
        self.assertEqual(invalid['containers']['app']['reason'], 'started_at_invalid')
        self.assertFalse(invalid['identityStableDuringObservation'])
        self.assertNotIn('PRIVATE_DOCKER_TOKEN', M.render_stdout(invalid))

    def test_replaced_leaf_discards_process_attribution(self):
        original = self.inventory.process_inventory

        def replace(proc_root, identities):
            observed = original(proc_root, identities)
            self.db.rename(self.data / 'old.sqlite')
            self.db.write_bytes(b'new synthetic bytes')
            return observed

        self.inventory.process_inventory = replace
        result = M.collect(self.inventory, P0)
        self.assertFalse(result['identityStableDuringObservation'])
        self.assertEqual(result['processes']['rows'], [])
        self.assertEqual(result['processes']['visibilityReason'], 'source_boot_or_container_changed')

    def test_budget_includes_newline_and_fails_closed(self):
        self.assertEqual(len(M.render_stdout({'pad': 'x' * (M.MAX_STDOUT_BYTES - 11)}).encode()),
                         M.MAX_STDOUT_BYTES)
        with self.assertRaisesRegex(ValueError, 'report_exceeds_stdout_budget'):
            M.render_stdout({'pad': 'x' * M.MAX_STDOUT_BYTES})


if __name__ == '__main__':
    unittest.main()
