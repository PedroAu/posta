import base64
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/package-mediator-lambda-closed.py'
spec = importlib.util.spec_from_file_location('package_mediator_lambda_closed', SCRIPT)
package_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(package_module)


class ClosedMediatorPackageTest(unittest.TestCase):
    def test_package_is_deterministic_minimal_and_reports_lambda_digest(self):
        with tempfile.TemporaryDirectory() as directory:
            first = Path(directory) / 'first.zip'
            second = Path(directory) / 'second.zip'
            one = package_module.package(str(first))
            two = package_module.package(str(second))
            self.assertEqual(first.read_bytes(), second.read_bytes())
            self.assertEqual(one, two)
            digest = hashlib.sha256(first.read_bytes()).digest()
            self.assertEqual(one['sha256'], digest.hex())
            self.assertEqual(one['codeSha256'], base64.b64encode(digest).decode('ascii'))
            with zipfile.ZipFile(first) as archive:
                self.assertEqual(archive.namelist(), ['index.mjs'])
                self.assertEqual(archive.read('index.mjs'), package_module.SOURCE.read_bytes())
                info = archive.getinfo('index.mjs')
                self.assertEqual(info.date_time, (1980, 1, 1, 0, 0, 0))
                self.assertEqual((info.external_attr >> 16) & 0o777, 0o444)
                extracted = Path(directory) / 'extracted'
                archive.extractall(extracted)
            node = shutil.which('node')
            self.assertIsNotNone(node)
            module = (extracted / 'index.mjs').as_uri()
            check = (f"import {{ handler }} from {json.dumps(module)}; "
                     "const value = await handler(new Proxy({}, {get(){throw new Error('read')}})); "
                     "if (value.statusCode !== 503 || value.body !== '{\"error\":\"unavailable\"}') process.exit(1);")
            result = subprocess.run([node, '--input-type=module', '-e', check], capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_package_refuses_relative_existing_or_non_zip_destination(self):
        with tempfile.TemporaryDirectory() as directory:
            existing = Path(directory) / 'existing.zip'
            existing.write_bytes(b'keep')
            for value in ['relative.zip', str(existing), str(Path(directory) / 'artifact.bin')]:
                with self.subTest(value=value), self.assertRaises(RuntimeError):
                    package_module.package(value)
            self.assertEqual(existing.read_bytes(), b'keep')

    def test_cli_emits_only_artifact_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / 'artifact.zip'
            result = subprocess.run([sys.executable, str(SCRIPT), str(output)], capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            metadata = json.loads(result.stdout)
            self.assertEqual(set(metadata), {'bytes', 'codeSha256', 'sha256'})
            self.assertTrue(output.is_file())


if __name__ == '__main__': unittest.main()
