"""Lot S4b-4a: real policy 11 wiring at host level (session, bootstrap, profile).

Covers the writer session (posta_supervisor_owner_ses_session): reconciliation of
every design 2.5 row before READY, the FD34 relay (the supervisor is the
sender's FD34 peer, decision 2), one attempt per job (decision 5), the attempt
section bound; the bootstrap's optional generation units and the session's place
around READY; the profile's optional writer unit and its inspection.
"""
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import time
import types
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).resolve().parents[1]
LINUX = sys.platform == 'linux'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


VETO = load('wiring_veto', 'scripts/posta_supervisor_owner_ses_veto.py')
HANDOFF = load('wiring_handoff', 'scripts/posta_supervisor_owner_ses_handoff.py')
SESSION = load('wiring_session', 'scripts/posta_supervisor_owner_ses_session.py')
BOOT = load('wiring_bootstrap', 'scripts/posta-supervisor-bootstrap.py')
R = load('wiring_profile', 'scripts/posta_supervisor_role_profile_v2.py')
RELEASE = load('wiring_release', 'scripts/posta_supervisor_release_v2.py')
GUARD = load('wiring_read_guard', 'tests/owner_ses_read_guard.py')
ENTRY = load('wiring_entry', 'scripts/posta-supervisor-operational-v2.py')

INSTALLATION = 'install-1'
SENDER = (4321, 777, 'a' * 32, '/system.slice/system-posta.slice/posta-owner-ses.service', 1001, 1001, 'f' * 64)
WRITER_PID, WRITER_START, WRITER_INVOCATION = 5555, 888, 'b' * 32
WRITER_IDS = (990, 991)  # uid and gid differ so a swapped lookup is noticed
HANDOFF_GID = 880
# Strict: a group the session is not supposed to ask for raises KeyError.
GROUPS = {'posta-owner-ses-channel': HANDOFF_GID, 'posta-owner-ses-writer': WRITER_IDS[1]}
ATTEMPT_ID = '0b6f4f2e-3c1d-4a8b-9e7f-1a2b3c4d5e6f'
JOB_ID = '7d1e2f3a-4b5c-4d6e-8f70-8192a3b4c5d6'
# The approved owner SES config (shape only: the session binds its digest, Node validates the fields).
CONFIG = {'protocol': 'POSTA_OWNER_SES_CONFIG_V1', 'senderRoleArn': 'arn:aws:iam::123456789012:role/posta-owner-ses',
          'diagnostics': {'protocol': 'POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2', 'accountId': '123456789012',
                          'ownerEmail': 'owner@example.test', 'sender': 'sender@example.test', 'testEnabled': True,
                          'sendEnabled': False, 'subject': 'Ção'}}
# The file need not be canonical (its pin is over the raw bytes); it carries raw UTF-8, as Node writes it.
CONFIG_RAW = json.dumps(CONFIG, indent=2, ensure_ascii=False).encode()
# The Node channel's configHash, generated with Node (server/intake/operational-owner-ses-channel.mjs `digest`:
# sha256 of JSON.stringify of the canonical, sorted-key config), not with this file's own Python.
CONFIG_HASH = '7e3ba11492f95c75d49cfc080651a7a1d257047853ae60e3e309f4875b0dda1d'


def job(**over):
    value = {'id': JOB_ID, 'tenant': 'tenant-1', 'campaign': 'campaign-1', 'contact': 'contact-1',
             'email': 'owner@example.test', 'mode': 'ses-test', 'status': 'processing', 'token': 'd' * 64,
             'html': '<p>teste</p>', 'subject': '[TESTE INTERNO] lote', 'reply_to': 'reply@example.test',
             'sender': json.dumps({'name': 'Posta', 'address': 'sender@example.test'}),
             'created': '2026-12-20T10:00:00.000Z'}
    value.update(over)
    return value


def item(**over):
    value = {'attemptId': ATTEMPT_ID, 'generationId': 'gen-1', 'epochId': 'epoch-1', 'head': 'c' * 64, 'job': job()}
    value.update(over)
    return value


def dgram_pair():
    return socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)


def file_material(content):
    handle, name = tempfile.mkstemp(prefix='posta-wiring-material-')
    try:
        os.write(handle, content)
    finally:
        os.close(handle)
    fd = os.open(name, os.O_RDONLY | os.O_CLOEXEC)
    os.unlink(name)
    return fd


class FakeListener:
    def accept(self):
        raise BlockingIOError

    def close(self):
        pass


class FakeHandoff:
    instances = []

    def __init__(self, **kwargs):
        self.kwargs, self.state, self.revoked, self.closed = kwargs, 'ready', None, False
        FakeHandoff.instances.append(self)

    def poll(self):
        if self.revoked:
            raise HANDOFF.HandoffRefused(self.revoked)
        return self.state

    def revoke(self, reason):
        self.revoked = reason

    def take_writer_end(self):
        raise AssertionError('the session never takes the writer end itself')

    def close(self):
        self.closed = True


class FakeBroker:
    """Records stage/dispatch; the descriptor custody itself is tested in posta_owner_ses_custody_test."""

    def __init__(self, owner, **kwargs):
        self.owner, self.kwargs = owner, kwargs
        self.acquired = self.revoked = self.closed = False
        self.control = None
        self.events = []

    def stage(self, attempt):
        self.events.append('stage')
        self.control = socket.socket(fileno=os.dup(attempt.writer_end.fileno()))

    def dispatch(self, attempt, start, section=VETO.ATTEMPT_SECTION):
        self.events.append('dispatch')
        return self.owner.dispatch(attempt, start, section)

    def poll(self):
        return 'idle'

    def close(self):
        self.closed = True
        if self.control is not None:
            self.control.close()


def owner_class():
    """The real VetoOwner; off Linux the memfd and SEQPACKET pair are replaced (test-side module patch)."""
    def build(**kwargs):
        if not LINUX:
            kwargs.update(channel=dgram_pair, material=file_material)
        return VETO.VetoOwner(**kwargs)
    return build


class RigArbitration(VETO.ArbitrationOwner):
    """The real owner. The session asks for the writer's group (fictional here); an unprivileged test process
    can only chown to its own group, so the request is recorded and that group is applied instead."""
    requested = []

    def __init__(self, path, boot_id, group_id=None):
        RigArbitration.requested.append(group_id)
        super().__init__(path, boot_id, group_id=None if group_id is None else os.getegid())


class FakeHolderArbitration(RigArbitration):
    """Real descriptor and locks; only the F_GETLK answer (Linux only) names the writer as the reader."""

    def reader(self):
        return fcntl.F_RDLCK, WRITER_PID


