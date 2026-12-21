"""0.2.1 lot S3: writer process verifier, launcher-side handoff pair and writer unit candidate."""
import fcntl
import hashlib
import importlib.util
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
LINUX = sys.platform == 'linux'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


VERIFIER = load('posta_owner_ses_writer_verifier_under_test', 'scripts/posta_owner_ses_writer_verifier.py')
PAIR = load('posta_owner_ses_handoff_pair_under_test', 'scripts/posta_owner_ses_handoff_pair.py')
WRITER = load('posta_owner_ses_tls_writer_verifier_peer', 'scripts/posta_owner_ses_tls_writer.py')
LAUNCHER_MODULE = load('posta_owner_ses_writer_launcher_verifier_peer', 'scripts/posta-owner-ses-writer-openat.py')
UNIT = ROOT / 'infra/aws/candidates/owner-ses-writer/posta-owner-ses-writer.service'
PYTHON_SHA = hashlib.sha256(Path(os.path.realpath(sys.executable)).read_bytes()).hexdigest()


def files(source=b'writer source', unit=b'[Service]\n'):
    return {VERIFIER.SOURCE: (source, 0o100444), VERIFIER.LAUNCHER: (b'writer launcher', 0o100444),
            VERIFIER.UNIT: (unit, 0o100644)}


def build(cls=VERIFIER.OwnerSesWriterReleaseVerifier, table=None, captured=None, manifest=None,
          python_sha256=PYTHON_SHA):
    table = files() if table is None else table
    captured = {path: raw for path, (raw, _mode) in files().items()} if captured is None else captured
    manifest = manifest if manifest is not None else {
        'sources': {VERIFIER.SOURCE: hashlib.sha256(files()[VERIFIER.SOURCE][0]).hexdigest(),
                    VERIFIER.LAUNCHER: hashlib.sha256(files()[VERIFIER.LAUNCHER][0]).hexdigest()},
        'fragments': {VERIFIER.UNIT: hashlib.sha256(files()[VERIFIER.UNIT][0]).hexdigest()}}

    def read_protected(path, limit):
        raw, mode = table[path]
        return raw, (1, hash(path) & 0xffff, 0, 0, mode, 1, len(raw), 0, 0)
    return cls(read_protected=read_protected, manifest=manifest, captured=captured, python_sha256=python_sha256)


