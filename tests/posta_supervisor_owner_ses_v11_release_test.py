"""Lot S4b-3b (first slice): SupervisedOwnerSesV11ReleaseVerifier and the v11 sender unit candidate.

Lab only. Nothing here selects the verifier or the unit from a catalog, manifest
or role profile (S4b-4 does that). The verifier is built without a real release:
the helper pins and the fd 35 check are exercised through injected readers.
"""
import ast
import hashlib
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from tests import posta_supervisor_release_v2_test as base

ROOT = Path(__file__).resolve().parents[1]
RELEASE = base.RELEASE
V11 = RELEASE.SupervisedOwnerSesV11ReleaseVerifier
PARENT = RELEASE.SupervisedOwnerSesReleaseVerifier
UNIT = ROOT / 'infra/aws/candidates/owner-ses-v11/posta-owner-ses.service'
LAUNCHER = ROOT / 'scripts/posta-owner-ses-v11-supervised-openat.py'
EXPECTED_PINS = {
    '/opt/posta/libexec/posta-intake-coordinator-openat.py': 0o555,
    '/opt/posta/libexec/posta-owner-ses-v11-supervised-openat.py': 0o555,
    '/opt/posta/libexec/posta_owner_ses_pair_peer.py': 0o444,
    '/opt/posta/libexec/posta_owner_ses_handoff_pair.py': 0o444,
    '/opt/posta/libexec/posta-owner-ses-writer-openat.py': 0o444,
    '/opt/posta/libexec/posta_owner_ses_tls_writer.py': 0o444,
    '/opt/posta-supervisor/lib/posta_supervisor_owner_ses_veto.py': 0o444,
    '/opt/posta-supervisor/lib/posta_supervisor_owner_ses_handoff.py': 0o444,
}


def identity(mode, *, uid=0, gid=0, links=1, kind=stat.S_IFREG):
    return (1, 2, uid, gid, kind | mode, links, 10, 0, 0)


class Pins:
    """A consistent set of pinned files: captured bytes, manifest digests, identities."""

    def __init__(self):
        self.files = {path: path.encode() for path in EXPECTED_PINS}
        self.modes = {path: identity(mode) for path, mode in EXPECTED_PINS.items()}
        self.reads = []

    @property
    def captured(self):
        return dict(self.files)

    @property
    def sources(self):
        return {path: hashlib.sha256(raw).hexdigest() for path, raw in self.files.items()}

    def read(self, path, limit):
        self.reads.append(path)
        return self.files[path], self.modes[path]

    def verifier(self, *, captured=None, sources=None, read=None):
        value = V11.__new__(V11)
        value.captured = self.captured if captured is None else captured
        value.manifest = {'sources': self.sources if sources is None else sources}
        value._closed = False
        value.read_protected = read or self.read
        return value


