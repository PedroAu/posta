#!/usr/bin/env python3
"""Prepare fail-closed CloudFormation parameters for the phased mediator.

This command performs no AWS call and never uploads an artifact. It binds the
local ZIP bytes to CodeSha256, reconstructs the canonical Closed ZIP, and for
Operational also checks the embedded signed bundle identities and rebuilds the
ZIP byte for byte from the approved configuration directory.
"""
import argparse
import base64
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import zipfile


ACCOUNT = '620444453976'
REGION = 'us-east-2'
DOMAIN = 'autoridade-posta.rhcursos.com.br'
API_ID = re.compile(r'^[a-z0-9]{5,20}$')
BUCKET = re.compile(r'^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$')
CERTIFICATE_ARN = re.compile(
    rf'^arn:aws:acm:{REGION}:{ACCOUNT}:certificate/[a-f0-9-]+$')
SECRET_ARN = re.compile(
    rf'^arn:aws:secretsmanager:{REGION}:{ACCOUNT}:secret:[A-Za-z0-9/_+=.@-]+$')
ENDPOINT = re.compile(r'^https://[A-Za-z0-9.-]+/v2/witness/observe$')
TABLE_ARN = re.compile(
    rf'^arn:aws:dynamodb:{REGION}:{ACCOUNT}:table/[A-Za-z0-9_.-]{{3,255}}$')
IDENTIFIER = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
HASH = re.compile(r'^[0-9a-f]{64}$')
INSTALLATION = re.compile(r'^[A-Za-z0-9._-]{1,128}$')
OPERATIONAL_ENTRIES = (
    'index.mjs',
    'operational-mediator/main-plan.json',
    'operational-mediator/dlq-plan.json',
    'operational-mediator/main-bundle.json',
    'operational-mediator/dlq-bundle.json',
    'operational-mediator/administrative-public-key.pem',
    'operational-mediator/main-witness-public-key.pem',
    'operational-mediator/dlq-witness-public-key.pem',
    'operational-mediator/main-witness-pins.json',
    'operational-mediator/dlq-witness-pins.json',
)
COMMON_BINDING_FIELDS = (
    'installationId', 'generationId', 'epochId', 'apiId',
    'certificateSha256', 'rootVersion',
)
PACKAGER_PATH = Path(__file__).with_name(
    'package-operational-mediator-lambda.py')
PACKAGER_SPEC = importlib.util.spec_from_file_location(
    'posta_operational_mediator_packager', PACKAGER_PATH)
if PACKAGER_SPEC is None or PACKAGER_SPEC.loader is None:
    raise RuntimeError('mediator deployment preparation unavailable')
CANONICAL_PACKAGER = importlib.util.module_from_spec(PACKAGER_SPEC)
PACKAGER_SPEC.loader.exec_module(CANONICAL_PACKAGER)
OBSERVED_PACKAGER_PATH = Path(__file__).with_name(
    'package-observed-closed-mediator-lambda.py')
OBSERVED_PACKAGER_SPEC = importlib.util.spec_from_file_location(
    'posta_observed_closed_mediator_packager', OBSERVED_PACKAGER_PATH)
if OBSERVED_PACKAGER_SPEC is None or OBSERVED_PACKAGER_SPEC.loader is None:
    raise RuntimeError('mediator deployment preparation unavailable')
OBSERVED_PACKAGER = importlib.util.module_from_spec(OBSERVED_PACKAGER_SPEC)
OBSERVED_PACKAGER_SPEC.loader.exec_module(OBSERVED_PACKAGER)
ATTESTED_PACKAGER_PATH = Path(__file__).with_name(
    'package-attested-closed-mediator-lambda.py')
ATTESTED_PACKAGER_SPEC = importlib.util.spec_from_file_location(
    'posta_attested_closed_mediator_packager', ATTESTED_PACKAGER_PATH)
if ATTESTED_PACKAGER_SPEC is None or ATTESTED_PACKAGER_SPEC.loader is None:
    raise RuntimeError('mediator deployment preparation unavailable')
