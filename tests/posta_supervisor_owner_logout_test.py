"""Committed logout recovery through the sealed, private supervisor ledger."""
import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from uuid import uuid4

from scripts.posta_supervisor_owner_binding import BoundOwnerLedgerDispatch as Bound
from scripts.posta_supervisor_owner_dispatch import (
    OwnerLedgerDispatch, claim_owner_cancellation, claim_owner_logout_cancellation,
    claim_owner_logout_cancellation_terminal, claim_owner_logout_recovery, claim_owner_logout_terminal,
    claim_owner_recovery, claim_owner_terminal,
)
from tests.posta_supervisor_owner_cancellation_test import STEPS as CANCELLATION_STEPS
from tests.posta_supervisor_owner_dispatch_test import AUTH, AUTHORITY, HEAD, LOGOUT, NEXT, attempt, start
from tests.posta_supervisor_owner_recovery_test import BASE, STEPS, V2, anchor, begin, end, wire
from tests.posta_supervisor_owner_revision_test import IDENTITY, LIVE


ORIGINAL = dict(AUTH, operationId=LOGOUT, action='auth.logout')
RECOVERY = dict(ORIGINAL, operationKind='reconcile-committed', action='reconcile')
CANCELLATION = dict(RECOVERY, operationKind='reconcile-uncommitted')


def claim(binding=RECOVERY, *, terminal=False, opener=None, **overrides):
    owner, grant = begin(binding)
    opener = opener or (claim_owner_logout_terminal if terminal else claim_owner_logout_recovery)
    params = dict(scope_id=grant['scopeId'], binding=binding, authority=AUTHORITY, predecessor=HEAD, successor=NEXT)
    return owner, grant, opener(owner, IDENTITY, LIVE, **dict(params, **overrides))


def claim_cancellation(*, terminal=False, binding=CANCELLATION, **overrides):
    owner, grant = begin(binding)
    params = dict(scope_id=grant['scopeId'], binding=binding, authority=AUTHORITY, predecessor=HEAD)
    opener = claim_owner_logout_cancellation_terminal if terminal else claim_owner_logout_cancellation
    if terminal:
        params['successor'] = NEXT
    return owner, grant, opener(owner, IDENTITY, LIVE, **dict(params, **overrides))


def frame(step, *, steps=STEPS, state=None):
    method, payload, expected = steps[step]
    if 'operationId' in payload:
        payload = dict(payload, operationId=LOGOUT)
    envelope = dict(protocol='POSTA_AUTHORITY_RPC_V2', requestId=str(uuid4()))
    body = wire(dict(envelope, identity=AUTHORITY, payload=payload))
    result = dict(transport='RESPONSE_RECEIVED', remoteState=state or expected, clean=False, admission=False, ack=False)
    if method == 'discoverPrepared':
        result['operation'] = dict(BASE, operationId=LOGOUT)
    reply = dict(envelope, requestDigest=hashlib.sha256(body).hexdigest(), identity=AUTHORITY, result=result)
    return method, body, reply


