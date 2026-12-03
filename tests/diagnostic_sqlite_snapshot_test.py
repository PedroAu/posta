import contextlib
import errno
import importlib.util
import io
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('diagnostic', Path(__file__).resolve().parents[1] / 'scripts/diagnostic_sqlite_snapshot.py')
diagnostic = importlib.util.module_from_spec(spec)
spec.loader.exec_module(diagnostic)


class SnapshotTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir()))
        self.root = Path(self.tmp.name)
        self.source = self.root / 'live.sqlite'
        self.stage = self.root / 'stage'
        self.stage.mkdir(mode=0o700)
        self.conn = sqlite3.connect(self.source)
        self.conn.execute('PRAGMA journal_mode=WAL')
        self.conn.execute('PRAGMA wal_autocheckpoint=0')
        self.conn.execute('CREATE TABLE secret(value TEXT)')
        self.conn.commit()
        self.conn.execute('INSERT INTO secret VALUES(?)', ('private-token-person@example.invalid',))
        self.conn.commit()
        self.budgets = dict(max_seconds=10, max_bytes=1000000, min_free_bytes=0)

    def tearDown(self):
        self.conn.close()
        self.tmp.cleanup()

    def test_committed_wal_snapshot_private_and_restore(self):
        self.assertGreater((self.root / 'live.sqlite-wal').stat().st_size, 0)
        stale = sqlite3.connect(self.source.as_uri() + '?immutable=1', uri=True)
        try:
            with self.assertRaises(sqlite3.OperationalError):
                stale.execute('SELECT value FROM secret').fetchall()
        finally:
            stale.close()
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            result = diagnostic.diagnostic_snapshot(self.source, self.stage, **self.budgets)
        self.assertEqual(stdout.getvalue(), '')
        self.assertNotIn('private-token', json.dumps(result))
        self.assertFalse(result['migrationSourceEligible'])
        self.assertTrue(result['freshnessUnknown'])
        marker = json.loads((self.stage / 'complete.json').read_text())
        self.assertEqual(marker['snapshotSha256'], result['snapshotSha256'])
        self.assertFalse(marker['migrationSourceEligible'])
        self.assertIsNone(result['head'])
        self.assertEqual(result['classification'], 'legacy_schema_unmapped')
        self.assertEqual((self.stage / 'source.sqlite').stat().st_mode & 0o777, 0o444)
        copy = sqlite3.connect((self.stage / 'source.sqlite').as_uri() + '?mode=ro&immutable=1', uri=True)
        restored = sqlite3.connect(self.root / 'restore.sqlite')
        try:
            copy.backup(restored)
            self.assertEqual(restored.execute('SELECT value FROM secret').fetchone()[0], 'private-token-person@example.invalid')
            self.assertEqual(restored.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
        finally:
            restored.close()
            copy.close()

    def test_timeout_space_and_existing_destination_fail_closed(self):
        for override in ({'max_seconds': 1e-12}, {'max_bytes': 1}, {'min_free_bytes': 10**30}):
            with self.assertRaises(diagnostic.DiagnosticUnavailable):
                diagnostic.diagnostic_snapshot(self.source, self.stage, **(self.budgets | override))
            partial = self.stage / 'source.partial'
            if partial.exists(): partial.unlink()
        (self.stage / 'source.partial').symlink_to(self.source)
        with self.assertRaises(diagnostic.DiagnosticUnavailable):
            diagnostic.diagnostic_snapshot(self.source, self.stage, **self.budgets)

    def test_observed_source_replacement_refused(self):
        original = diagnostic._regular
        count = 0
        def replace_on_check(fd):
            nonlocal count
            count += 1
            if count == 2:
                self.source.rename(self.root / 'displaced.sqlite')
                sqlite3.connect(self.source).close()
            return original(fd)
        with mock.patch.object(diagnostic, '_regular', side_effect=replace_on_check):
            with self.assertRaises(diagnostic.DiagnosticUnavailable):
                diagnostic.diagnostic_snapshot(self.source, self.stage, **self.budgets)
        self.assertFalse((self.stage / 'source.sqlite').exists())

    def test_busy_source_fails_closed(self):
        locked = self.root / 'locked.sqlite'
        writer = sqlite3.connect(locked, timeout=0)
        writer.execute('CREATE TABLE records(value TEXT)')
        writer.commit()
        writer.execute('BEGIN EXCLUSIVE')
        writer.execute("INSERT INTO records VALUES('private')")
        try:
            with self.assertRaises(diagnostic.DiagnosticUnavailable):
                diagnostic.diagnostic_snapshot(locked, self.stage, **self.budgets)
            self.assertFalse((self.stage / 'source.sqlite').exists())
        finally:
            writer.rollback()
            writer.close()

    def test_storage_error_refused(self):
        with mock.patch.object(diagnostic.os, 'fsync', side_effect=OSError(errno.ENOSPC, 'sensitive')):
            with self.assertRaises(diagnostic.DiagnosticUnavailable) as error:
                diagnostic.diagnostic_snapshot(self.source, self.stage, **self.budgets)
        self.assertNotIn('sensitive', str(error.exception))
        self.assertFalse((self.stage / 'source.sqlite').exists())

    def test_staging_ancestor_symlink_refused(self):
        link = self.root / 'stage-link'
        link.symlink_to(self.stage, target_is_directory=True)
        with self.assertRaises(diagnostic.DiagnosticUnavailable):
            diagnostic.diagnostic_snapshot(self.source, link, **self.budgets)

    def test_existing_final_refused(self):
        (self.stage / 'source.sqlite').symlink_to(self.source)
        with self.assertRaises(diagnostic.DiagnosticUnavailable):
            diagnostic.diagnostic_snapshot(self.source, self.stage, **self.budgets)
        self.assertTrue((self.stage / 'source.sqlite').is_symlink())

    def test_inspection_failure_never_publishes_final(self):
        original = diagnostic.sqlite3.connect
        def connect(path, *args, **kwargs):
            if 'immutable=1' in str(path):
                raise sqlite3.DatabaseError('sensitive')
            return original(path, *args, **kwargs)
        with mock.patch.object(diagnostic.sqlite3, 'connect', side_effect=connect):
            with self.assertRaises(diagnostic.DiagnosticUnavailable):
                diagnostic.diagnostic_snapshot(self.source, self.stage, **self.budgets)
        self.assertFalse((self.stage / 'source.sqlite').exists())
        self.assertFalse((self.stage / 'complete.json').exists())

    def test_publication_boundaries_never_leave_success_marker(self):
        original_link = diagnostic.os.link
        original_fsync = diagnostic.os.fsync
        for point in ('snapshot-file-fsync', 'snapshot-seal-fsync', 'snapshot-link', 'snapshot-dir-fsync', 'marker-file-fsync', 'marker-seal-fsync', 'marker-link', 'marker-dir-fsync'):
            with self.subTest(point=point):
                stage = self.root / point
                stage.mkdir(mode=0o700)
                links, syncs = [], []
                def link(src, dst, **kwargs):
                    links.append(dst)
                    if (point == 'snapshot-link' and dst == 'source.sqlite') or (point == 'marker-link' and dst == 'complete.json'):
                        raise OSError(errno.EIO, 'sensitive')
                    return original_link(src, dst, **kwargs)
                def fsync(fd):
                    syncs.append(fd)
                    fail_at = {'snapshot-file-fsync': 1, 'snapshot-seal-fsync': 2, 'snapshot-dir-fsync': 3, 'marker-file-fsync': 4, 'marker-seal-fsync': 5, 'marker-dir-fsync': 6}.get(point)
                    if len(syncs) == fail_at:
                        raise OSError(errno.EIO, 'sensitive')
                    return original_fsync(fd)
                with mock.patch.object(diagnostic.os, 'link', side_effect=link), mock.patch.object(diagnostic.os, 'fsync', side_effect=fsync):
                    with self.assertRaises(diagnostic.DiagnosticUnavailable):
                        diagnostic.diagnostic_snapshot(self.source, stage, **self.budgets)
                self.assertFalse((stage / 'complete.json').exists())
                if point == 'snapshot-link':
                    self.assertFalse((stage / 'source.sqlite').exists())

    def test_source_symlink_refused(self):
        link = self.root / 'link.sqlite'
        link.symlink_to(self.source)
        with self.assertRaises(diagnostic.DiagnosticUnavailable):
            diagnostic.diagnostic_snapshot(link, self.stage, **self.budgets)


if __name__ == '__main__':
    unittest.main()
