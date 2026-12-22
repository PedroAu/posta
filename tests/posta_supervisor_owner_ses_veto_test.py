"""Lot S4b-1: the supervisor veto owner core (lab only, not wired).

Host-runnable: ledger, claims, crash rules, reconciliation, the HMAC challenge
against the real S3 writer wire (through its own signing helpers), notices and
the structural guards. Linux only (skipped and visible elsewhere): the real
F_GETLK holder, the sealed memfd and the real-process interlock
(tests/linux/owner_ses_veto_interlock.py, run in Docker in the lab).
"""
import ast
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
MODULE = ROOT / 'scripts/posta_supervisor_owner_ses_veto.py'
WRITER_PATH = ROOT / 'scripts/posta_owner_ses_tls_writer.py'
HARNESS = ROOT / 'tests/linux/owner_ses_veto_interlock.py'
LINUX = sys.platform == 'linux'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


VETO = load('posta_supervisor_owner_ses_veto_under_test', MODULE)


def _read_guard():
    return load('owner_ses_read_guard_under_test', ROOT / 'tests/owner_ses_read_guard.py')


WRITER = load('posta_owner_ses_tls_writer_s4b1_under_test', WRITER_PATH)
IDENTITY = {'installationId': 'fixture', 'generationId': 'generation', 'epochId': 'epoch',
            'attemptId': '22222222-2222-4222-8222-222222222222', 'jobId': '11111111-1111-4111-8111-111111111111'}
HEAD = '7' * 64
MESSAGE_ID = '0100018c3f5e2b7a-1c2d3e4f-5a6b-7c8d-9e0f-a1b2c3d4e5f6-000000'
HOLDER = ('import fcntl, os, sys\n'
          'fd = os.open(sys.argv[1], os.O_RDONLY)\n'
          'fcntl.lockf(fd, fcntl.LOCK_SH | fcntl.LOCK_NB, 1, 0, 0)\n'
          'sys.stdout.write("%d\\n" % os.getpid()); sys.stdout.flush()\n'
          'sys.stdin.read()\n')
PROBE = ('import fcntl, os, sys\n'
         'fd = os.open(sys.argv[1], os.O_RDWR)\n'
         'try:\n'
         '    fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, 0, 0)\n'
         '    print("free")\n'
         'except OSError:\n'
         '    print("busy")\n')


def dgram_pair():
    return socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)


class Crash(BaseException):
    """Stands for the death of the supervisor at a named point."""


def file_material(content):
    """A read-only descriptor of a temporary file (portable stand-in for the memfd)."""
    handle, name = tempfile.mkstemp(prefix='posta-veto-material-')
    try:
        os.write(handle, content)
    finally:
        os.close(handle)
    fd = os.open(name, os.O_RDONLY | os.O_CLOEXEC)
    os.unlink(name)
    return fd


class FakeHolderArbitration(VETO.ArbitrationOwner):
    """Real descriptor and real locks; only the F_GETLK answer is scripted."""
    fake = None

    def reader(self):
        return self.fake


class Fixture:
    """One supervisor 'process': ledger directory, arbitration file and an owner."""

    def __init__(self, case, directory=None, *, contained=True, coverage='complete', pending=False,
                 proof=True, crash=None, clock=time.monotonic, generation_ok=True, sender_ok=True,
                 writer_inactive=True, boot='boot-1', arbitration_name='sender.lock', reconcile=True,
                 installation=IDENTITY['installationId']):
        self.case = case
        self.directory = Path(directory or tempfile.mkdtemp(prefix='posta-veto-'))
        if directory is None:
            case.addCleanup(self.cleanup)
        self.ledger_path = self.directory / 'attempts'
        self.ledger_path.mkdir(mode=0o700, exist_ok=True)
        os.chmod(self.ledger_path, 0o700)
        self.events, self.crash = [], crash
        self.state = {'contained': contained, 'coverage': coverage, 'pending': pending, 'proof': proof,
                      'generation': generation_ok, 'sender': sender_ok, 'inactive': writer_inactive}
        self.clock = clock
        self.arbitration = FakeHolderArbitration(str(self.directory / arbitration_name), boot)
        self.ledger = VETO.AttemptLedger(str(self.ledger_path), trace=self.trace)
        try:
            self.owner = VETO.VetoOwner(
                installation=installation, arbitration=self.arbitration, ledger=self.ledger,
                supervisor={'generation': 'gen-1', 'bootId': boot, 'invocation': 'inv-1'},
                generation_ok=lambda: self.state['generation'], sender_ok=lambda: self.state['sender'],
                writer_inactive=lambda: self.state['inactive'], writer_proof=lambda pid: self.state['proof'],
                writer_contained=lambda armed: {'unit': 'inactive'} if self.state['contained'] else None,
                coverage=lambda: self.state['coverage'], pending=lambda: self.state['pending'],
                material=file_material, channel=None if LINUX else dgram_pair, trace=self.trace, clock=clock)
        except BaseException:
            # A refused owner closes exactly what this Fixture opened. Callers that expect a refusal
            # while another owner lives use a separate arbitration file: closing another descriptor of
            # the live owner's inode would drop its POSIX locks.
            self.arbitration.close()
            self.ledger.close()
            raise
        self.arbitration.fake = (fcntl.F_RDLCK, os.getpid())
        self.writer = None
        if reconcile:
            self.owner.reconcile()

    def cleanup(self):
        for item in (self.ledger, self.arbitration):
            try:
                item.close()
            except OSError:
                pass
        import shutil
        shutil.rmtree(self.directory, ignore_errors=True)

    def trace(self, event, subject):
        name = subject if isinstance(subject, str) else 'attempt'
        self.events.append((event, name))
        if self.crash and event == self.crash[0] and (self.crash[1] is None or self.crash[1] in name):
            raise Crash(self.crash)

    def die(self):
        """The process is gone: its descriptors (and locks) close."""
        self.arbitration.close()
        self.ledger.close()

    def restart(self, **options):
        self.die()
        return Fixture(self.case, self.directory, **{'reconcile': False, **options})

    def reservation(self, **over):
        return {**IDENTITY, 'head': HEAD, **over}

    def arm(self, **over):
        attempt = self.owner.arm(self.reservation(**over))
        self.case.addCleanup(attempt.close)
        return attempt

    def dispatch(self, attempt):
        self.writer = FakeWriter()
        self.case.addCleanup(lambda writer=self.writer: writer.sock.close() if hasattr(writer, 'sock') else None)
        self.owner.dispatch(attempt, self.writer.start)
        return self.writer

    def durable(self):
        return [name.split('.')[-1] if name.startswith('attempt') else name.split('.')[-1]
                for event, name in self.events if event == 'durable']

    def records(self):
        return sorted(name.split('.', 1)[1] for name in self.ledger.names())


class FakeWriter:
    """The writer's side of the wire, built from the writer's own helpers."""

    def start(self, attempt):
        self.sock = attempt.writer_end.dup()
        self.key = bytes.fromhex(json.loads(os.pread(attempt.material_fd, 1024, 0))['key'])
        return os.getpid()

    def challenge(self, **over):
        value = {'protocol': VETO.PROTOCOL, **IDENTITY, 'pid': os.getpid(), 'nonce': secrets.token_hex(32),
                 'requestSha256': secrets.token_hex(32), 'recordSha256': secrets.token_hex(32), 'head': HEAD}
        self.value = {**value, **over}
        return self.value

    def send_challenge(self, **over):
        self.sock.send(WRITER._canonical(self.challenge(**over)))

    def answer(self):
        self.sock.settimeout(2)
        return self.sock.recv(65536)

    def authorizing_answer(self):
        expected = {**self.value, 'coverage': 'complete', 'pending': False, 'veto': False}
        return WRITER._canonical({**expected, 'mac': WRITER.sign(self.key, expected)})

    def report(self, result='written', sent=1234, key=None):
        outcome = {**self.value, 'result': result, 'sent': sent}
        self.sock.send(WRITER._canonical({**outcome, 'mac': WRITER.sign(key or self.key, outcome)}))

    def result(self, outcome='accepted', reason=None, message=MESSAGE_ID, status=200, key=None):
        body = {'outcome': outcome, 'messageId': message if outcome == 'accepted' else None, 'status': status,
                'reason': reason}
        self.sock.send(WRITER.result_frame(key or self.key, self.value, body))


def run_to_authorized(fx):
    attempt = fx.arm()
    writer = fx.dispatch(attempt)
    writer.send_challenge()
    fx.case.assertEqual(fx.owner.pump(attempt, 1), 'answered')
    fx.case.assertEqual(writer.answer(), writer.authorizing_answer())
    return attempt, writer


