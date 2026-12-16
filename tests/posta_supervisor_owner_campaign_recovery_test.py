"""Synthetic V3 committed campaign recovery through the bound private V2 ledger."""
import hashlib
from unittest import TestCase
from uuid import uuid4

from scripts.posta_supervisor_owner_binding import BoundOwnerLedgerDispatch as Bound
from scripts.posta_supervisor_owner_dispatch import (
    OwnerLedgerDispatch, claim_owner_recovery, claim_owner_revision_recovery, claim_owner_revision_terminal,
)
from tests import posta_supervisor_owner_campaign_test as normal
from tests.posta_supervisor_owner_dispatch_test import AUTH, AUTHORITY, BINDING, HEAD, NEXT, start
from tests.posta_supervisor_owner_recovery_test import (
    BASE, IDENTITY, LIVE, STEPS, V2, begin, end, wire,
)


def rpc(step, original=BINDING, **changes):
    method, payload, state = STEPS[step]
    base = dict(BASE, operationId=original['operationId'], operationType='campaign-revision')
    if 'operationId' in payload:
        payload = dict(payload, **base)
    envelope = dict(protocol='POSTA_AUTHORITY_RPC_V2', requestId=str(uuid4()))
    body = wire(dict(envelope, identity=AUTHORITY, payload=dict(payload, **changes)))
    result = dict(transport='RESPONSE_RECEIVED', remoteState=state, clean=False, admission=False, ack=False)
    if step == 0:
        result['operation'] = base
    reply = dict(envelope, requestDigest=hashlib.sha256(body).hexdigest(), identity=AUTHORITY, result=result)
    return method, body, reply


def claim(original=BINDING, *, terminal=False, opener=None, kind='reconcile-committed', **changes):
    binding = dict(original, operationKind=kind, action='reconcile')
    owner, grant = begin(binding)
    params = dict(scope_id=grant['scopeId'], binding=binding, authority=AUTHORITY, predecessor=HEAD, successor=NEXT)
    opener = opener or (claim_owner_revision_terminal if terminal else claim_owner_revision_recovery)
    cap = opener(owner, IDENTITY, LIVE, **dict(params, **changes))
    return owner, grant, cap


