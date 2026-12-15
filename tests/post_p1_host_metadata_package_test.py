import ast
import base64
import importlib.util
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
import zlib

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    'post_p1_package', ROOT / 'scripts/build-post-p1-host-metadata-package.py'
)
package = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(package)


def synthetic_bundle(collector):
    sources = (b'', b'', collector.encode('ascii'))
    return package.encoded([
        {'path': f'fixture_{index}.py', 'sha256': package.digest(source),
         'source': base64.b64encode(source).decode('ascii')}
        for index, source in enumerate(sources)
    ])


class PostP1HostMetadataPackageTest(unittest.TestCase):
    def test_artifacts_reproduce_and_are_fixed_linux_document(self):
        files = package.build()
        for name, payload in files.items():
            self.assertEqual(payload, (ROOT / package.OUTPUT / name).read_bytes())
        document = json.loads(files['host-metadata-document.json'])
        manifest = json.loads(files['host-metadata-manifest.json'])
        document_sha = package.digest(files['host-metadata-document.json'])
        self.assertEqual(manifest['documentSha256'], document_sha)
        self.assertTrue(manifest['candidateName'].endswith(document_sha))
        self.assertFalse(manifest['executionReady'])
        self.assertEqual(document['parameters'], {})
        step, = document['mainSteps']
        self.assertEqual(step['action'], 'aws:runShellScript')
        self.assertEqual(step['precondition'], {'StringEquals': ['platformType', 'Linux']})
        self.assertEqual(step['inputs']['timeoutSeconds'], '200')
        command, = step['inputs']['runCommand']
        self.assertNotIn('{{', command)
        self.assertIn('exec 2>/dev/null', command)
        self.assertIn('/usr/bin/env -i ', command)
        self.assertIn('--kill-after=5s 180s /usr/bin/python3 -I -B -', command)
        subprocess.run(['/bin/sh', '-n'], input=command, text=True, check=True)
        loader = command.split("'" + package.DELIMITER + "'\n", 1)[1].split(
            '\n' + package.DELIMITER + '\n', 1
        )[0]
        ast.parse(loader, feature_version=(3, 9))
        packed = re.search(r"base64.b64decode\('([A-Za-z0-9+/=]+)'", loader).group(1)
        bundle = zlib.decompress(base64.b64decode(packed, validate=True))
        self.assertEqual(manifest['bundleSha256'], package.digest(bundle))
        items = json.loads(bundle)
        self.assertEqual([(item['path'], item['sha256']) for item in items], list(package.SOURCES))
        for item in items:
            source = base64.b64decode(item['source'], validate=True)
            self.assertEqual(source, (ROOT / item['path']).read_bytes())
            ast.parse(source, feature_version=(3, 9))

    def test_modified_collector_fails_before_generation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for path, _ in package.SOURCES:
                target = root / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes((ROOT / path).read_bytes())
            (root / package.SOURCES[-1][0]).write_bytes(b'raise RuntimeError("must not execute")\n')
            with self.assertRaisesRegex(ValueError, 'reviewed source drift'):
                package.build(root)

    def test_synthetic_loader_verifies_and_limits_output(self):
        report = {'protocol': package.PROTOCOL, 'ready': False,
                  'migrationSourceEligible': False, 'sendPermitted': False}
        result = package.encoded(report).decode('ascii')
        body = 'def collect(inventory, p0): return None\n'
        scenarios = (
            ('valid', f'def render_stdout(result): return {result!r}', 0, result.encode()),
            ('oversize', 'def render_stdout(result): return "x" * 18001', 2, b''),
            ('collector_oversize', 'def render_stdout(result): raise ValueError("report_exceeds_stdout_budget")', 2, b''),
            ('secret_error', 'def render_stdout(result): raise OSError("private-synthetic-detail")', 1, b''),
            ('invalid_report', 'def render_stdout(result): return "{}\\n"', 1, b''),
        )
        for name, renderer, exit_code, output in scenarios:
            with self.subTest(name=name):
                loader = package.runner(synthetic_bundle(body + renderer))
                process = subprocess.run([sys.executable, '-I', '-B', '-'], input=loader.encode(),
                                         capture_output=True, check=False, timeout=5)
                self.assertEqual((process.returncode, process.stdout, process.stderr), (exit_code, output, b''))

    def test_loader_rejects_corrupt_bundle_without_compiling_it(self):
        bundle = synthetic_bundle('raise RuntimeError("synthetic module ran")')
        loader = package.runner(bundle).replace(package.digest(bundle), '0' * 64, 1)
        process = subprocess.run([sys.executable, '-I', '-B', '-'], input=loader.encode(),
                                 capture_output=True, check=False, timeout=5)
        self.assertEqual((process.returncode, process.stdout, process.stderr), (1, b'', b''))


if __name__ == '__main__':
    unittest.main()
