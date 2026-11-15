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
    def archive(self, directory, operational=False, api_id='abcde',
                installation_id='install'):
        target = Path(directory) / ('operational.zip' if operational else 'closed.zip')
        names = MODULE.OPERATIONAL_ENTRIES if operational else ('index.mjs',)
        common = {
            'installationId': installation_id,
            'generationId': 'generation',
            'epochId': 'epoch',
            'apiId': api_id,
            'certificateSha256': '1' * 64,
            'rootVersion': '7',
        }
        with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as archive:
            for name in names:
                value = b'fixture'
                if name.endswith('main-bundle.json'):
                    value = json.dumps({
                        'binding': {**common, 'storeId': 'main'},
                        'publicKeyPem': 'admin-key',
                    }).encode()
                elif name.endswith('dlq-bundle.json'):
                    value = json.dumps({
                        'binding': {**common, 'sessionId': 'session'},
                        'publicKeyPem': 'admin-key',
                    }).encode()
                archive.writestr(name, value)
        return target

    def values(self, directory, operational=False):
        phase = 'Operational' if operational else 'Closed'
        values = {
            'phase': phase,
            'artifact': str(self.archive(directory, operational).resolve()),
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
            'authority_table_arn': (
                'arn:aws:dynamodb:us-east-2:620444453976:table/'
                'posta-freshness-authority-AuthorityTable-8QA4U396H3FB'),
            'installation_id': 'install' if operational else None,
            'main_witness_endpoint': (
                'https://main.example.test/v1/witness/exchange'
                if operational else None),
            'main_witness_id': 'main' if operational else None,
            'main_witness_secret_arn': (
                'arn:aws:secretsmanager:us-east-2:620444453976:secret:main-token'
                if operational else None),
            'dlq_witness_endpoint': (
                'https://dlq.example.test/v1/witness/exchange'
                if operational else None),
            'dlq_witness_id': 'dlq' if operational else None,
            'dlq_witness_secret_arn': (
                'arn:aws:secretsmanager:us-east-2:620444453976:secret:dlq-token'
                if operational else None),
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
            self.assertEqual(result['parameterCount'], 17)
            self.assertEqual(mapped['InstallationId'], 'install')
            self.assertEqual(mapped['MainWitnessId'], 'main')
            self.assertEqual(mapped['DlqWitnessId'], 'dlq')
            self.assertNotIn('abcde', json.dumps(parameters))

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
