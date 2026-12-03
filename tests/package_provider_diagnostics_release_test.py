import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    specification = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(module)
    return module


PACKAGE = load('diagnostics_package_test', ROOT / 'scripts/package-provider-diagnostics-release.py')
INSTALLER = load('diagnostics_installer_test', ROOT / 'scripts/install-provider-diagnostics-release.py')


class DiagnosticsReleaseTest(unittest.TestCase):
    def test_real_sdk_bundle_and_independent_protocol(self):
        with tempfile.TemporaryDirectory() as raw:
            bundle, loader = PACKAGE.BUILD._bundle_entry(
                ROOT / 'scripts/posta-operational-provider-diagnostics.mjs', os.geteuid(), Path(raw)
            )
        self.assertIn(b'createOperationalProviderDiagnostics', bundle)
        self.assertIn(b'runProviderDiagnosticsRequestLoop', bundle)
        self.assertIn(b'posta:application-require', bundle)
        self.assertNotIn(b"specifier==='node:sqlite'", loader)
        self.assertNotIn('node:sqlite', PACKAGE.APP.REQUIRE_BUILTINS)
        self.assertEqual(PACKAGE.BUILD.LAUNCHER.RELEASE_PROTOCOL, 'POSTA_PROVIDER_DIAGNOSTICS_RELEASE_V1')

    def test_module_policy_refuses_sqlite_and_node_module(self):
        for item in (
            {'path': 'node:sqlite', 'kind': 'require-call', 'external': True},
            {'path': 'node:module', 'kind': 'import-statement', 'external': True},
            {'path': 'https://example.invalid/module.js', 'kind': 'dynamic-import', 'external': True},
            {'path': 'unknown.js', 'kind': 'dynamic-import', 'external': False},
        ):
            raw = json.dumps({'inputs': {}, 'outputs': {'bundle.mjs': {'imports': [item]}}}).encode()
            with self.subTest(item=item), self.assertRaises(RuntimeError):
                PACKAGE._external_imports(raw)

    def test_only_declared_internal_dynamic_imports_are_accepted(self):
        meta = {'inputs': {'src/a.js': {'imports': [
            {'path': 'src/b.js', 'kind': 'dynamic-import', 'external': False},
            {'path': 'node:child_process', 'kind': 'require-call', 'external': True},
        ]}, 'src/b.js': {'imports': []}}, 'outputs': {'bundle.mjs': {'imports': []}}}
        self.assertEqual(PACKAGE._external_imports(json.dumps(meta).encode()), ())

    def test_installer_pins_unit_and_launcher(self):
        launcher = ROOT / 'scripts/posta-provider-diagnostics-openat.py'
        unit = ROOT / 'infra/aws/candidates/paired/posta-provider-diagnostics.service'
        self.assertEqual(hashlib.sha256(launcher.read_bytes()).hexdigest(),
                         INSTALLER.INSTALL.EXPECTED_LAUNCHER_SHA256)
        self.assertEqual(hashlib.sha256(unit.read_bytes()).hexdigest(),
                         INSTALLER.INSTALL.EXPECTED_UNIT_SHA256)

    def test_permission_mode_refuses_subprocess_even_when_module_is_available(self):
        script = ("try { require('node:child_process').execFileSync('/bin/true'); process.exit(2); } "
                  "catch (error) { if (error.code !== 'ERR_ACCESS_DENIED') process.exit(3); }")
        result = subprocess.run(['node', '--permission', '--eval', script],
                                stdin=subprocess.DEVNULL, capture_output=True, timeout=10, check=False)
        self.assertEqual(result.returncode, 0, result.stderr.decode())

    def test_candidate_build_and_install_are_idempotent(self):
        with tempfile.TemporaryDirectory(prefix='posta-diagnostics-release-') as raw:
            root = Path(raw).resolve()
            output = root / 'candidates'
            output.mkdir(mode=0o700)
            node = root / 'node'
            node.write_bytes(b'synthetic-node-22\n')
            node.chmod(0o555)
            trust = root / 'trust.json'
            trust.write_bytes(PACKAGE.BUILD._canonical({
                'version': 1, 'protocol': PACKAGE.BUILD.TRUST_PROTOCOL, 'major': 22,
                'sha256': [hashlib.sha256(node.read_bytes()).hexdigest()],
            }))
            trust.chmod(0o444)
            launcher = root / 'launcher.py'
            launcher.write_bytes((ROOT / 'scripts/posta-provider-diagnostics-openat.py').read_bytes())
            launcher.chmod(0o555)
            unit = root / 'diagnostics.service'
            unit.write_bytes((ROOT / 'infra/aws/candidates/paired/posta-provider-diagnostics.service').read_bytes())
            unit.chmod(0o644)
            python = root / 'python'
            python.write_bytes(b'synthetic-python\n')
            python.chmod(0o555)
            paths = {name: root / 'installed' / name for name in ('releases', 'libexec', 'systemd', 'etc')}
            for path in paths.values():
                path.mkdir(parents=True, mode=0o700)
            layout = INSTALLER.INSTALL._layout(
                releases_root=paths['releases'], launcher=paths['libexec'] / 'launcher.py',
                unit=paths['systemd'] / 'diagnostics.service',
                selection=paths['etc'] / 'selection.json', python=python,
            )
            try:
                with mock.patch.dict(os.environ, {'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'}):
                    candidate = PACKAGE.BUILD.build_candidate_test_fixture(
                        output, node, ROOT / 'scripts/posta-operational-provider-diagnostics.mjs',
                        trust, os.geteuid()
                    )
                    first = INSTALLER.INSTALL.install_candidate_test_fixture(
                        Path(candidate['releaseDir']), launcher, unit, layout
                    )
                    second = INSTALLER.INSTALL.install_candidate_test_fixture(
                        Path(candidate['releaseDir']), launcher, unit, layout
                    )
                self.assertEqual(first, second)
                self.assertEqual(json.loads(layout['selection'].read_text())['protocol'],
                                 'POSTA_PROVIDER_DIAGNOSTICS_RELEASE_SELECTION_FIXTURE_V1')
            finally:
                for directory, subdirs, files in os.walk(root):
                    os.chmod(directory, 0o700)
                    for filename in files:
                        os.chmod(Path(directory) / filename, 0o600)


if __name__ == '__main__':
    unittest.main()
