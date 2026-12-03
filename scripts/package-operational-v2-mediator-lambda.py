#!/usr/bin/env python3
"""Build the separate OperationalV2 mediator Lambda archive without upload."""
import argparse
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
BASE_PATH = Path(__file__).with_name('package-operational-mediator-lambda.py')
SPEC = importlib.util.spec_from_file_location('posta_operational_packager', BASE_PATH)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError('operational v2 mediator package unavailable')
BASE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BASE)
ENTRYPOINT = ROOT / 'server/intake/operational-v2-mediator-lambda-entrypoint.mjs'
HANDOVER = ('operational-v2-mediator/handover.json', 65_536)


def validate_handover(raw):
    try:
        value = json.loads(raw)
    except (TypeError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeError('operational v2 mediator package unavailable') from error
    if (not isinstance(value, dict) or set(value) != {
            'version', 'protocol', 'expectedDigest', 'publicKey', 'envelope'} or
            value['version'] != 1 or
            value['protocol'] != 'OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2' or
            not isinstance(value['expectedDigest'], str) or
            len(value['expectedDigest']) != 64 or
            any(character not in '0123456789abcdef' for character in value['expectedDigest']) or
            not isinstance(value['publicKey'], str) or not value['publicKey'] or
            not isinstance(value['envelope'], dict)):
        raise RuntimeError('operational v2 mediator package unavailable')


def validate_ed25519_keys(artifacts):
    values = dict(artifacts)
    pem_names = ('administrative-public-key.pem', 'main-witness-public-key.pem',
                 'dlq-witness-public-key.pem')
    request = json.dumps({'keys': [values[name].decode('utf-8') for name in pem_names]},
                         separators=(',', ':')).encode('utf-8')
    validator = r'''
import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
const input = JSON.parse(readFileSync(0, "utf8"));
const keys = input.keys.map((pem) => {
  const key = createPublicKey(pem);
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") process.exit(2);
  return key.export({ type: "spki", format: "der" }).toString("base64");
});
process.stdout.write(JSON.stringify(keys));
'''
    result = subprocess.run(
        ['node', '--input-type=module', '-e', validator], cwd=ROOT,
        input=request, check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    if result.returncode != 0:
        raise RuntimeError('operational v2 mediator package unavailable')
    try:
        public_keys = [base64.b64decode(value) for value in json.loads(result.stdout)]
    except (TypeError, ValueError, json.JSONDecodeError):
        raise RuntimeError('operational v2 mediator package unavailable')
    if len(set(public_keys)) != len(public_keys):
        raise RuntimeError('operational v2 mediator package unavailable')
    return public_keys[0]


def validate_handover_bindings(raw, artifacts):
    value = json.loads(raw)
    payload = value['envelope']['payload']
    bundles = {
        name: json.loads(dict(artifacts)[name])
        for name in ('main-bundle.json', 'dlq-bundle.json')
    }
    main = bundles['main-bundle.json']
    dlq = bundles['dlq-bundle.json']
    if (
        payload.get('newMainWitnessDigest') != hashlib.sha256(dict(artifacts)['main-witness-pins.json']).hexdigest() or
        payload.get('newDlqWitnessDigest') != hashlib.sha256(dict(artifacts)['dlq-witness-pins.json']).hexdigest() or
        payload.get('newMainBindingDigest') != main.get('expectedBindingDigest') or
        payload.get('newDlqBindingDigest') != dlq.get('expectedBindingDigest') or
        payload.get('newMainRootDigest') != main.get('expectedAnchorDigest') or
        payload.get('newDlqRootDigest') != dlq.get('expectedAnchorDigest') or
        payload.get('newRootVersion') != main.get('expectedRootVersion') or
        payload.get('newRootVersion') != dlq.get('expectedRootVersion') or
        payload.get('newGenerationId') != main.get('binding', {}).get('generationId') or
        payload.get('newGenerationId') != dlq.get('binding', {}).get('generationId') or
        payload.get('newEpochId') != main.get('binding', {}).get('epochId') or
        payload.get('newEpochId') != dlq.get('binding', {}).get('epochId') or
        payload.get('installationId') != main.get('binding', {}).get('installationId') or
        payload.get('installationId') != dlq.get('binding', {}).get('installationId') or
        main.get('publicKeyPem') != dlq.get('publicKeyPem') or
        main.get('publicKeyPem') != dict(artifacts)['administrative-public-key.pem'].decode('utf-8')
    ):
        raise RuntimeError('operational v2 mediator package unavailable')


def verify_handover_signature(raw, administrative_pem):
    request = json.dumps({
        'handover': json.loads(raw),
        'administrativePublicKeyPem': administrative_pem.decode('utf-8'),
    }, separators=(',', ':')).encode('utf-8')
    verifier = r'''
import { createPublicKey, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { verifyOperationalAuthorityHandoverClosed } from "./server/intake/operational-authority-handover-closed-contract.mjs";
const input = JSON.parse(readFileSync(0, "utf8"));
const admin = createPublicKey(input.administrativePublicKeyPem);
const credential = Buffer.from(input.handover.publicKey, "base64url");
const credentialKey = createPublicKey({ key: credential, format: "der", type: "spki" });
const expected = admin.export({ type: "spki", format: "der" });
if (!timingSafeEqual(expected, credentialKey.export({ type: "spki", format: "der" }))) process.exit(2);
verifyOperationalAuthorityHandoverClosed({ envelope: input.handover.envelope, publicKey: admin, expectedDigest: input.handover.expectedDigest });
'''
    result = subprocess.run(
        ['node', '--input-type=module', '-e', verifier],
        cwd=ROOT, input=request, check=False, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    if result.returncode != 0:
        raise RuntimeError('operational v2 mediator package unavailable')


def package(config_dir, destination, api_id):
    config = Path(config_dir)
    output = Path(destination)
    if (not config.is_absolute() or not config.is_dir() or config.is_symlink() or
            not output.is_absolute() or output.suffix != '.zip' or
            not output.parent.is_dir() or output.exists() or output.is_symlink() or
            not BASE.ESBUILD.is_file() or not ENTRYPOINT.is_file()):
        raise RuntimeError('operational v2 mediator package unavailable')
    artifacts = [(name, BASE.read_regular(config / name, limit))
                 for name, limit in BASE.ARTIFACTS]
    BASE.validate_bindings(artifacts, api_id)
    administrative_der = validate_ed25519_keys(artifacts)
    administrative_pem = dict(artifacts)['administrative-public-key.pem']
    handover_name, handover_limit = HANDOVER
    handover = BASE.read_regular(config / 'handover.json', handover_limit)
    validate_handover(handover)
    handover_value = json.loads(handover)
    try:
        credential_der = base64.urlsafe_b64decode(
            handover_value['publicKey'] + '=' * (-len(handover_value['publicKey']) % 4))
    except (TypeError, ValueError):
        raise RuntimeError('operational v2 mediator package unavailable')
    if credential_der != administrative_der:
        raise RuntimeError('operational v2 mediator package unavailable')
    verify_handover_signature(handover, administrative_pem)
    validate_handover_bindings(handover, artifacts)
    with tempfile.TemporaryDirectory(prefix='posta-operational-v2-mediator-') as directory:
        bundle = Path(directory) / 'index.mjs'
        result = subprocess.run([
            str(BASE.ESBUILD), str(ENTRYPOINT), '--bundle', '--platform=node',
            '--target=node22', '--format=esm', '--main-fields=module,main',
            '--log-level=error', f'--outfile={bundle}',
        ], cwd=ROOT, check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
           env={'PATH': os.environ.get('PATH', '')})
        if result.returncode != 0:
            raise RuntimeError('operational v2 mediator package unavailable')
        bundled = BASE.read_regular(bundle, 16 * 1024 * 1024)
        descriptor = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                             os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(descriptor, 'w+b', closefd=False) as stream:
                with zipfile.ZipFile(stream, mode='w', compression=zipfile.ZIP_DEFLATED,
                                     compresslevel=9) as archive:
                    info, data = BASE.zip_entry('index.mjs', bundled)
                    archive.writestr(info, data)
                    for name, data in artifacts:
                        info, value = BASE.zip_entry(f'operational-v2-mediator/{name}', data)
                        archive.writestr(info, value)
                    info, value = BASE.zip_entry(handover_name, handover)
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
    data = BASE.read_regular(output, 32 * 1024 * 1024)
    digest = hashlib.sha256(data).digest()
    return {'bytes': len(data), 'sha256': digest.hex(),
            'codeSha256': base64.b64encode(digest).decode('ascii')}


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
        print('operational v2 mediator package unavailable', file=os.sys.stderr)
        raise SystemExit(1)
