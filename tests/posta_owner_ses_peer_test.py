import importlib.util
import os
from pathlib import Path
import socket
import types
import unittest
from unittest import mock


spec = importlib.util.spec_from_file_location(
    'owner_peer', Path(__file__).resolve().parents[1] / 'scripts/posta_owner_ses_peer.py')
owner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(owner)


class OwnerPeerTest(unittest.TestCase):
    def test_service_rejects_wrong_pid_restart_duplicate_fields_or_wrong_slice(self):
        unit = 'posta-owner-ses.service'
        base = ['MainPID=123', 'ActiveState=active', 'Restart=no',
                'ControlGroup=/system.slice/system-posta.slice/' + unit, 'InvocationID=' + 'a'*32]
        with mock.patch.object(owner.subprocess, 'run') as run:
            end = owner.time.monotonic() + 20
            for invalid in ('MainPID=321', 'ActiveState=failed', 'Restart=always',
                            'ControlGroup=/system.slice/' + unit, 'InvocationID=short', 'MainPID=123'):
                lines = list(base)
                if invalid == base[0]:
                    lines.append(invalid)
                else:
                    lines[base.index(next(s for s in base if s.split('=')[0] == invalid.split('=')[0]))] = invalid
                run.return_value.stdout = '\n'.join(lines)
                with self.subTest(value=invalid), self.assertRaises(RuntimeError):
                    owner._service_identity(unit, 123, end)
            run.return_value.stdout = '\n'.join(base)
            self.assertEqual(owner._service_identity(unit, 123, end), 'a'*32)
            with self.assertRaises(RuntimeError):
                owner._service_identity('posta-provider-diagnostics.service', 123, end)
            with self.assertRaises(RuntimeError):
                owner._service_identity(unit, 123, 0)

    def test_reject_aliases_changed_invocation_and_peer_loss_without_leaking_descriptors(self):
        for fault in ('uid', 'gid', 'group', 'invocation', 'replaced', 'dead', 'same-invocation'):
            peer = mock.Mock()
            prior = peer.service_identity
            pin = os.open(os.devnull, os.O_RDONLY)
            peer.pin_authenticated_peer.return_value = (pin, 42, 'posta-owner-ses.service',
                                                        ('a' if fault == 'same-invocation' else 'b')*32)
            if fault == 'dead':
                peer.check_pinned_peer.side_effect = RuntimeError()
            stream = mock.Mock(family=socket.AF_UNIX)
            stream.getsockopt.side_effect = [socket.SOCK_STREAM, 1]
            identities = [types.SimpleNamespace(pw_uid=31, pw_gid=41),
                          types.SimpleNamespace(pw_uid=31 if fault == 'uid' else 32, pw_gid=41 if fault == 'gid' else 42)]
            try:
                with self.subTest(fault=fault), mock.patch.dict(os.environ, POSTA_INTAKE_ROLE='coordinator',
                    INVOCATION_ID='a'*32), mock.patch.object(socket, 'SO_PASSCRED', 16, create=True), \
                    mock.patch.object(owner.pwd, 'getpwnam', side_effect=identities), \
                    mock.patch.object(os, 'getresuid', return_value=(31,)*3, create=True), \
                    mock.patch.object(os, 'getresgid', return_value=(41,)*3, create=True), \
                    mock.patch.object(os, 'getgroups', return_value=[42] if fault == 'group' else []), \
                    mock.patch.object(owner, '_service_identity', side_effect=[
                        ('c' if fault == 'invocation' else 'a')*32, ('c' if fault == 'replaced' else 'a')*32]):
                    with self.assertRaises(RuntimeError):
                        owner.authenticate_connected(peer, stream)
                    stream.close.assert_called_once()
                    self.assertIs(peer.service_identity, prior)
                    if fault in ('replaced', 'dead', 'same-invocation'):
                        peer.pin_authenticated_peer.assert_called_once()
                        with self.assertRaises(OSError):
                            os.fstat(pin)
                    else:
                        peer.pin_authenticated_peer.assert_not_called()
            finally:
                if not peer.pin_authenticated_peer.called:
                    os.close(pin)
