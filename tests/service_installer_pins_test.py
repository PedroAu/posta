"""Each service wrapper of the shared installer accepts only its own pins."""
import ast
import hashlib
import importlib.util
import inspect
from pathlib import Path
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SHARED = ROOT / 'scripts/install-intake-coordinator-release.py'
WRAPPERS = (
    'install-operational-application-release.py',
    'install-operational-receiver-release.py',
    'install-provider-diagnostics-release.py',
    'install-owner-ses-release.py',
    'install-owner-ses-inert-release.py',
)


def load(path):
    spec = importlib.util.spec_from_file_location('pins_' + path.stem.replace('-', '_'), path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def shared_calls():
    tree = ast.parse(SHARED.read_text())
    return [node for node in ast.walk(tree) if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name) and node.func.id == '_assert_production_control_plane']


class ServiceInstallerPinsTest(unittest.TestCase):
    def test_shared_installer_still_calls_the_control_plane(self):
        self.assertTrue(shared_calls())

    def test_every_wrapper_accepts_only_its_own_launcher_and_unit(self):
        for name in WRAPPERS:
            with self.subTest(name):
                install = load(ROOT / 'scripts' / name).INSTALL
                check = install._assert_production_control_plane
                self.assertNotEqual(check.__module__, install.__name__)
                for call in shared_calls():
                    inspect.signature(check).bind(*[None] * len(call.args),
                                                  **{k.arg: None for k in call.keywords})
                own = {b'L': install.EXPECTED_LAUNCHER_SHA256, b'U': install.EXPECTED_UNIT_SHA256}
                foreign = [value for key, value in vars(install).items()
                           if key.endswith('UNIT_SHA256') and key != 'EXPECTED_UNIT_SHA256'
                           and isinstance(value, str) and len(value) == 64]
                self.assertGreaterEqual(len(foreign), 6)
                digests = dict(own)
                for index, value in enumerate(foreign):
                    digests[b'F%d' % index] = value
                digest = lambda data: digests.get(data, hashlib.sha256(data).hexdigest())
                with patch.object(install, '_sha256', side_effect=digest):
                    for flag in (False, True):
                        check(b'L', b'U', flag)
                        for index in range(len(foreign)):
                            with self.assertRaises(RuntimeError):
                                check(b'L', b'F%d' % index, flag)
                        with self.assertRaises(RuntimeError):
                            check(b'U', b'U', flag)


if __name__ == '__main__':
    unittest.main()
