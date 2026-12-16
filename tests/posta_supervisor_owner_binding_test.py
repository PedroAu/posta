"""Authenticated binding in a synthetic, private supervisor ledger."""
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from scripts.posta_supervisor_owner_binding import BoundOwnerLedgerDispatch as Bound
from tests.posta_supervisor_owner_dispatch_test import LOGOUT, start
from tests.posta_supervisor_owner_recovery_test import (
    AUTH, AUTHORITY, BINDING, IDENTITY, LIVE, V2, anchor, attach, attempt, before, begin, rpc, wire,
)


class OwnerBindingTests(TestCase):
    def create(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = Path(tmp.name).resolve() / 'journal'
        self.params = (path, dict(anchor(), **AUTHORITY), b'k' * 32)
        ledger = V2.DurableDispatchLedger.provision(*self.params)
        self.addCleanup(ledger.close)
        owner, _, cap = start(AUTH)
        return owner, ledger, Bound(cap, V2, ledger)

    def reserve(self):
        owner, ledger, gate = self.create()
        for step in (0, 1):
            method, _, body, reply = attempt(step, AUTH)
            self.assertTrue(gate.authorize(method, body, IDENTITY, LIVE))
            self.assertEqual(gate.finish(wire(reply), IDENTITY, LIVE), wire(reply))
        seal, = ledger.path.parent.glob('.owner-*')
        self.assertEqual(seal.stat().st_mode & 0o777, 0o400)
        ledger.close()
        owner.close()
        reopened = V2.DurableDispatchLedger(*self.params)
        self.addCleanup(reopened.close)
        return seal, reopened

    def test_fresh_recovery_requires_the_original_domain_digest(self):
        _, ledger = self.reserve()
        fake = dict(BINDING, requestDigest='c' * 64)
        self.assertNotEqual(fake, BINDING)
        owner, grant = begin(fake)
        cap = attach(owner, grant, binding=fake)
        with self.assertRaises(RuntimeError):
            Bound(cap, V2, ledger)
        with self.assertRaises(RuntimeError):
            owner.check(IDENTITY, LIVE)
        owner, _, cap = before(0)
        gate = Bound(cap, V2, ledger)
        method, _, body, _ = rpc(0)
        self.assertTrue(gate.authorize(method, body, IDENTITY, LIVE))

    def test_missing_altered_and_aliased_seals_cannot_authorize_recovery(self):
        for case in ('missing', 'modified', 'hardlink', 'symlink', 'permissions'):
            with self.subTest(case=case):
                seal, ledger = self.reserve()
                original = ledger.path.read_bytes()
                other = seal.with_name('other')
                if case == 'missing':
                    seal.unlink()
                elif case == 'modified':
                    seal.chmod(0o600)
                    seal.write_bytes(b'x' * seal.stat().st_size)
                    seal.chmod(0o400)
                elif case == 'hardlink':
                    os.link(seal, other)
                elif case == 'symlink':
                    seal.rename(other)
                    seal.symlink_to(other)
                else:
                    seal.chmod(0o600)
                owner, _, cap = before(0)
                with self.assertRaises(RuntimeError):
                    Bound(cap, V2, ledger)
                self.assertEqual(original, ledger.path.read_bytes())
                with self.assertRaises(RuntimeError):
                    owner.check(IDENTITY, LIVE)

    def test_names_distinguish_login_and_logout_and_collision_leaves_no_attempt(self):
        owner, ledger, gate = self.create()
        other = dict(AUTH, operationId=LOGOUT, action='auth.logout')
        _, _, cap = start(other)
        self.assertEqual(other['operationUuid'], AUTH['operationUuid'])
        self.assertNotEqual(gate._name, Bound(cap, V2, ledger)._name)
        seal = ledger.path.parent / gate._name
        seal.symlink_to('missing')
        original = ledger.path.read_bytes()
        method, _, body, _ = attempt(0, AUTH)
        with self.assertRaises(RuntimeError):
            gate.authorize(method, body, IDENTITY, LIVE)
        self.assertEqual(original, ledger.path.read_bytes())
        self.assertEqual(ledger.entries, [])
        with self.assertRaises(RuntimeError):
            owner.check(IDENTITY, LIVE)

    def test_no_dispatch_on_sync_loss_and_no_unsealed_response(self):
        owner, ledger, gate = self.create()
        method, _, body, reply = attempt(0, AUTH)
        sync = os.fsync
        def fail_on_seal(fd):
            if os.fstat(fd).st_mode & 0o777 == 0o400:
                raise OSError('synthetic sync failure')
            sync(fd)
        with patch('os.fsync', side_effect=fail_on_seal), self.assertRaises(RuntimeError):
            gate.authorize(method, body, IDENTITY, LIVE)
        with self.assertRaises(RuntimeError):
            owner.check(IDENTITY, LIVE)
        self.assertEqual(ledger.entries[0]['phase'], 'PREPARED')
        owner, ledger, gate = self.create()
        self.assertTrue(gate.authorize(method, body, IDENTITY, LIVE))
        seal, = ledger.path.parent.glob('.owner-*')
        seal.unlink()
        with self.assertRaises(RuntimeError):
            gate.finish(wire(reply), IDENTITY, LIVE)
        self.assertEqual(ledger.entries[0]['phase'], 'PREPARED')
        with self.assertRaises(RuntimeError):
            owner.check(IDENTITY, LIVE)