class Rig:
    def __init__(self, case, directory=None, *, job_source=None, pending=lambda: False, generation='gen-1',
                 broker=FakeBroker, handoff=FakeHandoff, clock=time.monotonic, arbitration=RigArbitration):
        self.case = case
        base = '/tmp' if os.path.isdir('/tmp') else None
        self.directory = Path(directory or tempfile.mkdtemp(prefix='s4w', dir=base))
        ledger = self.directory / 'attempts'
        if not ledger.exists():
            ledger.mkdir(mode=0o700)
        self.proc = self.directory / 'proc'
        self.proc.mkdir(exist_ok=True)
        self.writer_props = {'ActiveState': 'inactive', 'MainPID': '0', 'InvocationID': ''}
        self.starts, self.exits = [], []
        self.exit_status = 1
        self.fd34, self.sender_end = socket.socketpair()
        self.fd34.setblocking(False)
        self.sender_end.settimeout(2)
        case.addCleanup(self.fd34.close)
        case.addCleanup(self.sender_end.close)
        anchor = json.dumps({'installationId': INSTALLATION}).encode()
        files = {SESSION.ANCHOR: anchor, SESSION.ANCHOR_PIN: hashlib.sha256(anchor).hexdigest().encode() + b'\n',
                 SESSION.OWNER_SES_CONFIG: CONFIG_RAW,
                 SESSION.OWNER_SES_CONFIG_PIN: hashlib.sha256(CONFIG_RAW).hexdigest().encode() + b'\n'}
        self.files = files
        # What the entry captured and the manifest pins (lot S4b-4b-1: the config and its pin are measured).
        self.measured, self.sources = {}, {}
        self.measure()
        self.pin = MagicMock()
        self.pin.check.return_value = True
        self.stop = MagicMock()
        self.stop.is_set.return_value = False
        self.bootstrap = SimpleNamespace(identity=lambda: ('boot-1', 'inv-1'),
                                         start_owner_ses_writer=self.start_writer,
                                         owner_ses_writer_exit=self.writer_exit)
        self.sender_checks = []
        self.profile = SimpleNamespace(
            owner_ses_veto_module=SimpleNamespace(ArbitrationOwner=arbitration,
                                                  AttemptLedger=VETO.AttemptLedger, VetoOwner=owner_class(),
                                                  WriterBroker=broker),
            owner_ses_handoff_module=SimpleNamespace(HandoffReceiver=handoff),
            owner_ses_unix_diag=SimpleNamespace(paired_for_pid=lambda *args: True),
            owner_ses_writer_verifier=SimpleNamespace(verify_writer_process=lambda pid, **kw: True,
                                                      verify_writer_peer=lambda writer, sender: True),
            owner_ses_verifier=SimpleNamespace(verify_sender_process=lambda pid: self.sender_checks.append(pid) or True),
            owner_ses_pair=SimpleNamespace(established=True, record={'owner': SENDER}, pair=(self.fd34, None)),
            release_verifier=SimpleNamespace(_open_read=lambda path, limit: (files[path], (1,)),
                                             captured=self.measured, manifest={'sources': self.sources}),
            _properties=lambda unit: dict(self.writer_props) if unit == SESSION.WRITER_UNIT else {},
            succession_manifest={'protocol': 'succession'}, recovery_request_bytes=None)
        self.job_source = job_source
        patches = [patch.object(SESSION, 'ARBITRATION_PATH', str(self.directory / 'sender.lock')),
                   patch.object(SESSION, 'LEDGER_PATH', str(ledger)),
                   patch.object(SESSION, 'HANDOFF_SOCKET', str(self.directory / 'h.sock')),
                   patch.object(SESSION, 'WRITER_SOCKET', str(self.directory / 'w.sock')),
                   patch.object(SESSION, 'grp', SimpleNamespace(getgrnam=lambda name: SimpleNamespace(gr_gid=GROUPS[name]))),
                   patch.object(SESSION, 'pwd', SimpleNamespace(getpwnam=lambda name: SimpleNamespace(pw_uid=WRITER_IDS[0])))]
        for item_patch in patches:
            item_patch.start()
            case.addCleanup(item_patch.stop)
        self.session = SESSION.OwnerSesWriterSession(
            bootstrap=self.bootstrap, profile=self.profile, generation=generation, before=('boot-1', 'inv-1'),
            pin=self.pin, stop=self.stop, job_source=job_source, pending=pending, proc_root=str(self.proc),
            clock=clock)
        case.addCleanup(self.session.close)

    def measure(self):
        """Measure the current files as a new manifest and capture would (the release verifier sees the result)."""
        self.measured.clear()
        self.measured.update(self.files)
        self.sources.clear()
        self.sources.update({path: hashlib.sha256(raw).hexdigest() for path, raw in self.files.items()})

    # writer unit stand-ins
    def start_writer(self):
        self.starts.append(time.monotonic())
        self.writer_props = {'ActiveState': 'active', 'MainPID': str(WRITER_PID), 'InvocationID': WRITER_INVOCATION}
        self.process(WRITER_PID, WRITER_IDS[0], WRITER_START)

    def writer_exit(self, invocation):
        self.exits.append(invocation)
        self.writer_props = {'ActiveState': 'inactive', 'MainPID': '0', 'InvocationID': WRITER_INVOCATION}
        directory = self.proc / str(WRITER_PID)
        for leaf in ('stat', 'status'):
            (directory / leaf).unlink()
        directory.rmdir()
        return self.exit_status

    def process(self, pid, uid, start):
        directory = self.proc / str(pid)
        directory.mkdir()
        (directory / 'stat').write_text('%d (python3) S ' % pid + ' '.join(['0'] * 18 + [str(start)]) + ' 0\n')
        (directory / 'status').write_text('Name:\tpython3\nUid:\t%d\t%d\t%d\t%d\n' % (uid, uid, uid, uid))

    # ledger
    def ledger(self):
        return VETO.AttemptLedger(SESSION.LEDGER_PATH)

    def names(self):
        return sorted(os.listdir(SESSION.LEDGER_PATH))

    def record(self, name):
        ledger = self.ledger()
        try:
            return ledger.read(name)[1]
        finally:
            ledger.close()

    # FD34 sender side
    def hello(self, **over):
        value = {'protocol': SESSION.CHANNEL_PROTOCOL, 'configHash': CONFIG_HASH, 'challenge': 'f' * 64, **over}
        self.sender_end.sendall(json.dumps(value, sort_keys=True, separators=(',', ':')).encode() + b'\n')
        return value

    def frame(self):
        data = b''
        while not data.endswith(b'\n'):
            chunk = self.sender_end.recv(1 << 20)
            if not chunk:
                break
            data += chunk
        return data

    def nothing_on_fd34(self):
        self.sender_end.setblocking(False)
        try:
            with self.case.assertRaises(BlockingIOError):
                self.sender_end.recv(1)
        finally:
            self.sender_end.settimeout(2)


def seed(rig_directory, rows):
    """Write ledger records as a crashed earlier supervisor left them."""
    ledger = VETO.AttemptLedger(str(rig_directory / 'attempts'))
    try:
        ledger.lock_owner()
        ledger.pin_installation(INSTALLATION)
        for name, kind, record in rows:
            if kind is None:  # partial or unreadable record
                fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=ledger.fd)
                os.write(fd, b'{"v":1,"ki')
                os.close(fd)
            else:
                ledger.write(name, kind, record)
    finally:
        ledger.close()


def identity(attempt=ATTEMPT_ID, job_id=JOB_ID):
    return {'installationId': INSTALLATION, 'generationId': 'gen-0', 'epochId': 'epoch-0', 'attemptId': attempt,
            'jobId': job_id}


def rows_until(stage, attempt=ATTEMPT_ID, job_id=JOB_ID):
    digest = VETO.attempt_hash(INSTALLATION, attempt)
    claim = ('job-%s.claim' % VETO.job_hash(INSTALLATION, job_id), 'claim',
             {'installationId': INSTALLATION, 'jobId': job_id, 'attemptId': attempt})
    stages = [('attempt-%s.armed' % digest, 'armed', {**identity(attempt, job_id), 'head': 'c' * 64}),
              ('attempt-%s.dispatched' % digest, 'dispatched', identity(attempt, job_id)),
              ('attempt-%s.authorized' % digest, 'authorized', identity(attempt, job_id)),
              ('attempt-%s.started' % digest, 'started', identity(attempt, job_id))]
    count = {'claim': 0, 'armed': 1, 'dispatched': 2, 'authorized': 3, 'started': 4}[stage]
    return [claim] + stages[:count], digest


class ReconcileBeforeReadyTest(unittest.TestCase):
    """Design 2.5 rows that apply at a supervisor start, through the session's reconcile()."""

    def outcome(self, rig, digest):
        return rig.record('attempt-%s.outcome' % digest)

    def test_each_crash_row_resolves_by_appending_only(self):
        cases = (('claim', 'refused', 'never-armed', True), ('armed', 'refused', 'never-dispatched', True),
                 ('dispatched', 'refused', 'never-authorized', True),
                 ('dispatched', 'uncertain', 'containment-unproven', False),
                 ('authorized', 'uncertain', 'authorized-no-report', True),
                 ('started', 'uncertain', 'started-no-result', True))
        for stage, outcome, reason, contained in cases:
            with self.subTest(stage=stage, contained=contained):
                directory = Path(tempfile.mkdtemp(prefix='s4r', dir='/tmp' if os.path.isdir('/tmp') else None))
                (directory / 'attempts').mkdir(mode=0o700)
                rows, digest = rows_until(stage)
                seed(directory, rows)
                before = sorted(os.listdir(directory / 'attempts'))
                rig = Rig(self, directory)
                if not contained:
                    rig.writer_props = {'ActiveState': 'active', 'MainPID': '6000', 'InvocationID': 'c' * 32}
                resolutions = rig.session.reconcile()
                self.assertEqual([entry[1:] for entry in resolutions], [(outcome, reason)])
                record = self.outcome(rig, digest)
                self.assertEqual((record['outcome'], record['reason'], record['by']), (outcome, reason, 'reconcile'))
                if reason == 'never-authorized':
                    self.assertEqual(record['evidence']['containment']['writerProcesses'], 0)
                after = rig.names()
                # Only appended: every earlier record (the job claim included) is still there, unchanged.
                self.assertEqual(sorted(set(after) - set(before)), ['attempt-%s.outcome' % digest])
                self.assertTrue(set(before) <= set(after))

    def test_a_writer_process_still_alive_is_not_containment(self):
        directory = Path(tempfile.mkdtemp(prefix='s4r', dir='/tmp' if os.path.isdir('/tmp') else None))
        (directory / 'attempts').mkdir(mode=0o700)
        rows, digest = rows_until('dispatched')
        seed(directory, rows)
        rig = Rig(self, directory)
        rig.process(6001, WRITER_IDS[0], 1)  # unit inactive, but a process of the writer uid survives
        rig.session.reconcile()
        self.assertEqual(self.outcome(rig, digest)['reason'], 'containment-unproven')

    def test_a_partial_claim_consumes_the_job(self):
        directory = Path(tempfile.mkdtemp(prefix='s4r', dir='/tmp' if os.path.isdir('/tmp') else None))
        (directory / 'attempts').mkdir(mode=0o700)
        job_name = 'job-%s.claim' % VETO.job_hash(INSTALLATION, JOB_ID)
        seed(directory, [(job_name, None, None)])
        rig = Rig(self, directory)
        rig.session.reconcile()
        reconciled = rig.record('job-%s.reconciled' % VETO.job_hash(INSTALLATION, JOB_ID))
        self.assertEqual((reconciled['outcome'], reconciled['reason']), ('refused', 'never-armed'))
        self.assertIn(job_name, rig.names())

    def test_an_unresolvable_ledger_refuses_ready(self):
        for name, rows in (
                ('unexpected-entry', [('stray-file', 'claim', {'x': 1})]),
                ('unreadable-reconciled', [('attempt-%s.armed' % VETO.attempt_hash(INSTALLATION, ATTEMPT_ID), 'armed',
                                            {**identity(), 'head': 'c' * 64}),
                                           ('attempt-%s.reconciled' % VETO.attempt_hash(INSTALLATION, ATTEMPT_ID),
                                            None, None)])):
            with self.subTest(name=name):
                directory = Path(tempfile.mkdtemp(prefix='s4r', dir='/tmp' if os.path.isdir('/tmp') else None))
                (directory / 'attempts').mkdir(mode=0o700)
                seed(directory, rows)
                rig = Rig(self, directory)
                with self.assertRaises(SESSION.SessionUnavailable):
                    rig.session.reconcile()

    def test_a_reconciled_job_is_never_armed_again(self):
        directory = Path(tempfile.mkdtemp(prefix='s4r', dir='/tmp' if os.path.isdir('/tmp') else None))
        (directory / 'attempts').mkdir(mode=0o700)
        rows, _digest = rows_until('authorized')
        seed(directory, rows)
        calls = []
        rig = Rig(self, directory, job_source=lambda: calls.append(1) or item(attemptId=str(
            '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f')))
        rig.session.reconcile()
        hello = rig.hello()
        rig.session.poll()
        rig.session.poll()
        # The same job under a NEW attemptId: refused for ever (job-claimed), no writer started.
        self.assertEqual(json.loads(rig.frame()), {**hello, 'refused': True})
        self.assertEqual((rig.starts, rig.session.state, calls), ([], 'spent', [1]))


