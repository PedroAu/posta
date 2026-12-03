import hashlib
import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    'posta_application_launcher_test', ROOT / 'scripts/posta-operational-application-openat.py'
)
LAUNCHER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(LAUNCHER)


@unittest.skipUnless(sys.platform == 'linux' and os.geteuid() == 0, 'requires Linux root-owned files')
class ApplicationLauncherTest(unittest.TestCase):
    def test_pinned_module_rejects_changed_content_and_symlink(self):
        with tempfile.TemporaryDirectory(dir='/root', prefix='posta-app-launcher-') as raw:
            root = Path(raw)
            source = root / 'source.py'
            content = b'value = 42\n'
            source.write_bytes(content)
            source.chmod(0o444)
            digest = hashlib.sha256(content).hexdigest()
            module, identity = LAUNCHER._load_pinned(str(source), 0o444, digest, 'pinned_fixture')
            self.assertEqual(module.value, 42)
            self.assertEqual(identity[1], source.stat().st_ino)
            source.chmod(0o644)
            source.write_bytes(b'value = 43\n')
            source.chmod(0o444)
            with self.assertRaises(RuntimeError):
                LAUNCHER._load_pinned(str(source), 0o444, digest, 'changed_fixture')
            link = root / 'link.py'
            link.symlink_to(source)
            with self.assertRaises(OSError):
                LAUNCHER._load_pinned(str(link), 0o444, digest, 'linked_fixture')

    def test_credential_digest_requires_canonical_digest_and_private_mode(self):
        with tempfile.TemporaryDirectory(dir='/root', prefix='posta-app-credential-') as raw:
            root = Path(raw)
            pin = root / 'pin'
            pin.write_bytes(b'a' * 64 + b'\n')
            pin.chmod(0o400)
            descriptor = os.open(root, LAUNCHER.DIR_FLAGS)
            try:
                self.assertEqual(LAUNCHER._credential_digest(descriptor, 'pin'), 'a' * 64)
                pin.chmod(0o444)
                with self.assertRaises(RuntimeError):
                    LAUNCHER._credential_digest(descriptor, 'pin')
                pin.chmod(0o600)
                pin.write_bytes(b'Z' * 64 + b'\n')
                pin.chmod(0o400)
                with self.assertRaises(RuntimeError):
                    LAUNCHER._credential_digest(descriptor, 'pin')
            finally:
                os.close(descriptor)

    def test_override_checks_cover_exact_unit_and_generators(self):
        paths = LAUNCHER._overrides('posta-application.service')
        self.assertIn('/etc/systemd/system/posta-application.service.d', paths)
        self.assertIn('/run/systemd/generator/posta-application.service', paths)
        self.assertNotIn('/etc/systemd/system/posta-application.service', paths)


if __name__ == '__main__':
    unittest.main()
