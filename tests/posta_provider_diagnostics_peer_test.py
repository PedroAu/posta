import importlib.util
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest import mock


PATH = Path(__file__).resolve().parents[1] / 'scripts/posta_provider_diagnostics_peer.py'
SPEC = importlib.util.spec_from_file_location('operational_domain_peer_test', PATH)
DOMAIN = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(DOMAIN)


class FakePeer:
    """Exercise socket lifecycle separately from the real peer authentication."""

    @staticmethod
    def service_identity(unit, pid, end):
        return 'a' * 32

    @staticmethod
    def remaining(end):
        import time
        return max(0.01, end - time.monotonic())

    @staticmethod
    def pin_authenticated_peer(stream, unit, uid, gid, end, tag):
        return (os.open('/dev/null', os.O_RDONLY),)

    @staticmethod
    def check_pinned_peer(pin, end):
        os.fstat(pin[0])


class DomainPeerTest(unittest.TestCase):
    def test_coordinator_accepts_only_the_two_declared_channel_groups(self):
        coordinator = types.SimpleNamespace(pw_uid=101, pw_gid=201)
        diagnostics = types.SimpleNamespace(pw_uid=102, pw_gid=202)
        users = {'posta-intake-coordinator': coordinator, 'posta-provider-diagnostics': diagnostics}
        groups = {'posta-diagnostics': types.SimpleNamespace(gr_gid=209),
                  'posta-domain': types.SimpleNamespace(gr_gid=207)}
        with mock.patch.object(DOMAIN.pwd, 'getpwnam', side_effect=users.__getitem__), \
             mock.patch.object(DOMAIN.grp, 'getgrnam', side_effect=groups.__getitem__), \
             mock.patch.object(DOMAIN.os, 'getresuid', return_value=(101, 101, 101), create=True), \
             mock.patch.object(DOMAIN.os, 'getresgid', return_value=(201, 201, 201), create=True), \
             mock.patch.object(DOMAIN.os, 'getgroups', return_value=[201, 207, 209]):
            self.assertEqual(DOMAIN._identities('coordinator')[0], coordinator)
            with mock.patch.object(DOMAIN.os, 'getgroups', return_value=[201, 207, 209, 999]):
                with self.assertRaises(RuntimeError):
                    DOMAIN._identities('coordinator')

    def test_service_identity_binds_exact_unit_and_cgroup(self):
        unit = 'posta-provider-diagnostics.service'
        response = types.SimpleNamespace(stdout=(
            'ActiveState=active\nMainPID=123\nInvocationID=' + 'a' * 32 +
            '\nControlGroup=/system.slice/system-posta.slice/' + unit +
            '\nRestart=no\n'
        ))
        with mock.patch.object(DOMAIN.subprocess, 'run', return_value=response):
            self.assertEqual(DOMAIN._service_identity(unit, 123, time.monotonic() + 5), 'a' * 32)
            with self.assertRaises(RuntimeError):
                DOMAIN._service_identity('other.service', 123, time.monotonic() + 5)
            response.stdout = response.stdout.replace('system-posta.slice/', '')
            with self.assertRaises(RuntimeError):
                DOMAIN._service_identity(unit, 123, time.monotonic() + 5)

    @unittest.skipUnless(sys.platform == 'linux', 'Linux SO_PASSCRED is required')
    def test_connected_streams_are_nonblocking_and_listener_is_removed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / 'provider.sock'
            user = types.SimpleNamespace(pw_uid=os.getuid(), pw_gid=os.getgid())
            directory_pin = (root.stat().st_dev, root.stat().st_ino)
            streams = []
            errors = []

            def accept():
                try:
                    streams.append(DOMAIN.accept_coordinator(FakePeer))
                except BaseException as error:
                    errors.append(error)

            with mock.patch.object(DOMAIN, 'DIRECTORY', root), \
                 mock.patch.object(DOMAIN, 'SOCKET_PATH', path), \
                 mock.patch.object(DOMAIN, '_service_identity', FakePeer.service_identity), \
                 mock.patch.object(DOMAIN, '_identities', return_value=(user, user, os.getgid())), \
                 mock.patch.object(DOMAIN, '_directory', return_value=directory_pin), \
                 mock.patch.object(DOMAIN, '_prepare_directory', return_value=directory_pin):
                root.chmod(0o750)
                thread = threading.Thread(target=accept)
                thread.start()
                app = DOMAIN.connect_diagnostics(FakePeer)
                thread.join(5)
                self.assertFalse(thread.is_alive())
                self.assertEqual(errors, [])
                self.assertEqual(len(streams), 1)
                coordinator = streams[0]
                try:
                    self.assertFalse(app.getblocking())
                    self.assertFalse(coordinator.getblocking())
                    self.assertFalse(path.exists())
                    app.sendall(b'hello')
                    coordinator.settimeout(1)
                    self.assertEqual(coordinator.recv(5), b'hello')
                finally:
                    coordinator.close()
                    app.close()


if __name__ == '__main__':
    unittest.main()
