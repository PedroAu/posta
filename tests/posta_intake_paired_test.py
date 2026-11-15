"""Contract tests with fakes; Linux credentials/systemd need separate proof."""
import importlib.util
import os
import types
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('posta_intake_peer', Path(__file__).resolve().parents[1] / 'scripts/posta-intake-peer.py')
peer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(peer)


class ExecObserved(Exception):
    pass


class FakePath:
    def __init__(self, name, events): self.name, self.events = name, events
    def __truediv__(self, item): return FakePath(item, self.events)
    def __str__(self): return '/fixture/' + self.name
    def lstat(self): return types.SimpleNamespace(st_dev=1, st_ino=10 if self.name == 'coordinator.sock' else 11)
    def unlink(self): self.events.append(('unlink', self.name))


class FakeSocket:
    next_fd = 20
    def __init__(self, events):
        self.events = events
        self.fd = FakeSocket.next_fd
        FakeSocket.next_fd += 1
    def __enter__(self): return self
    def __exit__(self, *_args): self.close()
    def setsockopt(self, *_args): pass
    def bind(self, path): self.events.append(('bind', path))
    def connect(self, address): self.events.append(('notify', address))
    def listen(self, _n): self.events.append(('listen', self.fd))
    def settimeout(self, _n): pass
    def accept(self): self.events.append(('accept', self.fd)); return FakeSocket(self.events), None
    def fileno(self): return self.fd
    def close(self): pass