def run_to_accepted(fx):
    attempt, writer = run_to_authorized(fx)
    writer.report()
    fx.case.assertEqual(fx.owner.pump(attempt, 1), 'report')
    writer.result()
    fx.case.assertEqual(fx.owner.pump(attempt, 1), 'result')
    return attempt, writer


class LedgerTest(unittest.TestCase):
    def test_records_are_exclusive_never_rewritten_and_fsynced_in_order(self):
        fx = Fixture(self)
        attempt, _ = run_to_accepted(fx)
        self.assertEqual(fx.owner.finish(attempt, 0), {'outcome': 'accepted', 'reason': None})
        self.assertEqual(fx.durable(), ['claim', 'armed', 'dispatched', 'authorized', 'started', 'outcome'])
        with self.assertRaises(VETO.RecordExists):
            fx.ledger.write('job-' + VETO.job_hash('fixture', IDENTITY['jobId']) + '.claim', 'claim', {})
        self.assertEqual(oct(os.stat(next(iter(sorted(fx.ledger_path.iterdir())))).st_mode & 0o777), '0o600')

    def test_a_partial_or_unreadable_record_counts_as_present_with_unknown_content(self):
        fx = Fixture(self)
        digest = VETO.attempt_hash('fixture', 'a')
        for name, data in ((f'attempt-{digest}.armed', b'{"v":1,"ki'), (f'attempt-{digest}.started', b''),
                           (f'attempt-{digest}.outcome', b'{"v":1,"kind":"started"}\n')):
            (fx.ledger_path / name).write_bytes(data)
            self.assertEqual(fx.ledger.read(name), (True, None), name)
        self.assertEqual(fx.ledger.read(f'attempt-{digest}.dispatched'), (False, None))
        os.symlink('/etc/hosts', fx.ledger_path / f'attempt-{digest}.authorized')
        self.assertEqual(fx.ledger.read(f'attempt-{digest}.authorized'), (True, None))

    def test_the_ledger_directory_must_be_private(self):
        directory = Path(tempfile.mkdtemp(prefix='posta-veto-open-'))
        self.addCleanup(directory.rmdir)
        os.chmod(directory, 0o755)
        with self.assertRaises(VETO.LedgerUnavailable):
            VETO.AttemptLedger(str(directory))


class ArmTest(unittest.TestCase):
    def test_a_second_claim_even_under_a_new_attempt_id_is_refused_for_ever(self):
        fx = Fixture(self)
        attempt = fx.arm()
        fx.dispatch(attempt)
        fx.owner.finish(attempt, 1)  # refused: contained, never authorized
        again = fx.restart()
        again.owner.reconcile()
        for attempt_id in (IDENTITY['attemptId'], '33333333-3333-4333-8333-333333333333'):
            with self.assertRaises(VETO.Refused) as caught:
                again.arm(attemptId=attempt_id)
            self.assertIn(caught.exception.reason, ('job-claimed', 'attempt-claimed'))
        with self.assertRaises(VETO.Refused) as caught:
            again.arm(attemptId='44444444-4444-4444-8444-444444444444')
        self.assertEqual(caught.exception.reason, 'job-claimed')

    def test_an_attempt_id_cannot_be_reused_for_another_job(self):
        fx = Fixture(self)
        attempt = fx.arm()
        fx.dispatch(attempt)
        fx.owner.finish(attempt, 1)
        again = fx.restart()
        again.owner.reconcile()
        with self.assertRaises(VETO.Refused) as caught:
            again.arm(jobId='55555555-5555-4555-8555-555555555555')
        self.assertEqual(caught.exception.reason, 'attempt-claimed')

    def test_the_generation_arms_at_most_once(self):
        fx = Fixture(self)
        fx.owner.reconcile()
        attempt = fx.arm()
        fx.dispatch(attempt)
        fx.owner.finish(attempt, 1)
        with self.assertRaises(VETO.Refused) as caught:
            fx.arm(jobId='66666666-6666-4666-8666-666666666666', attemptId='77777777-7777-4777-8777-777777777777')
        self.assertEqual(caught.exception.reason, 'generation-spent')

    def test_arming_requires_reconciliation_first(self):
        fx = Fixture(self)
        fx.owner.reconciled = False
        with self.assertRaises(VETO.Refused) as caught:
            fx.arm()
        self.assertEqual(caught.exception.reason, 'not-reconciled')
        self.assertEqual(fx.ledger.names(), [VETO.PIN_NAME])

    def test_preconditions_refuse_in_order_before_anything_is_written(self):
        for state, reason in (('generation', 'generation-pin'), ('sender', 'sender-pin'), ('inactive', 'writer-active')):
            with self.subTest(reason=reason):
                fx = Fixture(self)
                fx.owner.reconcile()
                fx.state[state] = False
                with self.assertRaises(VETO.Refused) as caught:
                    fx.arm()
                self.assertEqual(caught.exception.reason, reason)
                self.assertEqual(fx.ledger.names(), [VETO.PIN_NAME])
                self.assertFalse(fx.arbitration.held)

    def test_bad_reservations_refuse(self):
        fx = Fixture(self)
        fx.owner.reconcile()
        for bad in ({}, {**IDENTITY}, fx.reservation(head='x'), fx.reservation(jobId='a/b'),
                    fx.reservation(attemptId=''), {**fx.reservation(), 'extra': 'x'}):
            with self.subTest(bad=bad), self.assertRaises(VETO.Refused):
                fx.owner.arm(bad)
        self.assertEqual(fx.ledger.names(), [VETO.PIN_NAME])

    def test_an_unresolved_attempt_or_a_notice_blocks_arming(self):
        fx = Fixture(self, crash=('armed', None))
        fx.owner.reconcile()
        with self.assertRaises(Crash):
            fx.arm()
        again = fx.restart()
        # Not yet reconciled: refused. After reconciliation the record is resolved.
        with self.assertRaises(VETO.Refused):
            again.arm(jobId='88888888-8888-4888-8888-888888888888', attemptId='99999999-9999-4999-8999-999999999999')
        again.ledger.write('attempt-%s.armed' % ('a' * 64), 'armed', {})
        again.owner.reconciled = True
        with self.assertRaises(VETO.Refused) as caught:
            again.arm(jobId='88888888-8888-4888-8888-888888888888', attemptId='99999999-9999-4999-8999-999999999999')
        self.assertEqual(caught.exception.reason, 'unresolved-attempt')
        clean = Fixture(self)
        clean.owner.reconcile()
        self.assertEqual(clean.owner.record_notice('unsubscribe', 'n1'), 'locked')
        with self.assertRaises(VETO.Refused) as caught:
            clean.arm()
        self.assertEqual(caught.exception.reason, 'notice-veto')

    def test_a_different_arbitration_inode_in_the_same_boot_refuses_arming(self):
        fx = Fixture(self)
        fx.owner.reconcile()
        attempt = fx.arm()
        fx.dispatch(attempt)
        fx.owner.finish(attempt, 1)
        other = fx.restart(arbitration_name='other.lock')
        other.owner.reconcile()
        with self.assertRaises(VETO.Refused) as caught:
            other.arm(jobId='66666666-6666-4666-8666-666666666666', attemptId='77777777-7777-4777-8777-777777777777')
        self.assertEqual(caught.exception.reason, 'arbitration')
        rebooted = other.restart(arbitration_name='third.lock', boot='boot-2')
        rebooted.owner.reconcile()
        rebooted.arm(jobId='66666666-6666-4666-8666-666666666666', attemptId='77777777-7777-4777-8777-777777777777')

    def test_the_armed_record_binds_identity_head_supervisor_arbitration_and_key_digest(self):
        fx = Fixture(self)
        fx.owner.reconcile()
        attempt = fx.arm()
        present, armed = fx.ledger.read('attempt-%s.armed' % VETO.attempt_hash('fixture', IDENTITY['attemptId']))
        self.assertTrue(present)
        self.assertEqual({k: armed[k] for k in IDENTITY}, IDENTITY)
        self.assertEqual(armed['head'], HEAD)
        self.assertEqual(armed['supervisor'], {'generation': 'gen-1', 'bootId': 'boot-1', 'invocation': 'inv-1'})
        self.assertEqual(armed['arbitration'], fx.arbitration.facts())
        self.assertEqual(armed['keySha256'], hashlib.sha256(attempt.key).hexdigest())
        self.assertNotIn(attempt.key.hex(), (fx.ledger_path / ('attempt-%s.armed' % attempt.digest)).read_text())


