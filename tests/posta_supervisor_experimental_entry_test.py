import importlib.util
import os
import socket
import tempfile
from pathlib import Path
import unittest
from unittest.mock import MagicMock, patch
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location('experimental_supervisor_entry', Path(__file__).resolve().parents[1] / 'scripts/posta_supervisor_experimental_entry.py')
entry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(entry)


class ExperimentalSupervisorEntryTest(unittest.TestCase):
    def test_stop_confirmation_must_have_exact_closed_status(self):
        valid = b'{"event":"fixture-stopped","stopped":true,"admission":false,"ack":false}\n'
        invalid = [b'{"event":"fixture-stopped","stopped":1,"admission":0,"ack":0}\n',
                   b'{"event":"fixture-stopped","stopped":true,"stopped":true,"admission":false,"ack":false}\n',
                   b'{"event":"fixture-stopped","stopped":true}\n',
                   b'{"event":"fixture-stopped","stopped":true,"admission":true,"ack":false}\n',
                   b'{"event":"fixture-stopped","stopped":true,"admission":false,"ack":false,"extra":1}\n']
        for payload, accepted in [(valid, True), *((data, False) for data in invalid)]:
            sender, receiver = socket.socketpair()
            try:
                sender.sendall(payload)
                if accepted: entry.require_stopped_frame(receiver)
                else:
                    with self.assertRaises(RuntimeError): entry.require_stopped_frame(receiver)
            finally: sender.close(); receiver.close()

    def test_cleanup_attempts_all_retirements_after_close_failures(self):
        process = MagicMock(); process._abort.side_effect = RuntimeError('abort failed')
        pin = MagicMock(); pin.close.side_effect = RuntimeError('pin close failed')
        parent = MagicMock(); child = MagicMock(); group = MagicMock()
        bootstrap = {'_retire_slice_if_present': MagicMock(), '_retire_child_group': MagicMock(), '_retire_residual_child': MagicMock()}
        identity = ('boot', 'invocation', 'pid', 'group')
        with self.assertRaisesRegex(RuntimeError, 'cleanup uncertain'):
            entry.cleanup(bootstrap, identity, pin, process, parent, child, group, True)
        for call in (process._abort, pin.close, parent.close, child.close, group.rmdir): call.assert_called_once()
        bootstrap['_retire_slice_if_present'].assert_called_once_with(identity)
        bootstrap['_retire_child_group'].assert_called_once_with(identity)
        bootstrap['_retire_residual_child'].assert_not_called()

    def test_identity_retry_only_after_stop_arrives_during_read(self):
        stopped = {'value': False}
        def read(*, stopping=False):
            if stopping: return 'pinned-identity'
            stopped['value'] = True
            raise RuntimeError('state changed during read')
        self.assertEqual(entry.read_supervisor_identity({'identity': read}, lambda: stopped['value']), 'pinned-identity')
        with self.assertRaises(RuntimeError):
            entry.read_supervisor_identity({'identity': lambda **_: (_ for _ in ()).throw(RuntimeError('bad identity'))}, lambda: False)

    def test_cleanup_retires_residual_group_before_creation(self):
        bootstrap = {'_retire_slice_if_present': MagicMock(), '_retire_child_group': MagicMock(), '_retire_residual_child': MagicMock()}
        entry.cleanup(bootstrap, 'identity', None, None, None, None, MagicMock(), False)
        bootstrap['_retire_slice_if_present'].assert_called_once_with('identity')
        bootstrap['_retire_residual_child'].assert_called_once_with('identity')
        bootstrap['_retire_child_group'].assert_not_called()


