"""Synthetic V3 review and approval over the private bound FD6 ledger only."""
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from uuid import uuid4

from scripts.posta_supervisor_owner_binding import BoundOwnerLedgerDispatch as Bound
from scripts.posta_supervisor_owner_dispatch import OwnerLedgerDispatch
from scripts.posta_supervisor_owner_revision import _authority_id
from tests.posta_supervisor_owner_dispatch_test import (
    AUTH, AUTHORITY, BEGIN, BINDING, HEAD, NEXT, attempt, claim, session, start,
)
from tests.posta_supervisor_owner_recovery_test import (
    IDENTITY, LIVE, V2, anchor, before, end, rpc, wire,
)


def revision(action):
    uuid = str(uuid4())
    return dict(BINDING, operationUuid=uuid, action=action,
                operationId=_authority_id(LIVE['archive'], action, uuid))


def frame(step, binding, head, successor, **overrides):
    method, _, data, reply = attempt(step, binding)
    request = json.loads(data)
    request['requestId'] = reply['requestId'] = str(uuid4())
    request['payload'].update(expectedVersion=head['version'], previousPosition=head['position'],
                              previousCommitment=head['commitment'])
    if step >= 2:
        request['payload'].update(position=successor['position'], nextCommitment=successor['commitment'])
    request['payload'].update(overrides)
    body = wire(request)
    reply['requestDigest'] = hashlib.sha256(body).hexdigest()
    return method, body, wire(reply)


