"""Uncommitted login recovery with a real temporary ledger and synthetic RPC replies."""
import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from uuid import uuid4

from scripts.posta_supervisor_owner_dispatch import OwnerLedgerDispatch, claim_owner_cancellation
from tests.posta_authority_v2_dispatch_openat_test import MODULE as V2, anchor
from tests.posta_supervisor_owner_dispatch_test import AUTH, AUTHORITY, HEAD, NEXT, attempt, session
from tests.posta_supervisor_owner_recovery_test import (
    BASE, BINDING as COMMITTED, CONFIRM, CURRENT, begin, execute, wire,
)
from tests.posta_supervisor_owner_revision_test import IDENTITY, LIVE
from tests.posta_supervisor_owner_revision_write_test import BEGIN, LOGOUT, REVISION, end


BINDING = dict(COMMITTED, operationKind='reconcile-uncommitted')
STEPS = (
    ('discoverPrepared', {}, 'PREPARED'),
    ('observe', BASE, 'PREPARED'),
    ('claimCancellation', BASE, 'UNCERTAIN'),
    ('observe', BASE, 'CANCELLING'),
    ('finalizeCancellation', CONFIRM, 'UNCERTAIN'),
    ('observe', CONFIRM, 'CANCELLED'),
    ('observeHead', CURRENT, 'CONFIRMED'),
    ('observeFinalization', CURRENT, 'CONFIRMED'),
)


def attach(owner, grant, binding=BINDING, predecessor=HEAD):
    return claim_owner_cancellation(owner, IDENTITY, LIVE, scope_id=grant['scopeId'], binding=binding,
                                    authority=AUTHORITY, predecessor=predecessor)


def rpc(index, *, state=None, operation=BASE, **changes):
    method, payload, expected = STEPS[index]
    request_id = str(uuid4())
    envelope = dict(protocol='POSTA_AUTHORITY_RPC_V2', requestId=request_id)
    body = wire(dict(envelope, identity=AUTHORITY, payload=dict(payload, **changes)))
    result = dict(transport='RESPONSE_RECEIVED', remoteState=state or expected, clean=False, admission=False, ack=False)
    if method == 'discoverPrepared':
        result['operation'] = operation
    reply = dict(envelope, requestDigest=hashlib.sha256(body).hexdigest(), identity=AUTHORITY, result=result)
    return method, request_id, body, reply