class CampaignRecoveryTests(TestCase):
    new = normal.OwnerCampaignTests.new
    cycle = normal.OwnerCampaignTests.cycle
    open_scope = normal.OwnerCampaignTests.open_scope

    def pending(self, original=BINDING, *, terminal=False, unanswered=False):
        ledger = self.new()
        owner, _, cap, gate = self.cycle(ledger, original, count=2)
        if terminal:
            cap.pin_commit(original, NEXT, IDENTITY, LIVE)
            method, body, reply = normal.frame(2, original, HEAD, NEXT)
            self.assertTrue(gate.authorize(method, body, IDENTITY, LIVE))
            if not unanswered:
                gate.finish(reply, IDENTITY, LIVE)
        owner.close()
        ledger.close()

    def opened(self):
        with self.assertRaises(RuntimeError):
            Bound.reopen(*self.params)
        ledger = Bound.reopen_revision(*self.params)
        self.addCleanup(ledger.close)
        return ledger

    def exchange(self, gate, step, original=BINDING, *, unanswered=False):
        method, body, reply = rpc(step, original)
        self.assertTrue(gate.authorize(method, body, IDENTITY, LIVE))
        if not unanswered:
            self.assertEqual(gate.finish(wire(reply), IDENTITY, LIVE), wire(reply))

    def recover(self, original=BINDING, *, terminal=False):
        ledger = self.opened()
        owner, grant, cap = claim(original, terminal=terminal)
        gate = Bound(cap, V2, ledger)
        offset = len(ledger.entries)
        steps = STEPS[4:] if terminal else STEPS
        for step in range(7 - len(steps), 7):
            self.assertFalse(cap.complete)
            self.exchange(gate, step, original)
        self.assertTrue(owner.respond(end(grant), IDENTITY, LIVE)['ended'])
        ledger.close()
        with self.assertRaises(RuntimeError):
            Bound.reopen_revision(*self.params)
        reopened = Bound.reopen(*self.params)
        self.addCleanup(reopened.close)
        self.assertEqual([e['method'] for e in reopened.entries[offset:]], [s[0] for s in steps])
        self.assertEqual(sum(e['method'] == 'confirm' for e in reopened.entries), 1)
        self.assertEqual(sum(e['method'] == 'reserve' for e in reopened.entries), 1)
        return reopened

    def test_review_and_approval_can_confirm_only_once_and_the_normal_chain_continues(self):
        for action in ('review', 'approve'):
            for mode in ('committed', 'uncertain', 'unanswered'):
                with self.subTest(action=action, mode=mode):
                    original = normal.revision(action)
                    terminal = mode != 'committed'
                    self.pending(original, terminal=terminal, unanswered=mode == 'unanswered')
                    ledger = self.recover(original, terminal=terminal)
                    self.assertEqual(ledger.status()['uncertain'], 0)
                    tip = dict(version='46', position='2', commitment='f'*64)
                    self.cycle(ledger, normal.revision('approve'), NEXT, tip)
                    ledger.close()
                    Bound.reopen(*self.params).close()

    def test_restarts_after_partial_reads_and_lost_recovery_confirm_do_not_retry_mutations(self):
        for last in range(7):
            with self.subTest(last=last):
                self.pending()
                ledger = self.opened()
                owner, _, cap = claim()
                gate = Bound(cap, V2, ledger)
                for step in range(last + 1):
                    self.exchange(gate, step, unanswered=step == last and last in (1, 3, 6))
                owner.close()
                ledger.close()
                self.recover(terminal=last >= 3)

    def test_terminal_observation_alone_never_completes_interrupted_recovery(self):
        self.pending(terminal=True, unanswered=True)
        ledger = self.opened()
        owner, _, cap = claim(terminal=True)
        gate = Bound(cap, V2, ledger)
        self.exchange(gate, 4)
        self.assertFalse(cap.complete)
        owner.close()
        ledger.close()
        self.recover(terminal=True)

    def test_unanswered_normal_observation_is_not_proof_of_completion(self):
        ledger = self.new()
        owner, _, _, gate = self.cycle(ledger, BINDING, count=3)
        self.assertTrue(gate.authorize(*normal.frame(3, BINDING, HEAD, NEXT)[:2], IDENTITY, LIVE))
        owner.close()
        ledger.close()
        self.recover(terminal=True)

    def test_every_earlier_seal_and_the_last_confirmed_predecessor_are_required(self):
        for previous in (AUTH, BINDING):
            with self.subTest(kind=previous['operationKind']):
                ledger = self.new()
                self.cycle(ledger, previous)
                seal, = ledger.path.parent.glob('.owner-*')
                original = normal.revision('approve')
                tip = dict(version='46', position='2', commitment='e'*64)
                self.cycle(ledger, original, NEXT, tip, count=2)[0].close()
                ledger.close()
                ledger = self.opened()
                with self.assertRaises(RuntimeError):
                    Bound(claim(original)[2], V2, ledger)
                Bound(claim(original, predecessor=NEXT, successor=tip)[2], V2, ledger)
                ledger.close()
                seal.unlink()
                with self.assertRaises(RuntimeError):
                    Bound.reopen_revision(*self.params)

    def test_prior_attempt_forbids_another_confirm_and_preflight_binds_the_local_successor(self):
        for prior in ('none', 'prepared-head', 'confirm'):
            with self.subTest(prior=prior):
                self.pending(terminal=prior == 'confirm')
                ledger = self.opened()
                if prior == 'prepared-head':
                    owner, _, cap = claim()
                    gate = Bound(cap, V2, ledger)
                    for step in range(3):
                        self.exchange(gate, step)
                    owner.close()
                    ledger.close()
                    ledger = self.opened()
                if prior != 'prepared-head':
                    with self.assertRaises(RuntimeError):
                        Bound(claim(terminal=prior != 'confirm')[2], V2, ledger)
                if prior != 'none':
                    with self.assertRaises(RuntimeError):
                        Bound(claim(terminal=prior == 'confirm', successor=dict(NEXT, commitment='f'*64))[2], V2, ledger)
                self.assertEqual(sum(e['method'] == 'confirm' for e in ledger.entries), int(prior == 'confirm'))

    def test_auth_wrong_direction_and_unbound_or_mismatched_grants_cannot_attach(self):
        self.pending()
        ledger = self.opened()
        for wrong in (dict(original=AUTH), dict(kind='reconcile-uncommitted'), dict(opener=claim_owner_recovery)):
            with self.assertRaises(RuntimeError):
                claim(**wrong)
        for options in (dict(original=dict(BINDING, requestDigest='e'*64)), dict(original=normal.revision('review')),
                        dict(predecessor=dict(HEAD, commitment='1'*64)), dict(authority=dict(AUTHORITY, rootVersion='7'))):
            with self.assertRaises(RuntimeError):
                Bound(claim(**options)[2], V2, ledger)
        with self.assertRaises(RuntimeError):
            OwnerLedgerDispatch(claim()[2], V2, ledger)
        with self.assertRaises(RuntimeError):
            Bound(start(BINDING)[2], V2, ledger)
        with self.assertRaises(RuntimeError):
            Bound(claim(AUTH, opener=claim_owner_recovery)[2], V2, ledger)
        self.assertEqual(len(ledger.entries), 2)

    def test_foreign_discovery_or_substituted_rpc_cannot_advance_and_common_v2_remains_closed(self):
        method, body, reply = rpc(0)
        with self.assertRaises(RuntimeError):
            V2.capture_response(method, V2.capture_request(method, body), body, wire(reply))
        with self.assertRaises(RuntimeError):
            V2.capture_request(*rpc(2)[:2])
        for step in range(7):
            with self.subTest(step=step):
                self.pending()
                ledger = self.opened()
                owner, _, cap = claim()
                gate = Bound(cap, V2, ledger)
                for earlier in range(step):
                    self.exchange(gate, earlier)
                with self.assertRaises(RuntimeError):
                    if step == 0:
                        self.assertTrue(gate.authorize(method, body, IDENTITY, LIVE))
                        reply['result']['operation'] = BASE
                        gate.finish(wire(reply), IDENTITY, LIVE)
                    else:
                        field = 'previousCommitment' if step in (1, 5, 6) else 'nextCommitment'
                        name, wrong, _ = rpc(step, **{field: 'e'*64})
                        gate.authorize(name, wrong, IDENTITY, LIVE)
                with self.assertRaises(RuntimeError):
                    owner.check(IDENTITY, LIVE)

    def test_recovery_needs_original_observed_reservation_and_live_seal(self):
        for fault in ('auth', 'unobserved', 'seal', 'tampered', 'after-open'):
            with self.subTest(fault=fault):
                ledger = self.new()
                self.cycle(ledger, AUTH if fault == 'auth' else BINDING, count=1 if fault == 'unobserved' else 2)[0].close()
                seal, = ledger.path.parent.glob('.owner-*')
                ledger.close()
                if fault == 'seal':
                    seal.unlink()
                if fault == 'tampered':
                    seal.chmod(0o600)
                    seal.write_bytes(seal.read_bytes().replace(b'review', b'approve'))
                    seal.chmod(0o400)
                if fault == 'after-open':
                    ledger = self.opened()
                    gate = Bound(claim()[2], V2, ledger)
                    seal.unlink()
                    with self.assertRaises(RuntimeError):
                        self.exchange(gate, 0)
                else:
                    with self.assertRaises(RuntimeError):
                        Bound.reopen_revision(*self.params)
