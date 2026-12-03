import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
import uuid
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('recovery_ledger', Path(__file__).resolve().parents[1] / 'scripts/posta_generation_ledger.py')
ledger = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ledger)


class RecoveryLedgerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name)
        self.fd = os.open(self.path, os.O_RDONLY | os.O_DIRECTORY)
        self.boot = str(uuid.uuid4())
        ledger._record_at(self.fd, str(uuid.uuid4()), 'a' * 32, self.boot)
        self.original = (self.path / 'generation.dirty').read_bytes()
        self.request = dict(version=1, protocol='POSTA_SUPERVISOR_RECOVERY_REQUEST_V1', requestId=str(uuid.uuid4()), predecessorSha256=hashlib.sha256(self.original).hexdigest(), installationId='install', storeId='main', generationId='generation', epochId='epoch', mainDev='1', mainIno='2', mainAnchorSha256='b'*64, releaseSelectionSha256='c'*64, authorityAnchorSha256='d'*64)

    def tearDown(self):
        os.close(self.fd)
        self.tmp.cleanup()

    def claim(self, request=None):
        return ledger._claim_recovery_at(self.fd, ledger._canonical(request or self.request), str(uuid.uuid4()), 'e'*32, self.boot, owner=os.getuid())

    def test_success_preserves_predecessor_and_result_is_immutable(self):
        pin = self.claim()
        try:
            self.assertTrue(pin.check())
            self.assertEqual((self.path/'generation.dirty').read_bytes(), self.original)
            self.assertTrue(pin.record_result('reconcile-committed', 'reconciled'))
            self.assertTrue(pin.record_result('reconcile-committed', 'reconciled'))
            with self.assertRaises(ledger.LedgerUnavailable):
                pin.record_result('reconcile-committed', 'failed')
            with self.assertRaises(ledger.LedgerUnavailable):
                self.claim()
        finally:
            pin.close()

    def test_successor_chain_prevents_branch_and_request_replay(self):
        first = self.claim()
        successor = {**self.request, 'requestId': str(uuid.uuid4()), 'predecessorSha256': first.claim_sha256}
        second = self.claim(successor)
        try:
            self.assertTrue(second.check())
            with self.assertRaises(ledger.LedgerUnavailable): first.check()
            with self.assertRaises(ledger.LedgerUnavailable): self.claim(successor)
            with self.assertRaises(ledger.LedgerUnavailable): self.claim({**successor, 'requestId': self.request['requestId'], 'predecessorSha256': second.claim_sha256})
        finally:
            first.close(); second.close()

    def test_competing_processes_claim_one_successor(self):
        children = []
        for _ in range(2):
            pid = os.fork()
            if pid == 0:
                try:
                    pin = self.claim(); pin.close(); os._exit(0)
                except (ledger.LedgerUnavailable, OSError): os._exit(1)
            children.append(pid)
        results = sorted(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) for pid in children)
        self.assertEqual(results, [0, 1])

    def test_partial_or_uncertain_claim_survives_and_blocks_retry(self):
        with patch.object(ledger.os, 'fsync', side_effect=OSError('sync failed')):
            with self.assertRaises(ledger.LedgerUnavailable): self.claim()
        self.assertEqual(len(list(self.path.glob('recovery-*.claim.json'))), 1)
        with self.assertRaises(ledger.LedgerUnavailable): self.claim()
        self.assertEqual((self.path/'generation.dirty').read_bytes(), self.original)

    def test_partial_write_blocks_chain(self):
        with patch.object(ledger.os, 'write', side_effect=OSError('write failed')):
            with self.assertRaises(ledger.LedgerUnavailable): self.claim()
        with self.assertRaises(ledger.LedgerUnavailable): self.claim()

    def test_predecessor_replacement_is_detected(self):
        pin = self.claim()
        try:
            (self.path/'generation.dirty').rename(self.path/'old-dirty')
            (self.path/'generation.dirty').write_bytes(self.original)
            (self.path/'generation.dirty').chmod(0o600)
            with self.assertRaises(ledger.LedgerUnavailable): pin.check()
        finally: pin.close()

    def test_orphan_or_changed_material_refused(self):
        pin = self.claim()
        try:
            request = {**self.request, 'requestId': str(uuid.uuid4()), 'predecessorSha256': pin.claim_sha256, 'mainIno': '3'}
            with self.assertRaises(ledger.LedgerUnavailable): self.claim(request)
        finally: pin.close()

    def test_result_sync_uncertainty_is_preserved(self):
        pin = self.claim()
        try:
            with patch.object(ledger.os, 'fsync', side_effect=OSError('sync failed')):
                with self.assertRaises(OSError): pin.record_result('reconcile-committed', 'reconciled')
            self.assertTrue((self.path/f'recovery-{pin.claim_sha256}.result.json').exists())
            with self.assertRaises(ledger.LedgerUnavailable): pin.check()
        finally: pin.close()


if __name__ == '__main__': unittest.main()