class OwnerCampaignTests(TestCase):
    def new(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.params = V2, Path(directory.name).resolve() / 'ledger', dict(anchor(), **AUTHORITY), b'k'*32, LIVE
        ledger = Bound.provision(*self.params)
        self.addCleanup(ledger.close)
        return ledger

    def reopen(self, ledger):
        ledger.close()
        ledger = Bound.reopen(*self.params)
        self.addCleanup(ledger.close)
        return ledger

    def open_scope(self, ledger, binding, head=HEAD):
        owner = session()
        grant = owner.respond(dict(BEGIN, **binding), IDENTITY, LIVE)
        cap = claim(owner, grant, binding, predecessor=head)
        return owner, grant, cap, Bound(cap, V2, ledger)

    def cycle(self, ledger, binding, head=HEAD, successor=NEXT, *, count=4, close_scope=True):
        owner, grant, cap, gate = self.open_scope(ledger, binding, head)
        for step in range(count):
            if step == 2:
                cap.pin_commit(binding, successor, IDENTITY, LIVE)
            self.assertFalse(cap.complete)
            method, body, reply = frame(step, binding, head, successor)
            self.assertTrue(gate.authorize(method, body, IDENTITY, LIVE))
            self.assertEqual(gate.finish(reply, IDENTITY, LIVE), reply)
        if count == 4 and close_scope:
            self.assertTrue(cap.complete)
            self.assertTrue(owner.respond(end(grant), IDENTITY, LIVE)['ended'])
        return owner, grant, cap, gate

    def test_login_recovery_review_and_approval_share_only_the_selected_journal(self):
        ledger = self.new()
        self.cycle(ledger, AUTH, count=1)[0].close()
        ledger = self.reopen(ledger)
        owner, grant, cap = before(0)
        gate = Bound(cap, V2, ledger)
        for step in range(7):
            method, _, body, reply = rpc(step)
            self.assertTrue(gate.authorize(method, body, IDENTITY, LIVE))
            self.assertEqual(gate.finish(wire(reply), IDENTITY, LIVE), wire(reply))
        self.assertTrue(owner.respond(end(grant), IDENTITY, LIVE)['ended'])
        tip = dict(version='46', position='2', commitment='e'*64)
        final = dict(version='48', position='3', commitment='f'*64)
        ledger = self.reopen(ledger)
        self.cycle(ledger, BINDING, NEXT, tip)
        ledger = self.reopen(ledger)
        self.cycle(ledger, revision('approve'), tip, final)
        ledger = self.reopen(ledger)
        self.assertEqual([e['method'] for e in ledger.entries[-8:]], ['reserve', 'observe', 'confirm', 'observe']*2)
        self.assertEqual(ledger.entries[-1]['payload']['nextCommitment'], final['commitment'])
        self.assertEqual(ledger.status()['uncertain'], 0)
        self.assertFalse(ledger.status()['send'])
        self.assertEqual(len(list(ledger.path.parent.glob('.owner-*'))), 3)

    def test_no_direct_dispatch_common_parser_transport_or_unbound_attachment(self):
        ledger = self.new()
        normal = V2.DurableDispatchLedger.provision(ledger.path.with_name('normal'), *self.params[2:4])
        self.addCleanup(normal.close)
        method, request_id, body, _ = attempt(0, BINDING)
        for step in range(4):
            name, _, data, _ = attempt(step, BINDING)
            with self.assertRaises(RuntimeError):
                V2.capture_request(name, data)
        for store in (normal, ledger):
            with self.assertRaises(RuntimeError):
                store.prepare(method, json.loads(body), body)
            with patch.object(V2.subprocess, 'Popen') as popen, self.assertRaises(RuntimeError):
                V2.dispatch_once(ledger=store, method=method, request_body=body, child_argv=('unused',))
            popen.assert_not_called()
            self.assertEqual(store.entries, [])
        for gate, store in ((OwnerLedgerDispatch, normal), (OwnerLedgerDispatch, ledger), (Bound, normal)):
            owner, _, cap = start(BINDING)
            with self.assertRaises(RuntimeError):
                gate(cap, V2, store)
            with self.assertRaises(RuntimeError):
                owner.check(IDENTITY, LIVE)
        for attached in (False, True):
            owner, _, cap = start(BINDING)
            if attached:
                Bound(cap, V2, ledger)
            with self.assertRaises(RuntimeError):
                cap.prepare(method, request_id, body, IDENTITY, LIVE)
            with self.assertRaises(RuntimeError):
                owner.check(IDENTITY, LIVE)
        self.assertEqual(ledger.entries, [])

    def test_only_exact_grant_payload_and_local_successor_can_advance(self):
        for fault in ('id', 'kind', 'selection', 'method', 'digest', 'action', 'tip', 'missing', 'seal', 'reply'):
            with self.subTest(fault=fault):
                ledger = self.new()
                early = fault in ('id', 'kind', 'selection', 'method')
                owner, _, cap, gate = self.cycle(ledger, BINDING, count=0 if early else 2)
                if fault == 'seal':
                    (ledger.path.parent / gate._name).unlink()
                overrides = {'id': dict(operationId=AUTH['operationId']), 'kind': dict(operationType='auth-session'),
                             'tip': dict(nextCommitment='1'*64)}
                method, body, reply = frame(0 if early else 2, BINDING, HEAD, NEXT, **overrides.get(fault, {}))
                selection = dict(LIVE, activeMainIno='99') if fault == 'selection' else LIVE
                binding = dict(BINDING, action='approve') if fault == 'action' else BINDING
                if fault == 'digest':
                    binding = dict(BINDING, requestDigest='a'*64)
                with self.assertRaises(RuntimeError):
                    if not early and fault != 'missing':
                        cap.pin_commit(binding, NEXT, IDENTITY, LIVE)
                    gate.authorize('claimCancellation' if fault == 'method' else method, body, IDENTITY, selection)
                    if fault == 'reply':
                        gate.finish(reply.replace(b'UNCERTAIN', b'CONFIRMED'), IDENTITY, LIVE)
                self.assertEqual(len(ledger.entries), 0 if early else 3 if fault == 'reply' else 2)
                with self.assertRaises(RuntimeError):
                    owner.check(IDENTITY, LIVE)

    def test_reopen_requires_original_selection_key_ledger_seal_and_complete_history(self):
        for fault in ('key', 'selection', 'seal', 'missing', 'wire', 'ledger', 'interrupted', 'status'):
            with self.subTest(fault=fault):
                ledger = self.new()
                self.cycle(ledger, BINDING, count=3 if fault == 'interrupted' else 4)[0].close()
                seal, = ledger.path.parent.glob('.owner-*')
                if fault == 'status':
                    ledger.entries[-1]['response']['remoteState'] = 'PREPARED'
                    ledger._persist(ledger.entries)
                if fault == 'wire':
                    ledger.entries[-1]['requestDigest'] = '1'*64
                    ledger._persist(ledger.entries)
                ledger.close()
                args = list(self.params)
                if fault == 'key':
                    args[3] = b'z'*32
                elif fault == 'selection':
                    args[4] = dict(LIVE, archive=dict(LIVE['archive'], campaign='other'))
                elif fault == 'seal':
                    seal.chmod(0o600)
                    seal.write_bytes(seal.read_bytes().replace(b'review', b'approve'))
                    seal.chmod(0o400)
                elif fault == 'missing':
                    seal.unlink()
                elif fault == 'ledger':
                    ledger.path.write_bytes(b'{}')
                with self.assertRaises(RuntimeError):
                    Bound.reopen(*args)

    def test_current_and_historical_seals_remain_required_until_end(self):
        for previous in (True, False):
            with self.subTest(previous=previous):
                ledger = self.new()
                self.cycle(ledger, AUTH)
                ledger = self.reopen(ledger)
                prior, = ledger.path.parent.glob('.owner-*')
                tip = dict(version='46', position='2', commitment='e'*64)
                owner, grant, _, gate = self.cycle(ledger, BINDING, NEXT, tip, close_scope=False)
                (prior if previous else ledger.path.parent / gate._name).unlink()
                with self.assertRaises(RuntimeError):
                    owner.respond(end(grant), IDENTITY, LIVE)
                with self.assertRaises(RuntimeError):
                    owner.check(IDENTITY, LIVE)

    def test_reopened_ledger_disallows_replay_action_swap_and_head_rewind(self):
        ledger = self.new()
        self.cycle(ledger, BINDING)
        ledger.close()
        with self.assertRaises(RuntimeError):
            V2.DurableDispatchLedger(*self.params[1:4])
        ledger = self.reopen(ledger)
        for binding, head in ((BINDING, NEXT), (dict(BINDING, action='approve'), NEXT), (revision('approve'), HEAD)):
            with self.assertRaises(RuntimeError):
                self.open_scope(ledger, binding, head)
        self.assertEqual(len(ledger.entries), 4)
