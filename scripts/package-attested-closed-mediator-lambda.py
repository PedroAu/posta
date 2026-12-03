#!/usr/bin/env python3
"""Build the separate immutable AttestedClosed Lambda archive."""
import argparse
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[1]
SOURCE = Path(__file__).with_name('package-observed-closed-mediator-lambda.py')
SPEC = importlib.util.spec_from_file_location('posta_observed_packager', SOURCE)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError('attested closed mediator package unavailable')
BASE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BASE)
BASE.ENTRYPOINT = ROOT / 'server/intake/attested-closed-mediator-lambda-entrypoint.mjs'
package = BASE.package


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config-dir', required=True)
    parser.add_argument('--destination', required=True)
    parser.add_argument('--api-id', required=True)
    args = parser.parse_args()
    print(json.dumps(BASE.package(args.config_dir, args.destination, args.api_id), sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError, zipfile.BadZipFile):
        print('attested closed mediator package unavailable', file=sys.stderr)
        raise SystemExit(1)