class PairedLauncher(unittest.TestCase):
    def test_watchdog_environment_is_explicit_and_bound_to_the_main_pid(self):
        current = str(os.getpid())
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(peer.watchdog_environment(), {})
        with patch.dict(os.environ, {'WATCHDOG_USEC': '3000000', 'WATCHDOG_PID': current}, clear=True):
            self.assertEqual(peer.watchdog_environment(), {'WATCHDOG_USEC': '3000000', 'WATCHDOG_PID': current})
        for env in ({'WATCHDOG_USEC': '999999'}, {'WATCHDOG_USEC': '60000001'},
                    {'WATCHDOG_USEC': '3000000', 'WATCHDOG_PID': str(os.getpid() + 1)}):
            with self.subTest(env=env), patch.dict(os.environ, env, clear=True):
                with self.assertRaises(RuntimeError): peer.watchdog_environment()

    def test_fixed_slice_identity_is_restricted_to_test_environment(self):
        unit = 'posta-worker.service'
        def response(group):
            return types.SimpleNamespace(stdout=f'ActiveState=active\nMainPID=123\nInvocationID={"a" * 32}\nControlGroup={group}\n')
        with patch.object(peer, 'remaining', return_value=10), \
             patch.object(peer.subprocess, 'run', return_value=response('/system.slice/system-posta.slice/' + unit)):
            with patch.dict(os.environ, {'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'}):
                self.assertEqual(peer.service_identity(unit, 123, 1), 'a' * 32)
            for env in ({'NODE_ENV': 'production', 'POSTA_TEST_SLICE': '1'}, {'NODE_ENV': 'test', 'POSTA_TEST_SLICE': 'other'}, {'NODE_ENV': 'test'}):
                with self.subTest(env=env), patch.dict(os.environ, env, clear=True):
                    with self.assertRaises(RuntimeError): peer.service_identity(unit, 123, 1)

    def test_peer_uid_mismatch_is_refused_before_pidfd_and_handshake(self):
        sock = types.SimpleNamespace(getsockopt=lambda *_args: peer.CRED.pack(123, 999, 201))
        with patch.object(peer.socket, 'SO_PEERCRED', 1, create=True), \
             patch.object(peer.os, 'pidfd_open', create=True) as open_pidfd, \
             patch.object(peer, 'authenticate') as authenticate:
            with self.assertRaises(RuntimeError):
                peer.pin_authenticated_peer(sock, 'posta-worker.service', 103, 201, 999999999)
            open_pidfd.assert_not_called()
            authenticate.assert_not_called()

    def test_pinned_peer_death_or_invocation_change_is_rejected(self):
        pin = (55, 123, 'posta-worker.service', 'a' * 32)
        for poll_values, invocation in [([[(55, 1)]], 'a' * 32), ([[], [(55, 1)]], 'a' * 32), ([[]], 'b' * 32)]:
            poller = types.SimpleNamespace(register=lambda *_args: None, poll=unittest.mock.Mock(side_effect=poll_values))
            with self.subTest(poll_values=poll_values, invocation=invocation), \
                 patch.object(peer.select, 'poll', return_value=poller), \
                 patch.object(peer, 'service_identity', return_value=invocation):
                with self.assertRaises(RuntimeError): peer.check_pinned_peer(pin, 999999999)

    def run_launcher(self, role, watchdog=False):
        events, executed = [], []
        accounts = {'posta-coordinator': 101, 'posta-receiver': 102, 'posta-worker': 103}
        def identity(unit, pid, _end): events.append(('identity', unit, pid)); return 'a' * 32
        def pin(_sock, unit, uid, gid, _end): events.append(('auth', unit, uid, gid)); return (300 + uid, uid, unit, 'a' * 32)
        def execute(path, argv, env): executed.append((path, argv, env)); raise ExecObserved()
        own = 101 if role == 'coordinator-paired' else 103
        source_env = {'NODE_ENV': 'test', 'NOTIFY_SOCKET': '/run/notify'}
        if watchdog: source_env['FIXTURE_WATCHDOG'] = '1'
        with patch.object(peer.sys, 'platform', 'linux'), patch.dict(peer.os.environ, source_env, clear=True), \
             patch.object(peer, 'DIRECTORY', FakePath('root', events)), \
             patch.object(peer.pwd, 'getpwnam', side_effect=lambda name: types.SimpleNamespace(pw_uid=accounts[name])), \
             patch.object(peer.grp, 'getgrnam', return_value=types.SimpleNamespace(gr_gid=201)), \
             patch.object(peer.os, 'getresuid', return_value=(own,)*3, create=True), \
             patch.object(peer.os, 'getresgid', return_value=(201,)*3, create=True), \
             patch.object(peer.os, 'getgroups', return_value=[201]), patch.object(peer.os, 'umask', return_value=0), \
             patch.object(peer.os, 'set_inheritable'), patch.object(peer.os, 'close'), patch.object(peer.os, 'execve', side_effect=execute), \
             patch.object(peer.socket, 'SO_PASSCRED', 1, create=True), \
             patch.object(peer.socket, 'socket', side_effect=lambda *_args: FakeSocket(events)), \
             patch.object(peer, 'check_path'), patch.object(peer, 'service_identity', side_effect=identity), \
             patch.object(peer, 'pin_authenticated_peer', side_effect=pin), patch.object(peer, 'check_pinned_peer'), \
             patch.object(peer, 'connect_after_listener', side_effect=lambda *_args: events.append(('connect',))):
            with self.assertRaises(ExecObserved): peer.launch_paired(role, ['/usr/bin/node', 'fixture.mjs'])
        return events, executed[0][2]

    def test_coordinator_prepares_both_listeners_and_authenticates_distinct_roles(self):
        events, env = self.run_launcher('coordinator-paired')
        self.assertEqual(len([e for e in events if e[0] == 'listen']), 2)
        self.assertLess(max(i for i, e in enumerate(events) if e[0] == 'listen'),
                        min(i for i, e in enumerate(events) if e[0] == 'accept'))
        self.assertEqual([e[1:3] for e in events if e[0] == 'auth'],
                         [('posta-receiver.service', 102), ('posta-worker.service', 103)])
        self.assertNotEqual(env['POSTA_INTAKE_CHANNEL_FD'], env['POSTA_WORKER_CHANNEL_FD'])
        self.assertIn('POSTA_NOTIFY_FD', env)
        self.assertEqual(env['NODE_ENV'], 'test')

    def test_worker_authenticates_coordinator_and_only_gets_worker_fd(self):
        events, env = self.run_launcher('worker')
        self.assertIn(('auth', 'posta-coordinator.service', 101, 201), events)
        self.assertIn('POSTA_WORKER_CHANNEL_FD', env)
        self.assertNotIn('POSTA_INTAKE_CHANNEL_FD', env)

    def test_only_the_fixed_fixture_watchdog_flag_crosses_exec(self):
        _events, env = self.run_launcher('worker', watchdog=True)
        self.assertEqual(env['FIXTURE_WATCHDOG'], '1')

    def test_non_test_environment_rejected_before_identity_lookup(self):
        with patch.object(peer.sys, 'platform', 'linux'), patch.dict(peer.os.environ, {'NODE_ENV': 'production'}), \
             patch.object(peer.pwd, 'getpwnam') as lookup:
            with self.assertRaises(RuntimeError): peer.launch_paired('worker', ['/usr/bin/node'])
            lookup.assert_not_called()


if __name__ == '__main__': unittest.main()