class PinTest(unittest.TestCase):
    def test_pins_source_launcher_and_unit_bytes_hash_mode_and_owner(self):
        verifier = build()
        self.assertEqual(set(verifier._pins), {VERIFIER.SOURCE, VERIFIER.LAUNCHER, VERIFIER.UNIT})
        bad = {
            'swapped-source': dict(table={**files(), VERIFIER.SOURCE: (b'swapped', 0o100444)}),
            'swapped-launcher': dict(table={**files(), VERIFIER.LAUNCHER: (b'swapped', 0o100444)}),
            'writable-launcher': dict(table={**files(), VERIFIER.LAUNCHER: (b'writer launcher', 0o100666)}),
            'unmeasured-launcher': dict(manifest={'sources': {VERIFIER.SOURCE: hashlib.sha256(b'writer source').hexdigest()},
                                                  'fragments': {VERIFIER.UNIT: hashlib.sha256(b'[Service]\n').hexdigest()}}),
            'swapped-unit': dict(table={**files(), VERIFIER.UNIT: (b'[Service]\nRestart=always\n', 0o100644)}),
            'writable-source': dict(table={**files(), VERIFIER.SOURCE: (b'writer source', 0o100666)}),
            'unmeasured': dict(manifest={'sources': {}, 'fragments': {}}),
            'uncaptured': dict(captured={}),
            'python-hash': dict(python_sha256='x'),
        }
        for name, override in bad.items():
            with self.subTest(name=name), self.assertRaises(RuntimeError):
                build(**override)
        verifier.close()
        with self.assertRaises(RuntimeError):
            verifier._refresh()

    def test_contract_matches_the_writer_and_the_unit(self):
        self.assertEqual(VERIFIER.STARTING_FDS, WRITER.INHERITED)
        self.assertEqual((VERIFIER.HANDOFF_FD, VERIFIER.CONTROL_FD, VERIFIER.ARBITRATION_FD, VERIFIER.ATTEMPT_FD),
                         (WRITER.HANDOFF_FD, WRITER.CONTROL_FD, WRITER.ARBITRATION_FD, WRITER.ATTEMPT_FD))
        # systemd starts the launcher; the launcher execs exactly the writer argv.
        self.assertIn('ExecStart=' + ' '.join(VERIFIER.OwnerSesWriterReleaseVerifier.launcher_argv) + '\n', UNIT.read_text())
        self.assertNotIn('ExecStart=' + ' '.join(VERIFIER.OwnerSesWriterReleaseVerifier.argv) + '\n', UNIT.read_text())
        self.assertEqual(VERIFIER.SOURCE.rsplit('/', 1)[1], 'posta_owner_ses_tls_writer.py')
        self.assertEqual(VERIFIER.LAUNCHER.rsplit('/', 1)[1], 'posta-owner-ses-writer-openat.py')
        self.assertEqual(VERIFIER.SOURCE, LAUNCHER_MODULE.WRITER)
        self.assertEqual(VERIFIER.OwnerSesWriterReleaseVerifier.argv, (LAUNCHER_MODULE.PYTHON, '-I', '-B', LAUNCHER_MODULE.WRITER))

    def test_measured_only_by_the_real_policy_11_entry(self):
        # Lot S4b-4a: the entry pins the writer, its verifier, its launcher and the handoff pair in
        # OWNER_SES_SOURCES and loads the verifier once. Exact counts; the release verifier never names it.
        text = (ROOT / 'scripts/posta-supervisor-operational-v2.py').read_text()
        self.assertEqual({name: text.count(name) for name in (
            'posta_owner_ses_tls_writer', 'posta_owner_ses_writer_verifier', 'posta-owner-ses-writer',
            'posta_owner_ses_handoff_pair')},
            {'posta_owner_ses_tls_writer': 1, 'posta_owner_ses_writer_verifier': 2, 'posta-owner-ses-writer': 2,
             'posta_owner_ses_handoff_pair': 1})
        self.assertNotIn('posta_owner_ses_writer_verifier', (ROOT / 'scripts/posta_supervisor_release_v2.py').read_text())

    def test_accounts_must_be_three_distinct_non_root_identities(self):
        verifier = build()
        table = {'posta-owner-ses-writer': (991, 991), 'posta-owner-ses': (990, 990),
                 'posta-intake-coordinator': (989, 989)}

        def lookup(values):
            return lambda name: mock.Mock(pw_uid=values[name][0], pw_gid=values[name][1])
        with mock.patch.object(VERIFIER.pwd, 'getpwnam', lookup(table)):
            self.assertEqual(verifier._accounts(), ((991, 991), (990, 990)))
        for change in ({'posta-owner-ses': (991, 990)}, {'posta-owner-ses': (990, 991)},
                       {'posta-intake-coordinator': (0, 0)}):
            with self.subTest(change=change), mock.patch.object(VERIFIER.pwd, 'getpwnam', lookup({**table, **change})):
                with self.assertRaises(RuntimeError):
                    verifier._accounts()