class HelperPinTest(unittest.TestCase):
    def test_the_pinned_set_is_exactly_the_documented_one(self):
        self.assertEqual(dict(V11.helper_pins), EXPECTED_PINS)
        self.assertEqual(len(V11.helper_pins), len(EXPECTED_PINS))
        self.assertEqual(V11.launcher_name, 'posta-owner-ses-v11-supervised-openat.py')
        self.assertTrue(issubclass(V11, PARENT))
        self.assertEqual(set(V11.helper_names), {path.rsplit('/', 1)[1] for path in EXPECTED_PINS
                                                  if path.startswith('/opt/posta/libexec/')})
        # The inert launcher is not part of the v11 helper set.
        self.assertNotIn('posta-owner-ses-supervised-openat.py', V11.helper_names)
        self.assertNotIn('posta-owner-ses-supervised-openat.py', PARENT.helper_names[0:1])

    def test_a_consistent_set_loads_and_only_the_pinned_paths_are_read(self):
        pins = Pins()
        loaded = pins.verifier()._load_helper_contracts()
        self.assertEqual(set(loaded), set(EXPECTED_PINS))
        self.assertEqual(sorted(pins.reads), sorted(EXPECTED_PINS))

    def test_the_pins_agree_with_the_launcher_the_writer_verifier_and_the_supervisor_modules(self):
        text = LAUNCHER.read_text()
        for constant in ('LAUNCHER', 'BASE', 'PAIR', 'HANDOFF_PAIR'):
            path = re.search(rf"^{constant} = '([^']+)'", text, re.MULTILINE).group(1)
            self.assertIn(path, EXPECTED_PINS, constant)
        writer = (ROOT / 'scripts/posta_owner_ses_writer_verifier.py').read_text()
        for constant in ('SOURCE', 'LAUNCHER'):
            path = re.search(rf"^{constant} = '([^']+)'", writer, re.MULTILINE).group(1)
            self.assertEqual(EXPECTED_PINS[path], 0o444, constant)
        for path in EXPECTED_PINS:
            name = path.rsplit('/', 1)[1]
            # The base launcher is installed under a dashed name.
            if name == 'posta-intake-coordinator-openat.py':
                name = 'posta_intake_coordinator_openat.py'
            self.assertTrue((ROOT / 'scripts' / name).is_file(), name)

    def test_swapped_unmeasured_or_uncaptured_bytes_are_refused(self):
        for path in EXPECTED_PINS:
            pins = Pins()
            with self.subTest(case='swapped-on-disk', path=path), self.assertRaises(RuntimeError):
                pins.files[path] = b'swapped'
                pins.verifier(captured={**pins.captured, path: path.encode()})._load_helper_contracts()
            pins = Pins()
            with self.subTest(case='wrong-digest', path=path), self.assertRaises(RuntimeError):
                pins.verifier(sources={**pins.sources, path: '0' * 64})._load_helper_contracts()
            pins = Pins()
            with self.subTest(case='unmeasured', path=path), self.assertRaises(RuntimeError):
                pins.verifier(sources={k: v for k, v in pins.sources.items() if k != path})._load_helper_contracts()
            pins = Pins()
            with self.subTest(case='uncaptured', path=path), self.assertRaises(RuntimeError):
                pins.verifier(captured={k: v for k, v in pins.captured.items() if k != path})._load_helper_contracts()
            pins = Pins()
            with self.subTest(case='missing-file', path=path), self.assertRaises(RuntimeError):
                def read(target, limit, pins=pins, path=path):
                    if target == path:
                        raise FileNotFoundError(target)
                    return pins.read(target, limit)
                pins.verifier(read=read)._load_helper_contracts()

    def test_wrong_modes_types_owners_and_link_counts_are_refused(self):
        for path, mode in EXPECTED_PINS.items():
            wrong = {
                'writable': identity(mode | 0o022),
                'private': identity(0o400),
                'executable-where-not': identity(0o555 if mode == 0o444 else 0o444),
                'owner-writable': identity(mode | 0o200),
                'symlink': identity(mode, kind=stat.S_IFLNK),
                'directory': identity(mode, kind=stat.S_IFDIR),
                'fifo': identity(mode, kind=stat.S_IFIFO),
                'not-root': identity(mode, uid=1000),
                'wrong-group': identity(mode, gid=1000),
                'hard-linked': identity(mode, links=2),
                'short-identity': (1, 2, 0, 0, stat.S_IFREG | mode),
            }
            for name, bad in wrong.items():
                pins = Pins()
                pins.modes[path] = bad
                with self.subTest(path=path, case=name), self.assertRaises(RuntimeError):
                    pins.verifier()._load_helper_contracts()

    def test_extra_or_unknown_paths_cannot_stand_in_for_a_pin(self):
        # A reader that serves a path outside the set cannot satisfy the exact set.
        pins = Pins()
        outsider = '/opt/posta/libexec/posta-owner-ses-supervised-openat.py'
        pins.files[outsider] = b'inert'
        pins.modes[outsider] = identity(0o555)
        sources = {**pins.sources}
        captured = {**pins.captured}
        loaded = pins.verifier(sources=sources, captured=captured)._load_helper_contracts()
        self.assertNotIn(outsider, loaded)
        self.assertNotIn(outsider, pins.reads)
        # Without a pin for the v11 launcher the inert launcher is no substitute.
        v11_path = '/opt/posta/libexec/posta-owner-ses-v11-supervised-openat.py'
        with self.assertRaises(RuntimeError):
            pins.verifier(captured={k: v for k, v in captured.items() if k != v11_path},
                          sources={k: v for k, v in sources.items() if k != v11_path})._load_helper_contracts()

    def test_a_manifest_without_a_source_table_is_refused_and_a_closed_verifier_reads_nothing(self):
        pins = Pins()
        verifier = pins.verifier()
        verifier.manifest = {}
        with self.assertRaises(RuntimeError):
            verifier._load_helper_contracts()
        verifier.manifest = {'sources': []}
        with self.assertRaises(RuntimeError):
            verifier._load_helper_contracts()
        closed = pins.verifier()
        closed._closed = True
        pins.reads.clear()
        with self.assertRaises(RuntimeError):
            closed._load_helper_contracts()
        self.assertEqual(pins.reads, [])

    def test_a_change_in_any_pin_after_construction_is_refused_on_refresh(self):
        pins = Pins()
        verifier = pins.verifier()
        verifier._helpers = verifier._load_helper_contracts()
        with patch.object(RELEASE.ApplicationReleaseVerifier, '_refresh_release'):
            verifier._refresh_release()
            for path in EXPECTED_PINS:
                changed = Pins()
                changed.modes[path] = (9, 9) + identity(EXPECTED_PINS[path])[2:]
                verifier.read_protected = changed.read
                with self.subTest(path=path), self.assertRaises(RuntimeError):
                    verifier._refresh_release()
        verifier._helpers = {k: v for k, v in verifier._helpers.items() if k != next(iter(EXPECTED_PINS))}
        verifier.read_protected = pins.read
        with patch.object(RELEASE.ApplicationReleaseVerifier, '_refresh_release'), self.assertRaises(RuntimeError):
            verifier._refresh_release()

    def test_policy_11_never_runs_the_coordinator_peer_check(self):
        with self.assertRaises(RuntimeError):
            V11.__new__(V11).verify_sender_peer(1234, 5678)


