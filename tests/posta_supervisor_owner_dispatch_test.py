"""In-memory V3 authorization. No network, dispatcher, systemd unit or real store."""
from copy import copy, deepcopy
import hashlib
import json
from unittest import TestCase
from unittest.mock import Mock, patch

from scripts.posta_supervisor_owner_dispatch import claim_owner_dispatch
from scripts.posta_supervisor_owner_revision import OwnerRevisionWriteNegotiation
from tests.posta_supervisor_owner_revision_test import IDENTITY, LIVE
from tests.posta_supervisor_owner_revision_write_test import (
    LAUNCH, RUNTIME, BEGIN, RECONCILE, RECOVERY, PINS, LOGIN, LOGOUT, sample, end,
)
from tests.posta_authority_v2_dispatch_openat_test import MODULE as COMMON


ARCHIVE = LIVE['archive']
AUTHORITY = {k: ARCHIVE[k] for k in ('installationId', 'storeId', 'generationId', 'epochId')}
AUTHORITY.update(rootVersion='8', generationRecordSha256='9'*64)
HEAD = dict(version='42', position='0', commitment='c'*64)
NEXT = dict(version='44', position='1', commitment='d'*64)
BINDING = dict(PINS, operationKind='campaign-revision', action='review')
AUTH = dict(BINDING, operationKind='auth-session', operationId=LOGIN, action='auth.login')
STEPS = (('reserve', 'UNCERTAIN'), ('observe', 'PREPARED'), ('confirm', 'UNCERTAIN'), ('observe', 'CONFIRMED'))


def session(recovery=False):
    options = RECOVERY if recovery else dict(mode='normal', clock_sampler=Mock(sample=Mock(return_value=sample())))
    owner = OwnerRevisionWriteNegotiation(LIVE, **options)
    for request in (LAUNCH, RUNTIME):
        owner.respond(request, IDENTITY, LIVE)
    return owner


def claim(owner, grant, binding=BINDING, authority=AUTHORITY, predecessor=HEAD):
    return claim_owner_dispatch(owner, IDENTITY, LIVE, scope_id=grant['scopeId'], binding=binding,
                                authority=authority, predecessor=predecessor)


# Unattached state-machine tests use auth. Revisions require the sealed ledger.
def start(binding=AUTH):
    owner = session()
    grant = owner.respond(dict(BEGIN, **binding), IDENTITY, LIVE)
    return owner, grant, claim(owner, grant, binding)


def attempt(index, binding=AUTH, authority=AUTHORITY, **change):
    method, state = STEPS[index]
    payload = dict(operationId=binding['operationId'], operationType=binding['operationKind'],
                   expectedVersion=HEAD['version'], previousCommitment=HEAD['commitment'], previousPosition=HEAD['position'])
    if index >= 2:
        payload.update(position=NEXT['position'], nextCommitment=NEXT['commitment'])
    request_id = f'11111111-1111-4111-8111-{index:012d}'
    envelope = dict(protocol='POSTA_AUTHORITY_RPC_V2', requestId=request_id)
    body = json.dumps(dict(envelope, identity=authority, payload=dict(payload, **change)),
                      separators=(',', ':')).encode('ascii')
    result = dict(transport='RESPONSE_RECEIVED', remoteState=state, clean=False, admission=False, ack=False)
    reply = dict(envelope, requestDigest=hashlib.sha256(body).hexdigest(), identity=authority, result=result)
    return method, request_id, body, reply


def advance(capability, step, binding=AUTH):
    method, request_id, body, reply = attempt(step, binding)
    token = capability.prepare(method, request_id, body, IDENTITY, LIVE)
    capability.consume(token, method, body, IDENTITY, LIVE)
    capability.accept(token, reply, IDENTITY, LIVE)


def prepared():
    owner, grant, cap = start()
    advance(cap, 0)
    advance(cap, 1)
    return owner, grant, cap


