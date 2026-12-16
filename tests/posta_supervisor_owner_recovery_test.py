"""Committed login recovery in a synthetic V2 ledger. No dispatcher process or network."""
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from scripts.posta_supervisor_owner_dispatch import OwnerLedgerDispatch, claim_owner_recovery
from scripts.posta_supervisor_owner_revision import OwnerRevisionWriteNegotiation, recovery_request_digest
from tests.posta_authority_v2_dispatch_openat_test import MODULE as V2, anchor
from tests.posta_supervisor_owner_dispatch_test import AUTH, AUTHORITY, HEAD, NEXT, attempt, claim, session
from tests.posta_supervisor_owner_revision_test import IDENTITY, LIVE
from tests.posta_supervisor_owner_revision_write_test import (
    BEGIN, LAUNCH, LOGIN, LOGOUT, PINS, RECONCILE, REVISION, RUNTIME, end,
)


BINDING = dict(PINS, operationId=LOGIN, operationKind='reconcile-committed', action='reconcile')
BASE = dict(operationId=LOGIN, operationType='auth-session', expectedVersion=HEAD['version'],
            previousCommitment=HEAD['commitment'], previousPosition=HEAD['position'])
CONFIRM = dict(BASE, position=NEXT['position'], nextCommitment=NEXT['commitment'])
CURRENT = dict(expectedVersion=NEXT['version'], previousPosition=NEXT['position'], previousCommitment=NEXT['commitment'])
STEPS = (
    ('discoverPrepared', {}, 'PREPARED'),
    ('observe', BASE, 'PREPARED'),
    ('observeFinalizationPrepared', CONFIRM, 'PREPARED'),
    ('confirm', CONFIRM, 'UNCERTAIN'),
    ('observe', CONFIRM, 'CONFIRMED'),
    ('observeHead', CURRENT, 'CONFIRMED'),
    ('observeFinalization', CURRENT, 'CONFIRMED'),
)


def begin(binding=BINDING):
    recovery = {k: v for k, v in binding.items() if k != 'action'}
    owner = OwnerRevisionWriteNegotiation(LIVE, mode='recovery', recovery=recovery,
                                         recovery_request_sha256=recovery_request_digest(LIVE, recovery))
    for request in (LAUNCH, RUNTIME):
        owner.respond(request, IDENTITY, LIVE)
    return owner, owner.respond(dict(RECONCILE, **binding), IDENTITY, LIVE)


def attach(owner, grant, **overrides):
    params = dict(scope_id=grant['scopeId'], binding=BINDING, authority=AUTHORITY, predecessor=HEAD, successor=NEXT)
    return claim_owner_recovery(owner, IDENTITY, LIVE, **dict(params, **overrides))


def wire(value):
    return json.dumps(value, separators=(',', ':')).encode('ascii')


def rpc(step, **changes):
    method, payload, state = STEPS[step]
    request_id = f'22222222-2222-4222-8222-{step:012d}'
    envelope = dict(protocol='POSTA_AUTHORITY_RPC_V2', requestId=request_id)
    body = wire(dict(envelope, identity=AUTHORITY, payload=dict(payload, **changes)))
    result = dict(transport='RESPONSE_RECEIVED', remoteState=state, clean=False, admission=False, ack=False)
    if method == 'discoverPrepared':
        result.update(operation=BASE.copy())
    reply = dict(envelope, requestDigest=hashlib.sha256(body).hexdigest(), identity=AUTHORITY, result=result)
    return method, request_id, body, reply


def execute(frame, cap=None, ledger=None):
    method, request_id, body, reply = frame
    if cap:
        token = cap.prepare(method, request_id, body, IDENTITY, LIVE)
    if ledger:
        request = V2.capture_request(method, body)
        entry, _ = ledger.prepare(method, request, body)
    if cap:
        cap.consume(token, method, body, IDENTITY, LIVE)
    if ledger:
        response = V2.capture_response(method, request, body, wire(reply))
        reply = json.loads(ledger.finish(entry, response))
    if cap:
        cap.accept(token, reply, IDENTITY, LIVE)


def before(step):
    owner, grant = begin()
    cap = attach(owner, grant)
    for previous in range(step):
        execute(rpc(previous), cap)
    return owner, grant, cap


