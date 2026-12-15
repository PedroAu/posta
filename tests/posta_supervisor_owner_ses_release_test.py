import os
import stat
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from tests import posta_supervisor_release_v2_test as base

RELEASE = base.RELEASE
SENDER = RELEASE.OwnerSesReleaseVerifier


class OwnerVerifierTest(unittest.TestCase):
    def configure(self, source, mocks):
        verifier = SENDER.__new__(SENDER)
        verifier.__dict__ = source.__dict__
        cmd = mocks['_proc_cmdline'].return_value
        mocks['_proc_cmdline'].return_value = cmd[:4] + [
            '--allow-fs-read=/proc/self/fd/20', '--allow-fs-read=/proc/self/fd/22',
            '--allow-fs-read=/proc/self/fdinfo/34',
            '--allow-fs-read=/run/credentials/posta-owner-ses.service',
        ] + cmd[-4:]
        return verifier

    def test_sender_exact_arguments_and_same_process_and_socket_across_passes(self):
        with base.ReleaseVerifierTest().main_process_fixture() as (source, mocks, _):
            sender = self.configure(source, mocks)
            with patch.object(sender, '_sender_socket', return_value=(8, 42)) as channel:
                self.assertTrue(sender.verify_sender_process(43))
                self.assertEqual(mocks['_refresh_release'].call_count, 2)
                mocks['_socket_fd'].assert_called_once_with(43, 34)
                for changed in ((8, 87), (9, 42)):
                    channel.return_value = changed
                    with self.assertRaises(RuntimeError):
                        sender.verify_sender_process(43)
                channel.return_value = (8, 42)
                with self.assertRaises(RuntimeError):
                    sender.verify_sender_process(44)
                with self.assertRaises(RuntimeError):
                    sender.verify_sender_process(43, starting=1)

    def test_sender_rejects_extra_privileges_and_replacement_during_hashing(self):
        for case in ('extra', 'missing', 'replaced', 'wrong-role'):
            with self.subTest(case=case), base.ReleaseVerifierTest().main_process_fixture() as (source, mocks, _):
                sender = self.configure(source, mocks)
                command = mocks['_proc_cmdline'].return_value
                if case == 'extra':
                    command.append('--allow-fs-read=*')
                if case == 'missing':
                    command.remove('--allow-fs-read=/proc/self/fdinfo/34')
                if case == 'wrong-role':
                    command[7] = '--allow-fs-read=/run/credentials/posta-provider-diagnostics.service'
                with patch.object(sender, '_sender_socket',
                                  side_effect=[(8, 42), (8, 43 if case == 'replaced' else 42)]), \
                        self.assertRaises(RuntimeError):
                    sender.verify_sender_process(43)

    def test_fdinfo_is_bound_to_a_nonblocking_socket(self):
        sender = SENDER.__new__(SENDER)
        for mode, flags, inode, valid in (
                (stat.S_IFSOCK, os.O_NONBLOCK, 42, True),
                (stat.S_IFREG, os.O_NONBLOCK, 42, False),
                (stat.S_IFSOCK, 0, 42, False),
                (stat.S_IFSOCK, os.O_NONBLOCK, 43, False)):
            info = SimpleNamespace(st_dev=8, st_ino=42, st_mode=mode)
            raw = f'flags:\t{flags:o}\nino:\t{inode}\n'.encode('ascii')
            with patch.object(RELEASE.os, 'stat', return_value=info), \
                    patch.object(sender, '_proc_bytes', return_value=raw):
                if valid:
                    self.assertEqual(sender._sender_socket(43), (8, 42))
                else:
                    with self.assertRaises(RuntimeError):
                        sender._sender_socket(43)

    def test_authenticated_pair_requires_reciprocal_addresses_and_stable_identities(self):
        name = '/run/posta-owner-ses-peer/owner.sock'
        client = b'\x00a0123'
        for mode in ('valid', 'wrong-peer', 'unnamed', 'different-client', 'swapped-fd', 'pid-reuse'):
            sender = SENDER.__new__(SENDER)
            accounts = {'posta-owner-ses': SimpleNamespace(pw_uid=51, pw_gid=61),
                        'posta-intake-coordinator': SimpleNamespace(pw_uid=52, pw_gid=62)}
            views = [(client, name), (name, client)]
            if mode == 'wrong-peer':
                views[0] = (client, '/tmp/not-the-owner')
            if mode == 'unnamed':
                views = [('', name), (name, '')]
            if mode == 'different-client':
                views[1] = (name, b'\x00a0124')
            sockets = [(1, 70), (1, 71), (1, 70), (1, 72 if mode == 'swapped-fd' else 71)]
            processes = [(1, 20), (1, 21), (1, 20), (1, 22 if mode == 'pid-reuse' else 21)]
            with self.subTest(mode=mode), \
                    patch.object(RELEASE.pwd, 'getpwnam', side_effect=accounts.__getitem__), \
                    patch.object(sender, '_proc_status_ids', side_effect=lambda pid:(pid+10, pid+20)), \
                    patch.object(sender, '_sender_socket', side_effect=sockets), \
                    patch.object(sender, '_proc_stat', side_effect=processes), \
                    patch.object(sender, 'verify_sender_process', return_value=True), \
                    patch.object(sender, '_inspect_channel', side_effect=views) as inspect:
                if mode == 'valid':
                    self.assertTrue(sender.verify_sender_peer(41, 42))
                    self.assertEqual([item.args for item in inspect.call_args_list],
                                     [(41, (1, 70), (42, 52, 62)), (42, (1, 71), (41, 51, 61))])
                else:
                    with self.assertRaises(RuntimeError):
                        sender.verify_sender_peer(41, 42)
                    self.assertFalse(hasattr(sender, '_pair_pin'))

    def test_denied_inspection_closes_pidfd_without_fallback(self):
        from unittest.mock import Mock
        libc = Mock()
        libc.pidfd_getfd.return_value = -1
        with patch.object(RELEASE.os, 'pidfd_open', create=True, return_value=27), \
                patch.object(RELEASE.os, 'close') as close, patch.object(RELEASE.ctypes, 'CDLL', return_value=libc):
            with self.assertRaises(RuntimeError):
                SENDER._inspect_channel(13, (1, 42), (18, 51, 61))
            libc.pidfd_getfd.assert_called_once_with(27, 34, 0)
            libc.syscall.assert_not_called()
            close.assert_called_once_with(27)