class ExperimentalGenerationIdentityTest(unittest.TestCase):
    def test_child_exit_during_stop_check_is_revalidated_not_immediately_aborted(self):
        path = Path(__file__).resolve().parents[1] / 'scripts/posta_experimental_generation.py'
        spec = importlib.util.spec_from_file_location('experimental_generation_child_exit_test', path)
        generation = importlib.util.module_from_spec(spec); spec.loader.exec_module(generation)
        for stopping in (True, False):
            with self.subTest(stopping=stopping):
                candidate = generation.SyntheticGeneration.__new__(generation.SyntheticGeneration)
                candidate._observe = MagicMock(side_effect=generation.ChildExited('exited'))
                candidate._abort = MagicMock()
                with self.assertRaises(generation.ChildExited): candidate.check(stopping=lambda: stopping)
                self.assertEqual(candidate._abort.call_count, 0 if stopping else 1)

    def test_child_exit_race_during_stop_requires_zero_and_empty_group(self):
        path = Path(__file__).resolve().parents[1] / 'scripts/posta_experimental_generation.py'
        spec = importlib.util.spec_from_file_location('experimental_generation_stop_race_test', path)
        generation = importlib.util.module_from_spec(spec); spec.loader.exec_module(generation)
        for status, populated, accepted in [(0, False, True), (1, False, False), (0, True, False)]:
            with self.subTest(status=status, populated=populated):
                candidate = generation.SyntheticGeneration.__new__(generation.SyntheticGeneration)
                candidate.closed = False; candidate.pidfd = 7; candidate.proc = MagicMock()
                candidate.proc.poll.side_effect = [None, status]
                candidate.proc.wait.return_value = status
                candidate._check_pins = MagicMock(); candidate._abort = MagicMock(); candidate._populated = MagicMock(return_value=populated)
                candidate._observe = MagicMock(side_effect=generation.ChildExited('exited'))
                candidate.group = MagicMock(); candidate.group.__truediv__.return_value.read_text.return_value = ''
                if accepted: self.assertTrue(candidate.stop(stopping=True)['stopped'])
                else:
                    with self.assertRaises(RuntimeError): candidate.stop(stopping=True)
                candidate._abort.assert_called_once()

    def test_stop_rejects_callable_or_truthy_non_boolean_mode(self):
        path = Path(__file__).resolve().parents[1] / 'scripts/posta_experimental_generation.py'
        spec = importlib.util.spec_from_file_location('experimental_generation_stop_type_test', path)
        generation = importlib.util.module_from_spec(spec); spec.loader.exec_module(generation)
        for value in (lambda: False, 1, 'true', None):
            with self.subTest(value=value):
                candidate = generation.SyntheticGeneration.__new__(generation.SyntheticGeneration)
                candidate._abort = MagicMock()
                with self.assertRaises(RuntimeError): candidate.stop(stopping=value)
                candidate._abort.assert_called_once()

    def test_already_exited_child_only_accepted_during_stop_and_with_zero_status(self):
        path = Path(__file__).resolve().parents[1] / 'scripts/posta_experimental_generation.py'
        spec = importlib.util.spec_from_file_location('experimental_generation_stopping_test', path)
        generation = importlib.util.module_from_spec(spec); spec.loader.exec_module(generation)
        for stopping, status, accepted in [(True, 0, True), (False, 0, False), (True, 1, False)]:
            with self.subTest(stopping=stopping, status=status):
                candidate = generation.SyntheticGeneration.__new__(generation.SyntheticGeneration)
                candidate.closed = False; candidate.pidfd = 7; candidate.proc = MagicMock()
                candidate.proc.poll.return_value = status; candidate.proc.wait.return_value = status
                candidate._check_pins = MagicMock(); candidate._abort = MagicMock(); candidate._populated = MagicMock(return_value=False)
                candidate.group = MagicMock(); candidate.group.__truediv__.return_value.read_text.return_value = ''
                if accepted:
                    self.assertEqual(candidate.stop(stopping=stopping), {'stopped': True, 'admission': False, 'ack': False})
                else:
                    with self.assertRaises(RuntimeError): candidate.stop(stopping=stopping)
                candidate._abort.assert_called_once()

    def test_spawn_closes_gate_and_state_fd_when_pidfd_open_fails(self):
        path = Path(__file__).resolve().parents[1] / 'scripts/posta_experimental_generation.py'
        spec = importlib.util.spec_from_file_location('experimental_generation_fd_test', path)
        generation = importlib.util.module_from_spec(spec); spec.loader.exec_module(generation)
        candidate = generation.SyntheticGeneration.__new__(generation.SyntheticGeneration)
        candidate.closed = False; candidate.owns_child = False; candidate.gate = None
        candidate.gate_state_fd = candidate.pidfd = candidate.marker_fd = candidate.group_fd = -1
        candidate.proc = None
        original_socketpair, original_open = socket.socketpair, os.open
        observed = {}
        def pair():
            parent, child = original_socketpair(); observed['child'] = child
            return parent, child
        with tempfile.TemporaryDirectory() as tmp:
            state_path = str(Path(tmp) / 'memfd-fixture')
            with open(state_path, 'wb'): pass
            def memfd(*_args): return original_open(state_path, os.O_RDWR)
            def open_state(path, flags, *args, **kwargs):
                if isinstance(path, str) and path.startswith('/proc/self/fd/'):
                    fd = original_open(state_path, flags); observed['read_fd'] = fd; return fd
                return original_open(path, flags, *args, **kwargs)
            channel, peer = original_socketpair()
            try:
                with patch.object(generation.socket, 'socketpair', side_effect=pair), \
                        patch.object(generation.os, 'memfd_create', side_effect=memfd, create=True), \
                        patch.object(generation.os, 'MFD_CLOEXEC', 1, create=True), \
                        patch.object(generation.os, 'open', side_effect=open_state), \
                        patch.object(generation.os, 'pidfd_open', side_effect=OSError('injected'), create=True):
                    with self.assertRaises(OSError):
                        try: candidate._spawn_gated('/node', '/a/b/c.mjs', '/gate', '/tmp', channel, 1, 1)
                        finally: candidate._abort()
                self.assertEqual(observed['child'].fileno(), -1)
                with self.assertRaises(OSError): os.fstat(observed['read_fd'])
                self.assertEqual(candidate.gate_state_fd, -1)
            finally: channel.close(); peer.close()

    def test_stop_during_send_records_cancellation_before_unlock(self):
        path = Path(__file__).resolve().parents[1] / 'scripts/posta_experimental_generation.py'
        source = importlib.util.spec_from_file_location('experimental_generation_race_test', path)
        generation = importlib.util.module_from_spec(source); source.loader.exec_module(generation)
        candidate = generation.SyntheticGeneration.__new__(generation.SyntheticGeneration)
        candidate.released = False; candidate.check = MagicMock(); candidate.gate_state_fd = 123
        candidate.gate = MagicMock(); candidate.cancel_release = MagicMock(); candidate._abort = MagicMock()
        stop = {'requested': False}; events = []
        candidate.gate.sendall.side_effect = lambda _data: stop.update(requested=True)
        candidate.cancel_release.side_effect = lambda: events.append('cancel')
        with patch.object(generation.fcntl, 'flock', side_effect=lambda *_: events.append('unlock')) as unlock:
            with self.assertRaises(RuntimeError): candidate.release(lambda: stop['requested'])
        candidate.cancel_release.assert_called_once()
        unlock.assert_called_once_with(123, generation.fcntl.LOCK_UN)
        self.assertEqual(events, ['cancel', 'unlock'])
        self.assertFalse(candidate.released)
        candidate._abort.assert_called_once()

    def test_deactivating_identity_requires_explicit_stop(self):
        path = Path(__file__).resolve().parents[1] / 'scripts/posta_experimental_generation.py'
        source = importlib.util.spec_from_file_location('experimental_generation_identity_test', path)
        generation = importlib.util.module_from_spec(source); source.loader.exec_module(generation)
        properties = {'MainPID': '7', 'ControlGroup': '/system.slice/example.service', 'InvocationID': 'a' * 32,
                      'ActiveState': 'deactivating', 'Delegate': 'yes', 'Restart': 'no'}
        response = SimpleNamespace(stdout=''.join(f'{key}={value}\n' for key, value in properties.items()))
        with patch.object(generation.subprocess, 'run', return_value=response), \
                patch.object(generation.os, 'getpid', return_value=7), \
                patch.object(generation.Path, 'read_text', return_value='0::/system.slice/example.service\n'):
            with self.assertRaises(RuntimeError): generation._unit_identity('example.service')
            self.assertEqual(generation._unit_identity('example.service', stopping=True), properties)
            self.assertEqual(generation._unit_identity('example.service', stopping=lambda: True), properties)
            with self.assertRaises(RuntimeError): generation._unit_identity('example.service', stopping=lambda: False)
            observed = {'stop': False}
            def signal_during_query(*_args, **_kwargs):
                observed['stop'] = True
                return response
            with patch.object(generation.subprocess, 'run', side_effect=signal_during_query):
                self.assertEqual(generation._unit_identity('example.service', stopping=lambda: observed['stop']), properties)


if __name__ == '__main__': unittest.main()