class OwnerCancellationTests(TestCase):
    def revoked(self, owner):
        with self.assertRaises(RuntimeError):
            owner.check(IDENTITY, LIVE)

    def ledger(self, reserve=True):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        params = (Path(directory.name).resolve() / 'ledger.json', dict(anchor(), **AUTHORITY), b'k' * 32)
        ledger = V2.DurableDispatchLedger.provision(*params)
        self.addCleanup(ledger.close)
        if reserve:
            for step in (0, 1):
                execute(attempt(step, AUTH), ledger=ledger)
        return ledger

    def reopen(self, ledger):
        ledger.close()
        reopened = V2.DurableDispatchLedger(ledger.path, dict(anchor(), **AUTHORITY), b'k' * 32)
        self.addCleanup(reopened.close)
        return reopened

    def request(self, gate, index, **changes):
        method, _, body, reply = rpc(index, **changes)
        self.assertTrue(gate.authorize(method, body, IDENTITY, LIVE))
        self.assertEqual(gate.finish(wire(reply), IDENTITY, LIVE), wire(reply))

    def start(self, ledger, *, through=-1):
        owner, grant = begin(BINDING)
        cap = attach(owner, grant)
        gate = OwnerLedgerDispatch(cap, V2, ledger)
        for index in range(through + 1):
            if index == 4:
                cap.pin_cancellation(BINDING, NEXT, IDENTITY, LIVE)
            self.request(gate, index)
        return owner, grant, cap, gate

    def finish(self, owner, grant, cap, gate):
        self.assertFalse(cap.complete)
        cap.pin_cancellation(BINDING, NEXT, IDENTITY, LIVE)
        for index in range(4, 8):
            self.assertFalse(cap.complete)
            self.request(gate, index)
        self.assertTrue(cap.complete)
        self.assertTrue(owner.respond(end(grant), IDENTITY, LIVE)['ended'])
        self.assertTrue(owner.check(IDENTITY, LIVE))

    def test_prepared_then_cancelled_requires_a_single_claim_and_both_final_reads(self):
        ledger = self.ledger(reserve=False)
        execute(attempt(0, AUTH), ledger=ledger)
        ledger = self.reopen(ledger)
        self.assertEqual(ledger.status()['uncertain'], 1)
        self.finish(*self.start(ledger, through=3))
        ledger = self.reopen(ledger)
        self.assertEqual([e['method'] for e in ledger.entries], ['reserve', *(s[0] for s in STEPS)])
        self.assertTrue(all(e['adoptionOf'] is None for e in ledger.entries))
        self.assertEqual(ledger.status()['uncertain'], 0)
        self.assertFalse(ledger.status()['send'])
        self.assertEqual(ledger.entries[-4]['response']['remoteState'], 'CANCELLED')

    def test_cancelling_resumes_without_a_second_claim_even_after_loss_of_its_reply(self):
        for prior in ('reserve', 'claim-in-flight', 'claim-received', 'claim-observed'):
            with self.subTest(prior=prior):
                ledger = self.ledger()
                if prior != 'reserve':
                    owner, _, _, gate = self.start(ledger, through=1)
                    if prior == 'claim-in-flight':
                        method, _, body, _ = rpc(2)
                        gate.authorize(method, body, IDENTITY, LIVE)
                    else:
                        self.request(gate, 2)
                        if prior == 'claim-observed':
                            self.request(gate, 3)
                    owner.close()
                ledger = self.reopen(ledger)
                boundary = len(ledger.entries)
                owner, grant, cap, gate = self.start(ledger)
                self.request(gate, 0, state='CANCELLING')
                self.request(gate, 3)
                self.finish(owner, grant, cap, gate)
                ledger = self.reopen(ledger)
                self.assertEqual([e['method'] for e in ledger.entries[boundary:]],
                                 ['discoverPrepared', 'observe', 'finalizeCancellation',
                                  'observe', 'observeHead', 'observeFinalization'])
                self.assertEqual(ledger.status()['uncertain'], 0)

    def test_no_remote_adoption_empty_or_foreign_ledger_or_direct_dispatch(self):
        for case in ('no-ledger', 'direct', 'empty', 'adopted', 'wrong-head', 'terminal'):
            with self.subTest(case=case):
                ledger = self.ledger(reserve=case not in ('empty', 'adopted'))
                if case == 'adopted':
                    for step in range(4):
                        execute(rpc(step), ledger=ledger)
                    self.assertIsNotNone(ledger.entries[-2]['adoptionOf'])
                if case == 'terminal':
                    self.finish(*self.start(ledger, through=3))
                owner, grant = begin(BINDING)
                cap = attach(owner, grant, predecessor=dict(HEAD, version='40') if case == 'wrong-head' else HEAD)
                if case == 'direct':
                    OwnerLedgerDispatch(cap, V2, ledger)
                with self.assertRaises(RuntimeError):
                    if case in ('direct', 'no-ledger'):
                        cap.prepare(*rpc(0)[:3], IDENTITY, LIVE)
                    else:
                        OwnerLedgerDispatch(cap, V2, ledger)
                self.revoked(owner)

    def test_only_uncommitted_login_grants_can_attach(self):
        for binding in (COMMITTED, dict(BINDING, operationId=LOGOUT), dict(BINDING, operationId=REVISION), AUTH):
            if binding == AUTH:
                owner = session()
                grant = owner.respond(dict(BEGIN, **AUTH), IDENTITY, LIVE)
            else:
                owner, grant = begin(binding)
            with self.assertRaises(RuntimeError):
                attach(owner, grant, binding)
            self.revoked(owner)

    def test_cannot_go_back_to_prepared_or_repeat_a_claim(self):
        ledger = self.ledger()
        owner, _, _, _ = self.start(ledger, through=2)
        owner.close()
        ledger = self.reopen(ledger)
        owner, _, _, gate = self.start(ledger)
        with self.assertRaises(RuntimeError):
            self.request(gate, 0, state='PREPARED')
        self.revoked(owner)
        ledger = self.reopen(ledger)
        owner, _, _, gate = self.start(ledger)
        self.request(gate, 0, state='CANCELLING')
        with self.assertRaises(RuntimeError):
            self.request(gate, 2)
        self.revoked(owner)
        self.assertEqual(sum(e['method'] == 'claimCancellation' for e in ledger.entries), 1)

    def test_successor_requires_durable_cancelling_and_correct_binding_once(self):
        for case in ('early', 'closed', 'wrong-op', 'wrong-version', 'wrong-position', 'unchanged',
                     'repeated', 'missing', 'commit', 'wrong-confirmation'):
            with self.subTest(case=case):
                ledger = self.ledger()
                owner, _, cap, gate = self.start(ledger, through=2 if case == 'early' else 3)
                if case in ('repeated', 'wrong-confirmation'):
                    cap.pin_cancellation(BINDING, NEXT, IDENTITY, LIVE)
                if case == 'closed':
                    ledger.close()
                with self.assertRaises(RuntimeError):
                    if case == 'missing':
                        self.request(gate, 4)
                    elif case == 'wrong-confirmation':
                        self.request(gate, 4, nextCommitment='2'*64)
                    elif case == 'commit':
                        cap.pin_commit(BINDING, NEXT, IDENTITY, LIVE)
                    else:
                        successor = {'wrong-version': dict(NEXT, version='45'), 'wrong-position': dict(NEXT, position='2'),
                                     'unchanged': dict(NEXT, commitment=HEAD['commitment'])}.get(case, NEXT)
                        cap.pin_cancellation(COMMITTED if case == 'wrong-op' else BINDING, successor, IDENTITY, LIVE)
                self.revoked(owner)
                self.assertNotIn('finalizeCancellation', [e['method'] for e in ledger.entries])

    def test_cancellation_never_reserves_confirms_or_uses_another_login(self):
        for method, step, change in (('reserve', 1, {}), ('confirm', 4, {}), ('installRecoveryBarrier', 1, {}),
                                     ('claimCancellation', 2, dict(operationId=LOGOUT)),
                                     ('finalizeCancellation', 4, dict(operationId=LOGOUT))):
            with self.subTest(method=method):
                ledger = self.ledger()
                owner, _, cap, gate = self.start(ledger, through=step-1)
                if step == 4:
                    cap.pin_cancellation(BINDING, NEXT, IDENTITY, LIVE)
                count = len(ledger.entries)
                with self.assertRaises(RuntimeError):
                    gate.authorize(method, rpc(step, **change)[2], IDENTITY, LIVE)
                self.revoked(owner)
                self.assertEqual(len(ledger.entries), count)

    def test_no_skipped_steps_foreign_discovery_or_wrong_state(self):
        for index, change in ((0, dict(operation=dict(BASE, operationId=LOGOUT))), (0, dict(state='CANCELLED')),
                              (1, dict(state='CANCELLING')), (2, dict(state='CANCELLING')),
                              (3, dict(state='PREPARED')), (4, dict(state='CANCELLED')),
                              (5, dict(state='CONFIRMED')), (6, dict(state='UNCERTAIN')),
                              (7, dict(state='UNCERTAIN'))):
            with self.subTest(index=index, change=change):
                owner, _, cap, gate = self.start(self.ledger(), through=index-1)
                if index == 4:
                    cap.pin_cancellation(BINDING, NEXT, IDENTITY, LIVE)
                with self.assertRaises(RuntimeError):
                    self.request(gate, index, **change)
                self.revoked(owner)
        for index in range(8):
            owner, grant, _, _ = self.start(self.ledger(), through=index-1)
            with self.assertRaises(RuntimeError):
                owner.respond(end(grant), IDENTITY, LIVE)
            self.revoked(owner)