class SenderProcessTest(unittest.TestCase):
    LISTING = ('Num       RefCount Protocol Flags    Type St Inode Path\n'
               '0: 00000002 00000000 00000000 0005 03 42\n')

    def verifier(self):
        value = V11.__new__(V11)
        value.__dict__['_closed'] = False
        return value

    def handoff(self, *, mode=stat.S_IFSOCK, flags=os.O_NONBLOCK, inode=42, listing=None, fds=None,
                other_holder=False, flag_lines=1):
        verifier = self.verifier()
        info = SimpleNamespace(st_dev=8, st_ino=42, st_mode=mode)
        raw = (f'flags:\t{flags:o}\n' * flag_lines + f'ino:\t{inode}\n').encode('ascii')
        listing = self.LISTING if listing is None else listing
        stats = {'35': info, '34': SimpleNamespace(st_dev=8, st_ino=7, st_mode=stat.S_IFSOCK),
                 '3': SimpleNamespace(st_dev=8, st_ino=9, st_mode=stat.S_IFREG)}
        if other_holder:
            stats['40'] = info
        if fds is not None:
            stats = fds

        def stat_of(path):
            return stats[path.rsplit('/', 1)[1]]

        def proc_bytes(pid, name, limit):
            return raw if name.startswith('fdinfo') else listing.encode('ascii')
        patches = (patch.object(RELEASE.os, 'stat', side_effect=stat_of),
                   patch.object(RELEASE.os, 'listdir', return_value=list(stats)),
                   patch.object(verifier, '_proc_bytes', side_effect=proc_bytes))
        return verifier, patches

    def check(self, **kwargs):
        verifier, patches = self.handoff(**kwargs)
        with patches[0], patches[1], patches[2]:
            return verifier._handoff_socket(43)

    def test_fd35_accepts_one_nonblocking_connected_seqpacket_listed_in_the_sender_netns(self):
        self.assertEqual(self.check(), (8, 42))

    def test_fd35_refuses_every_deviation(self):
        cases = {
            'not-a-socket': dict(mode=stat.S_IFREG),
            'blocking': dict(flags=0),
            'inode-mismatch': dict(inode=43),
            'not-listed': dict(listing=self.LISTING.replace(' 42\n', ' 99\n')),
            'listed-as-stream': dict(listing=self.LISTING.replace('0005', '0001')),
            'listed-unconnected': dict(listing=self.LISTING.replace(' 03 ', ' 01 ')),
            'empty-listing': dict(listing=''),
            'no-header': dict(listing=self.LISTING.split('\n', 1)[1]),
            'second-descriptor-of-the-inode': dict(other_holder=True),
            'two-flag-lines': dict(flag_lines=2),
            'another-listed-seqpacket-at-another-fd': dict(
                listing=self.LISTING + '1: 00000002 00000000 00000000 0005 03 77\n',
                fds={'35': SimpleNamespace(st_dev=8, st_ino=42, st_mode=stat.S_IFSOCK),
                     '40': SimpleNamespace(st_dev=8, st_ino=77, st_mode=stat.S_IFSOCK)}),
            'non-numeric-fd-name': dict(fds={'35': SimpleNamespace(st_dev=8, st_ino=42, st_mode=stat.S_IFSOCK),
                                             'x': SimpleNamespace(st_dev=8, st_ino=1, st_mode=stat.S_IFREG)}),
        }
        for name, kwargs in cases.items():
            with self.subTest(case=name), self.assertRaises(RuntimeError):
                self.check(**kwargs)

    def test_fd35_refuses_an_unreadable_process(self):
        verifier = self.verifier()
        with patch.object(RELEASE.os, 'stat', side_effect=FileNotFoundError):
            with self.assertRaises(RuntimeError):
                verifier._handoff_socket(43)

    def test_sender_process_checks_fd35_around_the_parent_checks_and_pins_the_process(self):
        verifier = self.verifier()
        with patch.object(verifier, '_proc_stat', return_value=(43, 9)), \
                patch.object(verifier, '_handoff_socket', return_value=(8, 42)) as handoff, \
                patch.object(PARENT, 'verify_sender_process', return_value=True) as parent:
            self.assertTrue(verifier.verify_sender_process(43))
            self.assertEqual(handoff.call_count, 2)
            parent.assert_called_once_with(43)
            self.assertTrue(verifier.verify_sender_process(43))
            with self.assertRaises(RuntimeError):
                verifier.verify_sender_process(44)
            with self.assertRaises(RuntimeError):
                verifier.verify_sender_process(43, starting=1)
            with self.assertRaises(RuntimeError):
                verifier.verify_sender_process(1)

    def test_a_replaced_fd35_or_a_recycled_pid_between_the_passes_is_refused(self):
        verifier = self.verifier()
        with patch.object(verifier, '_proc_stat', return_value=(43, 9)), \
                patch.object(verifier, '_handoff_socket', side_effect=[(8, 42), (8, 43)]), \
                patch.object(PARENT, 'verify_sender_process', return_value=True):
            with self.assertRaises(RuntimeError):
                verifier.verify_sender_process(43)
        verifier = self.verifier()
        with patch.object(verifier, '_proc_stat', side_effect=[(43, 9), (43, 10)]), \
                patch.object(verifier, '_handoff_socket', return_value=(8, 42)), \
                patch.object(PARENT, 'verify_sender_process', return_value=True):
            with self.assertRaises(RuntimeError):
                verifier.verify_sender_process(43)
        verifier = self.verifier()
        with patch.object(verifier, '_proc_stat', return_value=(43, 9)), \
                patch.object(verifier, '_handoff_socket', side_effect=[(8, 42), (8, 42), (8, 50), (8, 50)]), \
                patch.object(PARENT, 'verify_sender_process', return_value=True):
            self.assertTrue(verifier.verify_sender_process(43))
            with self.assertRaises(RuntimeError):
                verifier.verify_sender_process(43)

    def test_a_refused_fd35_change_stays_refused_on_the_next_call(self):
        verifier = self.verifier()
        with patch.object(verifier, '_proc_stat', return_value=(43, 9)), \
                patch.object(PARENT, 'verify_sender_process', return_value=True):
            with patch.object(verifier, '_handoff_socket', return_value=(8, 42)):
                self.assertTrue(verifier.verify_sender_process(43))
            for _ in range(3):
                with patch.object(verifier, '_handoff_socket', return_value=(8, 50)), \
                        self.assertRaises(RuntimeError):
                    verifier.verify_sender_process(43)
            with patch.object(verifier, '_handoff_socket', return_value=(8, 42)):
                self.assertTrue(verifier.verify_sender_process(43))

    def test_the_order_is_fd35_then_the_parent_checks_then_fd35(self):
        verifier = self.verifier()
        calls = []
        with patch.object(verifier, '_proc_stat', return_value=(43, 9)), \
                patch.object(verifier, '_handoff_socket', side_effect=lambda pid: calls.append('fd35') or (8, 42)), \
                patch.object(PARENT, 'verify_sender_process',
                             side_effect=lambda *a, **k: calls.append('parent') or True):
            self.assertTrue(verifier.verify_sender_process(43))
        self.assertEqual(calls, ['fd35', 'parent', 'fd35'])

    def test_the_parent_checks_failing_fails_the_sender(self):
        verifier = self.verifier()
        with patch.object(verifier, '_proc_stat', return_value=(43, 9)), \
                patch.object(verifier, '_handoff_socket', return_value=(8, 42)), \
                patch.object(PARENT, 'verify_sender_process', side_effect=RuntimeError('x')):
            with self.assertRaises(RuntimeError):
                verifier.verify_sender_process(43)
            self.assertFalse(hasattr(verifier, '_handoff_pin'))

    def test_starting_phase_delegates_without_touching_fd35(self):
        verifier = self.verifier()
        with patch.object(verifier, '_handoff_socket') as handoff, \
                patch.object(PARENT, 'verify_sender_process', return_value=True) as parent:
            self.assertTrue(verifier.verify_sender_process(43, starting=True))
            parent.assert_called_once_with(43, starting=True)
            handoff.assert_not_called()