class ProcessLogicTest(unittest.TestCase):
    """verify_writer_process decisions with the /proc readers replaced."""

    def verifier(self, table, *, start=(777, 777), ids=(991, 991), cmdline=None, tcp=frozenset({4242})):
        verifier = build()
        starts = iter(start)
        sockets = {VERIFIER.CONTROL_FD: 1, VERIFIER.HANDOFF_FD: 2, 3: 4242, 4: 4343}
        patches = [
            mock.patch.object(verifier, '_starttime', side_effect=lambda _pid: next(starts)),
            mock.patch.object(verifier, '_accounts', return_value=((991, 991), (990, 990))),
            mock.patch.object(verifier, '_ids', return_value=ids),
            mock.patch.object(verifier, '_cmdline', return_value=cmdline or VERIFIER.OwnerSesWriterReleaseVerifier.argv),
            mock.patch.object(verifier, '_verify_executable', return_value=None),
            mock.patch.object(verifier, '_fd_table', return_value=tuple(sorted(table))),
            mock.patch.object(verifier, '_socket', side_effect=lambda _pid, fd: mock.Mock(st_ino=sockets[fd])),
            mock.patch.object(verifier, '_regular_read_only', return_value=None),
            mock.patch.object(verifier, '_tcp_inodes', return_value=set(tcp)),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)
        return verifier

    def test_starting_requires_exactly_the_inherited_set(self):
        self.assertTrue(self.verifier(VERIFIER.STARTING_FDS).verify_writer_process(4321, starting=True))
        for table in ((0, 1, 2, 35, 36, 37), (0, 1, 2, 3, 35, 36, 37, 38), (0, 1, 2, 35, 36, 37, 38, 39)):
            with self.subTest(table=table), self.assertRaises(RuntimeError):
                self.verifier(table).verify_writer_process(4321, starting=True)

    def test_running_allows_one_tcp_socket_and_the_closed_handoff(self):
        self.assertTrue(self.verifier((0, 1, 2, 3, 36, 37)).verify_writer_process(4321))
        self.assertTrue(self.verifier((0, 1, 2, 3, 35, 36, 37)).verify_writer_process(4321))
        for table, tcp in (((0, 1, 2, 3, 4, 36, 37), {4242, 4343}), ((0, 1, 2, 4, 36, 37), {4242}),
                           ((0, 1, 2, 3, 37), {4242})):
            with self.subTest(table=table), self.assertRaises(RuntimeError):
                self.verifier(table, tcp=tcp).verify_writer_process(4321)

    def launcher_verifier(self, table, *, cmdline=None, unix=frozenset({900}), start=(777, 777, 777, 777)):
        verifier = build()
        starts = iter(start)
        patches = [
            mock.patch.object(verifier, '_starttime', side_effect=lambda _pid: next(starts)),
            mock.patch.object(verifier, '_accounts', return_value=((991, 991), (990, 990))),
            mock.patch.object(verifier, '_ids', return_value=(991, 991)),
            mock.patch.object(verifier, '_cmdline',
                              return_value=cmdline or VERIFIER.OwnerSesWriterReleaseVerifier.launcher_argv),
            mock.patch.object(verifier, '_verify_executable', return_value=None),
            mock.patch.object(verifier, '_fd_table', return_value=tuple(sorted(table))),
            mock.patch.object(verifier, '_socket', side_effect=lambda _pid, _fd: mock.Mock(st_ino=900)),
            mock.patch.object(verifier, '_unix_inodes', return_value=set(unix)),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)
        return verifier

    def test_launcher_phase_is_argv_launcher_and_only_the_broker_socket(self):
        self.assertTrue(self.launcher_verifier((0, 1, 2, 3)).verify_writer_process(4321, launcher=True))
        self.assertTrue(self.launcher_verifier((0, 1, 2, 7)).verify_writer_process(4321, launcher=True))
        for name, kwargs in {
                'no-socket': dict(table=(0, 1, 2)),
                'two-sockets': dict(table=(0, 1, 2, 3, 4)),
                'writer-descriptors': dict(table=VERIFIER.STARTING_FDS),
                'not-a-unix-socket': dict(table=(0, 1, 2, 3), unix=frozenset({1})),
                'writer-argv': dict(table=(0, 1, 2, 3), cmdline=VERIFIER.OwnerSesWriterReleaseVerifier.argv),
                'start-moved': dict(table=(0, 1, 2, 3), start=(777, 778))}.items():
            with self.subTest(name=name), self.assertRaises(RuntimeError):
                self.launcher_verifier(**kwargs).verify_writer_process(4321, launcher=True)
        with self.assertRaises(RuntimeError):
            self.launcher_verifier((0, 1, 2, 3)).verify_writer_process(4321, launcher=True, starting=True)
        with self.assertRaises(RuntimeError):  # The launcher argv is not the writer's.
            self.launcher_verifier((0, 1, 2, 35, 36, 37, 38)).verify_writer_process(4321, starting=True)

    def test_launcher_and_writer_phases_share_one_pid_pin(self):
        verifier = self.launcher_verifier((0, 1, 2, 3), start=(777,) * 6)
        verifier.verify_writer_process(4321, launcher=True)
        with self.assertRaises(RuntimeError):
            verifier.verify_writer_process(4322, launcher=True)

    def test_identity_cmdline_start_time_and_pid_pin(self):
        for kwargs in ({'ids': (990, 990)}, {'cmdline': ('/usr/bin/python3', '-B', VERIFIER.SOURCE)},
                       {'start': (777, 778)}):
            with self.subTest(kwargs=kwargs), self.assertRaises(RuntimeError):
                self.verifier(VERIFIER.STARTING_FDS, **kwargs).verify_writer_process(4321, starting=True)
        verifier = self.verifier(VERIFIER.STARTING_FDS, start=(777, 777, 777, 777))
        verifier.verify_writer_process(4321, starting=True)
        with self.assertRaises(RuntimeError):
            verifier.verify_writer_process(4322, starting=True)
        for pid in (1, 0, True, '4321'):
            with self.subTest(pid=pid), self.assertRaises(RuntimeError):
                verifier.verify_writer_process(pid)