ATTESTED_PACKAGER = importlib.util.module_from_spec(ATTESTED_PACKAGER_SPEC)
ATTESTED_PACKAGER_SPEC.loader.exec_module(ATTESTED_PACKAGER)
CLOSED_PACKAGER_PATH = Path(__file__).with_name(
    'package-mediator-lambda-closed.py')
CLOSED_PACKAGER_SPEC = importlib.util.spec_from_file_location(
    'posta_closed_mediator_packager', CLOSED_PACKAGER_PATH)
if CLOSED_PACKAGER_SPEC is None or CLOSED_PACKAGER_SPEC.loader is None:
    raise RuntimeError('mediator deployment preparation unavailable')
CLOSED_PACKAGER = importlib.util.module_from_spec(CLOSED_PACKAGER_SPEC)
CLOSED_PACKAGER_SPEC.loader.exec_module(CLOSED_PACKAGER)


def unavailable():
    raise RuntimeError('mediator deployment preparation unavailable')


def read_regular(path, limit=16 * 1024 * 1024):
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC |
                             os.O_NONBLOCK)
    except OSError as error:
        raise RuntimeError('mediator deployment preparation unavailable') from error
    try:
        before = os.fstat(descriptor)
        if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or
                before.st_size < 1 or before.st_size > limit):
            unavailable()
        value = bytearray()
        while len(value) <= limit:
            chunk = os.read(descriptor, min(65536, limit + 1 - len(value)))
            if not chunk:
                break
            value.extend(chunk)
        after = os.fstat(descriptor)
        fields = ('st_dev', 'st_ino', 'st_mode', 'st_nlink', 'st_size',
                  'st_mtime_ns', 'st_ctime_ns')
        if (len(value) != before.st_size or len(value) > limit or
                any(getattr(before, field) != getattr(after, field)
                    for field in fields)):
            unavailable()
        return bytes(value)
    finally:
        os.close(descriptor)


def inspect_archive(data, phase, api_id=None, installation_id=None):
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            infos = archive.infolist()
            names = [item.filename for item in infos]
            expected = ['index.mjs'] if phase == 'Closed' else list(OPERATIONAL_ENTRIES)
            if (names != expected or len(names) != len(set(names))):
                unavailable()
            if any(item.is_dir() or item.flag_bits & 0x1 or
                   item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED) or
                   item.file_size < 1 or item.file_size > 8 * 1024 * 1024
                   for item in infos):
                unavailable()
            if sum(item.file_size for item in infos) > 12 * 1024 * 1024:
                unavailable()
            if phase == 'Closed':
                return
            if not API_ID.fullmatch(api_id or '') or not INSTALLATION.fullmatch(
                    installation_id or ''):
                unavailable()
            bundles = []
            for name in ('operational-mediator/main-bundle.json',
                         'operational-mediator/dlq-bundle.json'):
                try:
                    value = json.loads(archive.read(name))
                except (KeyError, UnicodeDecodeError, json.JSONDecodeError) as error:
                    raise RuntimeError(
                        'mediator deployment preparation unavailable') from error
                if (not isinstance(value, dict) or
                        not isinstance(value.get('binding'), dict) or
                        not isinstance(value.get('publicKeyPem'), str) or
                        not value['publicKeyPem']):
                    unavailable()
                bundles.append(value)
            main, dlq = bundles
            main_binding = main['binding']
            dlq_binding = dlq['binding']
            if (main_binding.get('apiId') != api_id or
                    main_binding.get('installationId') != installation_id or
                    dlq_binding.get('apiId') != api_id or
                    dlq_binding.get('installationId') != installation_id or
                    any(main_binding.get(field) != dlq_binding.get(field)
                        for field in COMMON_BINDING_FIELDS) or
                    main['publicKeyPem'] != dlq['publicKeyPem']):
                unavailable()
            pins = []
            expected_pin_fields = {
                'authorityDomainId', 'objectId', 'witnessId', 'observerKeyId'}
            for name in ('operational-mediator/main-witness-pins.json',
                         'operational-mediator/dlq-witness-pins.json'):
                try:
                    value = json.loads(archive.read(name))
                except (KeyError, UnicodeDecodeError, json.JSONDecodeError) as error:
                    raise RuntimeError(
                        'mediator deployment preparation unavailable') from error
                if (not isinstance(value, dict) or set(value) != expected_pin_fields or
                        any(not IDENTIFIER.fullmatch(value.get(field, '')) for field in
                            ('authorityDomainId', 'objectId', 'witnessId')) or
                        not HASH.fullmatch(value.get('observerKeyId', ''))):
                    unavailable()
                pins.append(value)
            if (pins[0]['objectId'] == pins[1]['objectId'] or
                    pins[0]['witnessId'] == pins[1]['witnessId'] or
                    pins[0]['observerKeyId'] == pins[1]['observerKeyId']):
                unavailable()
    except (OSError, zipfile.BadZipFile, zipfile.LargeZipFile) as error:
        raise RuntimeError('mediator deployment preparation unavailable') from error