@unittest.skipUnless(sys.platform == 'linux', 'real /proc and AF_UNIX SEQPACKET semantics need Linux')
class RealProcessFd35Test(unittest.TestCase):
    """Runs the fd 35 check against a real child process holding real sockets."""

    # The test process keeps every peer end, so the child holds only the ends it is meant to hold.
    CHILD = (
        'import os, sys\n'
        'kind, mode, first, second = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])\n'
        'os.set_blocking(first, mode == "blocking")\n'
        'os.dup2(first, 35, inheritable=False)\n'
        'if kind == "second-holder":\n'
        '    os.dup2(first, 40, inheritable=False)\n'
        'if kind == "second-seqpacket":\n'
        '    os.dup2(second, 40, inheritable=False)\n'
        'os.close(first)\n'
        'os.close(second)\n'
        'print("ready", flush=True)\n'
        'sys.stdin.read()\n')

    def run_case(self, kind, mode='nonblocking'):
        seq, strm = socket.SOCK_SEQPACKET, socket.SOCK_STREAM
        if kind == 'unconnected':
            ends = [socket.socket(socket.AF_UNIX, seq)]
        else:
            ends = list(socket.socketpair(socket.AF_UNIX, strm if kind == 'stream' else seq))
        extra = list(socket.socketpair(socket.AF_UNIX, seq))
        child = subprocess.Popen([sys.executable, '-I', '-c', self.CHILD, kind, mode, str(ends[0].fileno()),
                                  str(extra[0].fileno())], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 pass_fds=(ends[0].fileno(), extra[0].fileno()))
        try:
            self.assertEqual(child.stdout.readline().strip(), b'ready')
            verifier = V11.__new__(V11)
            verifier.__dict__['_closed'] = False
            try:
                return verifier._handoff_socket(child.pid)
            except RuntimeError:
                return None
        finally:
            child.stdin.close()
            child.wait(timeout=10)
            child.stdout.close()
            for end in ends + extra:
                end.close()

    def test_the_correct_shape_is_accepted(self):
        self.assertIsNotNone(self.run_case('seqpacket'))

    def test_every_deviation_is_refused_against_a_real_process(self):
        for kind, mode in (('second-seqpacket', 'nonblocking'), ('second-holder', 'nonblocking'),
                           ('seqpacket', 'blocking'), ('stream', 'nonblocking'),
                           ('unconnected', 'nonblocking')):
            with self.subTest(case=kind, mode=mode):
                self.assertIsNone(self.run_case(kind, mode))


