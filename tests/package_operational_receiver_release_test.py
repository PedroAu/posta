import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    specification = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(module)
    return module


PACKAGE = load('receiver_packager_test', ROOT / 'scripts/package-operational-receiver-release.py')
INSTALLER = load('receiver_installer_test', ROOT / 'scripts/install-operational-receiver-release.py')


class ReceiverReleaseTest(unittest.TestCase):
    def test_receiver_entry_bundles_with_http_and_without_sqlite(self):
        with tempfile.TemporaryDirectory() as raw:
            bundle, loader = PACKAGE.BUILD._bundle_entry(
                ROOT / 'scripts/posta-operational-receiver.mjs', os.geteuid(), Path(raw)
            )
        self.assertIn(b'createOperationalClosedIntakeServer', bundle)
        self.assertIn(b'node:http', loader)
        self.assertNotIn(b"specifier==='node:sqlite'", loader)
        self.assertNotIn('node:sqlite', PACKAGE.APP.REQUIRE_BUILTINS)

    def test_receiver_policy_rejects_arbitrary_modules(self):
        for item in (
            {'path': 'node:sqlite', 'kind': 'require-call', 'external': True},
            {'path': 'node:module', 'kind': 'import-statement', 'external': True},
            {'path': 'node:child_process', 'kind': 'require-call', 'external': True},
        ):
            data = {'inputs': {}, 'outputs': {'bundle.mjs': {'imports': [item]}}}
            with self.subTest(item=item), self.assertRaises(RuntimeError):
                PACKAGE.APP._external_imports(json.dumps(data).encode())

    def test_installer_pins_receiver_launcher_and_both_units(self):
        paths = (
            (ROOT / 'scripts/posta-operational-receiver-openat.py', INSTALLER.INSTALL.EXPECTED_LAUNCHER_SHA256),
            (ROOT / 'infra/aws/candidates/ingress/posta-receiver.service', INSTALLER.INSTALL.EXPECTED_UNIT_SHA256),
            (ROOT / 'infra/aws/candidates/ingress/posta-receiver.socket', INSTALLER.EXPECTED_SOCKET_SHA256),
        )
        for path, expected in paths:
            with self.subTest(path=path):
                self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), expected)

    def test_receiver_reserves_fd32_without_overwriting_an_existing_descriptor(self):
        script = '''
import importlib.util, os
spec=importlib.util.spec_from_file_location('receiver_launcher', 'scripts/posta-operational-receiver-openat.py')
module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
try: os.close(32)
except OSError: pass
module._reserve_ingress_slot()
assert os.fstat(32).st_ino == os.fstat(0).st_ino
try: module._reserve_ingress_slot()
except RuntimeError: pass
else: raise AssertionError('occupied descriptor accepted')
os.fstat(32)
os.close(32)
'''
        result = subprocess.run([sys.executable, '-I', '-c', script], cwd=ROOT,
                                stdin=subprocess.DEVNULL, capture_output=True, timeout=10, check=False)
        self.assertEqual(result.returncode, 0, result.stderr.decode())


if __name__ == '__main__':
    unittest.main()