def verify_canonical_witnessed_archive(data, config_dir, api_id, phase):
    config = Path(config_dir) if isinstance(config_dir, str) else None
    if (config is None or not config.is_absolute() or not config.is_dir() or
            config.is_symlink()):
        unavailable()
    try:
        with tempfile.TemporaryDirectory(
                prefix='posta-mediator-preflight-') as directory:
            canonical_path = Path(directory) / 'canonical.zip'
            packager = (ATTESTED_PACKAGER if phase == 'AttestedClosed' else
                        OBSERVED_PACKAGER if phase == 'ObservedClosed' else
                        CANONICAL_PACKAGER)
            packager.package(str(config), str(canonical_path), api_id)
            canonical = read_regular(canonical_path)
    except (OSError, RuntimeError, ValueError, zipfile.BadZipFile) as error:
        raise RuntimeError(
            'mediator deployment preparation unavailable') from error
    if data != canonical:
        unavailable()


def verify_canonical_closed_archive(data):
    try:
        with tempfile.TemporaryDirectory(
                prefix='posta-closed-mediator-preflight-') as directory:
            canonical_path = Path(directory) / 'canonical.zip'
            CLOSED_PACKAGER.package(str(canonical_path))
            canonical = read_regular(canonical_path)
    except (OSError, RuntimeError, ValueError, zipfile.BadZipFile) as error:
        raise RuntimeError(
            'mediator deployment preparation unavailable') from error
    if data != canonical:
        unavailable()


def validate_common(values):
    if (not BUCKET.fullmatch(values['artifact_bucket']) or
            not values['artifact_key'] or len(values['artifact_key']) > 1024 or
            not values['artifact_version'] or len(values['artifact_version']) > 1024 or
            values['domain_name'] != DOMAIN or
            not CERTIFICATE_ARN.fullmatch(values['certificate_arn']) or
            not values['truststore_uri'].startswith('s3://') or
            not values['truststore_version'] or
            len(values['truststore_version']) > 1024):
        unavailable()
    truststore = values['truststore_uri'][5:].split('/', 1)
    if (len(truststore) != 2 or not BUCKET.fullmatch(truststore[0]) or
            not truststore[1]):
        unavailable()


def parameter(name, value):
    return {'ParameterKey': name, 'ParameterValue': value}