class OwnerRecoveryTests(TestCase):
    def revoked(self, owner):
        with self.assertRaises(RuntimeError):
            owner.check(IDENTITY, LIVE)

    def ledger(self, with_reservation):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        params = (Path(directory.name).resolve() / 'ledger.json', dict(anchor(), **AUTHORITY), b'k' * 32)
        ledger = V2.DurableDispatchLedger.provision(*params)
        try:
            if with_reservation:
                for step in range(2):
                    execute(attempt(step, AUTH), ledger=ledger)
        finally:
            ledger.close()
        reopened = V2.DurableDispatchLedger(*params)
        self.addCleanup(reopened.close)
        return reopened

    def test_reopened_reserve_and_verified_commit_need_only_one_confirmation(self):
        ledger = self.ledger(with_reservation=True)
        owner, grant, cap = before(0)
        gate = OwnerLedgerDispatch(cap, V2, ledger)
        for step in range(len(STEPS)):
            self.assertFalse(cap.complete)
            method, _, body, reply = rpc(step)
            self.assertTrue(gate.authorize(method, body, IDENTITY, LIVE))
            self.assertEqual(gate.finish(wire(reply), IDENTITY, LIVE), wire(reply))
        self.assertTrue(cap.complete)
        self.assertEqual([e['method'] for e in ledger.entries if e['method'] in V2.MUTATIONS], ['reserve', 'confirm'])
        self.assertEqual(ledger.status()['uncertain'], 0)
        self.assertFalse(ledger.status()['send'])
        self.assertTrue(owner.respond(end(grant), IDENTITY, LIVE)['ended'])
        self.assertTrue(owner.check(IDENTITY, LIVE))
        with self.assertRaises(RuntimeError):
            owner.respond(dict(RECONCILE, **BINDING, requestId='c'*32), IDENTITY, LIVE)
        self.revoked(owner)

    def test_discovery_without_original_reserve_cannot_authorize_confirmation_in_v2(self):
        ledger = self.ledger(with_reservation=False)
        owner, grant, cap = before(0)
        gate = OwnerLedgerDispatch(cap, V2, ledger)
        for step in range(3):
            method, _, body, reply = rpc(step)
            self.assertTrue(gate.authorize(method, body, IDENTITY, LIVE))
            gate.finish(wire(reply), IDENTITY, LIVE)
        method, _, body, _ = rpc(3)
        with self.assertRaises(RuntimeError):
            gate.authorize(method, body, IDENTITY, LIVE)
        self.assertFalse(any(e['method'] in V2.MUTATIONS for e in ledger.entries))
        with self.assertRaises(RuntimeError):
            owner.respond(end(grant), IDENTITY, LIVE)
        self.revoked(owner)

    def test_recovery_is_exclusive_to_committed_login(self):
        for binding in (dict(BINDING, operationId=LOGOUT), dict(BINDING, operationId=REVISION),
                        dict(BINDING, operationKind='reconcile-uncommitted')):
            owner, grant = begin(binding)
            with self.assertRaises(RuntimeError):
                attach(owner, grant, binding=binding)
            self.revoked(owner)
        owner = session()
        grant = owner.respond(dict(BEGIN, **AUTH), IDENTITY, LIVE)
        with self.assertRaises(RuntimeError):
            attach(owner, grant, binding=AUTH)
        self.revoked(owner)
        owner, grant = begin()
        with self.assertRaises(RuntimeError):
            claim(owner, grant, BINDING)
        self.revoked(owner)

    def test_claim_pins_predecessor_successor_and_decision_once(self):
        for change in (dict(binding=dict(BINDING, requestDigest='2'*64)), dict(scope_id='0'*64),
                       dict(authority=dict(AUTHORITY, epochId='other')), dict(predecessor=dict(HEAD, version='41')),
                       dict(successor=None), dict(successor=dict(NEXT, commitment=HEAD['commitment'])),
                       dict(successor=dict(NEXT, position='2')), dict(successor=dict(NEXT, version='43'))):
            owner, grant = begin()
            with self.assertRaises(RuntimeError):
                attach(owner, grant, **change)
            self.revoked(owner)
        owner, grant, cap = before(2)
        with self.assertRaises(RuntimeError):
            cap.pin_commit(BINDING, NEXT, IDENTITY, LIVE)
        self.revoked(owner)
        owner, grant, _ = before(0)
        with self.assertRaises(RuntimeError):
            attach(owner, grant)
        self.revoked(owner)

    def test_discovery_must_identify_exactly_the_durable_login(self):
        for operation in (None, CONFIRM, dict(BASE, operationId=LOGOUT), dict(BASE, operationType='intent'),
                          dict(BASE, expectedVersion='41'), dict(BASE, previousCommitment='0'*64),
                          dict(BASE, previousPosition='1')):
            owner, _, cap = before(0)
            frame = rpc(0)
            result = frame[3]['result']
            if operation is None:
                del result['operation']
            else:
                result['operation'] = operation
            with self.assertRaises(RuntimeError):
                execute(frame, cap)
            self.revoked(owner)

    def test_no_skip_reservation_cancellation_or_early_end_at_any_step(self):
        for step in range(len(STEPS)):
            for method in ('reserve', 'claimCancellation', 'finalizeCancellation', 'installRecoveryBarrier',
                           STEPS[(step + 1) % len(STEPS)][0], 'end'):
                owner, grant, cap = before(step)
                with self.subTest(step=step, method=method), self.assertRaises(RuntimeError):
                    if method == 'end':
                        owner.respond(end(grant), IDENTITY, LIVE)
                    else:
                        cap.prepare(method, *rpc(step)[1:3], IDENTITY, LIVE)
                self.revoked(owner)

    def test_confirmation_attempt_requires_continuous_ownership_and_cannot_replay(self):
        method, request_id, body, reply = rpc(3)
        for fault in ('lost-peer', 'selection', 'closed', 'replay', 'lost-after-dispatch'):
            owner, _, cap = before(3)
            token = cap.prepare(method, request_id, body, IDENTITY, LIVE)
            if fault == 'closed':
                owner.close()
            if fault in ('replay', 'lost-after-dispatch'):
                cap.consume(token, method, body, IDENTITY, LIVE)
            other = dict(IDENTITY, senderInode=77)
            with self.subTest(fault=fault), self.assertRaises(RuntimeError):
                if fault == 'lost-after-dispatch':
                    cap.accept(token, reply, other, LIVE)
                else:
                    cap.consume(token, method, body, other if fault == 'lost-peer' else IDENTITY,
                                dict(LIVE, activeMainIno='22') if fault == 'selection' else LIVE)
            self.revoked(owner)

    def test_wrong_heads_or_receipts_cannot_complete_the_sequence(self):
        for step in range(len(STEPS)):
            for fault in ('payload', 'state', 'digest', 'operation'):
                owner, _, cap = before(step)
                change = dict(nextCommitment='0'*64) if 2 <= step <= 4 else dict(previousCommitment='0'*64)
                frame = rpc(step, **(change if fault == 'payload' else {}))
                reply = frame[3]
                if fault == 'state':
                    reply['result']['remoteState'] = 'CONFIRMED' if step == 3 else 'UNCERTAIN'
                elif fault == 'digest':
                    reply['requestDigest'] = BINDING['requestDigest']
                elif fault == 'operation':
                    reply['result']['operation'] = dict(BASE, operationId=LOGOUT)
                with self.subTest(step=step, fault=fault), self.assertRaises(RuntimeError):
                    execute(frame, cap)
                self.revoked(owner)

    def test_locked_ledger_cannot_disappear_or_rewind_mid_recovery(self):
        for fault in ('close', 'remove', 'rewind'):
            with self.subTest(fault=fault):
                owner, _, cap = before(0)
                ledger = self.ledger(with_reservation=True)
                gate = OwnerLedgerDispatch(cap, V2, ledger)
                previous = ledger.path.read_bytes()
                method, _, body, reply = rpc(0)
                self.assertTrue(gate.authorize(method, body, IDENTITY, LIVE))
                if fault == 'close':
                    ledger.close()
                elif fault == 'remove':
                    ledger.path.unlink()
                else:
                    ledger.path.write_bytes(previous)
                with self.assertRaises((RuntimeError, OSError)):
                    gate.finish(wire(reply), IDENTITY, LIVE)
                self.revoked(owner)
                self.assertFalse(cap.complete)

    def test_ledger_attachment_is_exclusive_and_any_failure_revokes_the_grant(self):
        for fault in ('wrong-type', 'closed', 'different-authority', 'duplicate', 'late'):
            with self.subTest(fault=fault):
                owner, _, cap = before(1 if fault == 'late' else 0)
                ledger = self.ledger(with_reservation=True)
                if fault == 'closed':
                    ledger.close()
                if fault == 'different-authority':
                    ledger.anchor['epochId'] = 'other'
                if fault == 'duplicate':
                    OwnerLedgerDispatch(cap, V2, ledger)
                with self.assertRaises(RuntimeError):
                    OwnerLedgerDispatch(cap, V2, object() if fault == 'wrong-type' else ledger)
                self.revoked(owner)
                with self.assertRaises(RuntimeError):
                    OwnerLedgerDispatch(cap, V2, self.ledger(with_reservation=True))