class ChallengeTest(unittest.TestCase):
    def setUp(self):
        self.fx = Fixture(self)
        self.fx.owner.reconcile()

    def test_the_authorizing_answer_is_byte_exact_for_the_s3_writer_and_durable_first(self):
        fx = self.fx
        attempt = fx.arm()
        writer = fx.dispatch(attempt)
        writer.send_challenge()
        seen = []
        original = fx.trace

        def trace(event, subject):
            if event == 'authorized':
                # The authorizing answer has not left yet, the record is already durable.
                seen.append(((fx.ledger_path / ('attempt-%s.authorized' % attempt.digest)).exists(),
                             fx.ledger.read('attempt-%s.authorized' % attempt.digest)[1] is not None))
                writer.sock.settimeout(0.05)
                try:
                    writer.sock.recv(1)
                    seen.append('answered-too-early')
                except socket.timeout:
                    seen.append('quiet')
            original(event, subject)
        fx.owner._trace = trace
        self.assertEqual(fx.owner.pump(attempt, 1), 'answered')
        self.assertEqual(seen, [(True, True), 'quiet'])
        self.assertEqual(writer.answer(), writer.authorizing_answer())
        self.assertLess(fx.events.index(('durable', 'attempt-%s.authorized' % attempt.digest)),
                        fx.events.index(('answered', 'attempt')))

    def test_a_full_run_is_accepted_only_with_a_signed_result_and_exit_zero(self):
        for exit_status, expected in ((0, ('accepted', None)), (2, ('uncertain', 'exit-mismatch')),
                                      (1, ('uncertain', 'exit-mismatch')), (-9, ('uncertain', 'exit-mismatch')),
                                      (None, ('uncertain', 'exit-mismatch'))):
            with self.subTest(exit=exit_status):
                fx = Fixture(self)
                fx.owner.reconcile()
                attempt, _ = run_to_accepted(fx)
                self.assertEqual(tuple(fx.owner.finish(attempt, exit_status).values()), expected)
                present, outcome = fx.ledger.read('attempt-%s.outcome' % attempt.digest)
                self.assertEqual(outcome['outcome'], expected[0])
                if expected[0] == 'accepted':
                    self.assertEqual(outcome['evidence']['messageId'], MESSAGE_ID)

    def test_an_uncertain_result_needs_exit_two(self):
        for reason in sorted(VETO.REASONS):
            fx = Fixture(self)
            fx.owner.reconcile()
            attempt, writer = run_to_authorized(fx)
            writer.report('written' if reason not in ('partial', 'failed') else reason)
            fx.owner.pump(attempt, 1)
            writer.result('uncertain', reason, status=None)
            self.assertEqual(fx.owner.pump(attempt, 1), 'result')
            self.assertEqual(fx.owner.finish(attempt, 2), {'outcome': 'uncertain', 'reason': 'writer-' + reason})

    def test_missing_report_or_result_is_uncertain_even_with_a_clean_exit(self):
        fx = self.fx
        attempt, _ = run_to_authorized(fx)
        self.assertEqual(fx.owner.finish(attempt, 0), {'outcome': 'uncertain', 'reason': 'authorized-no-report'})
        fx = Fixture(self)
        fx.owner.reconcile()
        attempt, writer = run_to_authorized(fx)
        writer.report()
        fx.owner.pump(attempt, 1)
        self.assertEqual(fx.owner.finish(attempt, 0), {'outcome': 'uncertain', 'reason': 'started-no-result'})

    def test_a_refused_report_after_authorization_is_still_uncertain(self):
        fx = self.fx
        attempt, writer = run_to_authorized(fx)
        writer.report('refused', 0)
        self.assertEqual(fx.owner.pump(attempt, 1), 'report-refused')
        self.assertEqual(fx.owner.finish(attempt, 1), {'outcome': 'uncertain', 'reason': 'authorized-refused'})

    def test_vetoes_refuse_with_a_signed_veto_answer_and_no_authorized_record(self):
        cases = (('identity', {'jobId': 'other-job'}), ('attempt', {'attemptId': 'other-attempt'}),
                 ('head', {'head': '8' * 64}), ('pid', {'pid': os.getpid() + 1}),
                 ('nonce', {'nonce': 'not-hex'}))
        for name, over in cases:
            with self.subTest(name=name):
                fx = Fixture(self)
                fx.owner.reconcile()
                attempt = fx.arm()
                writer = fx.dispatch(attempt)
                writer.send_challenge(**over)
                self.vetoed_on(fx, attempt, writer)

    def vetoed_on(self, fx, attempt, writer, answered='vetoed'):
        self.assertEqual(fx.owner.pump(attempt, 1), answered)
        answer = json.loads(writer.answer())
        mac = answer.pop('mac')
        self.assertEqual(mac, WRITER.sign(writer.key, answer))
        self.assertIs(answer['veto'], True)
        self.assertFalse((fx.ledger_path / ('attempt-%s.authorized' % attempt.digest)).exists())

    def test_observation_vetoes(self):
        for name, change in (('coverage', {'coverage': 'partial'}), ('pending', {'pending': True}),
                             ('writer-proof', {'proof': False})):
            with self.subTest(name=name):
                fx = Fixture(self)
                fx.owner.reconcile()
                fx.state.update(change)
                attempt = fx.arm()
                writer = fx.dispatch(attempt)
                writer.send_challenge()
                self.vetoed_on(fx, attempt, writer)

    def test_the_lock_holder_must_be_the_pinned_writer_reading(self):
        for holder in (None, (fcntl.F_WRLCK, os.getpid()), (fcntl.F_RDLCK, os.getpid() + 1)):
            with self.subTest(holder=holder):
                fx = Fixture(self)
                fx.owner.reconcile()
                fx.arbitration.fake = holder
                attempt = fx.arm()
                writer = fx.dispatch(attempt)
                writer.send_challenge()
                self.vetoed_on(fx, attempt, writer)

    def test_a_notice_on_disk_vetoes_the_challenge(self):
        fx = self.fx
        attempt = fx.arm()
        writer = fx.dispatch(attempt)
        fx.ledger.write('notice-%s.veto' % VETO.notice_hash('unsubscribe', 'x'), 'veto', {'order': 'locked'})
        writer.send_challenge()
        self.vetoed_on(fx, attempt, writer)
        writer.report('refused', 0)
        self.assertEqual(fx.owner.pump(attempt, 1), 'report-refused')
        # Not authorized and the writer is proven contained: refused.
        self.assertEqual(fx.owner.finish(attempt, 1), {'outcome': 'refused', 'reason': 'never-authorized'})

    def test_an_unproven_containment_makes_a_never_authorized_attempt_uncertain(self):
        fx = Fixture(self, contained=False)
        fx.owner.reconcile()
        attempt = fx.arm()
        fx.dispatch(attempt)
        self.assertEqual(fx.owner.finish(attempt, 1), {'outcome': 'uncertain', 'reason': 'containment-unproven'})

    def test_a_late_challenge_is_refused(self):
        now = [100.0]
        fx = Fixture(self, clock=lambda: now[0])
        fx.owner.reconcile()
        attempt = fx.arm()
        writer = fx.dispatch(attempt)
        now[0] += VETO.ATTEMPT_SECTION + 1
        writer.send_challenge()
        self.vetoed_on(fx, attempt, writer)

    def test_a_replayed_nonce_is_refused(self):
        fx = self.fx
        attempt = fx.arm()
        writer = fx.dispatch(attempt)
        writer.send_challenge(nonce='c' * 64)
        fx.owner._nonces.add('c' * 64)
        self.vetoed_on(fx, attempt, writer)

    def test_a_second_challenge_is_a_violation_never_answered_and_ends_uncertain(self):
        fx = self.fx
        attempt, writer = run_to_authorized(fx)
        writer.send_challenge(nonce='d' * 64)
        self.assertEqual(fx.owner.pump(attempt, 1), 'violation')
        writer.sock.settimeout(0.05)
        with self.assertRaises(socket.timeout):
            writer.sock.recv(1)
        self.assertEqual(fx.owner.finish(attempt, 0), {'outcome': 'uncertain', 'reason': 'protocol-violation'})

    def test_forged_or_misbound_report_and_result_are_violations(self):
        for kind in ('bad-mac', 'other-nonce', 'result-first', 'bad-result-kind', 'garbage', 'oversize-sent'):
            with self.subTest(kind=kind):
                fx = Fixture(self)
                fx.owner.reconcile()
                attempt, writer = run_to_authorized(fx)
                if kind == 'bad-mac':
                    writer.report(key=b'\0' * 32)
                elif kind == 'other-nonce':
                    writer.value = {**writer.value, 'nonce': 'e' * 64}
                    writer.report()
                elif kind == 'result-first':
                    writer.result()
                elif kind == 'garbage':
                    writer.sock.send(b'{"not":"canonical", "x": 1}')
                elif kind == 'oversize-sent':
                    writer.report(sent=-1)
                else:
                    writer.report()
                    fx.owner.pump(attempt, 1)
                    writer.result('accepted', message='bad id with spaces')
                self.assertEqual(fx.owner.pump(attempt, 1), 'violation')
                self.assertEqual(fx.owner.finish(attempt, 0)['outcome'], 'uncertain')

    def test_started_is_written_only_on_a_valid_signed_report(self):
        fx = self.fx
        attempt, writer = run_to_authorized(fx)
        writer.report(key=b'\1' * 32)
        fx.owner.pump(attempt, 1)
        self.assertFalse((fx.ledger_path / ('attempt-%s.started' % attempt.digest)).exists())

    def test_an_authorized_write_that_fails_leaves_a_record_so_the_answer_is_a_veto(self):
        fx = Fixture(self)
        fx.owner.reconcile()
        original = fx.trace

        def fail(event, subject):
            if event == 'half' and isinstance(subject, str) and subject.endswith('.authorized'):
                raise OSError('disk')
            original(event, subject)
        fx.ledger.trace = fail
        attempt = fx.arm()
        writer = fx.dispatch(attempt)
        writer.send_challenge()
        self.assertEqual(fx.owner.pump(attempt, 1), 'vetoed')
        self.assertIs(json.loads(writer.answer())['veto'], True)
        # The partial record counts as authorized: never refused, only uncertain.
        self.assertEqual(fx.owner.finish(attempt, 1), {'outcome': 'uncertain', 'reason': 'authorized-no-report'})

    def test_the_key_is_discarded_with_the_outcome(self):
        fx = self.fx
        attempt, _ = run_to_accepted(fx)
        fx.owner.finish(attempt, 0)
        self.assertIsNone(attempt.key)
        self.assertIsNone(attempt.control)


