"""Read-only V3 recovery against reopened, authenticated V2 ledgers. No network."""
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from uuid import uuid4

from scripts.posta_supervisor_owner_dispatch import OwnerLedgerDispatch, claim_owner_terminal
from tests.posta_authority_v2_dispatch_openat_test import MODULE as V2, anchor
from tests.posta_supervisor_owner_cancellation_test import BINDING as CANCEL, rpc
from tests.posta_supervisor_owner_dispatch_test import AUTH, AUTHORITY, HEAD, NEXT, attempt, session
from tests.posta_supervisor_owner_recovery_test import BASE, BINDING as COMMIT, CURRENT, begin, execute, wire
from tests.posta_supervisor_owner_revision_test import IDENTITY, LIVE
from tests.posta_supervisor_owner_revision_write_test import BEGIN, LOGOUT, end


def attach(owner, grant, binding, **changes):
    params = dict(scope_id=grant['scopeId'], binding=binding, authority=AUTHORITY, predecessor=HEAD, successor=NEXT)
    return claim_owner_terminal(owner, IDENTITY, LIVE, **dict(params, **changes))


def persist_attempt(ledger, frame):
    method, _, body, _ = frame
    return ledger.prepare(method, V2.capture_request(method, body), body)[0]


def read(gate, binding, step, **changes):
    if step == 0 and binding == COMMIT:
        changes.setdefault('state', 'CONFIRMED')
    method, _, body, reply = rpc(5 + step, **changes)
    if not gate.authorize(method, body, IDENTITY, LIVE):
        raise AssertionError('read not authorized')
    return gate.finish(wire(reply), IDENTITY, LIVE)


