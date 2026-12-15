"""Story 1.1. Synthetic S3 responses only, with disposable SQLite fixtures."""
import base64
import hashlib
import importlib.util
import sqlite3
import tempfile
import time
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import Mock, patch


def load_script(name):
    path = Path(__file__).resolve().parents[1] / 'scripts' / (name + '.py')
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


restore = load_script('isolated_backup_restore')
verifier = load_script('verify-isolated-s3-sqlite')


def checksum(data):
    crc = verifier.MASK
    for byte in data:
        crc = verifier.TABLE[(crc ^ byte) & 255] ^ (crc >> 8)
    return base64.b64encode((crc ^ verifier.MASK).to_bytes(8, 'big')).decode()


class IsolatedRestore(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.base = self.root / 'staging'
        self.base.mkdir()
        self.fixture = self.root / 'fixture.sqlite'
        with closing(sqlite3.connect(self.fixture)) as db, db:
            db.executescript('''
                CREATE TABLE parent(id INTEGER PRIMARY KEY);
                CREATE TABLE child(ref INTEGER REFERENCES parent(id));
                INSERT INTO parent VALUES(1);
                INSERT INTO child VALUES(1);
            ''')
        self.pin = dict(key='backups/posta-20000101T000000Z.sqlite', version='synthetic',
                        expires=time.time() + 600, objects=2, schema=restore.catalog(self.fixture)[1])
        self.prepare(self.fixture.read_bytes())
        self.calls = []
        self.inspect = Mock(wraps=verifier.inspect_copy)
        self.denied = False

    def prepare(self, data):
        self.data = data
        self.pin.update(size=len(data), crc=checksum(data))
        self.head = dict(VersionId=self.pin['version'], ContentLength=len(data),
                         ChecksumCRC64NVME=self.pin['crc'], ChecksumType='FULL_OBJECT',
                         ServerSideEncryption='AES256', ETag='"' + 'a' * 32 + '"')
        self.get = self.head.copy()

    def fetch(self, root, action, args, output=None, allow_denied=False):
        self.assertEqual(root.parent, self.base)
        self.assertEqual(root.stat().st_mode & 0o077, 0)
        options = dict(zip(args[::2], args[1::2]))
        self.assertEqual(options['--key'], self.pin['key'])
        self.assertEqual(options['--checksum-mode'], 'ENABLED')
        self.calls.append((action, options.get('--version-id')))
        if action == 'head-object':
            self.assertIsNone(output)
            return None if self.denied and allow_denied else self.head
        self.assertEqual(action, 'get-object')
        self.assertEqual(options['--if-match'], self.head['ETag'])
        self.assertEqual(output.parent, root)
        self.assertFalse(output.exists())
        output.write_bytes(self.data)
        return self.get

    def run_restore(self):
        # Any accidental invocation of an external CLI must fail locally.
        with patch.object(restore.subprocess, 'run', side_effect=AssertionError('unexpected CLI')):
            try:
                return restore.restore(self.pin, verifier.copy_checked, self.inspect,
                                       base=self.base, fetch=self.fetch)
            finally:
                self.assertEqual(list(self.base.iterdir()), [])

    def test_exact_version_one_conditional_get_and_cleanup(self):
        result = self.run_restore()
        self.assertEqual(self.calls, [('head-object', 'synthetic'), ('get-object', 'synthetic')])
        self.inspect.assert_called_once()
        self.assertEqual(result['sha256'], hashlib.sha256(self.data).hexdigest())
        self.assertEqual(result['sqliteIntegrity'], 'ok')
        self.assertEqual(result['foreignKeyViolations'], 0)
        self.assertEqual(result['catalogObjects'], 2)
        for flag in ('requestedVersionId', 'conditionalGet', 'versionMatch', 'checksumMatch',
                     'catalogMatchV0', 'restoredCopyMatch', 'temporaryDirectoryRemoved'):
            self.assertIs(result[flag], True)
        for flag in ('productionChanged', 'migrationSourceEligible', 'sendPermitted'):
            self.assertIs(result[flag], False)

    def test_expired_before_head(self):
        self.pin['expires'] = 0
        with self.assertRaises(ValueError):
            self.run_restore()
        self.assertEqual(self.calls, [])

    def test_wrong_head_stops_before_get(self):
        for override in (dict(VersionId='other'), dict(ChecksumCRC64NVME='AAAAAAAAAAA='),
                         dict(ChecksumType='COMPOSITE'), dict(ServerSideEncryption='aws:kms'),
                         dict(ContentLength=1), dict(DeleteMarker=True)):
            with self.subTest(override=override):
                self.calls.clear()
                self.head = dict(self.get, **override)
                with self.assertRaises(ValueError):
                    self.run_restore()
                self.assertEqual(self.calls, [('head-object', 'synthetic')])
                self.inspect.assert_not_called()

    def test_changed_get_metadata_stops_before_sqlite(self):
        for override in (dict(VersionId='other'), dict(ETag='"' + 'b' * 32 + '"'),
                         dict(ChecksumCRC64NVME=None), dict(ContentLength=1)):
            with self.subTest(override=override):
                self.calls.clear()
                self.get = dict(self.head, **override)
                with self.assertRaises(ValueError):
                    self.run_restore()
                self.assertEqual(self.calls, [('head-object', 'synthetic'), ('get-object', 'synthetic')])
                self.inspect.assert_not_called()

    def test_changed_bytes_same_size_and_metadata_fail_crc(self):
        self.data = self.data[:-1] + bytes([self.data[-1] ^ 1])
        with self.assertRaisesRegex(ValueError, 'checksum mismatch'):
            self.run_restore()
        self.inspect.assert_not_called()

    def test_truncated_body_rejected(self):
        self.data = self.data[:-1]
        with self.assertRaises(ValueError):
            self.run_restore()
        self.inspect.assert_not_called()

    def test_orphan_rejected_even_with_matching_crc_and_schema(self):
        with closing(sqlite3.connect(self.fixture)) as db, db:
            db.execute('PRAGMA foreign_keys=OFF')
            db.execute('DELETE FROM parent')
        self.prepare(self.fixture.read_bytes())
        with self.assertRaisesRegex(ValueError, 'foreign key check failed'):
            self.run_restore()
        self.inspect.assert_called_once()

    def test_changed_catalog_same_count_and_matching_crc(self):
        with closing(sqlite3.connect(self.fixture)) as db, db:
            db.execute('ALTER TABLE child ADD COLUMN extra TEXT')
        self.prepare(self.fixture.read_bytes())
        with self.assertRaises(ValueError):
            self.run_restore()
        self.inspect.assert_called_once()

    def test_wrong_catalog_count(self):
        self.pin['objects'] += 1
        with self.assertRaises(ValueError):
            self.run_restore()
        self.inspect.assert_called_once()

    def test_expired_after_head_stops_before_get(self):
        self.pin['expires'] = 200
        with patch.object(restore.time, 'time', side_effect=[100, 201]):
            with self.assertRaises(ValueError):
                self.run_restore()
        self.assertEqual(self.calls, [('head-object', 'synthetic')])
        self.inspect.assert_not_called()

    def test_denied_version_stops_by_default(self):
        self.denied = True
        with self.assertRaises(ValueError):
            self.run_restore()
        self.assertEqual(self.calls, [('head-object', 'synthetic')])
        self.inspect.assert_not_called()

    def test_current_version_must_match_before_conditional_get(self):
        self.denied = True
        self.pin['allow_conditional'] = True
        self.head['VersionId'] = 'other'
        with self.assertRaises(ValueError):
            self.run_restore()
        self.assertEqual(self.calls, [('head-object', 'synthetic'), ('head-object', None)])
        self.inspect.assert_not_called()

    def test_current_version_fallback_still_requires_exact_response(self):
        self.denied = True
        self.pin['allow_conditional'] = True
        self.get['VersionId'] = 'other'
        with self.assertRaises(ValueError):
            self.run_restore()
        self.assertEqual(self.calls, [('head-object', 'synthetic'), ('head-object', None),
                                      ('get-object', None)])
        self.inspect.assert_not_called()

    def test_current_version_fallback_is_reported(self):
        self.denied = True
        self.pin['allow_conditional'] = True
        result = self.run_restore()
        self.assertIs(result['requestedVersionId'], False)
        self.assertIs(result['versionMatch'], True)
        self.assertEqual(self.calls, [('head-object', 'synthetic'), ('head-object', None),
                                      ('get-object', None)])


if __name__ == '__main__':
    unittest.main()