class CrashRuleTest(unittest.TestCase):
    """Every crash point: kill the owner, restart on the same directory, reconcile."""

    def crash_at(self, point, *, contained=True):
        fx = Fixture(self, crash=point)
        fx.owner.reconcile()
        attempt = None
        try:
            attempt = fx.arm()
            writer = fx.dispatch(attempt)
            writer.send_challenge()
            fx.owner.pump(attempt, 1)
            writer.report()
            fx.owner.pump(attempt, 1)
            writer.result()
            fx.owner.pump(attempt, 1)
            fx.owner.finish(attempt, 0)
        except Crash:
            pass
        else:
            self.fail('no crash at %r' % (point,))
        again = fx.restart(contained=contained)
        resolutions = again.owner.reconcile()
        return again, resolutions

    def test_each_crash_point_resolves_by_the_rule(self):
        cases = (
            (('created', 'job-'), 'refused', 'never-armed'),
            (('half', 'job-'), 'refused', 'never-armed'),
            (('created', '.armed'), 'refused', 'never-dispatched'),
            (('half', '.armed'), 'refused', 'never-dispatched'),
            (('armed', None), 'refused', 'never-dispatched'),
            (('created', '.dispatched'), 'refused', 'never-authorized'),
            (('dispatched-record', None), 'refused', 'never-authorized'),
            (('dispatched', None), 'refused', 'never-authorized'),
            (('half', '.authorized'), 'uncertain', 'authorized-no-report'),
            (('authorized', None), 'uncertain', 'authorized-no-report'),
            (('answered', None), 'uncertain', 'authorized-no-report'),
            (('half', '.started'), 'uncertain', 'started-no-result'),
            (('started', None), 'uncertain', 'started-no-result'),
            (('half', '.outcome'), 'uncertain', 'started-no-result'),
            (('created', '.outcome'), 'uncertain', 'started-no-result'),
        )
        for point, outcome, reason in cases:
            with self.subTest(point=point):
                again, resolutions = self.crash_at(point)
                self.assertEqual(len(resolutions), 1, resolutions)
                self.assertEqual(resolutions[0][1:], (outcome, reason))

    def test_a_dispatched_attempt_without_containment_proof_is_uncertain(self):
        for point in (('dispatched-record', None), ('dispatched', None), ('created', '.dispatched')):
            with self.subTest(point=point):
                again, resolutions = self.crash_at(point, contained=False)
                self.assertEqual(resolutions[0][1:], ('uncertain', 'containment-unproven'))

    def test_a_partial_outcome_is_settled_by_an_appended_reconciled_record(self):
        again, _ = self.crash_at(('half', '.outcome'))
        names = again.records()
        self.assertIn('outcome', names)
        self.assertIn('reconciled', names)
        self.assertEqual(again.ledger.read(next(n for n in again.ledger.names() if n.endswith('.outcome'))),
                         (True, None))

    def test_reconcile_only_appends_never_rearms_never_starts_a_writer_and_is_idempotent(self):
        again, _ = self.crash_at(('authorized', None))
        before = {name: (again.ledger_path / name).read_bytes() for name in again.ledger.names()}
        self.assertEqual(again.owner.reconcile(), [])
        after = {name: (again.ledger_path / name).read_bytes() for name in again.ledger.names()}
        self.assertEqual({k: after[k] for k in before}, before)
        # The job stays consumed under any attempt id.
        for attempt_id in (IDENTITY['attemptId'], 'ffffffff-ffff-4fff-8fff-ffffffffffff'):
            with self.assertRaises(VETO.Refused) as caught:
                again.arm(attemptId=attempt_id)
            self.assertIn(caught.exception.reason, ('job-claimed', 'attempt-claimed', 'ledger-has-send'))
        self.assertFalse(again.owner.spent)

    def test_an_unreadable_reconciliation_record_cannot_be_resolved(self):
        again, _ = self.crash_at(('half', '.outcome'))
        digest = VETO.attempt_hash('fixture', IDENTITY['attemptId'])
        (again.ledger_path / ('attempt-%s.reconciled' % digest)).write_bytes(b'{')
        again = again.restart()
        with self.assertRaises(VETO.Unresolvable):
            again.owner.reconcile()
        self.assertFalse(again.owner.reconciled)

    def test_an_unexpected_ledger_entry_cannot_be_resolved(self):
        fx = Fixture(self)
        (fx.ledger_path / 'surprise').write_bytes(b'x')
        with self.assertRaises(VETO.Unresolvable):
            fx.owner.reconcile()

    def test_an_orphan_unreadable_claim_blocks_its_job(self):
        fx = Fixture(self)
        job = VETO.job_hash('fixture', IDENTITY['jobId'])
        (fx.ledger_path / ('job-%s.claim' % job)).write_bytes(b'')
        resolutions = fx.owner.reconcile()
        self.assertEqual(resolutions, [(job, 'refused', 'never-armed')])
        with self.assertRaises(VETO.Refused) as caught:
            fx.arm()
        self.assertEqual(caught.exception.reason, 'job-claimed')

    def test_a_live_attempt_in_flight_refuses_reconciliation(self):
        fx = Fixture(self)
        fx.owner.reconcile()
        fx.arm()
        with self.assertRaises(VETO.Unresolvable):
            fx.owner.reconcile()

    def test_a_failed_start_resolves_by_the_same_rule(self):
        for contained, expected in ((True, 'never-authorized'), (False, 'containment-unproven')):
            with self.subTest(contained=contained):
                fx = Fixture(self, contained=contained)
                fx.owner.reconcile()
                attempt = fx.arm()

                def broken(_attempt):
                    raise OSError('systemctl')
                with self.assertRaises(OSError):
                    fx.owner.dispatch(attempt, broken)
                self.assertEqual(attempt.outcome['reason'], expected)
                self.assertIsNone(fx.owner._active)


