import base64
import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/verify-isolated-s3-sqlite.py'
SPEC = importlib.util.spec_from_file_location('verify_s3_snapshot', SCRIPT)
module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(module)


def crc(data):
    value = module.MASK
    for byte in data:
        value = module.TABLE[(value ^ byte) & 0xff] ^ (value >> 8)
    return (value ^ module.MASK).to_bytes(8, 'big')


class BackupCheck(unittest.TestCase):
    def test_standard_crc_vector(self):
        self.assertEqual(crc(b'123456789').hex(), 'ae8b14860a799888')

    def test_standalone_copy_and_failures(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'backup.sqlite'
            with closing(sqlite3.connect(path)) as db, db:
                db.execute('CREATE TABLE contact(id INTEGER PRIMARY KEY, private TEXT)')
                db.execute('INSERT INTO contact VALUES(?,?)', (1, 'never-print-this'))
            checksum = base64.b64encode(crc(path.read_bytes())).decode()
            def run(source, expected):
                return subprocess.run([sys.executable, str(SCRIPT), str(source), expected], text=True, capture_output=True, check=False)
            good = run(path, checksum)
            self.assertEqual(good.returncode, 0)
            report = json.loads(good.stdout)
            self.assertTrue(report['checksum_matches'])
            self.assertEqual(report['sqlite_integrity'], 'ok')
            self.assertFalse(report['production_restore_authorized'])
            self.assertNotIn('never-print-this', good.stdout + good.stderr)
            bad = run(path, base64.b64encode(bytes(8)).decode())
            self.assertNotEqual(bad.returncode, 0)
            self.assertNotIn('never-print-this', bad.stdout + bad.stderr)
            symlink = Path(directory) / 'link.sqlite'
            symlink.symlink_to(path)
            self.assertNotEqual(run(symlink, checksum).returncode, 0)
            Path(str(path) + '-wal').touch()
            self.assertNotEqual(run(path, checksum).returncode, 0)

    def test_host_wrapper_checks_version_before_opening(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            snapshot = root / 'fixture.sqlite'
            with closing(sqlite3.connect(snapshot)) as db, db:
                db.execute('CREATE TABLE fixture(id INTEGER PRIMARY KEY)')
            checksum = base64.b64encode(crc(snapshot.read_bytes())).decode()
            wrapper = (SCRIPT.parent / 'posta-host-verify-s3-backup.sh').read_text().replace('gugugDridM8=', checksum)
            script = root / 'wrapper.sh'
            script.write_text(wrapper)
            executable = root / 'aws'
            executable.write_text('#!/bin/bash\ncp "$POSTA_FIXTURE_SOURCE" "${@: -1}"\nprintf \'%s\\n\' "$POSTA_FIXTURE_METADATA"\n')
            executable.chmod(0o700)
            env = {**os.environ, 'PATH': f'{root}:{os.environ["PATH"]}', 'POSTA_FIXTURE_SOURCE': str(snapshot),
                   'POSTA_FIXTURE_METADATA': json.dumps({'VersionId': 'Qh75f1S5tEAXKbx8lSpmhE1LShrpMKow', 'ChecksumCRC64NVME': checksum, 'ChecksumType': 'FULL_OBJECT'})}
            good = subprocess.run(['bash', str(script)], env=env, text=True, capture_output=True, check=False)
            self.assertEqual(good.returncode, 0, good.stderr)
            self.assertTrue(json.loads(good.stdout)['checksum_matches'])
            env['POSTA_FIXTURE_METADATA'] = json.dumps({'VersionId': 'wrong', 'ChecksumCRC64NVME': checksum})
            bad = subprocess.run(['bash', str(script)], env=env, text=True, capture_output=True, check=False)
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn('no database opened', bad.stderr)

    def test_checksum_valido_nao_aprova_banco_invalido_ou_referencia_orfa(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            invalid = root / 'invalid.sqlite'
            invalid.write_bytes(b'not-a-sqlite-database')
            orphan = root / 'orphan.sqlite'
            with closing(sqlite3.connect(orphan)) as db, db:
                db.executescript('PRAGMA foreign_keys=OFF; CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(parent INTEGER REFERENCES parent(id)); INSERT INTO child VALUES(42);')
            for item in (invalid, orphan):
                checksum = base64.b64encode(crc(item.read_bytes())).decode()
                result = subprocess.run([sys.executable, str(SCRIPT), str(item), checksum], text=True, capture_output=True, check=False)
                self.assertNotEqual(result.returncode, 0)
                report = json.loads(result.stdout)
                self.assertEqual(report['sqlite_integrity'], 'unknown')
                self.assertFalse(report['production_restore_authorized'])
                self.assertNotIn('42', result.stdout + result.stderr)


if __name__ == '__main__':
    unittest.main()
