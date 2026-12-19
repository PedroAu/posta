"""Lote S1: the policy 11 INERT owner SES sender packager (lab only, never an SES release)."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
ENTRY = ROOT / 'scripts/posta-operational-owner-ses-inert.mjs'


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PACKAGE = load('owner_ses_inert_package_test', 'scripts/package-owner-ses-inert-release.py')
SENDER = load('owner_ses_sender_package_for_inert_test', 'scripts/package-owner-ses-release.py')


def meta(inputs, outputs=None):
    return json.dumps({'inputs': inputs,
                       'outputs': outputs or {'bundle.mjs': {'imports': [], 'entryPoint': 'e.mjs'}}}).encode()


class InertPackagerTest(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp(prefix='s1-package-'))
        self.addCleanup(shutil.rmtree, self.directory)
        self.workspace = self.directory / 'work'
        self.workspace.mkdir()

    def entry(self, text=None):
        path = self.directory / 'entry.mjs'
        if path.exists():
            os.chmod(path, 0o644)
        if text is None:
            shutil.copyfile(ENTRY, path)
        else:
            path.write_text(text)
        os.chmod(path, 0o444)
        return path

    def bundle(self, text=None):
        return PACKAGE.BUILD._bundle_entry(self.entry(text), os.geteuid(), self.workspace)

    def test_builds_the_inert_entry_with_exactly_one_input_and_no_node_modules(self):
        bundle, loader = self.bundle()
        self.assertIn(b'"ownerSes":"inert"', bundle)
        for marker in (b'SendEmailCommand', b'GetCallerIdentityCommand', b'posta-owner-ses-credentials',
                       b'createOwnerSesFirstWriteHandler', b'runOwnerSesRuntime', b'node_modules'):
            self.assertNotIn(marker, bundle, marker)
        parsed = json.loads((self.workspace / 'bundle-metafile.json').read_bytes())
        self.assertEqual(len(parsed['inputs']), 1)
        self.assertTrue(all(not record.get('imports') for record in parsed['inputs'].values()))
        self.assertTrue(all(not record.get('imports') for record in parsed['outputs'].values()))
        # No builtin is allowed for this entry: the loader carries an empty allow list.
        self.assertEqual(loader, PACKAGE.BUILD._loader_source(()))
        self.assertIn(b'new Set([])', loader)

    def test_every_import_form_is_refused(self):
        for text in ("import fs from 'node:fs';\nprocess.stdout.write(typeof fs);\n",
                     "import 'node:fs';\n",
                     "import{x}from'./other.mjs';\n",
                     "export*from'node:os';\n",
                     "const m = await import('node:fs');\n",
                     "const name='node:fs';await import(name);\n",
                     "const f = require('node:fs');\n"):
            with self.subTest(text=text), self.assertRaises(RuntimeError):
                self.bundle(text)

    def test_a_bundled_neighbour_is_refused_even_without_an_external_import(self):
        (self.directory / 'other.mjs').write_text('export const x = 1;\n')
        with self.assertRaises(RuntimeError):
            self.bundle("import{x}from'./other.mjs';\nprocess.stdout.write(String(x));\n")

    def test_metafile_policy_is_strict_and_never_inherits_the_sender_rules(self):
        entry = {'e.mjs': {'bytes': 1, 'imports': []}}
        self.assertEqual(PACKAGE._inert_metafile(meta(entry)), ())
        for inputs in ({}, {'a.mjs': {'imports': []}, 'b.mjs': {'imports': []}},
                       {'node_modules/x/index.js': {'imports': []}},
                       {'../node_modules/x/index.js': {'imports': []}},
                       {'a.mjs': {'imports': [{'path': 'node:fs', 'kind': 'import-statement', 'external': True}]}},
                       {'a.mjs': {'imports': [{'path': '<runtime>', 'kind': 'dynamic-import', 'external': True}]}},
                       {'a.mjs': {'imports': [{'path': 'b.mjs', 'kind': 'import-statement'}]}}):
            with self.subTest(inputs=inputs), self.assertRaises(RuntimeError):
                PACKAGE._inert_metafile(meta(inputs))
        with self.assertRaises(RuntimeError):
            PACKAGE._inert_metafile(meta(entry, {'b.mjs': {'imports': [{'path': 'node:fs', 'kind': 'import-statement',
                                                                         'external': True}]}}))
        with self.assertRaises(RuntimeError):
            PACKAGE._inert_metafile(b'not json')
        # The sender's list of required inputs would refuse this metafile: it is not inherited.
        with self.assertRaises(RuntimeError):
            SENDER._external_imports(meta(entry))
        self.assertFalse(hasattr(PACKAGE, '_external_imports'))

    def test_release_protocol_is_the_one_the_supervised_launcher_requires(self):
        launcher = (ROOT / 'scripts/posta-owner-ses-supervised-openat.py').read_text()
        self.assertIn("base.RELEASE_PROTOCOL = 'POSTA_OWNER_SES_RELEASE_V1'", launcher)
        self.assertEqual(PACKAGE.BUILD.LAUNCHER.RELEASE_PROTOCOL, 'POSTA_OWNER_SES_RELEASE_V1')
        self.assertEqual(PACKAGE.BUILD.LAUNCHER.FIXTURE_RELEASE_PROTOCOL, 'POSTA_OWNER_SES_RELEASE_FIXTURE_V1')

    def test_build_paths_and_source_bundle_name_the_inert_entry(self):
        self.assertEqual(PACKAGE.BUILD.SOURCE_BUNDLE, PACKAGE.BUILD_ROOT / 'inputs/posta-operational-owner-ses-inert.mjs')
        self.assertEqual(PACKAGE.BUILD_ROOT, SENDER.BUILD_ROOT)
        self.assertEqual(PACKAGE.BUILD.BUILDER_IDENTITY, SENDER.BUILD.BUILDER_IDENTITY)
        self.assertIsNot(PACKAGE.BUILD, SENDER.BUILD)

    def test_probe_stderr_is_silenced_only_when_the_closed_probe_runs(self):
        source = PACKAGE.BUILD._bootstrap_source()
        self.assertTrue(source.startswith(load('coordinator_for_s1', 'scripts/package-intake-coordinator-release.py')
                                          ._bootstrap_source()))
        self.assertIn(b'process.env.POSTA_INTAKE_LOADER_PROBE_FD', source)
        self.assertIn(b'process.stderr.write', source)

    def test_service_path_never_carries_the_probe_variable(self):
        import ast
        import subprocess
        launcher = (ROOT / 'scripts/posta-owner-ses-supervised-openat.py').read_text()
        environments = [node.value for node in ast.walk(ast.parse(launcher))
                        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Dict)
                        and any(isinstance(t, ast.Name) and t.id == 'environment' for t in node.targets)]
        self.assertEqual(len(environments), 1)
        keys = {key.value for key in environments[0].keys}
        self.assertEqual(keys, {'PATH', 'LANG', 'NODE_ENV', 'POSTA_INTAKE_ROLE', 'SYSTEMD_EXEC_PID',
                                'INVOCATION_ID', 'CREDENTIALS_DIRECTORY'})
        unit = (ROOT / 'infra/aws/candidates/owner-ses-inert/posta-owner-ses.service').read_text()
        self.assertNotIn('POSTA_INTAKE_LOADER_PROBE_FD', unit)
        self.assertNotIn('PassEnvironment', unit)
        node = shutil.which('node')
        if node is None:
            self.skipTest('node unavailable')
        guard = PACKAGE.BUILD._bootstrap_source().splitlines()[-1].decode()
        script = guard + "process.stderr.write('visible');"
        env = {key: value for key, value in os.environ.items() if key != 'POSTA_INTAKE_LOADER_PROBE_FD'}
        shown = subprocess.run([node, '--input-type=commonjs', '-e', script], env=env, capture_output=True, timeout=30)
        self.assertEqual(shown.stderr, b'visible')
        hidden = subprocess.run([node, '--input-type=commonjs', '-e', script],
                                env=dict(env, POSTA_INTAKE_LOADER_PROBE_FD='3'), capture_output=True, timeout=30)
        self.assertEqual(hidden.stderr, b'')

    def test_cli_rejects_arguments(self):
        import subprocess
        import sys
        result = subprocess.run([sys.executable, '-I', str(ROOT / 'scripts/package-owner-ses-inert-release.py'), 'x'],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (1, b'', b''))


if __name__ == '__main__':
    unittest.main()