class NoticeTest(unittest.TestCase):
    def hold_read_lock(self, path):
        child = subprocess.Popen([sys.executable, '-I', '-B', '-c', HOLDER, str(path)], stdin=subprocess.PIPE,
                                 stdout=subprocess.PIPE, text=True)
        self.addCleanup(child.stdout.close)
        self.addCleanup(child.wait)
        self.addCleanup(child.stdin.close)
        return child, int(child.stdout.readline())

    def test_a_notice_takes_the_write_lock_without_blocking_and_records_a_veto(self):
        fx = Fixture(self)
        fx.owner.reconcile()
        self.assertEqual(fx.owner.record_notice('unsubscribe', 'n1'), 'locked')
        self.assertFalse(fx.arbitration.held)
        self.assertEqual(fx.owner.record_notice('unsubscribe', 'n1'), 'known')
        present, record = fx.ledger.read('notice-%s.veto' % VETO.notice_hash('unsubscribe', 'n1'))
        self.assertEqual(record['order'], 'locked')

    def test_a_notice_under_a_reading_writer_times_out_to_unknown_order_and_revokes(self):
        fx = Fixture(self)
        fx.owner.reconcile()
        attempt = fx.arm()
        fx.dispatch(attempt)
        child, pid = self.hold_read_lock(fx.arbitration.path)
        started = time.monotonic()
        self.assertEqual(fx.owner.record_notice('unsubscribe', 'n2', budget=0.2, grace=0.1), 'unknown-order')
        self.assertLess(time.monotonic() - started, 2)
        self.assertTrue(fx.owner.revoked)
        self.assertEqual(attempt.forced, 'notice-unknown-order')
        present, record = fx.ledger.read('notice-%s.veto' % VETO.notice_hash('unsubscribe', 'n2'))
        self.assertEqual(record['order'], 'unknown')
        self.assertEqual(fx.owner.finish(attempt, 1), {'outcome': 'uncertain', 'reason': 'notice-unknown-order'})
        with self.assertRaises(VETO.Refused):
            fx.arm(jobId='66666666-6666-4666-8666-666666666666', attemptId='77777777-7777-4777-8777-777777777777')

    def test_the_lock_is_free_again_once_the_reading_writer_released_it(self):
        fx = Fixture(self)
        fx.owner.reconcile()
        child, _ = self.hold_read_lock(fx.arbitration.path)
        self.assertEqual(fx.owner.record_notice('unsubscribe', 'n3', budget=0.1, grace=0.05), 'unknown-order')
        child.stdin.close()
        child.wait(10)
        fx2 = Fixture(self)
        fx2.owner.reconcile()
        self.assertEqual(fx2.owner.record_notice('unsubscribe', 'n3'), 'locked')

    def test_arming_is_refused_while_the_writer_still_reads(self):
        fx = Fixture(self)
        fx.owner.reconcile()
        child, _ = self.hold_read_lock(fx.arbitration.path)
        started = time.monotonic()
        with self.assertRaises(VETO.Refused) as caught:
            fx.arm()  # The real lockf against the child's real F_RDLCK.
        self.assertEqual(caught.exception.reason, 'arbitration-busy')
        self.assertLess(time.monotonic() - started, 2)
        self.assertEqual(fx.ledger.names(), [VETO.PIN_NAME])


class LockHazardTest(unittest.TestCase):
    def probe(self, path):
        return subprocess.run([sys.executable, '-I', '-B', '-c', PROBE, str(path)], capture_output=True,
                              text=True, check=True).stdout.strip()

    def test_a_second_descriptor_open_and_close_drops_the_lock_the_hazard_the_module_avoids(self):
        fx = Fixture(self)
        self.assertTrue(fx.arbitration.acquire_write())
        self.assertEqual(self.probe(fx.arbitration.path), 'busy')  # control: the lock holds
        second = os.open(fx.arbitration.path, os.O_RDONLY)
        os.close(second)
        self.assertEqual(self.probe(fx.arbitration.path), 'free')  # POSIX: closing any fd of the inode drops it
        fx.arbitration.held = False

    def test_threads_never_share_the_process_wide_lock(self):
        fx = Fixture(self)
        self.assertTrue(fx.arbitration.acquire_write())
        other = []
        thread = threading.Thread(target=lambda: other.append(fx.arbitration.acquire_write(attempts=3, pause=0.001)))
        thread.start()
        thread.join(10)
        self.assertEqual(other, [False])
        self.assertTrue(fx.arbitration.held)
        fx.arbitration.release()
        self.assertTrue(fx.arbitration.acquire_write())
        fx.arbitration.release()

    def test_the_owner_keeps_the_lock_through_its_own_sections(self):
        fx = Fixture(self)
        with fx.arbitration.section():
            self.assertEqual(self.probe(fx.arbitration.path), 'busy')
            self.assertTrue(fx.arbitration.intact())
        self.assertEqual(self.probe(fx.arbitration.path), 'free')

    def test_the_arbitration_file_is_created_once_and_checked(self):
        directory = Path(tempfile.mkdtemp(prefix='posta-veto-arb-'))
        self.addCleanup(lambda: [p.unlink() for p in directory.iterdir()] and None or directory.rmdir())
        path = directory / 'sender.lock'
        first = VETO.ArbitrationOwner(str(path), 'boot')
        self.assertEqual(oct(path.stat().st_mode & 0o777), '0o644')
        first.close()
        VETO.ArbitrationOwner(str(path), 'boot').close()
        path.write_bytes(b'data')
        with self.assertRaises(VETO.Refused):
            VETO.ArbitrationOwner(str(path), 'boot')
        path.unlink()
        os.symlink('/etc/hosts', path)
        with self.assertRaises(VETO.Refused):
            VETO.ArbitrationOwner(str(path), 'boot')
        path.unlink()
        # Lot S4b-4b-2: a lock left unreadable by others (the writer's launcher) is refused too.
        for mode in (0o666, 0o664, 0o606, 0o600, 0o640, 0o444, 0o4644, 0o744, 0o654, 0o755):
            path.touch(mode=mode)
            os.chmod(path, mode)
            with self.assertRaises(VETO.Refused, msg=oct(mode)):
                VETO.ArbitrationOwner(str(path), 'boot')
            path.unlink()
        path.touch()
        os.chmod(path, 0o644)  # explicit: touch(mode=) is subject to the umask
        os.link(path, directory / 'second-name')
        with self.assertRaises(VETO.Refused):
            VETO.ArbitrationOwner(str(path), 'boot')
        (directory / 'second-name').unlink()
        VETO.ArbitrationOwner(str(path), 'boot').close()  # control: the same file is fine with one name

    def test_the_lock_of_the_writer_group_is_0640_and_refuses_other_modes_or_groups(self):
        # Lot S4b-4b-2 (QA P2-2): with a group the lock is root:group 0640, not readable by other accounts.
        directory = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, directory, True)
        path = directory / 'sender.lock'
        group = os.getegid()
        previous = os.umask(0o077)
        try:
            owner = VETO.ArbitrationOwner(str(path), 'boot', group_id=group)
        finally:
            os.umask(previous)
        owner.close()
        info = path.stat()
        self.assertEqual((oct(info.st_mode & 0o7777), info.st_gid), ('0o640', group))
        VETO.ArbitrationOwner(str(path), 'boot', group_id=group).close()  # an existing lock of the group is fine
        for mode in (0o644, 0o600, 0o660, 0o666, 0o444, 0o740):
            os.chmod(path, mode)
            with self.assertRaises(VETO.Refused, msg=oct(mode)):
                VETO.ArbitrationOwner(str(path), 'boot', group_id=group)
        os.chmod(path, 0o640)
        for bad in (-1, True, '1', 1.0):
            with self.assertRaises(VETO.Refused, msg=repr(bad)):
                VETO.ArbitrationOwner(str(path), 'boot', group_id=bad)
        # Another group (when the account has one) is refused: the file must belong to the requested group.
        others = [gid for gid in os.getgroups() if gid != group]
        if others:
            with self.assertRaises(VETO.Refused):
                VETO.ArbitrationOwner(str(path), 'boot', group_id=others[0])
        # A lock without a group request stays 0644-only, so a 0640 file is refused there.
        with self.assertRaises(VETO.Refused):
            VETO.ArbitrationOwner(str(path), 'boot')

    def test_a_failed_chown_or_chmod_closes_the_descriptor_and_refuses(self):
        directory = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, directory, True)
        for name in ('fchmod', 'fchown'):
            path = directory / (name + '.lock')
            opened = []
            real_open = os.open

            def spy(*args, **kwargs):
                fd = real_open(*args, **kwargs)
                opened.append(fd)
                return fd

            with patch.object(VETO.os, 'open', spy), \
                    patch.object(VETO.os, name, side_effect=PermissionError()):
                with self.assertRaises(VETO.Refused, msg=name):
                    VETO.ArbitrationOwner(str(path), 'boot', group_id=os.getegid())
            for fd in opened:
                with self.assertRaises(OSError):
                    os.fstat(fd)  # closed: no leaked descriptor

    def test_the_lock_is_created_0644_under_the_supervisor_umask(self):
        # Lot S4b-4b-2: the supervisor unit runs with UMask=0077.
        directory = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, directory, True)
        path = directory / 'sender.lock'
        previous = os.umask(0o077)
        try:
            owner = VETO.ArbitrationOwner(str(path), 'boot')
        finally:
            os.umask(previous)
        owner.close()
        self.assertEqual(oct(path.stat().st_mode & 0o7777), '0o644')