def prepare(values):
    if values['phase'] not in ('Closed', 'Operational', 'ObservedClosed', 'AttestedClosed'):
        unavailable()
    validate_common(values)
    artifact = Path(values['artifact'])
    destination = Path(values['destination'])
    if (not artifact.is_absolute() or not destination.is_absolute() or
            destination.suffix != '.json' or destination.exists() or
            destination.is_symlink() or not destination.parent.is_dir()):
        unavailable()
    data = read_regular(artifact)
    inspect_archive(data, values['phase'], values.get('api_id'),
                    values.get('installation_id'))
    if values['phase'] == 'Closed':
        verify_canonical_closed_archive(data)
    else:
        verify_canonical_witnessed_archive(
            data, values.get('operational_config_dir'), values.get('api_id'),
            values['phase'])
    digest = hashlib.sha256(data).digest()
    parameters = [
        parameter('Phase', values['phase']),
        parameter('ArtifactBucket', values['artifact_bucket']),
        parameter('ArtifactKey', values['artifact_key']),
        parameter('ArtifactObjectVersion', values['artifact_version']),
        parameter('CodeSha256', base64.b64encode(digest).decode('ascii')),
        parameter('DomainName', values['domain_name']),
        parameter('ServerCertificateArn', values['certificate_arn']),
        parameter('TruststoreUri', values['truststore_uri']),
        parameter('TruststoreVersion', values['truststore_version']),
    ]
    if values['phase'] in ('Operational', 'ObservedClosed', 'AttestedClosed'):
        operational = (
            ('installation_id', INSTALLATION, 'InstallationId'),
            ('main_witness_endpoint', ENDPOINT, 'MainWitnessEndpoint'),
            ('main_witness_secret_arn', SECRET_ARN, 'MainWitnessSecretArn'),
            ('dlq_witness_endpoint', ENDPOINT, 'DlqWitnessEndpoint'),
            ('dlq_witness_secret_arn', SECRET_ARN, 'DlqWitnessSecretArn'),
        )
        for source, pattern, target in operational:
            value = values.get(source)
            if not isinstance(value, str) or not pattern.fullmatch(value):
                unavailable()
            parameters.append(parameter(target, value))
        pairs = (
            ('main_witness_endpoint', 'dlq_witness_endpoint'),
            ('main_witness_secret_arn', 'dlq_witness_secret_arn'),
        )
        if any(values[left] == values[right] for left, right in pairs):
            unavailable()
    if values['phase'] in ('ObservedClosed', 'AttestedClosed'):
        authority_table_arn = values.get('authority_table_arn')
        if (not isinstance(authority_table_arn, str) or
                not TABLE_ARN.fullmatch(authority_table_arn)):
            unavailable()
        parameters.append(parameter('AuthorityTableArn', authority_table_arn))
    encoded = (json.dumps(parameters, indent=2, ensure_ascii=True) + '\n').encode()
    try:
        descriptor = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                             os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
    except OSError as error:
        raise RuntimeError('mediator deployment preparation unavailable') from error
    try:
        with os.fdopen(descriptor, 'wb', closefd=False) as stream:
            stream.write(encoded)
            stream.flush()
            os.fsync(stream.fileno())
    except BaseException:
        try:
            destination.unlink()
        except OSError:
            pass
        raise
    finally:
        os.close(descriptor)
    return {
        'artifactBytes': len(data),
        'artifactSha256': digest.hex(),
        'codeSha256': base64.b64encode(digest).decode('ascii'),
        'parameterCount': len(parameters),
        'phase': values['phase'],
    }


def parser():
    result = argparse.ArgumentParser()
    result.add_argument('--phase', choices=('Closed', 'Operational', 'ObservedClosed', 'AttestedClosed'), required=True)
    result.add_argument('--artifact', required=True)
    result.add_argument('--destination', required=True)
    result.add_argument('--artifact-bucket', required=True)
    result.add_argument('--artifact-key', required=True)
    result.add_argument('--artifact-version', required=True)
    result.add_argument('--domain-name', required=True)
    result.add_argument('--certificate-arn', required=True)
    result.add_argument('--truststore-uri', required=True)
    result.add_argument('--truststore-version', required=True)
    result.add_argument('--api-id')
    result.add_argument('--operational-config-dir')
    result.add_argument('--installation-id')
    result.add_argument('--main-witness-endpoint')
    result.add_argument('--main-witness-secret-arn')
    result.add_argument('--dlq-witness-endpoint')
    result.add_argument('--dlq-witness-secret-arn')
    result.add_argument('--authority-table-arn')
    return result


def main():
    values = vars(parser().parse_args())
    print(json.dumps(prepare(values), sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, RuntimeError, ValueError, zipfile.BadZipFile):
        print('mediator deployment preparation unavailable', file=sys.stderr)
        raise SystemExit(1)
