#!/usr/bin/env python3
"""Build the separate immutable DynamoObservedClosed Lambda archive."""
import argparse
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
BASE_PATH = Path(__file__).with_name('package-operational-mediator-lambda.py')
SPEC = importlib.util.spec_from_file_location('posta_operational_packager', BASE_PATH)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError('observed closed mediator package unavailable')
BASE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BASE)
ENTRYPOINT = ROOT / 'server/intake/observed-closed-mediator-lambda-entrypoint.mjs'


def package(config_dir, destination, api_id):
    config = Path(config_dir)
    output = Path(destination)
    if (not config.is_absolute() or not config.is_dir() or config.is_symlink() or
            not output.is_absolute() or output.suffix != '.zip' or
            not output.parent.is_dir() or output.exists() or output.is_symlink() or
            not BASE.ESBUILD.is_file() or not ENTRYPOINT.is_file()):
        raise RuntimeError('observed closed mediator package unavailable')
    artifacts = [(name, BASE.read_regular(config / name, limit))
                 for name, limit in BASE.ARTIFACTS]
    BASE.validate_bindings(artifacts, api_id)
    with tempfile.TemporaryDirectory(prefix='posta-observed-closed-mediator-') as directory:
        bundle = Path(directory) / 'index.mjs'
        result = subprocess.run([
            str(BASE.ESBUILD), str(ENTRYPOINT), '--bundle', '--platform=node',
            '--target=node22', '--format=esm', '--main-fields=module,main',
            '--log-level=error',
            f'--outfile={bundle}',
        ], cwd=ROOT, check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
           env={'PATH': os.environ.get('PATH', '')})
        if result.returncode != 0:
            raise RuntimeError('observed closed mediator package unavailable')
        bundled = BASE.read_regular(bundle, 8 * 1024 * 1024)
        descriptor = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                             os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(descriptor, 'w+b', closefd=False) as stream:
                with zipfile.ZipFile(stream, mode='w', compression=zipfile.ZIP_DEFLATED,
                                     compresslevel=9) as archive:
                    info, data = BASE.zip_entry('index.mjs', bundled)
                    archive.writestr(info, data)
                    for name, data in artifacts:
                        info, value = BASE.zip_entry(f'operational-mediator/{name}', data)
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
    data = BASE.read_regular(output, 16 * 1024 * 1024)
    digest = hashlib.sha256(data).digest()
    return {'bytes': len(data), 'sha256': digest.hex(),
            'codeSha256': base64.b64encode(digest).decode('ascii')}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config-dir', required=True)
    parser.add_argument('--destination', required=True)
    parser.add_argument('--api-id', required=True)
    args = parser.parse_args()
    print(json.dumps(package(args.config_dir, args.destination, args.api_id),
                     sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError,
            zipfile.BadZipFile):
        print('observed closed mediator package unavailable', file=os.sys.stderr)
        raise SystemExit(1)
