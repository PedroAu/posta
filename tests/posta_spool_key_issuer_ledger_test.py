import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('issuer_ledger', ROOT / 'scripts/posta_spool_key_issuer_ledger.py')
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)


class IssuerLedgerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Actual pure builder, synthetic randomly generated material only. The
        # pipe stays inside the test process; no key bytes enter test output.
        program = """
import { createSpoolKeyReservationFixture } from './tests/helpers/spool-key-reservation-fixture.mjs';
import { buildOperationalSpoolKeyReservation } from './server/intake/operational-spool-key-reservation.mjs';
const f=createSpoolKeyReservationFixture();
const plan=buildOperationalSpoolKeyReservation(f.input);
process.stdout.write(JSON.stringify({plan,keys:Object.fromEntries(Object.entries(f.keys).map(([k,v])=>[k,v.toString('hex')]))}));
"""
        value = json.loads(subprocess.check_output(['node', '--input-type=module', '-e', program], cwd=ROOT))
        cls.materials = {key: bytes.fromhex(value) for key, value in value['keys'].items()}
        plan = value['plan']
        cls.op = '00000000-0000-4000-8000-000000000001'
        cls.intent = dict(protocol='POSTA_SPOOL_KEY_ISSUER_INTENT_V1', operationId=cls.op,
                          configurationSha256='a' * 64, operationDigest=plan['operationDigest'],
                          transactionBody=json.dumps(plan['transaction'], separators=(',', ':')),
                          materialSha256={key: hashlib.sha256(value).hexdigest() for key, value in cls.materials.items()})
        cls.raw = p.canonical(cls.intent)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name)
        os.chmod(self.path, 0o700)
        self.fd = os.open(self.path, os.O_RDONLY | os.O_DIRECTORY)
        self.ledger = p.IssuerLedger(self.fd, os.getuid(), os.getgid(), str(self.path))

    def tearDown(self):
        self.ledger.close()
        os.close(self.fd)
        self.tmp.cleanup()

    def reopen(self):
        self.ledger.close()
        self.ledger = p.IssuerLedger(self.fd, os.getuid(), os.getgid(), str(self.path))

    def test_exact_real_builder_bytes_and_inode_survive_reopen_without_redispatch(self):
        first = self.ledger.prepare(self.raw, self.materials)
        identities = {path.name: path.stat().st_ino for path in self.path.iterdir()}
        self.assertFalse(first['materialWritePermitted'])
        self.assertFalse(first['authorityCurrent'])
        self.assertEqual(self.ledger.begin_dispatch(self.op), self.intent['transactionBody'].encode())
        self.reopen()
        self.assertEqual(self.ledger.prepare(self.raw, self.materials), first)
        self.assertIsNone(self.ledger.begin_dispatch(self.op))
        self.assertTrue(all((self.path / name).stat().st_ino == ino for name, ino in identities.items()))

    def test_nested_mutation_and_wrong_material_never_reach_durable_intent(self):
        body = json.loads(self.intent['transactionBody'])
        body['TransactItems'].reverse()
        changed = dict(self.intent, transactionBody=json.dumps(body, separators=(',', ':')))
        with self.assertRaises(RuntimeError):
            self.ledger.prepare(p.canonical(changed), self.materials)
        wrong = dict(self.materials, payload=b'\x00' * 32)
        forged = dict(self.intent, materialSha256={key: hashlib.sha256(value).hexdigest() for key, value in wrong.items()})
        with self.assertRaises(RuntimeError):
            self.ledger.prepare(p.canonical(forged), wrong)
        self.assertFalse((self.path / (self.op + '.intent.json')).exists())

    def test_same_bytes_foreign_inode_is_rejected_after_sealing(self):
        self.ledger.prepare(self.raw, self.materials)
        target = self.path / (self.op + '.payload.key')
        replacement = self.path / 'replacement'
        replacement.write_bytes(self.materials['payload'])
        replacement.chmod(0o400)
        replacement.replace(target)
        with self.assertRaises(RuntimeError):
            self.ledger.inspect(self.op)
        with self.assertRaises(RuntimeError):
            self.ledger.prepare(self.raw, self.materials)

    def test_partial_file_after_crash_is_preserved_and_never_regenerated(self):
        self.ledger._write_once(self.op + '.intent.json', self.raw)
        target = self.path / (self.op + '.dedup.key')
        target.write_bytes(self.materials['dedup'][:17])
        target.chmod(0o400)
        before = target.stat().st_ino
        self.reopen()
        with self.assertRaises(RuntimeError):
            self.ledger.prepare(self.raw, self.materials)
        self.assertEqual(target.stat().st_ino, before)
        self.assertEqual(target.read_bytes(), self.materials['dedup'][:17])
        self.assertFalse((self.path / (self.op + '.dispatch.json')).exists())

    def test_plan_only_crash_resumes_same_bytes_and_refuses_different_plan(self):
        self.ledger._write_once(self.op + '.intent.json', self.raw)
        self.reopen()
        with self.assertRaises(RuntimeError):
            self.ledger.prepare(p.canonical(dict(self.intent, configurationSha256='b' * 64)), self.materials)
        self.assertEqual(self.ledger.prepare(self.raw, self.materials)['operationId'], self.op)

    def test_fsync_failure_never_returns_dispatch_and_restart_observes_only(self):
        self.ledger.prepare(self.raw, self.materials)
        original = p.os.fsync
        calls = []
        def fail_first(fd):
            calls.append(fd)
            if len(calls) == 1:
                raise OSError('synthetic fsync failure')
            original(fd)
        with patch.object(p.os, 'fsync', side_effect=fail_first), self.assertRaises(OSError):
            self.ledger.begin_dispatch(self.op)
        self.reopen()
        self.assertIsNone(self.ledger.begin_dispatch(self.op))

    def test_symlink_hardlink_permissions_and_lock_replacement_fail(self):
        self.ledger.prepare(self.raw, self.materials)
        target = self.path / (self.op + '.payload.key')
        os.link(target, self.path / 'alias')
        with self.assertRaises(RuntimeError):
            self.ledger.inspect(self.op)
        (self.path / 'alias').unlink()
        target.chmod(0o600)
        with self.assertRaises(RuntimeError):
            self.ledger.inspect(self.op)
        target.chmod(0o400)
        old = self.path / 'old'
        target.rename(old)
        target.symlink_to(old)
        with self.assertRaises(OSError):
            self.ledger.inspect(self.op)
        (self.path / 'issuer.lock').unlink()
        (self.path / 'issuer.lock').touch(mode=0o600)
        with self.assertRaises(RuntimeError):
            self.ledger._check()

    def test_second_process_cannot_dispatch_under_first_lock(self):
        program = """import importlib.util,os,sys
spec=importlib.util.spec_from_file_location('issuer',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
fd=os.open(sys.argv[2],os.O_RDONLY|os.O_DIRECTORY)
try:
 m.IssuerLedger(fd,os.getuid(),os.getgid())
except BlockingIOError:
 sys.exit(0)
sys.exit(3)
"""
        result = subprocess.run(['python3', '-B', '-c', program, str(ROOT / 'scripts/posta_spool_key_issuer_ledger.py'), str(self.path)], capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 0)
        self.assertFalse(result.stdout)


if __name__ == '__main__':
    unittest.main()