class UnitCandidateTest(unittest.TestCase):
    def test_network_restricted_to_pinned_addresses_without_credentials(self):
        raw = UNIT.read_text()
        lines = [line for line in raw.splitlines() if line and not line.startswith('#')]
        for expected in ('User=posta-owner-ses-writer', 'Group=posta-owner-ses-writer',
                         'RestrictAddressFamilies=AF_UNIX AF_INET', 'ProtectProc=invisible', 'ProcSubset=pid',
                         'IPAddressDeny=any',
                         'IPAddressAllow=@POSTA_OWNER_SES_PINNED_ADDRESSES@', 'ProtectSystem=strict',
                         'NoNewPrivileges=yes', 'Restart=no', 'CapabilityBoundingSet=', 'TasksMax=1',
                         'SystemCallFilter=@system-service', 'SystemCallArchitectures=native',
                         'MemoryDenyWriteExecute=yes', 'Environment=POSTA_INTAKE_ROLE=owner-ses-writer',
                         'Environment=NODE_ENV=production'):
            self.assertIn(expected, lines)
        self.assertTrue(any(line.startswith('SystemCallFilter=~@privileged') for line in lines))
        credentials = [line for line in lines if line.startswith('LoadCredential')]
        self.assertEqual(credentials, [
            'LoadCredential=posta-owner-ses-writer-config:/etc/posta/intake/posta-owner-ses-writer-config.json',
            'LoadCredential=posta-owner-ses-writer-ca.pem:/etc/posta/intake/posta-owner-ses-writer-ca.pem'])
        self.assertEqual([line.split('=', 1)[1].split(':', 1)[0] for line in credentials],
                         [WRITER.CONFIG_NAME, WRITER.CA_NAME])
        # AF_UNIX is allowed only together with the launcher ExecStart (which connects to the
        # supervisor writer broker); AF_INET6 stays forbidden.
        execs = [line for line in lines if line.startswith('ExecStart=')]
        self.assertEqual(execs, ['ExecStart=/usr/bin/python3 -I -B /opt/posta/libexec/posta-owner-ses-writer-openat.py'])
        families = [line for line in lines if line.startswith('RestrictAddressFamilies=')]
        self.assertEqual(families, ['RestrictAddressFamilies=AF_UNIX AF_INET'])
        self.assertIn('ReadOnlyPaths=/opt/posta/libexec/posta-owner-ses-writer-openat.py', lines)
        for forbidden in ('posta-owner-ses-credentials', 'PrivateNetwork', 'AF_INET6', 'DynamicUser',
                          'Restart=on', 'Restart=always', 'SupplementaryGroups', 'AmbientCapabilities=CAP'):
            self.assertNotIn(forbidden, '\n'.join(lines))
        unset = next(line for line in lines if line.startswith('UnsetEnvironment=')).split('=', 1)[1].split()
        for name in ('AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'SSLKEYLOGFILE',
                     'OPENSSL_CONF', 'SSL_CERT_FILE', 'HTTPS_PROXY', 'PYTHONPATH', 'LD_PRELOAD'):
            self.assertIn(name, unset)

    def test_inert_policy_11_and_unsupervised_units_are_untouched(self):
        for path in ('infra/aws/candidates/owner-ses-inert/posta-owner-ses.service',
                     'infra/aws/candidates/owner-ses/posta-owner-ses.service'):
            committed = subprocess.run(['git', 'show', 'HEAD:' + path], cwd=ROOT, capture_output=True)
            if committed.returncode != 0:
                self.skipTest('git history unavailable')
            self.assertEqual((ROOT / path).read_bytes(), committed.stdout, path)


