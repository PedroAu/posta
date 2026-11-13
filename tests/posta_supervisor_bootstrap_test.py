import importlib.util
import os
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location('posta_supervisor_bootstrap', Path(__file__).resolve().parents[1] / 'scripts/posta-supervisor-bootstrap.py')
bootstrap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bootstrap)


class BootstrapTest(unittest.TestCase):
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
        def prepare():
            stop.is_set.return_value = True
            return {'recorded': True, 'admission': False, 'ack': False}
        with patch.object(bootstrap, 'identity', return_value=ident), \
                patch.object(bootstrap, 'prepare', side_effect=prepare) as prepared, \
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
                patch.object(bootstrap, '_retire_child_group', return_value=False), \
                patch.object(bootstrap, 'CHILD_GROUP', child):
            self.assertEqual(bootstrap.supervise_closed(stop), {'stopped': True, 'admission': False, 'ack': False})
        child.mkdir.assert_called_once(); child.rmdir.assert_called_once()

    def test_closed_lifecycle_refuses_populated_child_and_stop_before_create(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        child = MagicMock()
        (child / 'cgroup.events').read_text.return_value = 'populated 1\n'
        stop = MagicMock(); stop.is_set.return_value = False
        with patch.object(bootstrap, 'identity', return_value=ident), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_retire_child_group', return_value=True), \
                patch.object(bootstrap, 'CHILD_GROUP', child):
            with self.assertRaises(RuntimeError): bootstrap.supervise_closed(stop)
            child.rmdir.assert_called_once()
            child.reset_mock(); stop.is_set.return_value = True
            with self.assertRaises(RuntimeError): bootstrap.supervise_closed(stop)
            child.mkdir.assert_not_called()

    def test_unexpected_member_at_shutdown_never_reports_clean_stop(self):
        ident = ('boot', 'a' * 32, '7', bootstrap.GROUP)
        child = MagicMock()
        (child / 'cgroup.events').read_text.return_value = 'populated 0\nfrozen 0\n'
        stop = MagicMock(); stop.is_set.return_value = False; stop.wait.return_value = True
        with patch.object(bootstrap, 'identity', return_value=ident), \
                patch.object(bootstrap, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap, '_retire_child_group', return_value=True), \
                patch.object(bootstrap, 'CHILD_GROUP', child):
            with self.assertRaises(RuntimeError): bootstrap.supervise_closed(stop)
        child.rmdir.assert_called_once()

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
                    patch.object(bootstrap.importlib.machinery.SourceFileLoader, 'get_code', new=changed):
                with self.assertRaisesRegex(RuntimeError, '^supervisor unavailable$'):
                    bootstrap._load_ledger()


if __name__ == '__main__': unittest.main()
