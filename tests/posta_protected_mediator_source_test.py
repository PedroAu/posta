import base64
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('protected_mediator_source', Path(__file__).resolve().parents[1] / 'scripts/posta_protected_mediator_source.py')
source = importlib.util.module_from_spec(spec); spec.loader.exec_module(source)


class ProtectedMediatorSourceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name); self.root.chmod(0o700)
        self.directory = self.root / 'trusted' / 'dlq'
        self.directory.mkdir(parents=True); self.directory.parent.chmod(0o700); self.directory.chmod(0o700)
        for name, _ in source.FILES.values(): (self.directory / name).write_bytes(b'fixture')
        self.fd = os.open(self.root, source.DIRECTORY_FLAGS)
    def tearDown(self): os.close(self.fd); self.tmp.cleanup()
    def read(self): return source.read_protected(self.fd, ('trusted', 'dlq'), owner=os.geteuid())

    def test_reads_exact_public_bytes(self):
        values = self.read()
        self.assertEqual(set(values), set(source.FILES))
        self.assertTrue(all(base64.b64decode(value) == b'fixture' for value in values.values()))

    def test_rejects_symlink_hardlink_fifo_writable_and_oversized(self):
        target = self.directory / 'binding.json'
        for kind in ('symlink', 'hardlink', 'fifo', 'writable', 'oversized'):
            with self.subTest(kind=kind):
                target.unlink(missing_ok=True)
                if kind == 'symlink': target.symlink_to(self.directory / 'endpoint.json')
                elif kind == 'hardlink': os.link(self.directory / 'endpoint.json', target)
                elif kind == 'fifo': os.mkfifo(target)
                elif kind == 'writable': target.write_bytes(b'x'); target.chmod(0o666)
                else: target.write_bytes(b'x' * 16385)
                with self.assertRaises((RuntimeError, OSError)): self.read()
        target.unlink(missing_ok=True)

    def test_rejects_symlink_or_writable_ancestor(self):
        self.directory.chmod(0o777)
        with self.assertRaises(RuntimeError): self.read()
        self.directory.chmod(0o700)
        self.directory.rename(self.directory.parent / 'original')
        self.directory.symlink_to(self.directory.parent / 'original', target_is_directory=True)
        with self.assertRaises((RuntimeError, OSError)): self.read()

    def test_rejects_ancestor_replacement_during_read(self):
        original = os.read; swapped = False
        def replace(fd, size):
            nonlocal swapped
            data = original(fd, size)
            if not swapped:
                swapped = True
                self.directory.rename(self.directory.parent / 'old')
                self.directory.mkdir(mode=0o700)
            return data
        with patch.object(source.os, 'read', side_effect=replace):
            with self.assertRaises(RuntimeError): self.read()

    def test_rejects_change_to_previously_read_file(self):
        original = os.read; reads = 0
        def change(fd, size):
            nonlocal reads
            data = original(fd, size)
            reads += 1
            if reads == 3:
                (self.directory / 'binding.json').write_bytes(b'changed')
            return data
        with patch.object(source.os, 'read', side_effect=change):
            with self.assertRaises(RuntimeError): self.read()


if __name__ == '__main__': unittest.main()