class HandoffPairLogicTest(unittest.TestCase):
    HEADER = 'Num       RefCount Protocol Flags    Type St Inode Path\n'

    def test_listed_seqpackets_reads_only_connected_seqpackets(self):
        text = (self.HEADER + '0: 00000002 00000000 00000000 0005 03 101\n'
                '0: 00000002 00000000 00000000 0001 03 102\n'
                '0: 00000002 00000000 00000000 0005 01 103 /run/x\n')
        self.assertEqual(PAIR.listed_seqpackets(text), {101})
        with self.assertRaises(RuntimeError):
            PAIR.listed_seqpackets('garbage\n')

    def test_refuses_off_linux(self):
        with mock.patch.object(PAIR.sys, 'platform', 'darwin'), self.assertRaises(RuntimeError):
            PAIR.create_handoff_pair()


def _free_fd(start=300):
    for fd in range(start, start + 1000):
        try:
            os.fstat(fd)
        except OSError:
            return fd
    raise AssertionError('no free descriptor')


def _pidfd_getfd_allowed():
    if not LINUX:
        return False
    child = subprocess.Popen([sys.executable, '-c', 'import sys; sys.stdin.read()'], stdin=subprocess.PIPE)
    try:
        return VERIFIER.OwnerSesWriterReleaseVerifier._duplicate(child.pid, 0) >= 0
    except (RuntimeError, OSError):
        return False
    finally:
        child.stdin.close()
        child.wait(5)