class OwnerLogoutRecoveryTests(TestCase):
    def history(self, *, original=ORIGINAL, observed=True, attempted=False, reserve_unanswered=False):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name).resolve() / 'ledger'
        self.params = (V2, path, dict(anchor(), **AUTHORITY), b'k' * 32, LIVE)
        ledger = Bound.provision(*self.params)
        self.addCleanup(ledger.close)
        owner, _, cap = start(original)
        gate = Bound(cap, V2, ledger)
        if reserve_unanswered:
            method, _, body, _ = attempt(0, original)
            self.assertTrue(gate.authorize(method, body, IDENTITY, LIVE))
        else:
            for step in range(2 if observed else 1):
                method, _, body, reply = attempt(step, original)
                self.exchange(gate, method, body, reply)
        if attempted:
            cap.pin_commit(original, NEXT, IDENTITY, LIVE)
            method, _, body, _ = attempt(2, original)
            self.assertTrue(gate.authorize(method, body, IDENTITY, LIVE))
        owner.close()
        ledger.close()
        return self.reopen()

    def reopen(self):
        ledger = Bound.reopen(*self.params)
        self.addCleanup(ledger.close)
        return ledger

    def exchange(self, gate, method, body, reply):
        self.assertTrue(gate.authorize(method, body, IDENTITY, LIVE))
        self.assertEqual(gate.finish(wire(reply), IDENTITY, LIVE), wire(reply))

    def recover(self, ledger, *, terminal):
        owner, grant, cap = claim(terminal=terminal)
        gate = Bound(cap, V2, ledger)
        offset = len(ledger.entries)
        for step in range(4 if terminal else 0, len(STEPS)):
            self.assertFalse(cap.complete)
            self.exchange(gate, *frame(step))
        self.assertTrue(owner.respond(end(grant), IDENTITY, LIVE)['ended'])
        ledger.close()
        ledger = self.reopen()
        self.assertEqual([e['method'] for e in ledger.entries[offset:]], [step[0] for step in STEPS[4 if terminal else 0:]])
        self.assertEqual([e['method'] for e in ledger.entries if e['method'] in V2.MUTATIONS], ['reserve', 'confirm'])
        self.assertEqual(ledger.status()['uncertain'], 0)

    def test_committed_logout_confirms_once_or_observes_prior_attempt_without_resend(self):
        for terminal in (False, True):
            with self.subTest(terminal=terminal):
                ledger = self.history(attempted=terminal)
                with self.assertRaises(RuntimeError):
                    Bound(claim(terminal=not terminal)[2], V2, ledger)
                self.recover(ledger, terminal=terminal)

    def test_lost_recovery_confirmation_enters_terminal_only(self):
        ledger = self.history()
        owner, _, cap = claim()
        gate = Bound(cap, V2, ledger)
        for step in range(3):
            self.exchange(gate, *frame(step))
        self.assertTrue(gate.authorize(*frame(3)[:2], IDENTITY, LIVE))
        owner.close()
        ledger.close()
        self.recover(self.reopen(), terminal=True)

    def test_recovery_requires_the_exact_seal_and_observed_reservation(self):
        for fault in ('digest', 'login-seal', 'missing-seal', 'tampered-seal', 'unobserved', 'predecessor'):
            with self.subTest(fault=fault):
                ledger = self.history(original=AUTH if fault == 'login-seal' else ORIGINAL,
                                      observed=fault != 'unobserved')
                original = ledger.path.read_bytes()
                seal, = ledger.path.parent.glob('.owner-*')
                if fault == 'missing-seal':
                    seal.unlink()
                if fault == 'tampered-seal':
                    seal.chmod(0o600)
                    seal.write_bytes(seal.read_bytes().replace(b'auth.logout', b'auth.login'))
                    seal.chmod(0o400)
                binding = dict(RECOVERY, requestDigest='f' * 64) if fault == 'digest' else RECOVERY
                predecessor = dict(HEAD, commitment='f' * 64) if fault == 'predecessor' else HEAD
                owner, _, cap = claim(binding, predecessor=predecessor)
                with self.assertRaises(RuntimeError):
                    Bound(cap, V2, ledger)
                with self.assertRaises(RuntimeError):
                    owner.check(IDENTITY, LIVE)
                self.assertEqual(ledger.path.read_bytes(), original)

    def test_logout_cannot_use_legacy_claims_or_bypass_bound_ledger(self):
        cancelled = dict(RECOVERY, operationKind='reconcile-uncommitted')
        for opener, binding in ((claim_owner_recovery, RECOVERY), (claim_owner_terminal, RECOVERY),
                                (claim_owner_logout_terminal, cancelled)):
            with self.assertRaises(RuntimeError):
                claim(binding, opener=opener)
        owner, grant = begin(cancelled)
        with self.assertRaises(RuntimeError):
            claim_owner_cancellation(owner, IDENTITY, LIVE, scope_id=grant['scopeId'],
                                     binding=cancelled, authority=AUTHORITY, predecessor=HEAD)
        owner, _, cap = claim()
        method, body, _ = frame(0)
        request = V2.capture_request(method, body)
        with self.assertRaises(RuntimeError):
            cap.prepare(method, request['requestId'], body, IDENTITY, LIVE)
        ledger = self.history()
        owner, _, cap = claim()
        with self.assertRaises(RuntimeError):
            OwnerLedgerDispatch(cap, V2, ledger)

    def cancellation_exchange(self, gate, step, *, state=None):
        self.exchange(gate, *frame(step, steps=CANCELLATION_STEPS, state=state))

    def start_cancellation(self, ledger, *, resumed=False):
        owner, grant, cap = claim_cancellation()
        gate = Bound(cap, V2, ledger)
        self.cancellation_exchange(gate, 0, state='CANCELLING' if resumed else 'PREPARED')
        if not resumed:
            self.cancellation_exchange(gate, 1)
            self.cancellation_exchange(gate, 2)
        self.cancellation_exchange(gate, 3)
        return owner, grant, cap, gate

    def test_sealed_reserve_with_missing_reply_can_cancel_after_successor_is_pinned(self):
        ledger = self.history(reserve_unanswered=True)
        owner, grant, cap, gate = self.start_cancellation(ledger)
        cap.pin_cancellation(CANCELLATION, NEXT, IDENTITY, LIVE)
        for step in range(4, len(CANCELLATION_STEPS)):
            self.cancellation_exchange(gate, step)
        self.assertTrue(owner.respond(end(grant), IDENTITY, LIVE)['ended'])
        ledger.close()
        reopened = self.reopen()
        self.assertEqual([e['method'] for e in reopened.entries if e['method'] in V2.MUTATIONS],
                         ['reserve', 'claimCancellation', 'finalizeCancellation'])
        self.assertEqual(reopened.status()['uncertain'], 0)

    def test_cancellation_claim_resumes_and_lost_finalization_allows_only_three_reads(self):
        ledger = self.history()
        owner, _, cap = claim_cancellation()
        gate = Bound(cap, V2, ledger)
        for step in range(2):
            self.cancellation_exchange(gate, step)
        self.assertTrue(gate.authorize(*frame(2, steps=CANCELLATION_STEPS)[:2], IDENTITY, LIVE))
        owner.close()
        ledger.close()
        ledger = self.reopen()
        owner, _, cap, gate = self.start_cancellation(ledger, resumed=True)
        cap.pin_cancellation(CANCELLATION, NEXT, IDENTITY, LIVE)
        self.assertTrue(gate.authorize(*frame(4, steps=CANCELLATION_STEPS)[:2], IDENTITY, LIVE))
        owner.close()
        ledger.close()
        ledger = self.reopen()
        offset = len(ledger.entries)
        with self.assertRaises(RuntimeError):
            Bound(claim_cancellation()[2], V2, ledger)
        with self.assertRaises(RuntimeError):
            Bound(claim_cancellation(terminal=True, successor=dict(NEXT, commitment='f' * 64))[2], V2, ledger)
        owner, grant, cap = claim_cancellation(terminal=True)
        gate = Bound(cap, V2, ledger)
        for step in range(5, len(CANCELLATION_STEPS)):
            self.cancellation_exchange(gate, step)
        self.assertTrue(owner.respond(end(grant), IDENTITY, LIVE)['ended'])
        ledger.close()
        reopened = self.reopen()
        self.assertEqual([e['method'] for e in reopened.entries[offset:]], ['observe', 'observeHead', 'observeFinalization'])
        self.assertEqual([e['method'] for e in reopened.entries if e['method'] in V2.MUTATIONS],
                         ['reserve', 'claimCancellation', 'finalizeCancellation'])

    def test_cancellation_refuses_other_directions_predecessors_and_seals(self):
        for fault in ('confirm-attempted', 'login-seal', 'missing-seal', 'wrong-digest', 'wrong-predecessor',
                      'terminal-without-attempt'):
            with self.subTest(fault=fault):
                ledger = self.history(original=AUTH if fault == 'login-seal' else ORIGINAL,
                                      attempted=fault == 'confirm-attempted')
                original = ledger.path.read_bytes()
                if fault == 'missing-seal':
                    seal, = ledger.path.parent.glob('.owner-*')
                    seal.unlink()
                binding = dict(CANCELLATION, requestDigest='f' * 64) if fault == 'wrong-digest' else CANCELLATION
                predecessor = dict(HEAD, commitment='f' * 64) if fault == 'wrong-predecessor' else HEAD
                owner, _, cap = claim_cancellation(terminal=fault == 'terminal-without-attempt',
                                                   binding=binding, predecessor=predecessor)
                with self.assertRaises(RuntimeError):
                    Bound(cap, V2, ledger)
                with self.assertRaises(RuntimeError):
                    owner.check(IDENTITY, LIVE)
                self.assertEqual(ledger.path.read_bytes(), original)
        with self.assertRaises(RuntimeError):
            claim_cancellation(binding=RECOVERY)
        with self.assertRaises(RuntimeError):
            claim_cancellation(terminal=True, binding=RECOVERY)

    def forge(self, ledger, method):
        # Append a MAC-valid entry that no bound gate would have authorized,
        # to model a ledger that already holds a foreign mutation.
        payload = dict(BASE, operationId=LOGOUT)
        body = wire(dict(protocol='POSTA_AUTHORITY_RPC_V2', requestId=str(uuid4()), identity=AUTHORITY, payload=payload))
        parts = V2._request_parts(method, V2.capture_request(method, body), body)
        unknown = dict(body='', bodySha256=hashlib.sha256(b'').hexdigest(), transport='UNKNOWN', remoteState='UNCERTAIN')
        entry = dict(sequence=len(ledger.entries) + 1, **parts, recoveryOf=None, adoptionOf=None,
                     phase='UNCERTAIN', response=unknown)
        ledger._persist([*ledger.entries, entry])

    def test_committed_logout_recovery_refuses_any_mutation_after_the_original_reservation(self):
        for fault in ('claimCancellation', 'finalizeCancellation', 'installRecoveryBarrier', 'second-reserve'):
            with self.subTest(fault=fault):
                ledger = self.history()
                if fault in ('claimCancellation', 'finalizeCancellation'):
                    owner, _, cap, gate = self.start_cancellation(ledger)
                    if fault == 'finalizeCancellation':
                        cap.pin_cancellation(CANCELLATION, NEXT, IDENTITY, LIVE)
                        self.assertTrue(gate.authorize(*frame(4, steps=CANCELLATION_STEPS)[:2], IDENTITY, LIVE))
                    owner.close()
                else:
                    self.forge(ledger, 'reserve' if fault == 'second-reserve' else fault)
                ledger.close()
                if fault == 'second-reserve':
                    # A second reservation of the same sealed operation never reopens.
                    with self.assertRaises(RuntimeError):
                        Bound.reopen(*self.params)
                    continue
                ledger = self.reopen()
                methods = [e['method'] for e in ledger.entries]
                self.assertIn(fault, methods)
                original = ledger.path.read_bytes()
                for terminal in (False, True):
                    owner, _, cap = claim(terminal=terminal)
                    with self.assertRaises(RuntimeError):
                        Bound(cap, V2, ledger)
                    with self.assertRaises(RuntimeError):
                        owner.check(IDENTITY, LIVE)
                    self.assertEqual(ledger.path.read_bytes(), original)

    def test_cancel_finalization_requires_the_verified_successor(self):
        ledger = self.history()
        owner, _, cap, gate = self.start_cancellation(ledger)
        original = ledger.path.read_bytes()
        with self.assertRaises(RuntimeError):
            self.cancellation_exchange(gate, 4)
        with self.assertRaises(RuntimeError):
            owner.check(IDENTITY, LIVE)
        self.assertEqual(ledger.path.read_bytes(), original)
        ledger.close()
        ledger = self.reopen()
        owner, _, cap, _ = self.start_cancellation(ledger, resumed=True)
        with self.assertRaises(RuntimeError):
            cap.pin_cancellation(CANCELLATION, dict(NEXT, position='2'), IDENTITY, LIVE)
        with self.assertRaises(RuntimeError):
            owner.check(IDENTITY, LIVE)