class SenderArgvTest(unittest.TestCase):
    def configure(self, source, mocks, flags):
        verifier = V11.__new__(V11)
        verifier.__dict__ = source.__dict__
        command = mocks['_proc_cmdline'].return_value
        mocks['_proc_cmdline'].return_value = command[:4] + [
            '--allow-fs-read=/proc/self/fd/20', '--allow-fs-read=/proc/self/fd/22', *flags,
            '--allow-fs-read=/run/credentials/posta-owner-ses.service'] + command[-4:]
        return verifier

    def run_case(self, flags):
        with base.ReleaseVerifierTest().main_process_fixture() as (source, mocks, _):
            sender = self.configure(source, mocks, flags)
            with patch.object(sender, '_sender_socket', return_value=(8, 41)), \
                    patch.object(sender, '_handoff_socket', return_value=(8, 42)):
                return sender.verify_sender_process(43)

    def test_the_argv_the_v11_launcher_execs_is_exactly_what_the_verifier_expects(self):
        self.assertTrue(self.run_case(list(V11.channel_read_flags)))
        text = LAUNCHER.read_text()
        for flag in V11.channel_read_flags:
            self.assertIn(flag.split('=', 1)[1], text if 'fdinfo' not in flag else text + '/proc/self/fdinfo/34')
        permission = re.search(r'PERMISSION_READS = \(([^)]*)\)', text, re.DOTALL).group(1)
        self.assertEqual(tuple(re.findall(r"'([^']+)'", permission)),
                         tuple(flag.split('=', 1)[1] for flag in V11.channel_read_flags))
        self.assertIn("*('--allow-fs-read=' + path for path in PERMISSION_READS)", text)

    def test_the_inert_argv_a_missing_flag_or_an_extra_one_is_refused(self):
        flags = list(V11.channel_read_flags)
        for name, bad in {
            'inert-argv': [flags[0]],
            'missing-sys-class-net': flags[:-1],
            'missing-fdinfo-35': [flags[0], *flags[2:]],
            'reordered': [flags[1], flags[0], *flags[2:]],
            'extra': [*flags, '--allow-fs-read=*'],
            'broader-proc': [*flags[:2], '--allow-fs-read=/proc', *flags[3:]],
        }.items():
            with self.subTest(case=name), self.assertRaises(RuntimeError):
                self.run_case(bad)