class RelayTest(unittest.TestCase):
    """The supervisor is the sender's FD34 peer: arm, start the writer, relay only after acquisition."""

    def ready(self, rig):
        rig.session.reconcile()
        hello = rig.hello()
        self.assertEqual(rig.session.poll(), 'idle')
        return hello

    def test_one_job_one_attempt_relayed_after_acquisition_then_settled(self):
        calls = []
        rig = Rig(self, job_source=lambda: calls.append(1) or item())
        self.assertEqual(rig.session.poll(), 'hello')  # nothing read yet, nothing armed
        self.assertEqual(calls, [])
        hello = self.ready(rig)
        self.assertEqual(rig.session.poll(), 'dispatched')
        broker = rig.session.broker
        self.assertEqual(broker.events, ['dispatch', 'stage'])
        self.assertEqual(len(rig.starts), 1)
        self.assertEqual(rig.session.writer_owner(), (WRITER_PID, WRITER_START, WRITER_INVOCATION))
        self.assertTrue(rig.session.writer_expected() and rig.session.launcher_phase())
        claim = 'job-%s.claim' % VETO.job_hash(INSTALLATION, JOB_ID)
        self.assertIn(claim, rig.names())
        # No byte reaches the sender before the writer acquired its descriptors.
        rig.session.poll()
        rig.nothing_on_fd34()
        broker.acquired = True
        self.assertEqual(rig.session.poll(), 'relayed')
        self.assertFalse(rig.session.launcher_phase())
        wire = rig.frame()
        request = json.loads(wire)
        self.assertEqual(wire, json.dumps(request, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode() + b'\n')
        body = {key: value for key, value in request.items() if key != 'requestHash'}
        self.assertEqual(set(body), {'protocol', 'configHash', 'challenge', 'requestId', 'attemptId', 'job'})
        self.assertEqual({key: body[key] for key in hello}, hello)
        self.assertEqual((body['attemptId'], body['job']), (ATTEMPT_ID, job()))
        self.assertEqual(request['requestHash'], hashlib.sha256(json.dumps(
            body, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest())
        # The writer exits before any challenge: EOF on fd 36, unit inactive, no writer process left.
        broker.control.send(b'')
        self.assertEqual(rig.session.poll(), 'spent')
        self.assertEqual(rig.exits, [WRITER_INVOCATION])
        self.assertEqual(rig.session.outcome, {'outcome': 'refused', 'reason': 'never-authorized'})
        self.assertFalse(rig.session.writer_expected())
        # Spent: the job source is never asked again in this generation and nothing more is relayed.
        rig.session.poll()
        self.assertEqual(calls, [1])
        rig.nothing_on_fd34()

        # Next generation, same ledger, same job (even with a new attemptId): never armed again.
        rig.session.close()
        again = Rig(self, rig.directory, generation='gen-2', job_source=lambda: item(
            attemptId='2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f'))
        hello = self.ready(again)
        self.assertEqual(again.session.poll(), 'spent')
        self.assertEqual(json.loads(again.frame()), {**hello, 'refused': True})
        self.assertEqual(again.starts, [])

    def test_a_refused_arm_answers_the_sender_and_starts_nothing(self):
        for name, setup in (
                ('writer-active', lambda rig: rig.writer_props.update(ActiveState='active', MainPID='6000')),
                ('sender-unverified', lambda rig: setattr(rig.profile.owner_ses_verifier, 'verify_sender_process',
                                                          lambda pid: False)),
                ('handoff-not-ready', lambda rig: setattr(rig.session.handoff, 'state', 'listening')),
                ('generation-pin', lambda rig: setattr(rig.pin.check, 'return_value', False)),
                ('bad-job', lambda rig: setattr(rig.session, '_job_source', lambda: item(job=job(mode='ses')))),
                ('bad-head', lambda rig: setattr(rig.session, '_job_source', lambda: item(head='x')))):
            with self.subTest(name=name):
                rig = Rig(self, job_source=lambda: item())
                hello = self.ready(rig)
                setup(rig)
                self.assertEqual(rig.session.poll(), 'spent')
                self.assertEqual(json.loads(rig.frame()), {**hello, 'refused': True})
                self.assertEqual(rig.starts, [])
                rig.session.poll()
                rig.nothing_on_fd34()

    def test_the_attempt_section_bound_settles_uncertain_and_fails_the_generation(self):
        now = [time.monotonic()]
        rig = Rig(self, job_source=lambda: item(), clock=lambda: now[0])
        self.ready(rig)
        rig.session.poll()
        rig.session.broker.acquired = True
        rig.session.poll()
        rig.frame()
        now[0] += VETO.ATTEMPT_SECTION + 1
        with self.assertRaises(SESSION.SessionUnavailable):
            rig.session.poll()
        self.assertEqual(rig.session.outcome, {'outcome': 'uncertain', 'reason': 'attempt-section'})
        self.assertEqual(rig.session.state, 'spent')

    def test_closing_with_an_attempt_in_flight_leaves_it_uncertain(self):
        rig = Rig(self, job_source=lambda: item())
        self.ready(rig)
        rig.session.poll()
        rig.session.close()
        self.assertEqual(rig.session.outcome, {'outcome': 'uncertain', 'reason': 'closed'})
        digest = VETO.attempt_hash(INSTALLATION, ATTEMPT_ID)
        self.assertEqual(rig.record('attempt-%s.outcome' % digest)['outcome'], 'uncertain')

    def test_a_malformed_hello_or_an_eof_fails_closed(self):
        for name, wire in (('spaces', b'{"challenge": "' + b'f' * 64 + b'"}\n'),
                           ('protocol', json.dumps({'challenge': 'f' * 64, 'configHash': 'e' * 64,
                                                    'protocol': 'POSTA_OWNER_SES_CHANNEL_V1'},
                                                   separators=(',', ':')).encode() + b'\n'),
                           ('two-lines', b'{}\n{}\n'), ('oversize', b'x' * 2048)):
            with self.subTest(name=name):
                rig = Rig(self)
                rig.session.reconcile()
                rig.sender_end.sendall(wire)
                with self.assertRaises(SESSION.SessionUnavailable):
                    rig.session.poll()
        rig = Rig(self)
        rig.sender_end.close()
        with self.assertRaises(SESSION.SessionUnavailable):
            rig.session.poll()

    def test_pending_defaults_to_vetoed_until_notice_ingestion_exists(self):
        rig = Rig(self, pending=None)
        self.assertTrue(rig.session._pending())
        rig.session._pending_source = lambda: None
        self.assertTrue(rig.session._pending())
        rig.session._pending_source = lambda: False
        self.assertFalse(rig.session._pending())
        self.assertEqual(rig.session._coverage(), 'complete')
        rig.pin.check.return_value = False
        self.assertEqual(rig.session._coverage(), 'unknown')

    def test_no_job_source_means_nothing_is_ever_armed(self):
        rig = Rig(self)
        self.ready(rig)
        for _ in range(3):
            self.assertEqual(rig.session.poll(), 'idle')
        self.assertEqual((rig.starts, [n for n in rig.names() if n.startswith('job-')]), ([], []))


class ConfigHashTest(unittest.TestCase):
    """QA P2-2 (S4b-4a): the relay binds the hello's configHash to the pinned owner SES config, as the Node
    coordinator did (operational-owner-ses-channel.mjs): otherwise refused, revoked, nothing armed."""

    def refused(self, rig, **over):
        calls = []
        rig.session._job_source = lambda: calls.append(1) or item()
        rig.session.reconcile()
        rig.hello(**over)
        with self.assertRaises(SESSION.SessionUnavailable):
            rig.session.poll()
        self.assertEqual(rig.session.state, 'spent')
        self.assertTrue(rig.session.owner.revoked)
        self.assertEqual(rig.session.handoff.revoked, 'session')
        self.assertEqual((calls, rig.starts, rig.session.attempt), ([], [], None))
        self.assertEqual([name for name in rig.names() if name.endswith('.armed') or name.startswith('job-')], [])
        rig.nothing_on_fd34()

    def test_the_approved_hash_arms(self):
        rig = Rig(self, job_source=lambda: item())
        rig.session.reconcile()
        rig.hello()
        self.assertEqual(rig.session.poll(), 'idle')
        self.assertEqual(rig.session.poll(), 'dispatched')
        digest = VETO.attempt_hash(INSTALLATION, ATTEMPT_ID)
        self.assertIn('attempt-%s.armed' % digest, rig.names())
        self.assertEqual(len(rig.starts), 1)

    def test_a_mismatched_hash_refuses(self):
        for name, value in (('other', 'e' * 64), ('raw-file-digest', hashlib.sha256(CONFIG_RAW).hexdigest())):
            with self.subTest(name=name):
                self.refused(Rig(self), configHash=value)

    def test_a_missing_or_malformed_pin_refuses(self):
        pin = SESSION.OWNER_SES_CONFIG_PIN
        good = hashlib.sha256(CONFIG_RAW).hexdigest().encode()
        bad_json = b'{"protocol": "POSTA_OWNER_SES_CONFIG_V1",'
        # The approved config with an earlier, other `protocol`: a last-wins parse yields exactly CONFIG, whose
        # digest the hello presents, so only the duplicate-key check can refuse it.
        duplicate = b'{"protocol":"x",' + json.dumps(CONFIG, ensure_ascii=False).encode()[1:]
        extra = json.dumps({**CONFIG, 'extra': 1}).encode()
        cases = (('pin-missing', lambda files: files.pop(pin)),
                 ('config-missing', lambda files: files.pop(SESSION.OWNER_SES_CONFIG)),
                 ('pin-no-newline', lambda files: files.update({pin: good})),
                 ('pin-uppercase', lambda files: files.update({pin: good.upper() + b'\n'})),
                 ('pin-not-hex', lambda files: files.update({pin: b'z' * 64 + b'\n'})),
                 ('pin-other-bytes', lambda files: files.update({pin: hashlib.sha256(b'x').hexdigest().encode() + b'\n'})),
                 ('config-not-json', lambda files: files.update({SESSION.OWNER_SES_CONFIG: bad_json, pin: hashlib.sha256(
                     bad_json).hexdigest().encode() + b'\n'})),
                 ('config-duplicate-key', lambda files: files.update({SESSION.OWNER_SES_CONFIG: duplicate,
                                                                      pin: hashlib.sha256(duplicate).hexdigest().encode() + b'\n'})),
                 ('config-extra-key', lambda files: files.update({SESSION.OWNER_SES_CONFIG: extra, pin: hashlib.sha256(
                     extra).hexdigest().encode() + b'\n'})))
        for name, change in cases:
            with self.subTest(name=name):
                rig = Rig(self)
                change(rig.files)
                rig.measure()  # measured as such: only the content checks behind the measurement can refuse
                self.refused(rig)
        # A pinned file of another shape is refused even when the hello presents its exact digest.
        for name, value in (('extra-key', {**CONFIG, 'extra': 'x'}), ('other-protocol', {**CONFIG, 'protocol': 'V2'}),
                            ('diagnostics-not-object', {**CONFIG, 'diagnostics': 'x'}),
                            ('role-not-string', {**CONFIG, 'senderRoleArn': 1}), ('not-object', [CONFIG])):
            with self.subTest(name=name):
                raw = json.dumps(value).encode()
                rig = Rig(self)
                rig.files.update({SESSION.OWNER_SES_CONFIG: raw, pin: hashlib.sha256(raw).hexdigest().encode() + b'\n'})
                rig.measure()
                self.refused(rig, configHash=hashlib.sha256(json.dumps(
                    value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest())


class MeasuredConfigTest(unittest.TestCase):
    """Lot S4b-4b-1: the owner SES config and its pin are policy 11 measured sources. The session accepts them
    only byte-identical to the captured bytes and to the manifest digests, and refuses before READY a measured
    config whose pin does not match it."""

    def test_the_session_reads_the_entrys_measured_paths(self):
        self.assertEqual((SESSION.OWNER_SES_CONFIG, SESSION.OWNER_SES_CONFIG_PIN),
                         (ENTRY.OWNER_SES_CONFIG, ENTRY.OWNER_SES_CONFIG_PIN))
        self.assertEqual(ENTRY.OWNER_SES_SOURCES[-2:], (ENTRY.OWNER_SES_CONFIG, ENTRY.OWNER_SES_CONFIG_PIN))
        for version in (4, 5, 6, 7, 8, 9, 10):
            for succession in (False, True):
                self.assertFalse({SESSION.OWNER_SES_CONFIG, SESSION.OWNER_SES_CONFIG_PIN}
                                 & set(ENTRY.sources_for_policy(version, succession=succession)))
        for succession in (False, True):
            self.assertLessEqual({SESSION.OWNER_SES_CONFIG, SESSION.OWNER_SES_CONFIG_PIN},
                                 set(ENTRY.sources_for_policy(11, succession=succession)))

    def test_a_file_changed_after_measurement_refuses_the_hello(self):
        pin = SESSION.OWNER_SES_CONFIG_PIN
        other = json.dumps({**CONFIG, 'senderRoleArn': 'arn:aws:iam::123456789012:role/other'}).encode()
        other_pin = hashlib.sha256(other).hexdigest().encode() + b'\n'
        cases = (
            # A consistent config and pin swapped in after the capture: the hello presents their exact digest.
            ('swapped-pair', lambda rig: rig.files.update({SESSION.OWNER_SES_CONFIG: other, pin: other_pin}),
             CONFIG_HASH and hashlib.sha256(json.dumps(json.loads(other), sort_keys=True, separators=(',', ':'),
                                                       ensure_ascii=False).encode()).hexdigest()),
            ('config-byte', lambda rig: rig.files.update({SESSION.OWNER_SES_CONFIG: CONFIG_RAW + b' '}), CONFIG_HASH),
            ('pin-byte', lambda rig: rig.files.update({pin: rig.files[pin].upper()}), CONFIG_HASH),
            ('config-missing', lambda rig: rig.files.pop(SESSION.OWNER_SES_CONFIG), CONFIG_HASH),
            ('pin-missing', lambda rig: rig.files.pop(pin), CONFIG_HASH),
            # The capture and the manifest must both hold the file read now.
            ('not-captured', lambda rig: rig.measured.pop(SESSION.OWNER_SES_CONFIG), CONFIG_HASH),
            ('pin-not-captured', lambda rig: rig.measured.pop(pin), CONFIG_HASH),
            ('not-in-manifest', lambda rig: rig.sources.pop(SESSION.OWNER_SES_CONFIG), CONFIG_HASH),
            ('pin-not-in-manifest', lambda rig: rig.sources.pop(pin), CONFIG_HASH),
            ('other-manifest-digest', lambda rig: rig.sources.update({SESSION.OWNER_SES_CONFIG: 'e' * 64}), CONFIG_HASH),
            ('other-pin-digest', lambda rig: rig.sources.update({pin: 'e' * 64}), CONFIG_HASH),
            ('other-capture', lambda rig: rig.measured.update({SESSION.OWNER_SES_CONFIG: other}), CONFIG_HASH),
        )
        for name, change, digest in cases:
            with self.subTest(name=name):
                rig = Rig(self)
                change(rig)
                ConfigHashTest.refused(self, rig, configHash=digest)

    def test_the_lock_is_owned_by_the_writer_group_not_world_readable(self):
        # Lot S4b-4b-2 (QA P2-2): the session asks for the writer's group, so only the launcher can open it.
        RigArbitration.requested.clear()
        rig = Rig(self)
        self.assertEqual(RigArbitration.requested, [WRITER_IDS[1]])
        mode = os.stat(SESSION.ARBITRATION_PATH).st_mode & 0o7777
        self.assertEqual(oct(mode), '0o640')

    def test_the_unchanged_measured_pair_arms(self):
        rig = Rig(self, job_source=lambda: item())
        self.assertEqual(rig.session._config_hash(), CONFIG_HASH)
        rig.session.reconcile()
        rig.hello()
        self.assertEqual(rig.session.poll(), 'idle')
        self.assertEqual(rig.session.poll(), 'dispatched')

    def test_a_measured_pin_mismatch_refuses_the_session_hence_ready(self):
        pin = SESSION.OWNER_SES_CONFIG_PIN
        extra = json.dumps({**CONFIG, 'extra': 1}).encode()
        cases = (('pin-of-other-bytes', {pin: hashlib.sha256(b'x').hexdigest().encode() + b'\n'}),
                 ('pin-no-newline', {pin: hashlib.sha256(CONFIG_RAW).hexdigest().encode()}),
                 ('config-not-pinned', {SESSION.OWNER_SES_CONFIG: CONFIG_RAW + b'\n'}),
                 ('pinned-but-other-shape', {SESSION.OWNER_SES_CONFIG: extra,
                                             pin: hashlib.sha256(extra).hexdigest().encode() + b'\n'}))
        for name, files in cases:
            with self.subTest(name=name):
                rig = Rig(self)
                rig.session.close()
                for path in (SESSION.HANDOFF_SOCKET, SESSION.WRITER_SOCKET):
                    if os.path.lexists(path):
                        os.unlink(path)
                rig.files.update(files)
                rig.measure()
                # QA P3-1: refused before any lock, ledger or socket is opened.
                veto_module = rig.profile.owner_ses_veto_module
                with patch.object(veto_module, 'ArbitrationOwner') as arbitration, \
                        patch.object(veto_module, 'AttemptLedger') as ledger, \
                        self.assertRaises(SESSION.SessionUnavailable):
                    SESSION.OwnerSesWriterSession(bootstrap=rig.bootstrap, profile=rig.profile, generation='g',
                                                  before=('boot-1', 'inv-1'), pin=rig.pin, stop=rig.stop)
                arbitration.assert_not_called()
                ledger.assert_not_called()
                self.assertFalse(os.path.lexists(SESSION.HANDOFF_SOCKET))
                self.assertFalse(os.path.lexists(SESSION.WRITER_SOCKET))
        # QA P3-2: a verifier whose capture or manifest sources are not dicts is refused.
        for name, change in (('captured-none', lambda verifier: setattr(verifier, 'captured', None)),
                             ('sources-list', lambda verifier: setattr(verifier, 'manifest', {'sources': []}))):
            with self.subTest(verifier=name):
                rig = Rig(self)
                rig.session.close()
                change(rig.profile.release_verifier)
                with self.assertRaises(SESSION.SessionUnavailable):
                    SESSION.OwnerSesWriterSession(bootstrap=rig.bootstrap, profile=rig.profile, generation='g',
                                                  before=('boot-1', 'inv-1'), pin=rig.pin, stop=rig.stop)
        # Unmeasured (a manifest from before lot S4b-4b-1): refused at construction too.
        for name in ('config', 'pin'):
            with self.subTest(unmeasured=name):
                rig = Rig(self)
                rig.session.close()
                rig.sources.pop(SESSION.OWNER_SES_CONFIG if name == 'config' else pin)
                with self.assertRaises(SESSION.SessionUnavailable):
                    SESSION.OwnerSesWriterSession(bootstrap=rig.bootstrap, profile=rig.profile, generation='g',
                                                  before=('boot-1', 'inv-1'), pin=rig.pin, stop=rig.stop)


@unittest.skipUnless(LINUX and hasattr(os, 'geteuid') and os.geteuid() == 0,
                     'root on Linux: root-owned files under a root-owned directory')
class MeasuredConfigFilesystemTest(unittest.TestCase):
    """The same binding over real files: the entry's protected reader measures and captures them (as
    capture_chain does), the release verifier's reader reads them again at hello. Owner, mode, link count,
    symlink and content are the reader's checks; the capture equality is the session's."""

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='posta-s4b4b1-', dir='/'))
        self.addCleanup(self._cleanup)
        os.chmod(self.root, 0o755)
        self.config = self.root / 'posta-owner-ses-config.json'
        self.pin = self.root / 'posta-owner-ses-config-sha256'
        for path, raw in ((self.config, CONFIG_RAW), (self.pin, hashlib.sha256(CONFIG_RAW).hexdigest().encode() + b'\n')):
            path.write_bytes(raw)
            os.chmod(path, 0o444)
        for name, value in (('OWNER_SES_CONFIG', str(self.config)), ('OWNER_SES_CONFIG_PIN', str(self.pin))):
            item_patch = patch.object(SESSION, name, value)
            item_patch.start()
            self.addCleanup(item_patch.stop)

    def _cleanup(self):
        for path in self.root.iterdir():
            path.unlink()
        self.root.rmdir()

    def rig(self, **kwargs):
        rig = Rig(self, **kwargs)
        rig.session.close()
        captured, sources = {}, {}
        for path in (str(self.config), str(self.pin)):
            raw, _identity = ENTRY.read_protected(path)
            captured[path], sources[path] = raw, hashlib.sha256(raw).hexdigest()
        verifier = RELEASE.ReleaseVerifier.__new__(RELEASE.ReleaseVerifier)
        verifier._closed = False
        verifier.read_protected = ENTRY.read_protected
        verifier.captured = {**rig.measured, **captured}
        verifier.manifest = {'sources': {**rig.sources, **sources}}
        anchor_read = rig.profile.release_verifier._open_read
        real_read = verifier._open_read
        verifier._open_read = lambda path, limit: (real_read(path, limit) if path in captured
                                                   else anchor_read(path, limit))
        rig.profile.release_verifier = verifier
        rig.session = SESSION.OwnerSesWriterSession(
            bootstrap=rig.bootstrap, profile=rig.profile, generation='gen-1', before=('boot-1', 'inv-1'),
            pin=rig.pin, stop=rig.stop, job_source=kwargs.get('job_source'), pending=lambda: False,
            proc_root=str(rig.proc))
        self.addCleanup(rig.session.close)
        return rig

    def replace(self, path, raw, mode=0o444):
        staged = path.with_name(path.name + '.new')
        staged.write_bytes(raw)
        os.chmod(staged, mode)
        os.replace(staged, path)

    def test_measured_files_arm(self):
        rig = self.rig(job_source=lambda: item())
        rig.session.reconcile()
        rig.hello()
        self.assertEqual(rig.session.poll(), 'idle')
        self.assertEqual(rig.session.poll(), 'dispatched')

    def test_every_change_after_measurement_refuses_the_hello(self):
        def symlink(path):
            target = path.with_name(path.name + '.target')
            target.write_bytes(path.read_bytes())
            os.chmod(target, 0o444)
            path.unlink()
            os.symlink(target.name, path)

        def hardlink(path):
            os.link(path, path.with_name(path.name + '.link'))

        cases = {
            'config-missing': lambda: self.config.unlink(),
            'pin-missing': lambda: self.pin.unlink(),
            'config-byte': lambda: self.replace(self.config, CONFIG_RAW.replace(b'owner@', b'other@')),
            'pin-byte': lambda: self.replace(self.pin, self.pin.read_bytes().upper()),
            'config-mode': lambda: os.chmod(self.config, 0o666),
            'pin-mode': lambda: os.chmod(self.pin, 0o646),
            'config-owner': lambda: os.chown(self.config, 1000, 0),
            'pin-group': lambda: os.chown(self.pin, 0, 1000),
            'config-symlink': lambda: symlink(self.config),
            'pin-symlink': lambda: symlink(self.pin),
            'config-hardlink': lambda: hardlink(self.config),
        }
        for name, change in cases.items():
            with self.subTest(name=name):
                rig = self.rig()
                change()
                ConfigHashTest.refused(self, rig)
                self._cleanup()
                self.root.mkdir(mode=0o755)
                self.setUp_files()

    def setUp_files(self):
        os.chmod(self.root, 0o755)
        for path, raw in ((self.config, CONFIG_RAW), (self.pin, hashlib.sha256(CONFIG_RAW).hexdigest().encode() + b'\n')):
            path.write_bytes(raw)
            os.chmod(path, 0o444)

    def test_a_missing_symlinked_or_writable_file_is_never_measured(self):
        # capture_chain's reader: what it refuses never becomes a measured source, so the supervisor never starts.
        for name, change in (('missing', lambda: self.config.unlink()),
                             ('writable', lambda: os.chmod(self.config, 0o664)),
                             ('not-root', lambda: os.chown(self.config, 1000, 1000)),
                             ('symlink', lambda: (self.config.unlink(), os.symlink(self.pin.name, self.config)))):
            with self.subTest(name=name):
                change()
                with self.assertRaises((RuntimeError, OSError)):
                    ENTRY.read_protected(str(self.config))
                self._cleanup()
                self.root.mkdir(mode=0o755)
                self.setUp_files()

    def test_a_measured_pin_mismatch_refuses_the_session(self):
        self.replace(self.pin, hashlib.sha256(b'other').hexdigest().encode() + b'\n')
        with self.assertRaises(SESSION.SessionUnavailable):
            self.rig()


class ExitAfterEofTest(unittest.TestCase):
    """QA P2-1 (S4b-4a): EOF on fd 36 precedes systemd's reap. The exit is asked again until the unit is
    inactive under the pinned InvocationID, or until the attempt section ends (then fail closed)."""

    def relayed(self, now):
        rig = Rig(self, job_source=lambda: item(), clock=lambda: now[0])
        rig.session.reconcile()
        rig.hello()
        rig.session.poll()
        rig.session.poll()
        rig.session.broker.acquired = True
        self.assertEqual(rig.session.poll(), 'relayed')
        rig.frame()
        return rig

    def test_the_proven_exit_is_awaited(self):
        now = [1000.0]
        rig = self.relayed(now)
        unproven = [3]
        proven = rig.writer_exit

        def writer_exit(invocation):
            if unproven[0]:
                unproven[0] -= 1
                rig.exits.append(invocation)
                return None  # the unit is still active: not reaped yet
            return proven(invocation)

        rig.bootstrap.owner_ses_writer_exit = writer_exit
        rig.session.broker.control.send(b'')
        self.assertEqual(rig.session.poll(), 'relayed')
        self.assertEqual(len(rig.exits), 1)
        self.assertEqual(rig.session.poll(), 'relayed')  # rate limited: no second query in the same instant
        self.assertEqual(len(rig.exits), 1)
        self.assertTrue(rig.session.writer_expected() and rig.session.in_attempt)
        for _ in range(3):
            now[0] += SESSION.EXIT_POLL
            state = rig.session.poll()
        self.assertEqual((state, rig.exits), ('spent', [WRITER_INVOCATION] * 4))
        self.assertEqual(rig.session.outcome, {'outcome': 'refused', 'reason': 'never-authorized'})
        record = rig.record('attempt-%s.outcome' % VETO.attempt_hash(INSTALLATION, ATTEMPT_ID))
        self.assertEqual((record['outcome'], record['evidence']['exit']), ('refused', rig.exit_status))

    def test_an_exit_never_proven_before_the_deadline_stays_fail_closed(self):
        now = [1000.0]
        rig = self.relayed(now)
        queries = []
        rig.bootstrap.owner_ses_writer_exit = lambda invocation: queries.append(invocation)
        rig.session.broker.control.send(b'')
        deadline = rig.session.attempt.deadline
        while now[0] < deadline:
            self.assertEqual(rig.session.poll(), 'relayed')
            now[0] += 1.0
        self.assertEqual(rig.session.poll(), 'spent')
        self.assertGreater(len(queries), 2)
        self.assertEqual(set(queries), {WRITER_INVOCATION})
        self.assertEqual(rig.session.outcome, {'outcome': 'uncertain', 'reason': 'containment-unproven'})
        record = rig.record('attempt-%s.outcome' % VETO.attempt_hash(INSTALLATION, ATTEMPT_ID))
        self.assertIsNone(record['evidence']['exit'])


class SessionRefusalCoverageTest(unittest.TestCase):
    """QA P2-3 (S4b-4a): refusals that no test covered (each kills one surviving mutant)."""

    def test_a_challenge_from_a_writer_without_the_sender_peer_is_vetoed(self):
        for peer, event in ((True, ['authorized', 'answered']), (False, ['vetoed'])):
            with self.subTest(peer=peer):
                rig = Rig(self, job_source=lambda: item(), arbitration=FakeHolderArbitration)
                peers = []
                rig.profile.owner_ses_writer_verifier.verify_writer_peer = (
                    lambda writer, sender, peer=peer, peers=peers: peers.append((writer, sender)) or peer)
                rig.session.reconcile()
                rig.hello()
                rig.session.poll()
                rig.session.poll()
                rig.session.broker.acquired = True
                rig.session.poll()
                rig.frame()
                events = []
                rig.session.owner._trace = lambda name, attempt: events.append(name)
                challenge = {'protocol': VETO.PROTOCOL, 'installationId': INSTALLATION, 'generationId': 'gen-1',
                             'epochId': 'epoch-1', 'attemptId': ATTEMPT_ID, 'jobId': JOB_ID, 'pid': WRITER_PID,
                             'nonce': '1' * 64, 'requestSha256': '2' * 64, 'recordSha256': '3' * 64, 'head': 'c' * 64}
                control = rig.session.broker.control
                control.send(VETO.canonical(challenge))
                self.assertEqual(rig.session.poll(), 'relayed')
                self.assertEqual(peers, [(WRITER_PID, SENDER[0])])
                self.assertEqual(events, event)
                control.settimeout(2)
                answer = json.loads(control.recv(65536))
                self.assertIs(answer['veto'], not peer)
                authorized = 'attempt-%s.authorized' % VETO.attempt_hash(INSTALLATION, ATTEMPT_ID)
                self.assertIs(authorized in rig.names(), peer)

    def test_an_error_in_poll_revokes_the_owner_and_the_receiver(self):
        for name, setup in (('broker-violation', lambda rig: setattr(rig.session.broker, 'poll', lambda: 'violation')),
                            ('fd34-eof', lambda rig: rig.sender_end.close())):
            with self.subTest(name=name):
                rig = Rig(self)
                rig.session.reconcile()
                setup(rig)
                with self.assertRaises(SESSION.SessionUnavailable):
                    rig.session.poll()
                self.assertIs(rig.session.owner.revoked, True)
                self.assertEqual(rig.session.handoff.revoked, 'session')

    def test_a_failed_start_after_staging_leaves_the_generation_spent(self):
        calls = []
        rig = Rig(self, job_source=lambda: calls.append(1) or item())

        def start_fails():
            raise RuntimeError('systemctl start failed')

        rig.bootstrap.start_owner_ses_writer = start_fails
        rig.session.reconcile()
        hello = rig.hello()
        rig.session.poll()
        with self.assertRaises(RuntimeError):
            rig.session.poll()
        self.assertEqual(rig.session.broker.events, ['dispatch', 'stage'])
        self.assertEqual((rig.session.state, rig.session.in_attempt, rig.session.writer_expected()),
                         ('spent', False, False))
        self.assertEqual(json.loads(rig.frame()), {**hello, 'refused': True})
        self.assertEqual(rig.session.outcome, {'outcome': 'refused', 'reason': 'never-authorized'})
        # Even with the receiver un-revoked, the job source is never asked again: never re-armed.
        rig.session.handoff.revoked = None
        for _ in range(3):
            self.assertEqual(rig.session.poll(), 'spent')
        self.assertEqual((calls, rig.starts), ([1], []))
        rig.nothing_on_fd34()

    def test_a_closed_session_refuses_the_generation(self):
        rig = Rig(self)
        self.assertTrue(rig.session._generation_ok())
        rig.session.close()
        self.assertFalse(rig.session._generation_ok())

    def test_a_process_that_vanishes_while_listed_is_skipped(self):
        rig = Rig(self)
        rig.process(7001, WRITER_IDS[0], 1)
        rig.process(7002, WRITER_IDS[0] + 1, 1)
        real = open

        def racing(path, *args, **kwargs):
            if str(path).endswith('/7001/status'):
                raise ProcessLookupError(3, 'No such process')
            return real(path, *args, **kwargs)

        with patch.object(SESSION, 'open', racing, create=True):
            self.assertEqual(rig.session._writer_processes(WRITER_IDS[0]), [])


class ProductionConstructionTest(unittest.TestCase):
    def test_the_real_receiver_and_broker_get_their_groups_and_required_proofs(self):
        built = {}

        def receiver(**kwargs):
            built['receiver'] = kwargs
            return HANDOFF.HandoffReceiver(listener=FakeListener(), **kwargs)

        def broker(owner, **kwargs):
            built['broker'] = kwargs
            return VETO.WriterBroker(owner, listener=FakeListener(), **kwargs)

        rig = Rig(self, broker=broker, handoff=receiver)
        diag = rig.profile.owner_ses_unix_diag
        self.assertIs(built['receiver']['pair_proof'], diag.paired_for_pid)
        self.assertEqual(built['receiver']['path'], SESSION.HANDOFF_SOCKET)
        self.assertEqual(built['broker']['path'], SESSION.WRITER_SOCKET)
        # The receiver's socket belongs to the sender's channel group, the broker's to the writer's primary group.
        self.assertEqual((built['receiver']['group_id'], built['broker']['group_id']), (HANDOFF_GID, WRITER_IDS[1]))
        self.assertEqual(built['broker']['writer_ids'], WRITER_IDS)
        self.assertIs(built['broker']['handoff'].__self__, rig.session.handoff)
        self.assertEqual(built['broker']['handoff'].__name__, 'take_writer_end')
        self.assertNotIn('listener', built['receiver'] | built['broker'])
        # The pinned InvocationID: writer_main answers only for the writer started for this attempt.
        self.assertIsNone(rig.session._writer_main())
        rig.session._writer = (WRITER_PID, WRITER_START, WRITER_INVOCATION)
        rig.writer_props = {'ActiveState': 'active', 'MainPID': str(WRITER_PID), 'InvocationID': WRITER_INVOCATION}
        self.assertEqual(rig.session._writer_main(), (WRITER_PID, WRITER_START))
        rig.writer_props['InvocationID'] = 'd' * 32
        self.assertIsNone(rig.session._writer_main())
        calls = []
        rig.profile.owner_ses_writer_verifier.verify_writer_process = lambda pid, **kw: calls.append((pid, kw)) or True
        self.assertTrue(rig.session._launcher_proof(WRITER_PID))
        self.assertEqual(calls, [(WRITER_PID, {'launcher': True})])

    def test_the_session_refuses_a_recovery_profile_or_missing_modules(self):
        for name in ('owner_ses_veto_module', 'owner_ses_handoff_module', 'owner_ses_unix_diag',
                     'owner_ses_writer_verifier', 'owner_ses_pair', 'recovery'):
            with self.subTest(name=name):
                rig = Rig(self)
                profile = SimpleNamespace(**vars(rig.profile))
                if name == 'recovery':
                    profile.recovery_request_bytes = b'x'
                else:
                    setattr(profile, name, None)
                with self.assertRaises(SESSION.SessionUnavailable):
                    SESSION.OwnerSesWriterSession(bootstrap=rig.bootstrap, profile=profile, generation='g',
                                                  before=('boot-1', 'inv-1'), pin=rig.pin, stop=rig.stop)

    def test_a_tampered_anchor_refuses_the_session(self):
        rig = Rig(self)
        rig.session.close()
        rig.files[SESSION.ANCHOR] = json.dumps({'installationId': 'other'}).encode()
        with self.assertRaises(SESSION.SessionUnavailable):
            SESSION.OwnerSesWriterSession(bootstrap=rig.bootstrap, profile=rig.profile, generation='g',
                                          before=('boot-1', 'inv-1'), pin=rig.pin, stop=rig.stop)

    def test_the_session_module_passes_the_read_guard_and_its_mutants_fail(self):
        source = (ROOT / 'scripts/posta_supervisor_owner_ses_session.py').read_text()
        self.assertEqual(GUARD.violations(source, 'session'), [])
        mutants = {
            'listener-seam': ("pair_proof=diag.paired_for_pid)", "pair_proof=diag.paired_for_pid, listener=None)"),
            'channel-seam': ("pending=self._pending)", "pending=self._pending, channel=None)"),
            'explicit-init': ("        self.closed = True\n        try:",
                              "        self.closed = True\n        self.owner.__init__()\n        try:"),
            'fd34-is-the-writer-end': ("            self._fd34 = self.pair.pair[0]",
                                       "            self._fd34 = self.handoff.take_writer_end()"),
            'factory-rebind': ("        self.closed = True\n        try:",
                               "        self.closed = True\n        self.owner._channel = None\n        try:"),
            'second-pump-site': ("        self._finish(None)\n        _fail('attempt-section')",
                                 "        self.owner.pump(self.attempt, 0.0)\n        self._finish(None)\n"
                                 "        _fail('attempt-section')"),
            'subprocess': ('import grp\n', 'import grp\nimport subprocess\n'),
        }
        for name, (old, new) in mutants.items():
            with self.subTest(mutant=name):
                self.assertEqual(source.count(old), 1)
                self.assertTrue(GUARD.violations(source.replace(old, new), 'session'))


class ProfileWriterTest(unittest.TestCase):
    def profile(self):
        value = R.RoleProfileV2(chain_verifier=lambda: None, ledger=object())
        value.owner_ses_verifier = SimpleNamespace(handoff_fd=35, verify_sender_process=lambda *a, **k: True)
        return value

    def modules(self):
        return dict(veto_module=SimpleNamespace(ArbitrationOwner=object, AttemptLedger=object, VetoOwner=object,
                                                WriterBroker=object),
                    handoff_module=SimpleNamespace(HandoffReceiver=object),
                    unix_diag=SimpleNamespace(paired_for_pid=print), session_class=object)

    WRITER = SimpleNamespace(verify_writer_process=print, verify_writer_peer=print)

    def test_enable_owner_ses_writer_adds_one_optional_unit(self):
        value = self.profile()
        value.allowed_generation_units = (*R.UNITS, R.OWNER_SES_UNIT)
        value.enable_owner_ses_writer(self.WRITER, **self.modules())
        self.assertEqual(value.optional_generation_units, (R.OWNER_SES_WRITER_UNIT,))
        self.assertEqual(value.allowed_generation_units[-2:], (R.OWNER_SES_UNIT, R.OWNER_SES_WRITER_UNIT))
        self.assertEqual(value.configured_generation_units, value.allowed_generation_units)
        with self.assertRaises(RuntimeError):
            value.enable_owner_ses_writer(self.WRITER, **self.modules())
        bad = [lambda p, m: setattr(p, 'owner_ses_verifier', None),
               lambda p, m: setattr(p, 'owner_ses_verifier', SimpleNamespace(handoff_fd=None)),
               lambda p, m: m.update(veto_module=SimpleNamespace(ArbitrationOwner=object)),
               lambda p, m: m.update(handoff_module=SimpleNamespace()),
               lambda p, m: m.update(unix_diag=SimpleNamespace(paired=print)),
               lambda p, m: m.update(session_class=None)]
        for index, change in enumerate(bad):
            with self.subTest(case=index):
                value, modules = self.profile(), self.modules()
                change(value, modules)
                with self.assertRaises(RuntimeError):
                    value.enable_owner_ses_writer(self.WRITER, **modules)
        with self.assertRaises(RuntimeError):
            self.profile().enable_owner_ses_writer(SimpleNamespace(verify_writer_process=print), **self.modules())

    def test_activation_waits_for_required_units_only(self):
        value = self.profile()
        value.allowed_generation_units = ('a.service', 'b.service', R.OWNER_SES_WRITER_UNIT)
        value.optional_generation_units = (R.OWNER_SES_WRITER_UNIT,)
        value.launcher_mode_sent = True
        with patch.object(R, 'ROLE_IDENTITIES', {'a.service': ('a', 'a'), 'b.service': ('b', 'b')}), \
                patch.object(R.pwd, 'getpwnam', return_value=SimpleNamespace(pw_uid=5)), \
                patch.object(R.grp, 'getgrnam', return_value=SimpleNamespace(gr_gid=5)), \
                patch.object(R, '_proc_ids', return_value=(5,) * 4):
            self.assertTrue(value.activation_ids_ready({'a.service': {11}, 'b.service': {12}}))
            with self.assertRaises(RuntimeError):
                value.activation_ids_ready({'a.service': {11}})
            with self.assertRaises(RuntimeError):
                value.activation_ids_ready({'a.service': {11}, 'b.service': {12}, 'c.service': {13}})

    def inspect(self, value, *, cmdline, owner=(WRITER_PID, WRITER_START, WRITER_INVOCATION), expected=True,
                launcher_phase=True, processes=(WRITER_PID,), start=WRITER_START):
        calls = []
        value.owner_ses_writer_verifier = SimpleNamespace(
            verify_writer_process=lambda pid, *, launcher: calls.append((pid, launcher)) or True)
        value.owner_ses_session = SimpleNamespace(writer_expected=lambda: expected, writer_owner=lambda: owner,
                                                  launcher_phase=lambda: launcher_phase)
        policy = {'units': {R.OWNER_SES_WRITER_UNIT: {'ExecStart': ((
            '/usr/bin/python3', ('/usr/bin/python3', '-I', '-B', '/opt/posta/libexec/posta-owner-ses-writer-openat.py'),
            False),)}}}
        group = '/system.slice/system-posta.slice/' + R.OWNER_SES_WRITER_UNIT
        with patch.object(R, '_proc_cgroup', return_value='0::' + group + '\n'), \
                patch.object(R, '_proc_cmdline', return_value=cmdline), \
                patch.object(R, '_proc_starttime', return_value=start):
            role = value._inspect_owner_ses_writer(R.OWNER_SES_WRITER_UNIT, {'InvocationID': WRITER_INVOCATION},
                                                   main_pid=WRITER_PID, control_pid=0,
                                                   cgroup_processes=frozenset(processes), policy=policy,
                                                   expected_cgroup=group)
        return role, calls

    def test_the_writer_is_inspected_only_while_the_session_expects_it(self):
        launcher = ['/usr/bin/python3', '-I', '-B', '/opt/posta/libexec/posta-owner-ses-writer-openat.py']
        writer = ['/usr/bin/python3', '-I', '-B', '/opt/posta/libexec/posta_owner_ses_tls_writer.py']
        value = self.profile()
        role, calls = self.inspect(value, cmdline=launcher)
        self.assertEqual((role[:3], calls), ((R.OWNER_SES_WRITER_UNIT, WRITER_PID, WRITER_INVOCATION),
                                             [(WRITER_PID, True)]))
        role, calls = self.inspect(value, cmdline=writer, launcher_phase=False)
        self.assertEqual(calls, [(WRITER_PID, False)])
        for name, options in (('not-expected', dict(expected=False)),
                              ('after-outcome', dict(expected=None)),
                              ('launcher-after-acquisition', dict(launcher_phase=False)),
                              ('other-pid', dict(owner=(WRITER_PID + 1, WRITER_START, WRITER_INVOCATION))),
                              ('recycled-pid', dict(start=WRITER_START + 1)),
                              ('other-invocation', dict(owner=(WRITER_PID, WRITER_START, 'e' * 32))),
                              ('second-process', dict(processes=(WRITER_PID, WRITER_PID + 1)))):
            with self.subTest(name=name), self.assertRaises(RuntimeError):
                self.inspect(self.profile(), cmdline=launcher, **options)
        value = self.profile()
        value.owner_ses_session = None
        value.owner_ses_writer_verifier = self.WRITER
        with self.assertRaises(RuntimeError):
            value._inspect_owner_ses_writer(R.OWNER_SES_WRITER_UNIT, {'InvocationID': WRITER_INVOCATION},
                                            main_pid=WRITER_PID, control_pid=0,
                                            cgroup_processes=frozenset((WRITER_PID,)), policy={},
                                            expected_cgroup='')

    def test_the_inert_launcher_is_refused_at_the_fd34_broker_under_real_11(self):
        # The FD34 broker's acquire calls verify_sender_process(starting=True): the v11 verifier pins the v11
        # launcher argv, so the inert launcher (broker V1 only, no fd 35) never gets FD34.
        cls = RELEASE.SupervisedOwnerSesV11ReleaseVerifier
        verifier = cls.__new__(cls)
        verifier.launcher = SimpleNamespace(FIXED_LAUNCHER='/opt/posta/libexec/' + cls.launcher_name)
        inert = ['/usr/bin/python3', '-I', '-B', '/opt/posta/libexec/posta-owner-ses-supervised-openat.py']
        v11 = ['/usr/bin/python3', '-I', '-B', '/opt/posta/libexec/posta-owner-ses-v11-supervised-openat.py']
        with patch.object(cls, '_verify_python_executable', return_value='python'):
            with patch.object(cls, '_proc_cmdline', return_value=v11):
                self.assertEqual(verifier._verify_python_process(4321), 'python')
            with patch.object(cls, '_proc_cmdline', return_value=inert), self.assertRaises(RuntimeError):
                verifier._verify_python_process(4321)


class BootstrapOptionalUnitsTest(unittest.TestCase):
    IDENTITY = ('boot', 'invocation', '7', BOOT.GROUP)

    def slice(self, populated):
        directory = Path(tempfile.mkdtemp(prefix='s4s'))
        for index, unit in enumerate(populated):
            (directory / unit).mkdir()
            (directory / unit / 'cgroup.events').write_text('populated 1\n')
            (directory / unit / 'cgroup.procs').write_text(f'{11 + index}\n')
        return directory

    def inspect(self, populated, *, optional=('writer.service',), allowed=('a.service', 'b.service', 'writer.service')):
        root = self.slice(populated)
        profile = types.SimpleNamespace(generation_slice_path=root, allowed_generation_units=allowed,
                                        optional_generation_units=optional,
                                        role_identity=lambda unit, **kw: (unit, next(iter(kw['cgroup_processes']))),
                                        load_policy=lambda _: {'units': {}, 'artifacts': {}, 'fragments': {}})
        with patch.object(BOOT, 'identity', return_value=self.IDENTITY), \
                patch.object(BOOT, '_verify_host_role_processes'):
            return BOOT.inspect_allowlisted_generation(self.IDENTITY, profile=profile, require_all=True)

    def test_require_all_never_counts_the_optional_writer(self):
        self.assertEqual({role[0] for role in self.inspect(('a.service', 'b.service'))}, {'a.service', 'b.service'})
        self.assertEqual({role[0] for role in self.inspect(('a.service', 'b.service', 'writer.service'))},
                         {'a.service', 'b.service', 'writer.service'})
        for populated in (('a.service', 'writer.service'), ('a.service',), ('a.service', 'b.service', 'other.service')):
            with self.subTest(populated=populated), self.assertRaises(RuntimeError):
                self.inspect(populated)
        # Policies 4 to 10: no optional unit, so the writer would be a required unit (unchanged behaviour).
        with self.assertRaises(RuntimeError):
            self.inspect(('a.service', 'b.service'), optional=())
        with self.assertRaises(RuntimeError):
            self.inspect(('a.service', 'b.service'), optional=('ghost.service',))

    def test_startup_settling_waits_for_required_units_only(self):
        allowed = {'a.service', 'b.service', 'writer.service'}
        required = {'a.service', 'b.service'}
        population = {'a.service': frozenset((11,)), 'b.service': frozenset((12,))}
        with patch.object(BOOT, '_slice_directories', return_value=required), \
                patch.object(BOOT, '_starting_population', return_value=population), \
                patch.object(BOOT.time, 'sleep'):
            self.assertEqual(BOOT._settle_starting_groups(4, {'a.service'}, allowed, required=required), required)
        # Without `required` (policies 4 to 10) every allowed unit is still awaited: no early stable
        # return, the scan runs to the one-second deadline and hands the strict inspection what it saw.
        with patch.object(BOOT, '_slice_directories', return_value=required), \
                patch.object(BOOT, '_starting_population', return_value=population) as scan, \
                patch.object(BOOT.time, 'sleep') as sleep, \
                patch.object(BOOT.time, 'monotonic', side_effect=[0, .1, .2, .3, 1.5]):
            self.assertEqual(BOOT._settle_starting_groups(4, {'a.service'}, allowed), required)
            self.assertEqual((sleep.call_count, scan.call_count), (3, 0))


class BootstrapSessionTest(unittest.TestCase):
    READY = 'READY=1\nSTATUS=authority and application admission remain closed'

    def supervise(self, *, reconcile=None, attempt_polls=0, stops=(False, True)):
        events = []
        identity = ('boot', 'invocation', '7', BOOT.GROUP)
        stop = MagicMock()
        stop.is_set.return_value = False
        stop.wait.side_effect = list(stops)
        pin = MagicMock()
        pin.check.return_value = True
        pin.close.side_effect = lambda: events.append('pin-close')
        pair = MagicMock()
        pair.poll.side_effect = lambda **kw: events.append('pair-poll')
        pair.close.side_effect = lambda: events.append('pair-close')
        remaining = [attempt_polls]

        class Session:
            def __init__(self, **kwargs):
                events.append(('session', tuple(sorted(kwargs))))
                self.kwargs = kwargs

            def reconcile(self):
                events.append('reconcile')
                if reconcile is not None:
                    raise reconcile

            def poll(self, **kw):
                events.append('session-poll')
                remaining[0] = max(0, remaining[0] - 1)

            @property
            def in_attempt(self):
                return remaining[0] > 0

            def close(self):
                events.append('session-close')

        scope = MagicMock()
        profile = SimpleNamespace(operation_scope_server_class=MagicMock(return_value=scope),
                                  allowed_generation_units=('posta-intake-coordinator.service',),
                                  owner_ses_pair_class=MagicMock(return_value=pair), owner_ses_session_class=Session)
        inspections = []
        with patch.object(BOOT, 'identity', return_value=identity), \
                patch.object(BOOT, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(BOOT, '_pin_generation', return_value=pin), \
                patch.object(BOOT, 'inspect_allowlisted_generation',
                             side_effect=lambda *a, **k: inspections.append(len(events)) or events.append('inspect') or ()), \
                patch.object(BOOT, '_note_reconciliation', return_value=True), \
                patch.object(BOOT, '_retire_slice_if_present', side_effect=lambda _: events.append('retire')):
            try:
                BOOT.supervise_allowlisted(stop, lambda message: events.append(message) or True, profile=profile,
                                           startup_timeout=5)
                error = None
            except RuntimeError as failure:
                error = failure
        return events, error, profile

    def test_reconcile_runs_before_ready_and_the_session_closes_first(self):
        events, error, profile = self.supervise()
        self.assertIsNone(error)
        names = [event if isinstance(event, str) else event[0] for event in events]
        self.assertEqual(events[names.index('session')][1], ('before', 'bootstrap', 'generation', 'pin', 'profile', 'stop'))
        self.assertLess(names.index('session'), names.index('reconcile'))
        self.assertLess(names.index('reconcile'), names.index(self.READY))
        self.assertLess(names.index(self.READY), names.index('session-poll'))
        self.assertLess(names.index('pair-poll'), names.index('session-poll'))
        self.assertLess(names.index('session-close'), names.index('pair-close'))
        self.assertLess(names.index('pair-close'), names.index('retire'))
        self.assertIsInstance(profile.owner_ses_session, object)

    def test_an_unresolvable_ledger_refuses_ready(self):
        events, error, _ = self.supervise(reconcile=RuntimeError('unresolvable'))
        self.assertEqual(str(error), 'unresolvable')
        self.assertNotIn(self.READY, events)
        self.assertNotIn('WATCHDOG=1', events)
        names = [event if isinstance(event, str) else event[0] for event in events]
        self.assertLess(names.index('session-close'), names.index('pair-close'))
        self.assertIn('retire', events)

    def test_the_attempt_section_serves_only_the_session_and_the_watchdog(self):
        events, error, _ = self.supervise(attempt_polls=4)
        self.assertIsNone(error)
        first = events.index('session-poll')
        section = events[first:events.index('inspect', first)]
        self.assertEqual(section.count('session-poll'), 4)
        self.assertNotIn('pair-poll', section)
        self.assertGreaterEqual(section.count('WATCHDOG=1'), 3)

    def test_no_session_for_profiles_without_the_class(self):
        source = (ROOT / 'scripts/posta-supervisor-bootstrap.py').read_text()
        self.assertEqual(source.count("getattr(profile, 'owner_ses_session_class', None)"), 1)
        self.assertIn('if owner_ses_session_class is not None and not recovery:', source)


if __name__ == '__main__':
    unittest.main()
