import hashlib
import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import unittest


spec = importlib.util.spec_from_file_location("native_projection",
    Path(__file__).resolve().parents[1] / "scripts/posta_main_receipt_activation_v3_fixture.py")
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)


@unittest.skipUnless(sys.platform == "linux", "requires Linux filesystem controls")
class ActivationInventoryTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.directory = Path(scratch.name) / "candidate"
        self.activation = Path(scratch.name) / "candidate.activation"
        self.directory.mkdir(mode=0o700)
        self.activation.mkdir(mode=0o700)
        (self.activation / "lease").touch(mode=0o600)
        (self.directory / "candidate-main.sqlite").touch(mode=0o444)
        self.materials = []
        for name in native._e2._ARTIFACTS:
            raw = name.encode("ascii")
            path = self.directory / name
            path.write_bytes(raw)
            path.chmod(0o400)
            self.materials.append(dict(name=name, sha256=hashlib.sha256(raw).hexdigest(), size=len(raw)))
        self.stamps = self.observe()

    def observe(self):
        return native._inventory(str(self.directory), self.materials)

    def test_every_material_is_hashed_even_when_its_size_is_unchanged(self):
        for record in self.materials:
            path = self.directory / record["name"]
            raw = path.read_bytes()
            path.chmod(0o600)
            path.write_bytes(b"!" + raw[1:])
            path.chmod(0o400)
            with self.subTest(name=path.name), self.assertRaises(ValueError):
                self.observe()
            path.chmod(0o600)
            path.write_bytes(raw)
            path.chmod(0o400)

    def test_replacement_with_identical_bytes_changes_the_pin(self):
        path = self.directory / native._e2._ARTIFACTS[0]
        other = self.directory / "replacement"
        other.write_bytes(path.read_bytes())
        other.chmod(0o400)
        os.replace(other, path)
        self.assertNotEqual(self.observe()[2], self.stamps[2])

    def test_extra_material_sidecar_or_existing_activation_refuses_preview(self):
        for path in (self.directory / "unexpected", self.directory / "candidate-main.sqlite-wal",
                     self.activation / "activate-intent.json", self.activation / "activate-terminal.json"):
            path.touch(mode=0o400)
            with self.subTest(name=path.name), self.assertRaises(ValueError):
                self.observe()
            path.unlink()

    def test_hardlink_or_unprotected_directory_refuses_preview(self):
        link = self.directory.parent / "alias"
        os.link(self.directory / native._e2._ARTIFACTS[-1], link)
        with self.assertRaises(ValueError):
            self.observe()
        link.unlink()
        self.activation.chmod(0o750)
        with self.assertRaises(ValueError):
            self.observe()
