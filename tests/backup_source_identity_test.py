import importlib.util
import os
from pathlib import Path
import sqlite3
import stat
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('backup_sqlite', ROOT / 'scripts/backup-sqlite.py')
backup = importlib.util.module_from_spec(spec); spec.loader.exec_module(backup)


class BackupSourceIdentityTest(unittest.TestCase):
    def test_replaced_source_never_publishes_completed_backup(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / 'source.sqlite'
            replacement = Path(directory) / 'replacement.sqlite'
            destination = Path(directory) / 'backup.sqlite'
            for path in (source, replacement):
                db = sqlite3.connect(path); db.execute('CREATE TABLE synthetic (id INTEGER)'); db.close()
            connect = sqlite3.connect
            class SwapAfterCopy:
                def __init__(self, connection): self.connection = connection
                def backup(self, target):
                    self.connection.backup(target)
                    os.replace(replacement, source)
                def close(self): self.connection.close()
            def wrapped(*args, **kwargs):
                db = connect(*args, **kwargs)
                return SwapAfterCopy(db) if kwargs.get('uri') else db
            with patch.object(backup.sys, 'argv', ['backup-sqlite.py', str(source), str(destination)]), patch.object(backup.sqlite3, 'connect', side_effect=wrapped):
                with self.assertRaisesRegex(RuntimeError, 'source changed'): backup.main()
            self.assertFalse(destination.exists())
            self.assertEqual(list(Path(directory).glob('.posta-backup-*.partial')), [])

    def test_directory_sync_failure_preserves_published_backup_as_uncertain(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / 'source.sqlite'
            destination = Path(directory) / 'backup.sqlite'
            db = sqlite3.connect(source); db.execute('CREATE TABLE synthetic (id INTEGER)'); db.close()
            sync = os.fsync
            def fail_directory(fd):
                if stat.S_ISDIR(os.fstat(fd).st_mode): raise OSError('simulated directory fsync failure')
                return sync(fd)
            with patch.object(backup.sys, 'argv', ['backup-sqlite.py', str(source), str(destination)]), patch.object(backup.os, 'fsync', side_effect=fail_directory):
                with self.assertRaisesRegex(OSError, 'directory fsync failure'): backup.main()
            self.assertTrue(destination.is_file())
            self.assertEqual(stat.S_IMODE(destination.stat().st_mode), 0o600)
            copy = sqlite3.connect(destination)
            try: self.assertEqual(copy.execute('PRAGMA integrity_check').fetchone(), ('ok',))
            finally: copy.close()
            self.assertEqual(list(Path(directory).glob('.posta-backup-*.partial')), [])


if __name__ == '__main__': unittest.main()
