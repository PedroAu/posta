import hashlib
import importlib.util
import json
from pathlib import Path
import stat
import tempfile
import unittest
import zipfile


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'scripts/prepare-mediator-phased-deployment.py'
SPEC = importlib.util.spec_from_file_location(
    'prepare_mediator_phased_deployment', SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class MediatorPhasedDeploymentTest(unittest.TestCase):
    def configuration(self, directory, api_id='abcde',
                      installation_id='install'):
        config = Path(directory) / 'config'
        config.mkdir()
        common = {
            'installationId': installation_id,
            'generationId': 'generation',
            'epochId': 'epoch',
            'apiId': api_id,
            'certificateSha256': '1' * 64,
            'rootVersion': '7',
        }
        for name, _ in MODULE.CANONICAL_PACKAGER.ARTIFACTS:
            value = b'fixture\n' if name.endswith('.pem') else b'{}\n'
            if name == 'main-bundle.json':
                value = json.dumps({
                    'binding': {**common, 'storeId': 'main'},
                    'publicKeyPem': 'admin-key',
                }).encode()
            elif name == 'dlq-bundle.json':
                value = json.dumps({
                    'binding': {**common, 'sessionId': 'session'},
                    'publicKeyPem': 'admin-key',
                }).encode()
            elif name == 'main-witness-pins.json':
                value = json.dumps({
                    'authorityDomainId': 'cloudflare-rhcursos',
                    'objectId': 'main-object',
                    'witnessId': 'main-witness',
                    'observerKeyId': 'a' * 64,
                }).encode()
            elif name == 'dlq-witness-pins.json':
                value = json.dumps({
                    'authorityDomainId': 'cloudflare-rhcursos',
                    'objectId': 'dlq-object',
                    'witnessId': 'dlq-witness',
                    'observerKeyId': 'b' * 64,
                }).encode()
            (config / name).write_bytes(value)
        return config

    def archive(self, directory, operational=False, api_id='abcde',
                config=None, phase='Operational'):
        target = Path(directory) / (f'{phase.lower()}.zip' if operational else 'closed.zip')
        if operational:
            packager = (MODULE.ATTESTED_PACKAGER if phase == 'AttestedClosed'
                        else MODULE.OBSERVED_PACKAGER
                        if phase == 'ObservedClosed'
                        else MODULE.CANONICAL_PACKAGER)
            packager.package(str(config.resolve()), str(target.resolve()), api_id)
            return target
        MODULE.CLOSED_PACKAGER.package(str(target.resolve()))
        return target

    def values(self, directory, operational=False, phase=None):
        phase = phase or ('Operational' if operational else 'Closed')
        operational = phase in ('Operational', 'ObservedClosed',
                                'AttestedClosed')
        config = self.configuration(directory) if operational else None
        values = {
            'phase': phase,
            'artifact': str(self.archive(
                directory, operational, config=config, phase=phase).resolve()),
            'destination': str((Path(directory) / 'parameters.json').resolve()),
            'artifact_bucket': 'posta-artifacts-fixture',
            'artifact_key': 'mediator/artifact.zip',
            'artifact_version': 'version-1',
            'domain_name': MODULE.DOMAIN,
            'certificate_arn': (
                'arn:aws:acm:us-east-2:620444453976:certificate/'
                '11111111-1111-4111-8111-111111111111'),
            'truststore_uri': 's3://posta-trust-fixture/mediator/ca.pem',
            'truststore_version': 'trust-version-1',
            'api_id': 'abcde' if operational else None,
            'operational_config_dir': (
                str(config.resolve()) if config is not None else None),
            'installation_id': 'install' if operational else None,
            'main_witness_endpoint': (
                'https://main.example.test/v2/witness/observe'
                if operational else None),
            'main_witness_secret_arn': (
                'arn:aws:secretsmanager:us-east-2:620444453976:secret:main-token'
                if operational else None),
            'dlq_witness_endpoint': (
                'https://dlq.example.test/v2/witness/observe'
                if operational else None),
            'dlq_witness_secret_arn': (
                'arn:aws:secretsmanager:us-east-2:620444453976:secret:dlq-token'
                if operational else None),
            'authority_table_arn': (
                'arn:aws:dynamodb:us-east-2:620444453976:table/posta-fixture'
                if phase in ('ObservedClosed', 'AttestedClosed') else None),
        }
        return values

    def test_closed_parameters_bind_the_exact_minimal_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            values = self.values(directory)
            result = MODULE.prepare(values)
            artifact = Path(values['artifact']).read_bytes()
            parameters = json.loads(Path(values['destination']).read_text())
            mapped = {item['ParameterKey']: item['ParameterValue']
                      for item in parameters}
            self.assertEqual(result['phase'], 'Closed')
            self.assertEqual(result['parameterCount'], 9)
            self.assertEqual(result['artifactSha256'], hashlib.sha256(artifact).hexdigest())
            self.assertEqual(mapped['Phase'], 'Closed')
            self.assertEqual(set(mapped), {
                'Phase', 'ArtifactBucket', 'ArtifactKey', 'ArtifactObjectVersion',
                'CodeSha256', 'DomainName', 'ServerCertificateArn',
                'TruststoreUri', 'TruststoreVersion',
            })
            self.assertEqual(stat.S_IMODE(Path(values['destination']).stat().st_mode), 0o600)

    def test_operational_parameters_require_matching_embedded_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            values = self.values(directory, operational=True)
            result = MODULE.prepare(values)
            parameters = json.loads(Path(values['destination']).read_text())
            mapped = {item['ParameterKey']: item['ParameterValue']
                      for item in parameters}
            self.assertEqual(result['parameterCount'], 14)
            self.assertEqual(mapped['InstallationId'], 'install')
            self.assertNotIn('MainWitnessId', mapped)
            self.assertNotIn('DlqWitnessId', mapped)
            self.assertNotIn('abcde', json.dumps(parameters))
            self.assertNotIn('AuthorityTableArn', mapped)

    def test_observed_closed_uses_distinct_canonical_archive_and_exact_table(self):
        with tempfile.TemporaryDirectory() as directory:
            values = self.values(directory, phase='ObservedClosed')
            result = MODULE.prepare(values)
            parameters = json.loads(Path(values['destination']).read_text())
            mapped = {item['ParameterKey']: item['ParameterValue']
                      for item in parameters}
            self.assertEqual(result['phase'], 'ObservedClosed')
            self.assertEqual(result['parameterCount'], 15)
            self.assertEqual(mapped['AuthorityTableArn'],
                             values['authority_table_arn'])
            operational = Path(directory) / 'operational-comparison.zip'
            MODULE.CANONICAL_PACKAGER.package(
                values['operational_config_dir'], str(operational.resolve()), 'abcde')
            self.assertNotEqual(Path(values['artifact']).read_bytes(),
                                operational.read_bytes())
            values['authority_table_arn'] = (
                'arn:aws:dynamodb:us-east-2:000000000000:table/posta-fixture')
            values['destination'] = str((Path(directory) / 'rejected.json').resolve())
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.prepare(values)

    def test_attested_closed_requires_its_distinct_archive_and_exact_table(self):
        with tempfile.TemporaryDirectory() as directory:
            values = self.values(directory, phase='AttestedClosed')
            result = MODULE.prepare(values)
            parameters = json.loads(Path(values['destination']).read_text())
            mapped = {item['ParameterKey']: item['ParameterValue']
                      for item in parameters}
            self.assertEqual(result['phase'], 'AttestedClosed')
            self.assertEqual(result['parameterCount'], 15)
            self.assertEqual(mapped['AuthorityTableArn'],
                             values['authority_table_arn'])
            observed = Path(directory) / 'observed-comparison.zip'
            MODULE.OBSERVED_PACKAGER.package(
                values['operational_config_dir'], str(observed.resolve()),
                'abcde')
            attested_bytes = Path(values['artifact']).read_bytes()
            self.assertNotEqual(attested_bytes, observed.read_bytes())
            values['artifact'] = str(observed.resolve())
            values['destination'] = str(
                (Path(directory) / 'observed-rejected.json').resolve())
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.prepare(values)

            observed_directory = Path(directory) / 'observed-values'
            observed_directory.mkdir()
            observed_values = self.values(
                observed_directory, phase='ObservedClosed')
            substituted = observed_directory / 'attested-substituted.zip'
            substituted.write_bytes(attested_bytes)
            observed_values['artifact'] = str(substituted.resolve())
            # Restore the canonical AttestedClosed archive as an ObservedClosed
            # input; phase-specific entrypoints must not be interchangeable.
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.prepare(observed_values)

    def test_refuses_closed_zip_with_open_handler(self):
        with tempfile.TemporaryDirectory() as directory:
            values = self.values(directory)
            replacement = Path(directory) / 'open-closed.zip'
            with zipfile.ZipFile(replacement, 'w', zipfile.ZIP_DEFLATED) as archive:
                archive.writestr(
                    'index.mjs',
                    b'export async function handler() { '
                    b'return { statusCode: 200, body: "OPEN" }; }\n')
            MODULE.inspect_archive(replacement.read_bytes(), 'Closed')
            values['artifact'] = str(replacement.resolve())
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.prepare(values)

    def test_refuses_wrong_api_reused_witness_and_extra_archive_entry(self):
        with tempfile.TemporaryDirectory() as directory:
            values = self.values(directory, operational=True)
            values['api_id'] = 'other'
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.prepare(values)
        with tempfile.TemporaryDirectory() as directory:
            values = self.values(directory, operational=True)
            values['dlq_witness_secret_arn'] = values['main_witness_secret_arn']
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.prepare(values)
        with tempfile.TemporaryDirectory() as directory:
            values = self.values(directory)
            with zipfile.ZipFile(values['artifact'], 'a') as archive:
                archive.writestr('unexpected', b'x')
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.prepare(values)

    def test_refuses_operational_zip_with_substituted_index(self):
        with tempfile.TemporaryDirectory() as directory:
            values = self.values(directory, operational=True)
            artifact = Path(values['artifact'])
            with zipfile.ZipFile(artifact) as archive:
                entries = [(item, archive.read(item.filename))
                           for item in archive.infolist()]
            replacement = Path(directory) / 'substituted.zip'
            with zipfile.ZipFile(replacement, 'w', zipfile.ZIP_DEFLATED) as archive:
                for item, data in entries:
                    if item.filename == 'index.mjs':
                        data = (b'import { DynamoDBClient } from "@aws-sdk/client-dynamodb";\n'
                                b'export async function handler() { return { statusCode: 200 }; }\n')
                    archive.writestr(item.filename, data)
            MODULE.inspect_archive(
                replacement.read_bytes(), 'Operational', 'abcde', 'install')
            values['artifact'] = str(replacement.resolve())
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.prepare(values)

    def test_refuses_wrong_domain_existing_destination_and_symlink_artifact(self):
        with tempfile.TemporaryDirectory() as directory:
            values = self.values(directory)
            values['domain_name'] = 'wrong.rhcursos.com.br'
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.prepare(values)
        with tempfile.TemporaryDirectory() as directory:
            values = self.values(directory)
            Path(values['destination']).write_text('keep')
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.prepare(values)
        with tempfile.TemporaryDirectory() as directory:
            values = self.values(directory)
            real = Path(values['artifact'])
            link = Path(directory) / 'link.zip'
            link.symlink_to(real)
            values['artifact'] = str(link.resolve(strict=False))
            # Path.resolve follows the link, so preserve a direct symlink path.
            values['artifact'] = str(link.absolute())
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                MODULE.prepare(values)


if __name__ == '__main__':
    unittest.main()
