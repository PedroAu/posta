#!/usr/bin/env python3
"""Build an immutable operational mediator Lambda archive without upload."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import zipfile
import re

ROOT = Path(__file__).resolve().parents[1]
ENTRYPOINT = ROOT / 'server/intake/operational-mediator-lambda-bootstrap.mjs'
ESBUILD = ROOT / 'node_modules/.bin/esbuild'
ARTIFACTS = (
    ('main-plan.json', 16384),
    ('dlq-plan.json', 16384),
    ('main-bundle.json', 16384),
    ('dlq-bundle.json', 16384),
    ('administrative-public-key.pem', 4096),
    ('main-witness-public-key.pem', 4096),
    ('dlq-witness-public-key.pem', 4096),
    ('main-witness-pins.json', 4096),
    ('dlq-witness-pins.json', 4096),
)
API_ID = re.compile(r'^[a-z0-9]{5,20}$')
PIN_ID = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
PIN_HASH = re.compile(r'^[0-9a-f]{64}$')


def read_regular(path, limit):
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    except OSError as error:
        raise RuntimeError('operational mediator package unavailable') from error
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size < 1 or before.st_size > limit:
            raise RuntimeError('operational mediator package unavailable')
        data = bytearray()
        while len(data) <= limit:
            chunk = os.read(descriptor, min(4096, limit + 1 - len(data)))
            if not chunk:
                break
            data.extend(chunk)
        after = os.fstat(descriptor)
        fields = ('st_dev', 'st_ino', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        if len(data) != before.st_size or len(data) > limit or any(
                getattr(before, key) != getattr(after, key) for key in fields):
            raise RuntimeError('operational mediator package unavailable')
        return bytes(data)
    finally:
        os.close(descriptor)


def zip_entry(name, data):
    info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
    info.compress_type = zipfile.ZIP_DEFLATED
    info.create_system = 3
    info.external_attr = (stat.S_IFREG | 0o444) << 16
    return info, data


def validate_bindings(artifacts, api_id):
    if not isinstance(api_id, str) or not API_ID.fullmatch(api_id):
        raise RuntimeError('operational mediator package unavailable')
    values = {}
    for name in ('main-bundle.json', 'dlq-bundle.json'):
        try:
            value = json.loads(dict(artifacts)[name])
        except (KeyError, TypeError, UnicodeDecodeError, json.JSONDecodeError) as error:
            raise RuntimeError('operational mediator package unavailable') from error
        if not isinstance(value, dict) or not isinstance(value.get('binding'), dict):
            raise RuntimeError('operational mediator package unavailable')
        values[name] = value
    main = values['main-bundle.json']['binding']
    dlq = values['dlq-bundle.json']['binding']
    common = ('installationId', 'generationId', 'epochId', 'apiId',
              'certificateSha256', 'rootVersion')
    if (main.get('apiId') != api_id or dlq.get('apiId') != api_id or
            any(main.get(field) != dlq.get(field) for field in common) or
            values['main-bundle.json'].get('publicKeyPem') !=
            values['dlq-bundle.json'].get('publicKeyPem')):
        raise RuntimeError('operational mediator package unavailable')
    pins = []
    expected_pin_fields = {
        'authorityDomainId', 'objectId', 'witnessId', 'observerKeyId'}
    for name in ('main-witness-pins.json', 'dlq-witness-pins.json'):
        try:
            value = json.loads(dict(artifacts)[name])
        except (KeyError, TypeError, UnicodeDecodeError, json.JSONDecodeError) as error:
            raise RuntimeError('operational mediator package unavailable') from error
        if (not isinstance(value, dict) or set(value) != expected_pin_fields or
                any(not PIN_ID.fullmatch(value.get(field, '')) for field in
                    ('authorityDomainId', 'objectId', 'witnessId')) or
                not PIN_HASH.fullmatch(value.get('observerKeyId', ''))):
            raise RuntimeError('operational mediator package unavailable')
        pins.append(value)
    if (pins[0]['objectId'] == pins[1]['objectId'] or
            pins[0]['witnessId'] == pins[1]['witnessId'] or
            pins[0]['observerKeyId'] == pins[1]['observerKeyId']):
        raise RuntimeError('operational mediator package unavailable')


def package(config_dir, destination, api_id):
    config = Path(config_dir)
    output = Path(destination)
    if (not config.is_absolute() or not config.is_dir() or config.is_symlink() or
            not output.is_absolute() or output.suffix != '.zip' or
            not output.parent.is_dir() or output.exists() or output.is_symlink() or
            not ESBUILD.is_file()):
        raise RuntimeError('operational mediator package unavailable')
    artifacts = [(name, read_regular(config / name, limit)) for name, limit in ARTIFACTS]
    validate_bindings(artifacts, api_id)
    with tempfile.TemporaryDirectory(prefix='posta-operational-mediator-') as directory:
        bundle = Path(directory) / 'index.mjs'
        result = subprocess.run([
            str(ESBUILD), str(ENTRYPOINT), '--bundle', '--platform=node', '--target=node22',
            '--format=esm', '--log-level=error', f'--outfile={bundle}',
        ], cwd=ROOT, check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
           env={'PATH': os.environ.get('PATH', '')})
        if result.returncode != 0:
            raise RuntimeError('operational mediator package unavailable')
        bundled = read_regular(bundle, 8 * 1024 * 1024)
        descriptor = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                             os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(descriptor, 'w+b', closefd=False) as stream:
                with zipfile.ZipFile(stream, mode='w', compression=zipfile.ZIP_DEFLATED,
                                     compresslevel=9) as archive:
                    info, data = zip_entry('index.mjs', bundled)
                    archive.writestr(info, data)
                    for name, data in artifacts:
                        info, value = zip_entry(f'operational-mediator/{name}', data)
                        archive.writestr(info, value)
                stream.flush()
                os.fsync(stream.fileno())
        except BaseException:
            try:
                output.unlink()
            except OSError:
                pass
            raise
        finally:
            os.close(descriptor)
    data = read_regular(output, 16 * 1024 * 1024)
    digest = hashlib.sha256(data).digest()
    return {
        'bytes': len(data),
        'sha256': digest.hex(),
        'codeSha256': base64.b64encode(digest).decode('ascii'),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config-dir', required=True)
    parser.add_argument('--destination', required=True)
    parser.add_argument('--api-id', required=True)
    args = parser.parse_args()
    print(json.dumps(package(args.config_dir, args.destination, args.api_id), sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError, zipfile.BadZipFile):
        print('operational mediator package unavailable', file=os.sys.stderr)
        raise SystemExit(1)