@unittest.skipUnless(LINUX, 'Linux F_GETLK layout and memfd')
class LinuxPrimitiveTest(unittest.TestCase):
    def test_the_real_holder_is_the_reading_process(self):
        fx = Fixture(self)
        self.assertIsNone(VETO.ArbitrationOwner.reader(fx.arbitration))
        child = subprocess.Popen([sys.executable, '-I', '-B', '-c', HOLDER, str(fx.arbitration.path)],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.addCleanup(child.stdout.close)
        self.addCleanup(child.wait)
        self.addCleanup(child.stdin.close)
        pid = int(child.stdout.readline())
        self.assertEqual(VETO.ArbitrationOwner.reader(fx.arbitration), (fcntl.F_RDLCK, pid))
        # The holder is the same view the writer's own gate produces.
        self.assertEqual(WRITER.LOCK.size, VETO.LOCK.size)

    def test_the_default_attempt_material_is_a_sealed_read_only_memfd_the_writer_parses(self):
        fx = Fixture(self)
        fx.owner._material = VETO._memfd_material
        fx.owner.reconcile()
        attempt = fx.arm()
        fd = attempt.material_fd
        self.assertEqual(fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE, os.O_RDONLY)
        with self.assertRaises(OSError):
            os.write(fd, b'x')
        self.assertEqual(fcntl.fcntl(fd, 1034), VETO.SEALS)  # F_GET_SEALS
        self.assertEqual(WRITER.read_attempt(fd), (attempt.key, HEAD))
        attempt.close()

    def test_real_seqpacket_eof_when_the_writer_end_closes(self):
        fx = Fixture(self)
        fx.owner.reconcile()
        attempt = fx.arm()
        writer = fx.dispatch(attempt)
        writer.sock.close()
        self.assertEqual(fx.owner.pump(attempt, 1), 'eof')
        self.assertEqual(fx.owner.finish(attempt, 1), {'outcome': 'refused', 'reason': 'never-authorized'})


class SecondOwnerTest(unittest.TestCase):
    """P2-1: one live owner per ledger; nothing resolved on disk is served or overwritten."""

    def test_a_second_owner_on_the_same_ledger_is_refused_while_the_first_lives(self):
        fx = Fixture(self)
        attempt = fx.arm()
        with self.assertRaises(VETO.Refused) as caught:
            Fixture(self, fx.directory, reconcile=False, arbitration_name='second.lock')
        self.assertEqual(caught.exception.reason, 'owner-instance')
        self.assertEqual(fx.ledger.read(_name(attempt, 'outcome')), (False, None))
        fx.dispatch(attempt)
        self.assertEqual(fx.owner.finish(attempt, 1), {'outcome': 'refused', 'reason': 'never-authorized'})
        fx.die()  # The first owner is gone: a restart may take over.
        Fixture(self, fx.directory, reconcile=False).owner.reconcile()

    def test_a_second_owner_on_the_same_ledger_object_is_refused(self):
        fx = Fixture(self)
        attempt = fx.arm()
        with self.assertRaises(VETO.Refused) as caught:
            VETO.VetoOwner(installation=IDENTITY['installationId'], arbitration=fx.arbitration, ledger=fx.ledger,
                           supervisor={'generation': 'g', 'bootId': 'b', 'invocation': 'i'}, generation_ok=None,
                           sender_ok=None, writer_inactive=None, writer_proof=None, writer_contained=None,
                           coverage=None, pending=None)
        self.assertEqual(caught.exception.reason, 'owner-instance')
        self.assertEqual(fx.ledger.read(_name(attempt, 'outcome')), (False, None))
        self.assertIs(fx.owner._active, attempt)

    def test_reconcile_takes_the_arbitration_section(self):
        fx = Fixture(self)
        child, _ = NoticeTest.hold_read_lock(self, fx.arbitration.path)
        with self.assertRaises(VETO.Refused) as caught:
            fx.owner.reconcile()
        self.assertEqual(caught.exception.reason, 'arbitration-busy')
        self.assertFalse(fx.arbitration.held)

    def test_dispatch_refuses_an_attempt_already_resolved_on_disk(self):
        fx = Fixture(self)
        attempt = fx.arm()
        fx.ledger.write(_name(attempt, 'outcome'), 'outcome', {'outcome': 'refused', 'by': 'elsewhere'})
        started = []
        with self.assertRaises(VETO.Refused) as caught:
            fx.owner.dispatch(attempt, lambda item: started.append(item) or os.getpid())
        self.assertEqual((caught.exception.reason, started), ('already-resolved', []))
        self.assertFalse(fx.ledger.exists(_name(attempt, 'dispatched')))
        self.assertIsNone(fx.owner._active)

    def test_a_challenge_is_vetoed_when_the_attempt_was_resolved_on_disk(self):
        fx = Fixture(self)
        attempt = fx.arm()
        writer = fx.dispatch(attempt)
        fx.ledger.write(_name(attempt, 'reconciled'), 'reconciled', {'outcome': 'refused', 'by': 'elsewhere'})
        writer.send_challenge()
        ChallengeTest.vetoed_on(self, fx, attempt, writer)

    def test_a_failed_dispatched_write_does_not_leave_the_attempt_active(self):
        fx = Fixture(self)
        attempt = fx.arm()
        original = fx.trace

        def fail(event, subject):
            if event == 'half' and isinstance(subject, str) and subject.endswith('.dispatched'):
                raise OSError('disk')
            original(event, subject)
        fx.ledger.trace = fail
        with self.assertRaises(VETO.LedgerUnavailable):
            fx.dispatch(attempt)
        self.assertIsNone(fx.owner._active)
        self.assertTrue(fx.owner.revoked)
        self.assertIsNone(attempt.key)
        self.assertEqual(fx.restart().owner.reconcile()[0][1:], ('refused', 'never-authorized'))


def _name(attempt, kind):
    return 'attempt-%s.%s' % (attempt.digest, kind)


class NoticeWriteFailureTest(unittest.TestCase):
    """P2-2: a notice that cannot be made durable still vetoes."""

    def test_a_failed_notice_write_revokes_and_vetoes_the_inflight_attempt(self):
        fx = Fixture(self)
        attempt = fx.arm()
        writer = fx.dispatch(attempt)

        def refuse(name, kind, record):
            raise VETO.LedgerUnavailable('no space')  # Nothing was created.
        fx.ledger.write = refuse
        with self.assertRaises(VETO.LedgerUnavailable):
            fx.owner.record_notice('unsubscribe', 'n9')
        self.assertTrue(fx.owner.revoked)
        self.assertEqual(attempt.forced, 'notice-unrecorded')
        self.assertEqual(fx.owner._pending_notices, set())
        del fx.ledger.write
        writer.send_challenge()
        ChallengeTest.vetoed_on(self, fx, attempt, writer)
        self.assertEqual(fx.owner.finish(attempt, 1), {'outcome': 'uncertain', 'reason': 'notice-unrecorded'})

    def test_an_invalid_notice_input_still_revokes_and_vetoes_the_inflight_attempt(self):
        for source in ('owner+tag@example.com', 'a' * 129, ''):
            with self.subTest(source=source[:12]):
                fx = Fixture(self)
                attempt = fx.arm()
                writer = fx.dispatch(attempt)
                with self.assertRaises(VETO.VetoUnavailable):
                    fx.owner.record_notice('unsubscribe', source)
                self.assertTrue(fx.owner.revoked)
                self.assertEqual(attempt.forced, 'notice-unrecorded')
                self.assertEqual(fx.owner._pending_notices, set())
                writer.send_challenge()
                ChallengeTest.vetoed_on(self, fx, attempt, writer)
                self.assertEqual(fx.owner.finish(attempt, 1),
                                 {'outcome': 'uncertain', 'reason': 'notice-unrecorded'})

    def test_an_invalid_notice_kind_without_an_attempt_refuses_arming(self):
        fx = Fixture(self)
        with self.assertRaises(VETO.VetoUnavailable):
            fx.owner.record_notice('bad kind', 'n11')
        with self.assertRaises(VETO.Refused) as caught:
            fx.arm()
        self.assertEqual(caught.exception.reason, 'revoked')

    def test_a_failed_notice_write_without_an_attempt_refuses_arming(self):
        fx = Fixture(self)
        fx.ledger.write = lambda *_args: (_ for _ in ()).throw(VETO.LedgerUnavailable('no space'))
        with self.assertRaises(VETO.LedgerUnavailable):
            fx.owner.record_notice('unsubscribe', 'n10')
        del fx.ledger.write
        with self.assertRaises(VETO.Refused) as caught:
            fx.arm()
        self.assertEqual(caught.exception.reason, 'revoked')


class PinnedInstallationTest(unittest.TestCase):
    """P2-3: the hashes bind the installation, so the owner pins it."""

    def test_another_installation_id_cannot_re_arm_a_finished_job(self):
        fx = Fixture(self)
        attempt = fx.arm()
        fx.dispatch(attempt)
        fx.owner.finish(attempt, 1)
        again = fx.restart()
        again.owner.reconcile()
        with self.assertRaises(VETO.Refused) as caught:
            again.arm(installationId='fixture2')
        self.assertEqual(caught.exception.reason, 'installation')
        self.assertFalse(again.owner.spent)

    def test_the_installation_is_pinned_durably_in_the_ledger(self):
        fx = Fixture(self)
        self.assertEqual(fx.ledger.read(VETO.PIN_NAME)[1]['installationId'], 'fixture')
        fx.die()
        with self.assertRaises(VETO.Refused) as caught:
            Fixture(self, fx.directory, installation='fixture2', reconcile=False)
        self.assertEqual(caught.exception.reason, 'installation')
        self.assertEqual(fx.ledger_path.joinpath(VETO.PIN_NAME).read_bytes().count(b'fixture2'), 0)
        Fixture(self, fx.directory, reconcile=False).owner.reconcile()  # The same id is fine.

    def test_another_installation_cannot_arm_the_same_job_on_a_pinned_ledger(self):
        fx = Fixture(self)
        attempt = fx.arm()
        fx.dispatch(attempt)
        fx.owner.finish(attempt, 1)
        fx.die()
        with self.assertRaises(VETO.Refused):
            Fixture(self, fx.directory, installation='fixture2', reconcile=False)

    def test_an_unreadable_pin_refuses_the_owner(self):
        fx = Fixture(self)
        fx.die()
        fx.ledger_path.joinpath(VETO.PIN_NAME).write_bytes(b'')
        with self.assertRaises(VETO.Refused) as caught:
            Fixture(self, fx.directory, reconcile=False)
        self.assertEqual(caught.exception.reason, 'installation')

    def test_the_installation_must_be_a_valid_id(self):
        fx = Fixture(self, reconcile=False)
        with self.assertRaises(VETO.VetoUnavailable):
            VETO.VetoOwner(installation='bad/id', arbitration=fx.arbitration, ledger=VETO.AttemptLedger(str(fx.ledger_path)),
                           supervisor={'generation': 'g', 'bootId': 'b', 'invocation': 'i'}, generation_ok=None,
                           sender_ok=None, writer_inactive=None, writer_proof=None, writer_contained=None,
                           coverage=None, pending=None)


class LedgerHasSendTest(unittest.TestCase):
    """Defence in depth: a fresh owner never arms another job once the ledger records a send."""
    OTHER = {'jobId': '33333333-3333-4333-8333-333333333333', 'attemptId': '44444444-4444-4444-8444-444444444444'}

    def test_an_accepted_attempt_refuses_a_different_job_in_a_fresh_owner(self):
        fx = Fixture(self)
        attempt, _ = run_to_accepted(fx)
        self.assertEqual(fx.owner.finish(attempt, 0)['outcome'], 'accepted')
        again = fx.restart()
        again.owner.reconcile()
        with self.assertRaises(VETO.Refused) as caught:
            again.arm(**self.OTHER)
        self.assertEqual(caught.exception.reason, 'ledger-has-send')
        self.assertFalse(again.owner.spent)

    def test_an_uncertain_attempt_refuses_a_different_job_in_a_fresh_owner(self):
        fx = Fixture(self, contained=False)
        attempt = fx.arm()
        fx.dispatch(attempt)
        self.assertEqual(fx.owner.finish(attempt, 1), {'outcome': 'uncertain', 'reason': 'containment-unproven'})
        again = fx.restart()
        again.owner.reconcile()
        with self.assertRaises(VETO.Refused) as caught:
            again.arm(**self.OTHER)
        self.assertEqual(caught.exception.reason, 'ledger-has-send')

    def test_a_reconciled_uncertain_attempt_refuses_a_different_job(self):
        fx = Fixture(self)
        run_to_authorized(fx)
        again = fx.restart()
        self.assertEqual(again.owner.reconcile()[0][1], 'uncertain')
        with self.assertRaises(VETO.Refused) as caught:
            again.arm(**self.OTHER)
        self.assertEqual(caught.exception.reason, 'ledger-has-send')

    def test_a_provably_refused_attempt_does_not_trigger_it(self):
        fx = Fixture(self)
        attempt = fx.arm()
        fx.dispatch(attempt)
        self.assertEqual(fx.owner.finish(attempt, 1), {'outcome': 'refused', 'reason': 'never-authorized'})
        again = fx.restart()
        again.owner.reconcile()
        with self.assertRaises(VETO.Refused) as caught:
            again.arm()  # The same job stays consumed for ever.
        self.assertEqual(caught.exception.reason, 'job-claimed')
        self.assertIsNotNone(again.arm(**self.OTHER))  # Current behaviour: a new job may arm.


    def test_an_unknown_outcome_counts_as_a_send(self):
        for label, change in (('unknown-value', {'outcome': 'sent'}), ('upper-case', {'outcome': 'REFUSED'}),
                              ('non-string', {'outcome': 0}), ('missing', None)):
            with self.subTest(label):
                fx = Fixture(self)
                attempt = fx.arm()
                fx.dispatch(attempt)
                self.assertEqual(fx.owner.finish(attempt, 1)['outcome'], 'refused')
                fx.die()
                [path] = fx.ledger_path.glob('attempt-*.outcome')
                record = json.loads(path.read_bytes())
                if change is None:
                    del record['outcome']
                else:
                    record.update(change)
                os.chmod(path, 0o600)
                path.write_bytes(VETO.canonical(record) + b'\n')
                again = Fixture(self, fx.directory, reconcile=False)
                again.owner.reconcile()
                with self.assertRaises(VETO.Refused) as caught:
                    again.arm(**self.OTHER)
                self.assertEqual(caught.exception.reason, 'ledger-has-send')

class CheapHardeningTest(unittest.TestCase):
    def test_a_refused_report_that_claims_bytes_sent_is_a_violation(self):
        fx = Fixture(self)
        attempt, writer = run_to_authorized(fx)
        writer.report('refused', 5)
        self.assertEqual(fx.owner.pump(attempt, 1), 'violation')
        self.assertEqual(fx.owner.finish(attempt, 1), {'outcome': 'uncertain', 'reason': 'protocol-violation'})

    def test_a_refused_report_with_bytes_sent_before_authorization_is_never_refused(self):
        fx = Fixture(self)
        attempt = fx.arm()
        writer = fx.dispatch(attempt)
        writer.send_challenge(nonce='not-hex')
        fx.owner.pump(attempt, 1)
        writer.report('refused', 3)
        self.assertEqual(fx.owner.pump(attempt, 1), 'violation')
        self.assertEqual(fx.owner.finish(attempt, 1), {'outcome': 'uncertain', 'reason': 'protocol-violation'})

    def test_unserialisable_containment_evidence_is_recorded_as_invalid(self):
        fx = Fixture(self)
        fx.owner._writer_contained = lambda armed: {'unit': object()}
        attempt = fx.arm()
        fx.dispatch(attempt)
        self.assertEqual(fx.owner.finish(attempt, 1), {'outcome': 'refused', 'reason': 'never-authorized'})
        present, outcome = fx.ledger.read(_name(attempt, 'outcome'))
        self.assertEqual(outcome['evidence']['containment'], {'evidence': 'invalid'})

    def test_an_unreadable_claim_with_an_armed_record_is_unknown_not_never_armed(self):
        fx = Fixture(self)
        attempt = fx.arm()
        job = VETO.job_hash('fixture', IDENTITY['jobId'])
        fx.ledger.close()
        path = fx.ledger_path / ('job-%s.claim' % job)
        path.write_bytes(b'')  # Truncated claim; the armed record is intact.
        again = fx.restart()
        resolutions = again.owner.reconcile()
        self.assertIn((job, 'uncertain', 'claim-unreadable-armed'), resolutions)


class GuardTest(unittest.TestCase):
    SOURCE = MODULE.read_text()
    TREE = ast.parse(SOURCE)

    def calls(self):
        stack, found = [], []

        class Walker(ast.NodeVisitor):
            def visit_ClassDef(self, node):
                stack.append(node.name)
                self.generic_visit(node)
                stack.pop()

            def visit_FunctionDef(self, node):
                stack.append(node.name)
                self.generic_visit(node)
                stack.pop()

            def visit_Call(self, node):
                found.append(('.'.join(stack), node))
                self.generic_visit(node)
        Walker().visit(self.TREE)
        return found

    @staticmethod
    def name(node):
        parts = []
        while isinstance(node, ast.Attribute):
            parts.append(node.attr)
            node = node.value
        if isinstance(node, ast.Name):
            parts.append(node.id)
        return '.'.join(reversed(parts))

    def test_no_process_spawning_and_only_the_allowed_imports(self):
        imports = set()
        for node in ast.walk(self.TREE):
            if isinstance(node, ast.Import):
                imports |= {alias.name.split('.')[0] for alias in node.names}
            elif isinstance(node, ast.ImportFrom):
                imports.add((node.module or '').split('.')[0])
        # 'array' (S4b-3a): the writer broker sends three descriptors in one SCM_RIGHTS.
        self.assertEqual(imports - {'array', 'contextlib', 'errno', 'fcntl', 'hashlib', 'hmac', 'json', 'os', 're',
                                    'secrets', 'socket', 'stat', 'struct', 'sys', 'threading', 'time'}, set())
        for owner, call in self.calls():
            self.assertNotIn(self.name(call.func), ('open', 'io.open', 'os.fdopen', 'os.system', 'os.popen', 'os.fork',
                                                    'os.execv', 'os.execve', 'os.spawnv', 'eval', 'exec', '__import__'))
        self.assertNotIn('systemctl', ast.unparse(ast.Module(body=self.TREE.body[1:], type_ignores=[])))

    def test_the_arbitration_inode_is_opened_once_in_the_owner_constructor_only(self):
        opens = [(owner, bool([k for k in call.keywords if k.arg == 'dir_fd']))
                 for owner, call in self.calls() if self.name(call.func) == 'os.open']
        without_dir_fd = sorted({owner for owner, has in opens if not has})
        self.assertEqual(without_dir_fd, ['ArbitrationOwner.__init__', 'AttemptLedger.__init__', '_memfd_material'])
        for owner, _call in [item for item in self.calls() if self.name(item[1].func) == 'os.open']:
            self.assertFalse(owner.startswith('VetoOwner'), owner)
        closes = [owner for owner, call in self.calls() if self.name(call.func) == 'os.close'
                  and ast.dump(call.args[0]).startswith("Attribute(value=Name(id='self'") and 'fd' in ast.dump(call.args[0])
                  and owner.startswith('ArbitrationOwner')]
        self.assertEqual(sorted(closes), ['ArbitrationOwner.close'])

    def test_locks_are_never_blocking(self):
        for node in ast.walk(self.TREE):
            self.assertNotIn('SETLKW', getattr(node, 'attr', '') + getattr(node, 'id', ''))
            self.assertFalse(isinstance(node, ast.Constant) and isinstance(node.value, str)
                             and 'SETLKW' in node.value and len(node.value) < 40)
        for owner, call in self.calls():
            if self.name(call.func) == 'fcntl.lockf':
                mode = ast.unparse(call.args[1])
                self.assertTrue('LOCK_UN' in mode or ('LOCK_EX' in mode and 'LOCK_NB' in mode), mode)

    def test_the_only_flock_is_the_owner_instance_lock_on_the_ledger_directory(self):
        found = [(owner, ast.unparse(call)) for owner, call in self.calls() if self.name(call.func) == 'fcntl.flock']
        self.assertEqual(found, [('AttemptLedger.lock_owner', 'fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)')])

    def test_the_veto_owner_never_reads_the_handoff_end(self):
        # S4b-3a: an allow-list of exact (function, receiver, attribute) read sites, not a name filter; the
        # writer broker reads only its own accepted `peer_channel`, bound only by `self.listener.accept()`.
        guard = _read_guard()
        self.assertEqual(guard.violations(self.SOURCE, 'veto'), [])
        for name, old, new in (
                ('os-read', "        self._held = [end, control, material]\n",
                 "        self._held = [end, control, material]\n        os.read(end.fileno(), 1)\n"),
                ('alias', "        self._held = [end, control, material]\n",
                 "        self._held = [end, control, material]\n        peer_channel = end\n        peer_channel.recv(1)\n"),
                ('fileno', "        self._held = [end, control, material]\n",
                 "        self._held = [end, control, material]\n        socket.socket(fileno=control).recv(1)\n"),
                ('recv_fds', "        self._held = [end, control, material]\n",
                 "        self._held = [end, control, material]\n        socket.recv_fds(end, 1, 1)\n")):
            with self.subTest(mutant=name):
                self.assertEqual(self.SOURCE.count(old), 1)
                self.assertNotEqual(guard.violations(self.SOURCE.replace(old, new), 'veto'), [])

    def test_comparisons_of_secrets_are_constant_time(self):
        self.assertIn('hmac.compare_digest', self.SOURCE)
        for node in ast.walk(self.TREE):
            if isinstance(node, ast.Compare):
                text = ast.unparse(node)
                self.assertNotRegex(text, r"\bmac\b.*[=!]=|[=!]=.*\bmac\b", text)

    def test_nothing_in_scripts_or_infra_wires_the_module(self):
        offenders = []
        for base in ('scripts', 'infra', 'server', '.github'):
            for path in (ROOT / base).rglob('*'):
                if (path.is_file() and path != MODULE and '__pycache__' not in path.parts
                        and path.suffix in ('.py', '.mjs', '.js', '.sh', '.service', '.yaml', '.yml', '.json')):
                    text = path.read_text(errors='ignore')
                    if path.name == 'posta_supervisor_release_v2.py':
                        # S4b-3b: the unselected v11 sender verifier pins the module's bytes by path
                        # and nothing else in the file may name it.
                        tree = ast.parse(text)
                        kept = [node for node in tree.body if not (
                            isinstance(node, ast.ClassDef) and node.name == 'SupervisedOwnerSesV11ReleaseVerifier')]
                        self.assertEqual(len(kept), len(tree.body) - 1)
                        text = ast.unparse(ast.Module(body=kept, type_ignores=[]))
                    if 'posta_supervisor_owner_ses_veto' in text:
                        offenders.append((str(path.relative_to(ROOT)), text.count('posta_supervisor_owner_ses_veto')))
        # S4b-4a: only the real policy 11 entry names it: the pinned path and the one _module load.
        # The session names it once, in its docstring.
        self.assertEqual(sorted(offenders), [('scripts/posta-supervisor-operational-v2.py', 2),
                                             ('scripts/posta_supervisor_owner_ses_session.py', 1)])


@unittest.skipUnless(LINUX and __import__('shutil').which('openssl'), 'Linux real-process interlock')
class InterlockTest(unittest.TestCase):
    """Runs tests/linux/owner_ses_veto_interlock.py (the S3 writer against the real owner)."""

    def run_scenario(self, name):
        with tempfile.TemporaryDirectory() as directory:
            run = subprocess.run([sys.executable, '-I', '-B', str(HARNESS), 'run', name], cwd=directory,
                                 capture_output=True, text=True, timeout=120,
                                 env={'PATH': '/usr/bin:/bin:/usr/local/bin'})
            self.assertEqual(run.returncode, 0, run.stderr[-4000:] + run.stdout[-2000:])
            return json.loads(run.stdout)

    def test_all_scenarios(self):
        expected = json.loads(subprocess.run([sys.executable, '-I', '-B', str(HARNESS), 'expected'],
                                             capture_output=True, text=True, check=True).stdout)
        for name, want in expected.items():
            with self.subTest(name=name):
                if name == 'production-refused' and os.geteuid() != 0:
                    self.skipTest('production scenario needs root for /run/posta-owner-ses-arbitration')
                self.assertEqual(self.run_scenario(name), {'scenario': name, **want})

    def test_the_audit_wrapper_kills_a_send_on_an_inet_socket_only(self):
        run = subprocess.run([sys.executable, '-I', '-B', str(HARNESS), 'audit-selftest'], capture_output=True,
                             text=True, timeout=60, check=True)
        self.assertEqual(json.loads(run.stdout), {'inet-sendmsg': 78, 'unix-sendmsg': 0, 'inet-connect': 0})


if __name__ == '__main__':
    unittest.main()
