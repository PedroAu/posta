import fcntl
import importlib.util
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    "qa_auth_key_provision", ROOT / "scripts/provision-intake-auth-key.py"
)
provisioner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(provisioner)


@unittest.skipUnless(
    sys.platform == "linux" and os.geteuid() == 0 and Path("/.dockerenv").exists(),
    "disposable Linux root only",
)
class AuthKeyConcurrencyTest(unittest.TestCase):
    def test_competing_provision_is_refused_without_changing_selected_key(self):
        root = Path(tempfile.mkdtemp(prefix="posta-qa-auth-key-", dir="/var/lib"))
        self.addCleanup(shutil.rmtree, root)
        directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, directory)
        original = provisioner._provision_at(
            directory, {"protocol": "POSTA_INTAKE_MAIN_ANCHOR_V3"}, lambda: None
        )
        selected = {
            "protocol": "POSTA_INTAKE_MAIN_ANCHOR_V4",
            "authFingerprintKeyId": original["authFingerprintKeyId"],
            "authFingerprintKeySha256": original["authFingerprintKeySha256"],
        }
        key_path = root / provisioner.NAME
        identity = provisioner.identity(key_path.stat())
        lock = os.open(root / ".posta-intake-auth-key.lock", os.O_RDWR)
        self.addCleanup(os.close, lock)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with self.assertRaises(BlockingIOError):
            provisioner._provision_at(directory, selected, lambda: None)
        self.assertEqual(provisioner.identity(key_path.stat()), identity)
        fcntl.flock(lock, fcntl.LOCK_UN)
        self.assertEqual(provisioner._provision_at(directory, selected, lambda: None), original)


if __name__ == "__main__":
    unittest.main()
