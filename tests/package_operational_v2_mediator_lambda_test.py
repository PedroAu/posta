import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'scripts/package-operational-v2-mediator-lambda.py'
SPEC = importlib.util.spec_from_file_location('package_operational_v2', SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class OperationalV2PackageTest(unittest.TestCase):
    def configuration(self, directory):
        config = Path(directory) / 'config'
        config.mkdir()
        node = shutil.which('node')
        self.assertIsNotNone(node)
        generator = r'''
import { createPublicKey } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createOperationalV2AuthorityFixture } from "./tests/helpers/operational-v2-authority-fixture.mjs";
const fixture = await createOperationalV2AuthorityFixture();
const files = { mainPlanBytes: "main-plan.json", dlqPlanBytes: "dlq-plan.json", mainBundleBytes: "main-bundle.json", dlqBundleBytes: "dlq-bundle.json", administrativePublicKeyPem: "administrative-public-key.pem", mainWitnessPublicKeyPem: "main-witness-public-key.pem", dlqWitnessPublicKeyPem: "dlq-witness-public-key.pem", mainWitnessPinsBytes: "main-witness-pins.json", dlqWitnessPinsBytes: "dlq-witness-pins.json" };
for (const [name, target] of Object.entries(files)) writeFileSync(join(process.env.POSTA_TEST_DIR, target), fixture.artifacts[name]);
const admin = createPublicKey(fixture.artifacts.administrativePublicKeyPem).export({ type: "spki", format: "der" }).toString("base64url");
writeFileSync(join(process.env.POSTA_TEST_DIR, "handover.json"), JSON.stringify({ version: 1, protocol: "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2", expectedDigest: fixture.verifiedHandover.digest, publicKey: admin, envelope: { payload: fixture.verifiedHandover.payload, signature: fixture.verifiedHandover.signature } }));
'''
        environment = dict(os.environ)
        environment.update({
            'NODE_ENV': 'production',
            'AWS_LAMBDA_FUNCTION_NAME': 'posta-package-fixture',
            'POSTA_TEST_DIR': str(config),
        })
        result = subprocess.run(
            [node, '--input-type=module', '-e', generator], cwd=ROOT,
            env=environment, check=False, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        for name in ('main-plan.json', 'dlq-plan.json', 'main-bundle.json',
                     'dlq-bundle.json', 'administrative-public-key.pem',
                     'main-witness-public-key.pem', 'dlq-witness-public-key.pem',
                     'main-witness-pins.json', 'dlq-witness-pins.json'):
            self.assertTrue((config / name).exists(), name)
        return config

    def test_package_is_separate_deterministic_and_contains_handover(self):
        with tempfile.TemporaryDirectory() as directory:
            digest_dir = Path(directory) / 'digest'
            digest_dir.mkdir()
            config = self.configuration(digest_dir)
            first = Path(directory) / 'first.zip'
            second = Path(directory) / 'second.zip'
            one = MODULE.package(str(config), str(first), 'abcde')
            two = MODULE.package(str(config), str(second), 'abcde')
            self.assertEqual(first.read_bytes(), second.read_bytes())
            self.assertEqual(one, two)
            with zipfile.ZipFile(first) as archive:
                self.assertEqual(archive.namelist(), ['index.mjs'] + [
                    f'operational-v2-mediator/{name}' for name, _ in MODULE.BASE.ARTIFACTS
                ] + ['operational-v2-mediator/handover.json'])
                source = archive.read('index.mjs')
                self.assertIn(b'createOperationalV2MediatorLambdaBootstrap', source)
                self.assertIn(b'DynamoDBClient', source)
                self.assertIn(b'OperationalV2', source)
                index = Path(directory) / 'index.mjs'
                index.write_bytes(source)
                extracted = Path(directory) / 'extracted'
                archive.extractall(extracted)
            node = shutil.which('node')
            self.assertIsNotNone(node)
            imported = subprocess.run(
                [node, '--input-type=module', '-e',
                 f'import({json.dumps(index.as_uri())})'],
                check=False, capture_output=True, text=True,
            )
            self.assertEqual(imported.returncode, 0, imported.stderr)
            runner = r'''
import { createOperationalV2AuthorityFixture } from "./tests/helpers/operational-v2-authority-fixture.mjs";
const fixture = await createOperationalV2AuthorityFixture();
let calls = 0;
globalThis.fetch = async (...args) => { calls += 1; return fixture.observerFetch(...args); };
process.env.NODE_ENV = "production";
process.env.AWS_LAMBDA_FUNCTION_NAME = "posta-v2-package-fixture";
process.env.POSTA_MEDIATOR_PHASE = "OperationalV2";
process.env.POSTA_MAIN_WITNESS_ENDPOINT = fixture.environment.mainWitnessEndpoint;
process.env.POSTA_MAIN_WITNESS_CLIENT_ID = fixture.environment.mainServiceTokenClientId;
process.env.POSTA_MAIN_WITNESS_CLIENT_SECRET = fixture.environment.mainServiceTokenClientSecret;
process.env.POSTA_DLQ_WITNESS_ENDPOINT = fixture.environment.dlqWitnessEndpoint;
process.env.POSTA_DLQ_WITNESS_CLIENT_ID = fixture.environment.dlqServiceTokenClientId;
process.env.POSTA_DLQ_WITNESS_CLIENT_SECRET = fixture.environment.dlqServiceTokenClientSecret;
const { handler } = await import(process.env.POSTA_TEST_INDEX);
const response = await handler({}, { getRemainingTimeInMillis: () => 10_000 });
if (response?.statusCode !== 503 || calls < 2) { console.error(JSON.stringify({ response, calls })); process.exit(2); }
'''
            environment = dict(os.environ)
            environment.update({
                'NODE_ENV': 'production',
                'AWS_LAMBDA_FUNCTION_NAME': 'posta-v2-package-fixture',
                'POSTA_TEST_INDEX': (extracted / 'index.mjs').as_uri(),
            })
            invoked = subprocess.run(
                [node, '--input-type=module', '-e', runner], cwd=ROOT,
                env=environment, check=False, capture_output=True, text=True,
            )
            self.assertEqual(invoked.returncode, 0, invoked.stderr)

    def test_package_requires_handover(self):
        with tempfile.TemporaryDirectory() as directory:
            config = self.configuration(directory)
            (config / 'handover.json').unlink()
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.package(str(config), str(Path(directory) / 'missing.zip'), 'abcde')

    def test_tampered_signature_pins_roots_and_duplicate_keys_leave_no_zip(self):
        with tempfile.TemporaryDirectory() as directory:
            config = self.configuration(directory)
            originals = {path.name: path.read_bytes() for path in config.iterdir()}
            signature = json.loads(originals['handover.json'])
            actual = signature['envelope']['signature']
            signature['envelope']['signature'] = ('A' if actual[0] != 'A' else 'B') + actual[1:]
            root = json.loads(originals['main-bundle.json'])
            root['expectedAnchorDigest'] = 'f' * 64
            cases = (
                ('signature', 'handover.json', json.dumps(signature).encode()),
                ('pins-bytes', 'main-witness-pins.json', originals['main-witness-pins.json'] + b'\n'),
                ('root-digest', 'main-bundle.json', json.dumps(root).encode()),
                ('duplicate-key', 'dlq-witness-public-key.pem', originals['main-witness-public-key.pem']),
            )
            for label, name, replacement in cases:
                with self.subTest(label=label):
                    target = config / name
                    target.write_bytes(replacement)
                    output = Path(directory) / f'{label}.zip'
                    try:
                        with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                            MODULE.package(str(config), str(output), 'abcde')
                        self.assertFalse(output.exists())
                    finally:
                        target.write_bytes(originals[name])

    def test_package_rejects_invalid_handover_signature_and_key_material(self):
        with tempfile.TemporaryDirectory() as directory:
            config = self.configuration(directory)
            handover = json.loads((config / 'handover.json').read_text())
            handover['publicKey'] = 'not-a-key'
            (config / 'handover.json').write_text(json.dumps(handover))
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.package(str(config), str(Path(directory) / 'bad-handover.zip'), 'abcde')
            digest_dir = Path(directory) / 'digest'
            digest_dir.mkdir()
            config = self.configuration(digest_dir)
            handover = json.loads((config / 'handover.json').read_text())
            handover['expectedDigest'] = '0' * 64
            (config / 'handover.json').write_text(json.dumps(handover))
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.package(str(config), str(Path(directory) / 'bad-digest.zip'), 'abcde')
            second = Path(directory) / 'second'
            second.mkdir()
            config = self.configuration(second)
            (config / 'main-witness-public-key.pem').write_text('not-a-pem')
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.package(str(config), str(Path(directory) / 'bad-key.zip'), 'abcde')
            third = Path(directory) / 'third'
            third.mkdir()
            config = self.configuration(third)
            private = third / 'x25519.key'
            public = third / 'x25519.pem'
            subprocess.run(['openssl', 'genpkey', '-algorithm', 'X25519', '-out', str(private)], check=True, capture_output=True)
            public.write_bytes(subprocess.check_output(['openssl', 'pkey', '-in', str(private), '-pubout']))
            (config / 'main-witness-public-key.pem').write_bytes(public.read_bytes())
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.package(str(config), str(Path(directory) / 'x25519.zip'), 'abcde')


if __name__ == '__main__':
    unittest.main()
