import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
import uuid
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('succession_ledger', Path(__file__).resolve().parents[1] / 'scripts/posta_generation_ledger.py')
ledger = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ledger)
proof_spec = importlib.util.spec_from_file_location('succession_ingress_proof', Path(__file__).resolve().parents[1] / 'scripts/posta_ingress_proof.py')
proof = importlib.util.module_from_spec(proof_spec)
proof_spec.loader.exec_module(proof)


class SuccessionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name)
        self.fd = os.open(self.path, os.O_RDONLY | os.O_DIRECTORY)
        self.boot, self.generation = str(uuid.uuid4()), str(uuid.uuid4())
        ledger._record_at(self.fd, self.generation, 'a'*32, self.boot)
        self.original = (self.path/'generation.dirty').read_bytes()
        self.request = dict(version=1, protocol='POSTA_SUPERVISOR_SUCCESSION_REQUEST_V1', requestId=str(uuid.uuid4()),
            predecessorSha256=hashlib.sha256(self.original).hexdigest(), installationId='installation', storeId='main',
            generationId='new-generation', epochId='new-epoch', mainDev='1', mainIno='2', mainAnchorSha256='b'*64,
            releaseSelectionSha256='c'*64, authorityAnchorSha256='d'*64, selectionSha256='e'*64,
            migrationSealSha256='f'*64, handoverSha256='1'*64, finalizationEvidenceSha256='2'*64, policyVersion='policy',
            predecessorGenerationId='old-generation', predecessorEpochId='old-epoch', recoveryClaimSha256=None, recoveryResultSha256=None)

    def tearDown(self):
        os.close(self.fd)
        self.tmp.cleanup()

    def claim(self, request=None, invocation=None):
        return ledger._claim_recovery_at(self.fd, ledger._canonical(request or self.request), str(uuid.uuid4()), invocation or uuid.uuid4().hex, self.boot, owner=os.getuid(), _succession=True)

    def recover(self, request, predecessor):
        raw = {key: request[key] for key in ledger._RECOVERY_REQUEST_FIELDS}
        raw.update(protocol='POSTA_SUPERVISOR_RECOVERY_REQUEST_V1', requestId=str(uuid.uuid4()), predecessorSha256=predecessor)
        return ledger._claim_recovery_at(self.fd, ledger._canonical(raw), str(uuid.uuid4()), uuid.uuid4().hex, self.boot, owner=os.getuid())

    def test_ingress_marker_rejects_nan_and_duplicate_keys(self):
        tip = '3'*64
        good = {'protocol': 'POSTA_INGRESS_PROOF_V1', 'kind': 'open', 'ledgerTipSha256': tip}
        self.assertEqual(ledger._validate_ingress_marker(ledger._canonical(good), tip, True), good)
        for raw in (b'{"kind":"open","kind":"open","ledgerTipSha256":"' + tip.encode() + b'","protocol":"POSTA_INGRESS_PROOF_V1"}\n',
                    b'{"kind":"open","ledgerTipSha256":"' + tip.encode() + b'","n":NaN,"protocol":"POSTA_INGRESS_PROOF_V1"}\n',
                    b'{"kind":"open","ledgerTipSha256":"' + tip.encode() + b'","n":Infinity,"protocol":"POSTA_INGRESS_PROOF_V1"}\n',
                    b'{"kind":"open","ledgerTipSha256":"' + tip.encode() + b'","n":-Infinity,"protocol":"POSTA_INGRESS_PROOF_V1"}\n'):
            with self.assertRaises(ledger.LedgerUnavailable):
                ledger._validate_ingress_marker(raw, tip, True)

    def test_normal_claim_preserves_dirty_and_cannot_masquerade_as_recovery(self):
        pin = self.claim()
        try:
            self.assertTrue(pin.check())
            self.assertFalse(hasattr(pin, 'record_result'))
            self.assertEqual((self.path/'generation.dirty').read_bytes(), self.original)
            with self.assertRaises(ledger.LedgerUnavailable): self.claim()
            with self.assertRaises(ledger.LedgerUnavailable): ledger.validate_recovery_request(ledger._canonical(self.request))
            with self.assertRaises(ledger.LedgerUnavailable): self.claim({**self.request, 'requestId':str(uuid.uuid4()), 'predecessorSha256':pin.claim_sha256})
        finally: pin.close()
        with self.assertRaises(ledger.LedgerUnavailable): pin.check()

    def test_recovery_result_links_next_generation_and_reopen_validates_whole_lineage(self):
        first = self.claim()
        recovery = self.recover(self.request, first.claim_sha256)
        try:
            with self.assertRaises(ledger.LedgerUnavailable): first.check()
            next_request = {**self.request, 'requestId':str(uuid.uuid4()), 'predecessorSha256':recovery.claim_sha256,
                'predecessorGenerationId':'new-generation','predecessorEpochId':'new-epoch', 'generationId':'third-generation','epochId':'third-epoch',
                'recoveryClaimSha256':recovery.claim_sha256, 'recoveryResultSha256':'0'*64}
            with self.assertRaises(ledger.LedgerUnavailable): self.claim(next_request)
            recovery.record_result('reconcile-committed','reconciled')
            result = (self.path/f'recovery-{recovery.claim_sha256}.result.json').read_bytes()
            next_request['recoveryResultSha256'] = hashlib.sha256(result).hexdigest()
            with self.assertRaises(ledger.LedgerUnavailable): self.claim({**next_request,'generationId':'old-generation'})
            third = self.claim(next_request)
            try:
                self.assertTrue(third.check())
                files, tip, _, _ = ledger._recovery_chain_at(self.fd, os.getuid())
                self.assertEqual(tip, third.claim_sha256)
                self.assertEqual(len([name for name in files if name.endswith('.claim.json')]),3)
                with self.assertRaises(ledger.LedgerUnavailable): recovery.check()
            finally: third.close()
        finally: first.close(); recovery.close()

    def test_failure_marker_requires_a_reconciled_result_not_barrier(self):
        ledger._reconciliation_at(self.fd,self.generation,'a'*32,self.boot,'supervisor_failure',owner=os.getuid())
        with self.assertRaises(ledger.LedgerUnavailable): self.claim()
        old = {**self.request,'generationId':'old-generation','epochId':'old-epoch'}
        recovery = self.recover(old,self.request['predecessorSha256'])
        try:
            recovery.record_result('recovery-barrier','barrier-installed')
            result=(self.path/f'recovery-{recovery.claim_sha256}.result.json').read_bytes()
            with self.assertRaises(ledger.LedgerUnavailable): self.claim({**self.request,'predecessorSha256':recovery.claim_sha256,'recoveryClaimSha256':recovery.claim_sha256,'recoveryResultSha256':hashlib.sha256(result).hexdigest()})
        finally: recovery.close()

    def test_fsync_crash_keeps_claim_and_closes_retry(self):
        for call in (1,2):
            with self.subTest(fsync=call):
                count=0
                original=ledger.os.fsync
                def sync(fd):
                    nonlocal count
                    count+=1
                    if count==call: raise OSError('injected durability uncertainty')
                    return original(fd)
                with patch.object(ledger.os,'fsync',side_effect=sync):
                    with self.assertRaises(ledger.LedgerUnavailable): self.claim()
                self.assertEqual((self.path/'generation.dirty').read_bytes(),self.original)
                with self.assertRaises(ledger.LedgerUnavailable): self.claim()
                # A separate contained fixture for the next interruption point.
                if call==1:
                    self.tearDown(); self.setUp()

    def test_predecessor_drift_and_invocation_replay_refused(self):
        with self.assertRaises(ledger.LedgerUnavailable): self.claim(invocation='a'*32)
        pin=self.claim()
        try:
            (self.path/'generation.dirty').rename(self.path/'preserved-original')
            (self.path/'generation.dirty').write_bytes(self.original)
            (self.path/'generation.dirty').chmod(0o600)
            with self.assertRaises(ledger.LedgerUnavailable): pin.check()
        finally: pin.close()

    def test_normal_and_recovery_processes_share_one_exclusive_successor_slot(self):
        children=[]
        for mode in ('normal','recovery'):
            pid=os.fork()
            if pid==0:
                try:
                    pin=self.claim() if mode=='normal' else self.recover(self.request,self.request['predecessorSha256'])
                    pin.close();os._exit(0)
                except (ledger.LedgerUnavailable,OSError):os._exit(1)
            children.append(pid)
        outcomes=[os.waitstatus_to_exitcode(os.waitpid(pid,0)[1]) for pid in children]
        self.assertEqual(sorted(outcomes),[0,1])
        self.assertEqual(len(list(self.path.glob('recovery-*.claim.json'))),1)
        ledger._recovery_chain_at(self.fd,os.getuid())

    def marker(self, tip, kind='open'):
        record = proof.open_record(installation_id='installation', generation_id='new-generation', epoch_id='new-epoch',
            local_generation=str(uuid.uuid4()), boot_id=self.boot, supervisor_invocation_id='a'*32, release_sha256='c'*64,
            ledger_tip_sha256=tip, main_dev='1', main_ino='2', previous_record_sha256=None)
        if kind == 'seal':
            record = {**record, 'kind': 'seal', 'coverage': 'complete', 'receiverSocket': 'inactive'}
        return proof.canonical(record)

    def test_ingress_open_marker_is_exclusive_bound_to_its_claim_and_survives_reopen(self):
        pin = self.claim()
        try:
            with self.assertRaises(ledger.LedgerUnavailable): pin.record_ingress_open(self.marker('2'*64))
            with self.assertRaises(ledger.LedgerUnavailable): pin.record_ingress_open(self.marker(pin.claim_sha256, 'seal'))
            raw = self.marker(pin.claim_sha256)
            self.assertTrue(pin.record_ingress_open(raw))
            self.assertTrue(pin.check())
            path = self.path/f'recovery-{pin.claim_sha256}.ingress.json'
            self.assertEqual((path.read_bytes(), path.stat().st_mode & 0o777), (raw, 0o600))
            with self.assertRaises(ledger.LedgerUnavailable): pin.record_ingress_open(raw)
            files, tip, _, _ = ledger._recovery_chain_at(self.fd, os.getuid())
            self.assertEqual((tip, ledger._latest_ingress_marker(files)), (pin.claim_sha256, raw))
            self.assertEqual((self.path/'generation.dirty').read_bytes(), self.original)
        finally: pin.close()
        recovery = self.recover(self.request, pin.claim_sha256)
        try:
            with self.assertRaises(ledger.LedgerUnavailable): recovery.record_ingress(self.marker(recovery.claim_sha256, 'seal'))
            self.assertFalse((self.path/f'recovery-{recovery.claim_sha256}.ingress.json').exists())
            files, tip, _, _ = ledger._recovery_chain_at(self.fd, os.getuid())
            self.assertEqual((tip, ledger._latest_ingress_marker(files)), (recovery.claim_sha256, raw))
        finally: recovery.close()

    def test_chain_refuses_misbound_markers_and_accepts_only_seal_after_recovery(self):
        pin = self.claim(); pin.close()
        def place(name, raw):
            (self.path/name).write_bytes(raw); (self.path/name).chmod(0o600)
        name = f'recovery-{pin.claim_sha256}.ingress.json'
        for raw in (self.marker(pin.claim_sha256, 'seal'), self.marker('2'*64), self.marker(pin.claim_sha256)[:-1],
                    self.marker(pin.claim_sha256).replace(b'"kind"', b'"kind" ', 1)):
            with self.subTest(raw=raw[:30]):
                place(name, raw)
                with self.assertRaises(ledger.LedgerUnavailable): ledger._recovery_chain_at(self.fd, os.getuid())
                (self.path/name).unlink()
        place('recovery-' + '3'*64 + '.ingress.json', self.marker('3'*64))
        with self.assertRaises(ledger.LedgerUnavailable): ledger._recovery_chain_at(self.fd, os.getuid())
        (self.path/('recovery-' + '3'*64 + '.ingress.json')).unlink()
        recovery = self.recover(self.request, pin.claim_sha256); recovery.close()
        place(f'recovery-{recovery.claim_sha256}.ingress.json', self.marker(recovery.claim_sha256))
        with self.assertRaises(ledger.LedgerUnavailable): ledger._recovery_chain_at(self.fd, os.getuid())
        seal = self.marker(recovery.claim_sha256, 'seal')
        place(f'recovery-{recovery.claim_sha256}.ingress.json', seal)
        files, tip, _, _ = ledger._recovery_chain_at(self.fd, os.getuid())
        self.assertEqual((tip, ledger._latest_ingress_marker(files)), (recovery.claim_sha256, seal))


if __name__=='__main__':unittest.main()
