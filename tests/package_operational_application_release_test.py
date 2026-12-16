import importlib.util
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    'application_release_test', ROOT / 'scripts/package-operational-application-release.py'
)
PACKAGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PACKAGE)
INSTALL_SPEC = importlib.util.spec_from_file_location(
    'application_installer_test', ROOT / 'scripts/install-operational-application-release.py'
)
INSTALLER = importlib.util.module_from_spec(INSTALL_SPEC)
INSTALL_SPEC.loader.exec_module(INSTALLER)


class ApplicationReleaseTest(unittest.TestCase):
    def test_real_application_bundles_with_separate_policy(self):
        with tempfile.TemporaryDirectory() as work:
            bundle, loader = PACKAGE._bundle_entry(
                ROOT / 'scripts/posta-operational-application.mjs', os.geteuid(), Path(work)
            )
        self.assertIn(b'createOperationalApplication', bundle)
        self.assertIn(b'requireBuiltin as require', bundle)
        self.assertNotIn(b"specifier==='node:sqlite'", loader)
        self.assertNotIn(b'if(url===SQLITE)', loader)
        self.assertNotIn('node:sqlite', PACKAGE.REQUIRE_BUILTINS)
        self.assertNotIn('node:child_process', PACKAGE.REQUIRE_BUILTINS)

    def test_selected_login_uses_only_the_application_policy(self):
        with tempfile.TemporaryDirectory() as work:
            entry = Path(work) / 'login.mjs'
            module = ROOT / 'server' / 'operational-application.mjs'
            entry.write_text('export {createOwnerLoginApplication} from ' + json.dumps(str(module)) + ';')
            entry.chmod(0o444)
            bundle, loader = PACKAGE._bundle_entry(entry, os.geteuid(), Path(work))
        self.assertIn(b'createOwnerLoginApplication', bundle)
        self.assertIn(b'POSTA_LOGIN_LIMIT_V1', bundle)
        self.assertNotIn(b'createOwnerLoginLimitFixture', bundle)
        self.assertNotIn(b'node:sqlite', loader)
        self.assertNotIn(b'node:child_process', loader)

    def test_metadata_rejects_external_modules_and_dynamic_output(self):
        for item in (
            {'path': 'node:child_process', 'kind': 'require-call', 'external': True},
            {'path': 'node:sqlite', 'kind': 'import-statement', 'external': True},
            {'path': 'node:module', 'kind': 'import-statement', 'external': True},
            {'path': 'inside.mjs', 'kind': 'dynamic-import', 'external': False},
            {'path': '<runtime>', 'kind': 'import-statement', 'external': True},
        ):
            data = {'inputs': {}, 'outputs': {'bundle.mjs': {'imports': [item]}}}
            with self.subTest(item=item), self.assertRaises(RuntimeError):
                PACKAGE._external_imports(json.dumps(data).encode())

    def test_builder_staged_source_resolves_application_and_dependencies(self):
        with tempfile.TemporaryDirectory(prefix='posta-app-source-') as raw:
            root = Path(raw)
            inputs = root / 'inputs'
            inputs.mkdir()
            entry = inputs / 'posta-operational-application.mjs'
            shutil.copyfile(ROOT / 'scripts/posta-operational-application.mjs', entry)
            shutil.copytree(ROOT / 'server', root / 'server')
            workspace = root / 'work'
            workspace.mkdir()
            bundle, loader = PACKAGE._bundle_entry(entry, os.geteuid(), workspace)
            self.assertIn(b'createOperationalApplication', bundle)
            self.assertNotIn(b"specifier==='node:sqlite'", loader)

    def test_require_wrapper_refuses_non_allowlisted_builtins(self):
        payloads = (
            PACKAGE._banner() + "\ntry { require('node:child_process'); process.exit(2); } catch { process.exit(0); }",
            "const name='node:module'; try { await import(name); process.exit(2); } catch { process.exit(0); }",
            "if (typeof applicationBaseRequire !== 'undefined') process.exit(2); process.exit(0);",
        )
        loader = PACKAGE._loader_source(())
        url = 'data:text/javascript;base64,' + base64.b64encode(loader).decode('ascii')
        fd_root = '/proc/self/fd' if sys.platform == 'linux' else '/dev/fd'
        helper = (
            "import os,sys\n"
            "fd=os.open(sys.argv[1],os.O_RDONLY);os.dup2(fd,20,inheritable=True)\n"
            "os.execv(sys.argv[2],[sys.argv[2],'--no-addons','--permission','--allow-worker',"
            "'--allow-fs-read='+sys.argv[3]+'/20','--experimental-loader='+sys.argv[4],"
            "'--input-type=module','--eval=import \\\'posta:intake-entry\\\';'])\n"
        )
        with tempfile.TemporaryDirectory() as raw:
            entry = Path(raw) / 'payload.mjs'
            for payload in payloads:
                with self.subTest(payload=payload):
                    entry.write_text(payload)
                    result = subprocess.run(
                        [sys.executable, '-I', '-c', helper, str(entry), shutil.which('node'), fd_root, url],
                        stdin=subprocess.DEVNULL, capture_output=True, timeout=10, check=False,
                        env={'PATH': os.environ['PATH'], 'NODE_NO_WARNINGS': '1'},
                    )
                    self.assertEqual(result.returncode, 0, result.stderr.decode())

    def test_installer_pins_current_launcher_and_unit(self):
        launcher = ROOT / 'scripts/posta-operational-application-openat.py'
        unit = ROOT / 'infra/aws/candidates/paired/posta-application.service'
        self.assertEqual(hashlib.sha256(launcher.read_bytes()).hexdigest(),
                         INSTALLER.INSTALL.EXPECTED_LAUNCHER_SHA256)
        self.assertEqual(hashlib.sha256(unit.read_bytes()).hexdigest(),
                         INSTALLER.INSTALL.EXPECTED_UNIT_SHA256)

    def test_fixture_build_and_install_are_idempotent(self):
        with tempfile.TemporaryDirectory(prefix='posta-app-release-') as raw:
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
            launcher.write_bytes((ROOT / 'scripts/posta-operational-application-openat.py').read_bytes())
            launcher.chmod(0o555)
            unit = root / 'application.service'
            unit.write_bytes((ROOT / 'infra/aws/candidates/paired/posta-application.service').read_bytes())
            unit.chmod(0o644)
            python = root / 'python'
            python.write_bytes(b'synthetic-python\n')
            python.chmod(0o555)
            paths = {name: root / 'installed' / name for name in ('releases', 'libexec', 'systemd', 'etc')}
            for path in paths.values():
                path.mkdir(parents=True, mode=0o700)
            layout = INSTALLER.INSTALL._layout(
                releases_root=paths['releases'], launcher=paths['libexec'] / 'launcher.py',
                unit=paths['systemd'] / 'application.service',
                selection=paths['etc'] / 'selection.json', python=python,
            )
            try:
                with mock.patch.dict(os.environ, {'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'}):
                    candidate = PACKAGE.BUILD.build_candidate_test_fixture(
                        output, node, ROOT / 'scripts/posta-operational-application.mjs', trust, os.geteuid()
                    )
                    first = INSTALLER.INSTALL.install_candidate_test_fixture(
                        Path(candidate['releaseDir']), launcher, unit, layout
                    )
                    second = INSTALLER.INSTALL.install_candidate_test_fixture(
                        Path(candidate['releaseDir']), launcher, unit, layout
                    )
                self.assertEqual(first, second)
                selection = json.loads(layout['selection'].read_text())
                self.assertEqual(selection['protocol'], 'POSTA_APPLICATION_RELEASE_SELECTION_FIXTURE_V1')
            finally:
                for directory, subdirs, files in os.walk(root):
                    os.chmod(directory, 0o700)
                    for filename in files:
                        os.chmod(Path(directory) / filename, 0o600)


if __name__ == '__main__':
    unittest.main()