@unittest.skipUnless(LINUX, 'Linux seqpackets, SO_PEERCRED and procfs')
class HandoffPairLinuxTest(unittest.TestCase):
    def test_pair_is_listed_in_this_namespace_and_names_its_creator(self):
        node, writer = PAIR.create_handoff_pair()
        with node, writer:
            self.assertFalse(node.getblocking())
            me = (os.getpid(), os.getuid(), os.getgid())
            start = PAIR.starttime(os.getpid())
            self.assertTrue(PAIR.verify_handoff_peer(writer, pid=me[0], uid=me[1], gid=me[2], start=start))
            for kwargs in ({'pid': me[0], 'uid': me[1] + 1, 'gid': me[2], 'start': start},
                           {'pid': me[0], 'uid': me[1], 'gid': me[2], 'start': start + 1}):
                with self.subTest(kwargs=kwargs), self.assertRaises(RuntimeError):
                    PAIR.verify_handoff_peer(writer, **kwargs)

    def test_pair_not_listed_in_the_namespace_view_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            view = Path(directory, 'unix')
            view.write_text(HandoffPairLogicTest.HEADER)  # A foreign namespace lists neither end.
            created = []
            real = socket.socketpair

            def capture(*args):
                pair = real(*args)
                created.extend(pair)
                return pair
            with mock.patch.object(PAIR.socket, 'socketpair', capture), self.assertRaises(RuntimeError):
                PAIR.create_handoff_pair(proc_net_unix=str(view))
            self.assertEqual([end.fileno() for end in created], [-1, -1], 'both ends closed on refusal')

    def test_install_never_clobbers_a_live_descriptor(self):
        node, writer = PAIR.create_handoff_pair()
        with writer:
            busy = os.open(os.devnull, os.O_RDONLY)
            try:
                with self.assertRaises(RuntimeError):
                    PAIR.install_node_end(node, busy)
            finally:
                os.close(busy)
            free = _free_fd()
            self.assertEqual(PAIR.install_node_end(node, free), free)
            try:
                self.assertTrue(os.get_inheritable(free))
                self.assertNotEqual(os.fstat(free).st_ino, os.fstat(writer.fileno()).st_ino)
            finally:
                os.close(free)
        blocking, other = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with blocking, other, self.assertRaises(RuntimeError):
            PAIR.install_node_end(blocking, _free_fd())


SENDER = r'''
import importlib.util, os, socket, sys
spec = importlib.util.spec_from_file_location('pair', sys.argv[1])
pair = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pair)
node, writer = pair.create_handoff_pair()
pair.install_node_end(node, 35)
broker = socket.socket(fileno=int(sys.argv[2]))
socket.send_fds(broker, [b'w'], [writer.fileno()])
writer.close()
broker.close()
sys.stdin.read()
'''


