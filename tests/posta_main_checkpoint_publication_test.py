import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

MODULE = Path(__file__).resolve().parents[1] / 'scripts/posta_main_checkpoint_publication.py'
spec = importlib.util.spec_from_file_location('publication', MODULE)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class PublicationTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.sealed = self.root / 'sealed.sqlite'
        db = sqlite3.connect(self.sealed)
        db.executescript('CREATE TABLE retained(id TEXT); INSERT INTO retained VALUES("journal-preserved");')
        db.close()
        self.sealed.chmod(0o444)
        self.directory = self.root / 'publication'
        self.directory.mkdir(mode=0o750)
        self.directory_fd = os.open(self.directory, os.O_RDONLY | os.O_DIRECTORY)
        self.source_fd = os.open(self.sealed, os.O_RDONLY)
        self.owner, self.group = os.getuid(), os.getgid()
        self.materials = {name: (json.dumps({'name': name}) + '\n').encode() for name in m.MATERIALS}

    def tearDown(self):
        os.close(self.source_fd)
        os.close(self.directory_fd)
        self.temp.cleanup()

    def open(self):
        return m.PreparedPublication(self.directory_fd, self.owner, self.group)

    def prepare(self):
        with self.open() as publication:
            publication.copy_sealed_source(self.source_fd)
        target = self.directory / 'target.sqlite'
        target.write_bytes(self.sealed.read_bytes())
        target.chmod(0o444)

    @unittest.skipUnless(sys.platform == 'linux' and os.geteuid() == 0, 'root Linux SQLite backup fixture')
    def test_sqlite_backup_merges_wal_and_retries_without_changing_selected_inode(self):
        active = self.root / 'active.sqlite'
        writer = sqlite3.connect(active)
        writer.execute('PRAGMA journal_mode=WAL')
        writer.executescript('CREATE TABLE event(value TEXT); INSERT INTO event VALUES("committed-in-wal");')
        fd = os.open(active, os.O_RDONLY)
        publisher = m.PreparedPublication(self.directory_fd, os.geteuid(), os.getegid())
        try:
            before = active.read_bytes()
            self.assertGreater(Path(str(active) + '-wal').stat().st_size, 0)
            first = publisher.backup_contained_source(fd, lambda: True)
            second = publisher.backup_contained_source(fd, lambda: True)
            self.assertEqual(first, second)
            self.assertEqual(before, active.read_bytes())
            copy = sqlite3.connect(self.directory / 'source.sqlite')
            try: self.assertEqual(copy.execute('SELECT value FROM event').fetchone(), ('committed-in-wal',))
            finally: copy.close()
            self.assertFalse((self.directory / 'source.sqlite-wal').exists())
            writer.execute('INSERT INTO event VALUES("changed")'); writer.commit()
            with self.assertRaises(RuntimeError): publisher.backup_contained_source(fd, lambda: True)
            self.assertEqual(publisher.inspect('source.sqlite'), first)
        finally:
            publisher.close(); os.close(fd); writer.close()

    @unittest.skipUnless(sys.platform == 'linux' and os.geteuid() == 0, 'root Linux SQLite backup fixture')
    def test_sqlite_backup_refuses_lost_containment_without_publishing(self):
        publisher = m.PreparedPublication(self.directory_fd, os.geteuid(), os.getegid())
        count = [0]
        def fence():
            count[0] += 1
            return count[0] < 3
        try:
            with self.assertRaises(RuntimeError): publisher.backup_contained_source(self.source_fd, fence)
            self.assertFalse((self.directory / 'source.sqlite').exists())
            self.assertFalse((self.directory / m.SELECTION).exists())
        finally: publisher.close()

    def test_copy_retains_bytes_on_distinct_inode_and_retry_keeps_identity(self):
        with self.open() as publication:
            first = publication.copy_sealed_source(self.source_fd)
            second = publication.copy_sealed_source(self.source_fd)
            self.assertEqual(first, second)
            self.assertNotEqual(first['ino'], str(self.sealed.stat().st_ino))
        self.assertEqual((self.directory / 'source.sqlite').read_bytes(), self.sealed.read_bytes())

    def test_selection_last_and_response_lost_retry_is_identical(self):
        self.prepare()
        with self.open() as publication:
            result = publication.publish_materials(self.materials)
        selected = (self.directory / m.SELECTION).read_bytes()
        with self.open() as publication:
            self.assertEqual(result, publication.publish_materials(self.materials))
        self.assertEqual(selected, (self.directory / m.SELECTION).read_bytes())
        self.assertEqual(list(result['files']), list(m.FILES))
        self.assertFalse(result['authorityCurrent'])
        self.assertFalse(result['admission'])
        self.assertFalse(result['send'])

    def test_crash_after_each_material_is_recoverable_without_early_selection(self):
        self.prepare()
        for count in range(1, len(m.MATERIALS) + 1):
            with self.open() as publication:
                original = publication._write
                def crash(name, raw):
                    result = original(name, raw)
                    if name == m.MATERIALS[count - 1]:
                        raise RuntimeError('simulated process loss')
                    return result
                with patch.object(publication, '_write', crash):
                    with self.assertRaises(RuntimeError):
                        publication.publish_materials(self.materials)
            self.assertFalse((self.directory / m.SELECTION).exists())
        with self.open() as publication:
            publication.publish_materials(self.materials)
        self.assertTrue((self.directory / m.SELECTION).exists())

    def test_process_exit_between_durable_materials_releases_lock_and_resumes(self):
        self.prepare()
        code = """import base64,importlib.util,json,os,sys
s=importlib.util.spec_from_file_location('p',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
f=os.open(sys.argv[2],os.O_RDONLY|os.O_DIRECTORY);p=m.PreparedPublication(f,os.getuid(),os.getgid());original=p._write
stop=sys.argv[3]
def crash(name,raw):
 result=original(name,raw)
 if name==stop: os._exit(77)
 return result
p._write=crash
p.publish_materials({k:base64.b64decode(v) for k,v in json.load(sys.stdin).items()})
"""
        import base64
        raw = json.dumps({k: base64.b64encode(v).decode() for k, v in self.materials.items()})
        for name in m.MATERIALS:
            result = subprocess.run([sys.executable, '-c', code, str(MODULE), str(self.directory), name], input=raw, text=True, capture_output=True)
            self.assertEqual(result.returncode, 77, result.stderr)
            self.assertFalse((self.directory / m.SELECTION).exists())
        with self.open() as publication:
            self.assertFalse(publication.publish_materials(self.materials)['admission'])

    def test_partial_unpublished_temporary_file_does_not_become_selected(self):
        self.prepare()
        stale = self.directory / '.prepare-crashed'
        stale.write_bytes(b'{partial')
        with self.open() as publication:
            publication.publish_materials(self.materials)
        self.assertEqual(stale.read_bytes(), b'{partial')
        self.assertNotIn('.prepare-crashed', json.loads((self.directory / m.SELECTION).read_bytes())['files'])

    def test_conflicting_generation_or_changed_inode_never_overwrites_selection(self):
        self.prepare()
        with self.open() as publication:
            publication.publish_materials(self.materials)
        selected = (self.directory / m.SELECTION).read_bytes()
        changed = dict(self.materials)
        changed['link.json'] = b'{"other-generation":true}\n'
        with self.open() as publication:
            with self.assertRaises(RuntimeError):
                publication.publish_materials(changed)
        target = self.directory / 'target.sqlite'
        original = target.read_bytes()
        previous_inode = target.stat().st_ino
        target.rename(self.directory / 'retained-target.sqlite')
        target.write_bytes(original)
        self.assertNotEqual(target.stat().st_ino, previous_inode)
        target.chmod(0o444)
        with self.open() as publication:
            with self.assertRaises(RuntimeError):
                publication.publish_materials(self.materials)
        self.assertEqual(selected, (self.directory / m.SELECTION).read_bytes())

    def test_symlink_hardlink_mode_and_partial_published_file_refused(self):
        self.prepare()
        link = self.directory / 'link.json'
        for make in [lambda: link.symlink_to(self.sealed),
                     lambda: os.link(self.sealed, link),
                     lambda: (link.write_bytes(b'partial'), link.chmod(0o644)),
                     lambda: (link.write_bytes(b'{partial'), link.chmod(0o444))]:
            make()
            try:
                with self.open() as publication:
                    with self.assertRaises((OSError, RuntimeError)):
                        publication.publish_materials(self.materials)
                self.assertFalse((self.directory / m.SELECTION).exists())
            finally:
                link.unlink()

    def test_mutable_input_and_source_alias_refused(self):
        self.sealed.chmod(0o644)
        with self.open() as publication:
            with self.assertRaises(RuntimeError):
                publication.copy_sealed_source(self.source_fd)
        self.sealed.chmod(0o444)
        os.link(self.sealed, self.directory / 'source.sqlite')
        with self.open() as publication:
            with self.assertRaises(RuntimeError):
                publication.copy_sealed_source(self.source_fd)

    def test_independent_process_cannot_publish_under_held_lock(self):
        code = 'import importlib.util,os,sys;s=importlib.util.spec_from_file_location("p",sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);fd=os.open(sys.argv[2],os.O_RDONLY|os.O_DIRECTORY);m.PreparedPublication(fd,os.getuid(),os.getgid())'
        with self.open():
            result = subprocess.run([sys.executable, '-c', code, str(MODULE), str(self.directory)], capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b'BlockingIOError', result.stderr)


if __name__ == '__main__':
    unittest.main()
