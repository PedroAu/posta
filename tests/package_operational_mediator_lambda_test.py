import importlib.util
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
import zipfile


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'scripts/package-operational-mediator-lambda.py'
SPEC = importlib.util.spec_from_file_location('package_operational_mediator_lambda', SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class OperationalMediatorPackageTest(unittest.TestCase):
    def configuration(self, directory):
        config = Path(directory) / 'config'
        config.mkdir()
        for name, _ in MODULE.ARTIFACTS:
            value = b'fixture\n' if name.endswith('.pem') else b'{}\n'
            (config / name).write_bytes(value)
        common = {
            'installationId': 'install',
            'generationId': 'generation',
            'epochId': 'epoch',
            'apiId': 'abcde',
            'certificateSha256': '1' * 64,
            'rootVersion': '7',
        }
        (config / 'main-bundle.json').write_text(json.dumps({
            'binding': {**common, 'storeId': 'main'},
            'publicKeyPem': 'fixture-public-key',
        }))
        (config / 'dlq-bundle.json').write_text(json.dumps({
            'binding': {**common, 'sessionId': 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'},
            'publicKeyPem': 'fixture-public-key',
        }))
        return config

    def test_package_is_reproducible_and_contains_only_fixed_entries(self):
        with tempfile.TemporaryDirectory() as directory:
            config = self.configuration(directory)
            first = Path(directory) / 'first.zip'
            second = Path(directory) / 'second.zip'
            one = MODULE.package(str(config), str(first), 'abcde')
            two = MODULE.package(str(config), str(second), 'abcde')
            self.assertEqual(first.read_bytes(), second.read_bytes())
            self.assertEqual(one, two)
            with zipfile.ZipFile(first) as archive:
                expected = ['index.mjs'] + [
                    f'operational-mediator/{name}' for name, _ in MODULE.ARTIFACTS]
                self.assertEqual(archive.namelist(), expected)
                for info in archive.infolist():
                    self.assertEqual(info.date_time, (1980, 1, 1, 0, 0, 0))
                    self.assertEqual(stat.S_IMODE(info.external_attr >> 16), 0o444)
                source = archive.read('index.mjs')
                self.assertIn(b'createOperationalMediatorLambdaBootstrap', source)
                self.assertNotIn(b'accessKeyId: "synthetic"', source)

    def test_refuses_symlinked_artifact_and_existing_destination(self):
        with tempfile.TemporaryDirectory() as directory:
            config = self.configuration(directory)
            target = config / 'main-plan.json'
            target.unlink()
            os.symlink(config / 'dlq-plan.json', target)
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.package(str(config), str(Path(directory) / 'bad.zip'), 'abcde')
            target.unlink()
            target.write_bytes(b'{}')
            existing = Path(directory) / 'existing.zip'
            existing.write_bytes(b'x')
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.package(str(config), str(existing), 'abcde')

    def test_refuses_bundle_for_another_api_or_cross_domain_generation(self):
        with tempfile.TemporaryDirectory() as directory:
            config = self.configuration(directory)
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.package(str(config), str(Path(directory) / 'wrong-api.zip'), 'other')
            dlq = json.loads((config / 'dlq-bundle.json').read_text())
            dlq['binding']['generationId'] = 'old-generation'
            (config / 'dlq-bundle.json').write_text(json.dumps(dlq))
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.package(str(config), str(Path(directory) / 'wrong-generation.zip'), 'abcde')


if __name__ == '__main__':
    unittest.main()