class OwnerTerminalTests(TestCase):
    def ledger(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name).resolve() / 'ledger.json'
        ledger = V2.DurableDispatchLedger.provision(path, dict(anchor(), **AUTHORITY), b'k' * 32)
        self.addCleanup(ledger.close)
        return ledger

    def reopen(self, ledger):
        ledger.close()
        ledger = V2.DurableDispatchLedger(ledger.path, dict(anchor(), **AUTHORITY), b'k' * 32)
        self.addCleanup(ledger.close)
        return ledger

    def history(self, binding, *, phase='lost'):
        ledger = self.ledger()
        for step in (0, 1):
            execute(attempt(step, AUTH), ledger=ledger)
        if binding == CANCEL:
            for step in ((3,) if phase == 'resumed' else range(4)):
                execute(rpc(step), ledger=ledger)
        if phase == 'missing':
            return ledger
        frame = rpc(4) if binding == CANCEL else attempt(2, AUTH)
        if phase in ('lost', 'pending'):
            persist_attempt(ledger, frame)
        else:
            execute(frame, ledger=ledger)
            if phase == 'observed':
                execute(rpc(5) if binding == CANCEL else attempt(3, AUTH), ledger=ledger)
        return ledger if phase == 'pending' else self.reopen(ledger)

    def start(self, binding, ledger):
        owner, grant = begin(binding)
        cap = attach(owner, grant, binding)
        return owner, grant, cap, OwnerLedgerDispatch(cap, V2, ledger)

    def revoked(self, owner):
        with self.assertRaises(RuntimeError):
            owner.check(IDENTITY, LIVE)

    def test_terminal_attempt_never_retried_even_after_lost_response_or_previous_read(self):
        for binding in (COMMIT, CANCEL):
            for phase in ('pending', 'lost', 'received', 'observed') + (('resumed',) if binding == CANCEL else ()):
                with self.subTest(kind=binding['operationKind'], phase=phase):
                    ledger = self.history(binding, phase=phase)
                    offset = len(ledger.entries)
                    owner, grant, cap, gate = self.start(binding, ledger)
                    for step in range(3):
                        self.assertFalse(cap.complete)
                        self.assertTrue(read(gate, binding, step))
                    self.assertTrue(cap.complete)
                    self.assertTrue(owner.respond(end(grant), IDENTITY, LIVE)['ended'])
                    ledger = self.reopen(ledger)
                    self.assertEqual([e['method'] for e in ledger.entries[offset:]],
                                     ['observe', 'observeHead', 'observeFinalization'])
                    self.assertEqual(ledger.status()['uncertain'], 0)
                    self.assertEqual(ledger.entries[offset]['response']['remoteState'],
                                     'CONFIRMED' if binding == COMMIT else 'CANCELLED')

    def test_empty_missing_adopted_opposite_or_divergent_history(self):
        for case in ('empty', 'missing', 'adopted', 'opposite', 'successor', 'predecessor', 'authority',
                     'rejected', 'reserve-digest', 'terminal-digest'):
            with self.subTest(case=case):
                if case in ('empty', 'adopted'):
                    ledger = self.ledger()
                    if case == 'adopted':
                        for step in range(5):
                            execute(rpc(step), ledger=ledger)
                        self.assertIsNotNone(ledger.entries[-1]['adoptionOf'])
                else:
                    ledger = self.history(COMMIT if case == 'opposite' else CANCEL,
                                          phase='missing' if case == 'missing' else 'lost')
                if case == 'rejected':
                    execute(rpc(5, state='REJECTED'), ledger=ledger)
                if case in ('reserve-digest', 'terminal-digest'):
                    # Authenticated file, but the original wire proof does not match its parsed fields.
                    field = 'bodySha256' if case == 'reserve-digest' else 'requestDigest'
                    ledger.entries[0 if case == 'reserve-digest' else -1][field] = 'f'*64
                    ledger._persist(ledger.entries)
                    ledger = self.reopen(ledger)
                overrides = {'successor': dict(NEXT, commitment='e'*64), 'predecessor': dict(HEAD, commitment='e'*64),
                             'authority': dict(AUTHORITY, rootVersion='9')}
                owner, grant = begin(CANCEL)
                cap = attach(owner, grant, CANCEL, **({case: overrides[case]} if case in overrides else {}))
                with self.assertRaises(RuntimeError):
                    OwnerLedgerDispatch(cap, V2, ledger)
                self.revoked(owner)

    def test_recovery_login_binding_and_exclusive_attachment_required(self):
        for case in ('normal', 'logout', 'wrong-scope', 'missing-ledger', 'direct', 'double', 'closed'):
            with self.subTest(case=case):
                binding = dict(COMMIT, operationId=LOGOUT) if case == 'logout' else COMMIT
                if case == 'normal':
                    owner = session()
                    binding = AUTH
                    grant = owner.respond(dict(BEGIN, **binding), IDENTITY, LIVE)
                else:
                    owner, grant = begin(binding)
                ledger = self.history(COMMIT)
                if case == 'wrong-scope':
                    grant = dict(grant, scopeId='f'*64)
                with self.assertRaises(RuntimeError):
                    cap = attach(owner, grant, binding)
                    if case != 'missing-ledger':
                        gate = OwnerLedgerDispatch(cap, V2, ledger)
                    if case == 'double':
                        OwnerLedgerDispatch(cap, V2, ledger)
                    elif case == 'closed':
                        ledger.close()
                        read(gate, binding, 0)
                    elif case in ('missing-ledger', 'direct'):
                        cap.prepare(*rpc(5)[:3], IDENTITY, LIVE)
                self.revoked(owner)

    def test_no_change_of_direction_resend_or_skipped_head_and_finalization(self):
        for binding in (COMMIT, CANCEL):
            for case in ('replay', 'discover', 'base', 'wrong-tip', 'direction', 'head', 'final', 'skip', 'end',
                         'head-payload', 'final-payload'):
                with self.subTest(kind=binding['operationKind'], case=case):
                    ledger = self.history(binding)
                    owner, grant, _, gate = self.start(binding, ledger)
                    if case in ('head', 'final', 'skip', 'end', 'head-payload', 'final-payload'):
                        read(gate, binding, 0)
                    if case in ('final', 'end', 'final-payload'):
                        read(gate, binding, 1)
                    count = len(ledger.entries)
                    with self.assertRaises(RuntimeError):
                        if case == 'end':
                            owner.respond(end(grant), IDENTITY, LIVE)
                        elif case in ('head', 'final'):
                            read(gate, binding, 1 if case == 'head' else 2, state='UNCERTAIN')
                        elif case in ('head-payload', 'final-payload'):
                            read(gate, binding, 1 if case == 'head-payload' else 2, previousCommitment='e'*64)
                        elif case == 'direction':
                            read(gate, binding, 0, state='CANCELLED' if binding == COMMIT else 'CONFIRMED')
                        else:
                            denied = {'replay': rpc(4) if binding == CANCEL else attempt(2, AUTH),
                                      'discover': rpc(0), 'base': rpc(1), 'skip': rpc(7),
                                      'wrong-tip': rpc(5, nextCommitment='e'*64)}
                            method, _, body, _ = denied[case]
                            gate.authorize(method, body, IDENTITY, LIVE)
                    if case not in ('head', 'final', 'direction'):
                        self.assertEqual(len(ledger.entries), count)
                    self.revoked(owner)

    def test_later_reservation_refused_at_attach_or_between_reads(self):
        for point in ('attach', 'read', 'end'):
            with self.subTest(point=point):
                ledger = self.history(COMMIT, phase='observed')
                owner, grant = begin(COMMIT)
                cap = attach(owner, grant, COMMIT)
                if point != 'attach':
                    gate = OwnerLedgerDispatch(cap, V2, ledger)
                    read(gate, COMMIT, 0)
                    if point == 'end':
                        read(gate, COMMIT, 1)
                        read(gate, COMMIT, 2)
                payload = dict(BASE, **CURRENT, operationId=LOGOUT)
                body = wire(dict(protocol='POSTA_AUTHORITY_RPC_V2', requestId=str(uuid4()),
                                 identity=AUTHORITY, payload=payload))
                persist_attempt(ledger, ('reserve', None, body, None))
                with self.assertRaises(RuntimeError):
                    if point == 'attach':
                        OwnerLedgerDispatch(cap, V2, ledger)
                    elif point == 'end':
                        owner.respond(end(grant), IDENTITY, LIVE)
                    else:
                        read(gate, COMMIT, 1)
                self.revoked(owner)