class UnitCandidateTest(unittest.TestCase):
    def lines(self):
        return [line for line in UNIT.read_text().splitlines() if line and not line.startswith('#')]

    def values(self, key):
        return [line.split('=', 1)[1] for line in self.lines() if line.startswith(key + '=')]

    def test_the_sender_has_a_private_network_unix_sockets_only_and_the_v11_launcher(self):
        self.assertEqual(self.values('PrivateNetwork'), ['yes'])
        self.assertEqual(self.values('RestrictAddressFamilies'), ['AF_UNIX'])
        self.assertEqual(self.values('IPAddressDeny'), ['any'])
        self.assertEqual(self.values('IPAddressAllow'), [])
        self.assertEqual(self.values('ExecStart'),
                         ['/usr/bin/python3 -I -B /opt/posta/libexec/posta-owner-ses-v11-supervised-openat.py'])
        text = '\n'.join(self.lines())
        for forbidden in ('AF_INET', 'AF_INET6', 'DynamicUser', 'Restart=on', 'Restart=always',
                          'AmbientCapabilities=CAP', 'posta-owner-ses-supervised-openat.py',
                          'posta-owner-ses-openat.py', 'posta_owner_ses_peer.py', 'posta-owner-ses-peer-sha256',
                          'posta-intake-peer', 'ExecStartPre', 'ExecStartPost', 'systemctl'):
            self.assertNotIn(forbidden, text)

    def test_the_hardening_is_at_least_the_writer_units(self):
        for key, value in (('NoNewPrivileges', 'yes'), ('LimitCORE', '0'), ('CapabilityBoundingSet', ''),
                           ('AmbientCapabilities', ''), ('ProtectSystem', 'strict'), ('ProtectHome', 'yes'),
                           ('PrivateTmp', 'yes'), ('PrivateDevices', 'yes'), ('PrivateIPC', 'yes'),
                           ('ProtectProc', 'invisible'), ('ProtectControlGroups', 'yes'),
                           ('ProtectKernelTunables', 'yes'), ('ProtectKernelModules', 'yes'),
                           ('ProtectKernelLogs', 'yes'), ('ProtectClock', 'yes'), ('ProtectHostname', 'yes'),
                           ('RestrictNamespaces', 'yes'), ('RestrictRealtime', 'yes'), ('RestrictSUIDSGID', 'yes'),
                           ('LockPersonality', 'yes'), ('SystemCallArchitectures', 'native'),
                           ('KillMode', 'control-group'), ('Restart', 'no'), ('UMask', '0077')):
            self.assertEqual(self.values(key), [value], key)
        # The Node entry reads /proc/net/unix and /proc/self/net (outside the pid subset).
        self.assertEqual(self.values('ProcSubset'), [])
        writer = (ROOT / 'infra/aws/candidates/owner-ses-writer/posta-owner-ses-writer.service').read_text()
        for key in ('ProtectProc', 'PrivateIPC', 'ProtectClock', 'ProtectHostname', 'RestrictNamespaces'):
            self.assertIn(key + '=', writer)
        self.assertEqual(self.values('User'), ['posta-owner-ses'])
        self.assertEqual(self.values('Group'), ['posta-owner-ses'])
        self.assertEqual(self.values('Environment')[1], 'POSTA_INTAKE_ROLE=owner-ses')

    def test_credentials_are_the_ones_the_launcher_and_the_node_entry_read_and_nothing_else(self):
        names = [value.split(':', 1)[0] for value in self.values('LoadCredential')]
        launcher = re.findall(r"_credential_digest\(credential_fd, '([^']+)'\)", LAUNCHER.read_text())
        self.assertEqual(sorted(launcher), ['posta-coordinator-launcher-sha256', 'posta-owner-ses-handoff-pair-sha256',
                                            'posta-owner-ses-pair-peer-sha256'])
        for name in launcher:
            self.assertIn(name, names)
        material = (ROOT / 'server/intake/operational-owner-ses-material.mjs').read_text()
        for name in ('posta-owner-ses-config', 'posta-owner-ses-config-sha256', 'posta-owner-ses-credentials'):
            self.assertIn(f"'{name}'", material)
            self.assertIn(name, names)
        self.assertIn('posta-owner-ses-release-selection', names)
        self.assertEqual(len(names), len(set(names)))
        self.assertEqual(sorted(names), sorted(set(launcher) | {
            'posta-owner-ses-config', 'posta-owner-ses-config-sha256', 'posta-owner-ses-credentials',
            'posta-owner-ses-release-selection'}))

    def test_provisional_parts_are_placeholders_that_fail_closed(self):
        sources = {value.split(':', 1)[0]: value.split(':', 1)[1] for value in self.values('LoadCredential')}
        placeholder = sources['posta-owner-ses-credentials']
        # Absolute and never present: systemd fails the unit at the credentials step.
        # A bare token is a credential name that systemd would silently skip.
        self.assertRegex(placeholder, r'^/etc/posta/intake/@POSTA_[A-Z_]+@$')
        self.assertTrue(placeholder.startswith('/'))
        self.assertIn('PLACEHOLDER (E4', UNIT.read_text())
        others = [value for name, value in sources.items() if name != 'posta-owner-ses-credentials']
        inaccessible = ' '.join(self.values('InaccessiblePaths')).split()
        self.assertIn('-/run/dbus', inaccessible)
        self.assertIn('-/run/systemd/resolve', inaccessible)
        for value in others:
            self.assertTrue(value.startswith('/etc/posta/intake/'), value)
            self.assertNotIn('@', value)
        # Nothing else is a token, and no real address or account material is present.
        self.assertEqual(re.findall(r'@[A-Z][A-Z_]+@', UNIT.read_text()), ['@POSTA_OWNER_SES_CREDENTIAL_SOURCE@'])
        self.assertNotRegex(UNIT.read_text(), r'\d+\.\d+\.\d+\.\d+|[\w.+-]+@[\w-]+\.[a-z]{2,}|arn:aws|\b\d{12}\b')

    def test_every_pinned_libexec_file_the_launcher_loads_is_read_only_in_the_unit(self):
        readonly = ' '.join(self.values('ReadOnlyPaths')).split()
        text = LAUNCHER.read_text()
        for constant in ('LAUNCHER', 'BASE', 'PAIR', 'HANDOFF_PAIR', 'RELEASES'):
            literal = re.search(rf"^{constant} = ('[^']+')", text, re.MULTILINE)
            if literal is None:
                continue
            path = literal.group(1).strip("'")
            self.assertIn(path, readonly, constant)
        self.assertIn('/etc/systemd/system/posta-owner-ses.service', readonly)
        self.assertIn('/opt/posta/libexec/posta_owner_ses_handoff_pair.py', readonly)

    def test_the_other_candidate_units_are_not_replaced_by_this_one(self):
        inert = (ROOT / 'infra/aws/candidates/owner-ses-inert/posta-owner-ses.service').read_text()
        self.assertIn('posta-owner-ses-supervised-openat.py', inert)
        self.assertNotEqual(inert, UNIT.read_text())
        self.assertEqual(sorted(path.name for path in UNIT.parent.iterdir()), ['posta-owner-ses.service'])