class OwnerDispatchTests(TestCase):
    def revoked(self, owner):
        with self.assertRaises(RuntimeError):
            owner.check(IDENTITY, LIVE)

    def test_normal_sequence_is_one_shot_and_ordinary_parser_stays_closed(self):
        logout = dict(AUTH, operationId=LOGOUT, action='auth.logout')
        for binding in (AUTH, logout):
            owner, grant, cap = start(binding)
            for step in range(4):
                if step == 2:
                    cap.pin_commit(binding, NEXT, IDENTITY, LIVE)
                self.assertFalse(cap.complete)
                advance(cap, step, binding)
            self.assertTrue(cap.complete)
            self.assertTrue(owner.respond(end(grant), IDENTITY, LIVE)['ended'])
            self.assertTrue(owner.check(IDENTITY, LIVE))
            with self.assertRaises(RuntimeError):
                cap.prepare(*attempt(0, binding)[:3], IDENTITY, LIVE)
            self.revoked(owner)
        with self.assertRaises(RuntimeError):
            COMMON.capture_request('reserve', attempt(0, BINDING)[2])
        self.assertEqual(COMMON.capture_request('reserve', attempt(0, AUTH)[2])['payload']['operationType'], 'auth-session')

    def test_cannot_attach_without_current_grant_or_to_recovery_or_twice(self):
        owner = session()
        with self.assertRaises(RuntimeError):
            claim(owner, {'scopeId':'1'*64})
        self.revoked(owner)
        owner = session(True)
        grant = owner.respond(RECONCILE, IDENTITY, LIVE)
        with self.assertRaises(RuntimeError):
            claim(owner, grant)
        self.revoked(owner)
        owner = session()
        grant = owner.respond(BEGIN, IDENTITY, LIVE)
        with self.assertRaises(RuntimeError):
            claim(owner, dict(grant, scopeId='0'*64))
        self.revoked(owner)
        owner, grant, cap = start(BINDING)
        for clone in (copy, deepcopy):
            for value in (owner, cap):
                with self.assertRaises(TypeError):
                    clone(value)
        with self.assertRaises(RuntimeError):
            claim(owner, grant)
        self.revoked(owner)
        with self.assertRaises(RuntimeError):
            claim(grant, grant)

    def test_grant_domain_and_source_cannot_be_substituted(self):
        for change in (dict(requestDigest='3'*64), dict(operationUuid=IDENTITY['bootId']),
                       dict(action='approve'), dict(operationKind='auth-session'), dict(operationId=LOGIN)):
            owner = session()
            grant = owner.respond(BEGIN, IDENTITY, LIVE)
            with self.assertRaises(RuntimeError):
                claim(owner, grant, dict(BINDING, **change))
            self.revoked(owner)
        for options in (dict(authority=dict(AUTHORITY, generationId='other')),
                        dict(predecessor=dict(HEAD, position='01')), dict(predecessor=dict(HEAD, version=str(2**64-2)))):
            owner = session()
            grant = owner.respond(BEGIN, IDENTITY, LIVE)
            with self.assertRaises(RuntimeError):
                claim(owner, grant, **options)
            self.revoked(owner)

    def test_rpc_identity_method_attempt_predecessor_and_exact_bytes_are_pinned(self):
        method, request_id, body, _ = attempt(0)
        for invalid in (attempt(1)[:3], ('confirm', request_id, body), (method, request_id, body+b'\n'),
                        (method, IDENTITY['bootId'], body), attempt(0, expectedVersion='43')[:3],
                        attempt(0, operationType='intent')[:3], attempt(0, operationId=LOGOUT)[:3],
                        attempt(0, previousCommitment='1'*64)[:3], attempt(0, requestDigest='2'*64)[:3],
                        attempt(0, authority=dict(AUTHORITY, rootVersion='7'))[:3],
                        attempt(0, authority=dict(AUTHORITY, generationRecordSha256='0'*64))[:3]):
            owner, _, cap = start()
            with self.assertRaises(RuntimeError):
                cap.prepare(*invalid, IDENTITY, LIVE)
            self.revoked(owner)
        owner, _, cap = start()
        advance(cap, 0)
        with self.assertRaises(RuntimeError):
            cap.prepare('observe', request_id, body, IDENTITY, LIVE)
        self.revoked(owner)

    def test_single_consumer_must_recheck_pair_selection_and_exact_attempt(self):
        method, request_id, body, _ = attempt(0)
        for fault in ('fork', 'closed', 'peer', 'selection', 'scope', 'duplicate', 'parallel', 'method', 'body'):
            owner, _, cap = start()
            token = cap.prepare(method, request_id, body, IDENTITY, LIVE)
            if fault == 'duplicate':
                self.assertTrue(cap.consume(token, method, body, IDENTITY, LIVE))
            if fault == 'closed':
                owner.close()
            with self.subTest(fault=fault), self.assertRaises(RuntimeError):
                if fault == 'fork':
                    with patch('scripts.posta_supervisor_owner_dispatch.os.getpid', return_value=-1):
                        cap.consume(token, method, body, IDENTITY, LIVE)
                elif fault == 'parallel':
                    cap.prepare(method, request_id, body, IDENTITY, LIVE)
                else:
                    cap.consume(object() if fault == 'scope' else token, 'observe' if fault == 'method' else method,
                                body+b' ' if fault == 'body' else body,
                                dict(IDENTITY, senderInode=77) if fault == 'peer' else IDENTITY,
                                dict(LIVE, activeMainIno='22') if fault == 'selection' else LIVE)
            self.revoked(owner)

    def test_response_must_match_consumed_body_and_step_even_after_dispatch(self):
        method, request_id, body, reply = attempt(0)
        for fault in ('not-consumed', 'token', 'ack', 'digest', 'ledger', 'domain', 'id', 'confirmed', 'unknown', 'drift'):
            owner, _, cap = start()
            token = cap.prepare(method, request_id, body, IDENTITY, LIVE)
            if fault != 'not-consumed':
                cap.consume(token, method, body, IDENTITY, LIVE)
            bad = deepcopy(reply)
            if fault == 'ack':
                bad['result']['ack'] = 0
            if fault == 'confirmed':
                bad['result']['remoteState'] = 'CONFIRMED'
            if fault == 'unknown':
                bad['result']['transport'] = 'UNKNOWN'
            if fault == 'id':
                bad['requestId'] = IDENTITY['bootId']
            if fault in ('digest', 'domain', 'ledger'):
                bad['requestDigest'] = {'digest':'0'*64, 'domain':BINDING['requestDigest'],
                                        'ledger':hashlib.sha256(b'reserve\0'+body).hexdigest()}[fault]
            with self.subTest(fault=fault), self.assertRaises(RuntimeError):
                cap.accept(object() if fault == 'token' else token, bad,
                           dict(IDENTITY, scopeInode=77) if fault == 'drift' else IDENTITY, LIVE)
            self.revoked(owner)

    def test_confirmation_needs_the_local_successor_and_matching_domain(self):
        for fault in ('missing', 'foreign', 'bad-position', 'bad-version', 'commitment', 'end', 'early-observation'):
            owner, grant, cap = prepared()
            if fault in ('commitment', 'early-observation'):
                cap.pin_commit(AUTH, NEXT, IDENTITY, LIVE)
            with self.subTest(fault=fault), self.assertRaises(RuntimeError):
                if fault == 'end':
                    owner.respond(end(grant), IDENTITY, LIVE)
                elif fault == 'missing':
                    cap.prepare(*attempt(2)[:3], IDENTITY, LIVE)
                elif fault == 'early-observation':
                    cap.prepare(*attempt(3)[:3], IDENTITY, LIVE)
                elif fault == 'commitment':
                    cap.prepare(*attempt(2, nextCommitment='0'*64)[:3], IDENTITY, LIVE)
                else:
                    head = {'foreign': NEXT, 'bad-position': dict(NEXT, position='2'),
                            'bad-version': dict(NEXT, version='45')}[fault]
                    cap.pin_commit(dict(AUTH, action='auth.logout') if fault == 'foreign' else AUTH,
                                   head, IDENTITY, LIVE)
            self.revoked(owner)

    def test_a_new_scope_cannot_redispatch_an_operation_or_resume_an_old_attempt(self):
        for same_operation in (True, False):
            owner, grant, cap = prepared()
            cap.pin_commit(AUTH, NEXT, IDENTITY, LIVE)
            advance(cap, 2)
            advance(cap, 3)
            owner.respond(end(grant), IDENTITY, LIVE)
            binding = AUTH if same_operation else dict(AUTH, operationId=LOGOUT, action='auth.logout')
            second = owner.respond({**BEGIN, **binding, 'requestId': 'c'*32}, IDENTITY, LIVE)
            self.assertNotEqual(grant['scopeId'], second['scopeId'])
            if same_operation:
                with self.assertRaises(RuntimeError):
                    claim(owner, second, binding, predecessor=NEXT)
            else:
                current = claim(owner, second, binding, predecessor=NEXT)
                # A different operation cannot reuse the prior reserve UUID,
                # even with a correctly advanced local predecessor.
                request = attempt(0, binding, expectedVersion=NEXT['version'], previousPosition=NEXT['position'],
                                  previousCommitment=NEXT['commitment'])
                with self.assertRaises(RuntimeError):
                    current.prepare(*request[:3], IDENTITY, LIVE)
            self.revoked(owner)

    def test_neither_a_reservation_nor_a_mutation_receipt_can_substitute_for_an_observation(self):
        for step, bad_state in ((1, 'UNCERTAIN'), (1, 'CONFIRMED'), (3, 'PREPARED'), (3, 'UNCERTAIN')):
            owner, _, cap = start()
            advance(cap, 0)
            if step == 3:
                advance(cap, 1)
                cap.pin_commit(AUTH, NEXT, IDENTITY, LIVE)
                advance(cap, 2)
            method, request_id, body, reply = attempt(step)
            token = cap.prepare(method, request_id, body, IDENTITY, LIVE)
            cap.consume(token, method, body, IDENTITY, LIVE)
            reply['result']['remoteState'] = bad_state
            with self.assertRaises(RuntimeError):
                cap.accept(token, reply, IDENTITY, LIVE)
            self.revoked(owner)

    def test_second_operation_requires_the_same_authority_and_latest_confirmed_head(self):
        for change in (dict(predecessor=HEAD), dict(authority=dict(AUTHORITY, rootVersion='9'), predecessor=NEXT)):
            owner, grant, cap = prepared()
            cap.pin_commit(AUTH, NEXT, IDENTITY, LIVE)
            advance(cap, 2)
            advance(cap, 3)
            owner.respond(end(grant), IDENTITY, LIVE)
            second = owner.respond({**BEGIN, **BINDING, 'requestId': 'c'*32}, IDENTITY, LIVE)
            with self.assertRaises(RuntimeError):
                claim(owner, second, BINDING, **change)
            self.revoked(owner)