@unittest.skipUnless(_pidfd_getfd_allowed(), 'needs Linux pidfd_getfd (Docker: --cap-add SYS_PTRACE)')
class ProcessLinuxTest(unittest.TestCase):
    """Real processes: a fake writer that only holds its inherited descriptors."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.script = Path(self.directory.name, 'posta_owner_ses_tls_writer.py')
        self.script.write_text('import sys\nsys.stdin.read()\n')
        own = (os.getuid(), os.getgid())

        class Verifier(VERIFIER.OwnerSesWriterReleaseVerifier):
            argv = ('/usr/bin/python3', '-I', '-B', str(self.script))

            def _accounts(self):
                return own, own
        self.verifier = build(Verifier)
        self.lock = Path(self.directory.name, 'sender.lock')
        self.lock.touch()
        self.attempt = Path(self.directory.name, 'attempt')
        self.attempt.write_text('{}')

    def spawn(self, argv, fds):
        """Start `argv` with `fds` installed at 35..38. Sources are staged above
        1000 first and any descriptor of this process already at a target is
        saved and restored, so a crowded test process clobbers nothing."""
        staged = {target: fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 1000) for target, fd in fds.items()}
        saved = {}
        for target in staged:
            try:
                saved[target] = (fcntl.fcntl(target, fcntl.F_DUPFD_CLOEXEC, 1000), os.get_inheritable(target))
            except OSError:
                pass
        try:
            for target, fd in staged.items():
                os.dup2(fd, target, inheritable=True)
            child = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, pass_fds=tuple(staged))
        finally:
            for target, fd in staged.items():
                if target in saved:
                    os.dup2(saved[target][0], target, inheritable=saved[target][1])
                    os.close(saved[target][0])
                else:
                    os.close(target)
                os.close(fd)
        self.addCleanup(lambda: (child.stdin.close(), child.wait(5)))
        return child

    def writer_fds(self, handoff, *, arbitration_flags=os.O_RDONLY):
        control, peer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        self.addCleanup(control.close)
        self.addCleanup(peer.close)
        arbitration = os.open(self.lock, arbitration_flags)
        attempt = os.open(self.attempt, os.O_RDONLY)
        self.addCleanup(os.close, arbitration)
        self.addCleanup(os.close, attempt)
        return {35: handoff.fileno(), 36: control.fileno(), 37: arbitration, 38: attempt}

    def wait_started(self, child):
        # Interpreter start-up opens and closes files (imports), so a single
        # sample of exactly seven descriptors can still be mid-import. Wait for
        # the interpreter to be asleep with the same seven descriptors across
        # ten consecutive samples before any verifier looks at it.
        stable = 0
        for _ in range(1000):
            try:
                if (Path(f'/proc/{child.pid}/cmdline').read_bytes().split(b'\0')[1:2] == [b'-I']
                        and sorted(map(int, os.listdir(f'/proc/{child.pid}/fd'))) == [0, 1, 2, 35, 36, 37, 38]
                        and Path(f'/proc/{child.pid}/stat').read_text().rsplit(')', 1)[1].split()[0] == 'S'):
                    stable += 1
                    if stable == 10:
                        return
                else:
                    stable = 0
            except OSError:
                stable = 0
            time.sleep(0.01)
        self.fail('fake writer did not start')

    def test_starting_writer_and_descriptor_refusals(self):
        node, writer_end = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with node, writer_end:
            child = self.spawn(list(self.verifier.argv), self.writer_fds(writer_end))
            self.wait_started(child)
            self.assertTrue(self.verifier.verify_writer_process(child.pid, starting=True))
            self.assertTrue(self.verifier.verify_writer_process(child.pid))
            rw = self.spawn(list(self.verifier.argv), self.writer_fds(writer_end, arbitration_flags=os.O_RDWR))
            self.wait_started(rw)
            fresh = build(type(self.verifier))
            with self.assertRaises(RuntimeError):
                fresh.verify_writer_process(rw.pid, starting=True)
            # The pin refuses a different writer process on the same verifier.
            with self.assertRaises(RuntimeError):
                self.verifier.verify_writer_process(rw.pid, starting=True)

    def test_writer_peer_is_the_end_of_a_pair_the_sender_created(self):
        broker, broker_peer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with broker, broker_peer:
            sender = subprocess.Popen([sys.executable, '-I', '-B', '-c', SENDER,
                                       str(ROOT / 'scripts/posta_owner_ses_handoff_pair.py'),
                                       str(broker_peer.fileno())],
                                      stdin=subprocess.PIPE, pass_fds=(broker_peer.fileno(),))
            self.addCleanup(lambda: (sender.stdin.close(), sender.wait(5)))
            broker_peer.close()
            _, fds, _, _ = socket.recv_fds(broker, 16, 1)
            writer_end = socket.socket(fileno=fds[0])
            with writer_end:
                self.assertTrue(PAIR.verify_handoff_peer(writer_end, pid=sender.pid, uid=os.getuid(),
                                                         gid=os.getgid(), start=PAIR.starttime(sender.pid)))
                child = self.spawn(list(self.verifier.argv), self.writer_fds(writer_end))
                self.wait_started(child)
                self.assertTrue(self.verifier.verify_writer_peer(child.pid, sender.pid))
                with self.assertRaises(RuntimeError):
                    self.verifier.verify_writer_peer(child.pid, child.pid)
        # A writer end from a pair the sender did not create is refused.
        foreign_node, foreign = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with foreign_node, foreign:
            impostor = self.spawn(list(self.verifier.argv), self.writer_fds(foreign))
            self.wait_started(impostor)
            fresh = build(type(self.verifier))
            with self.assertRaises(RuntimeError):
                fresh.verify_writer_peer(impostor.pid, sender.pid)


if __name__ == '__main__':
    unittest.main()