class NothingReferencesTheV11VerifierYetTest(unittest.TestCase):
    def test_no_production_catalog_manifest_or_entry_names_the_v11_verifier_or_unit(self):
        needle = ('SupervisedOwnerSesV11ReleaseVerifier', 'owner-ses-v11/posta-owner-ses.service')
        for path in ROOT.joinpath('scripts').iterdir():
            if path.suffix in ('.py', '.mjs') and path.name != 'posta_supervisor_release_v2.py':
                text = path.read_text(errors='replace')
                if path.name == 'posta-supervisor-operational-v2.py':
                    # S4b-4a: the real policy 11 entry selects the v11 verifier at exactly one site.
                    self.assertEqual(text.count('SupervisedOwnerSesV11ReleaseVerifier'), 2)  # comment + call
                    self.assertEqual(text.count('release_module.SupervisedOwnerSesV11ReleaseVerifier('), 1)
                    text = text.replace('release_module.SupervisedOwnerSesV11ReleaseVerifier(', '').replace(
                        'by SupervisedOwnerSesV11ReleaseVerifier', '')
                if path.name == 'package-owner-ses-v11-release.py':
                    # S4b-3b second slice: the inert packager loads the class to read its pins, in one function.
                    tree = ast.parse(text)
                    kept = [node for node in tree.body
                            if not (isinstance(node, ast.FunctionDef) and node.name == '_load_verifier')]
                    self.assertEqual(len(kept), len(tree.body) - 1)
                    function = [node for node in tree.body
                                if isinstance(node, ast.FunctionDef) and node.name == '_load_verifier'][0]
                    self.assertEqual((function.decorator_list, function.args.defaults, function.args.kw_defaults,
                                      function.args.args, function.returns), ([], [], [], [], None))
                    self.assertEqual(len([node for node in ast.walk(function) if isinstance(node, ast.Constant)
                                          and isinstance(node.value, str) and 'owner-ses-v11' in node.value]), 0)
                    text = ast.unparse(ast.Module(body=kept, type_ignores=[]))
                for item in needle:
                    self.assertNotIn(item, text, (path.name, item))


if __name__ == '__main__':
    unittest.main()
