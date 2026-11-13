#!/usr/bin/env python3
"""Build a local, temporary synthetic-drill package; never contacts AWS."""
import hashlib
import json
import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
target = Path(tempfile.mkdtemp(prefix='posta-kms-drill-'))
try:
    (target / 'scripts').mkdir()
    (target / 'infra/aws/candidates').mkdir(parents=True)
    files = ['scripts/sns-dlq-isolated-drill.py', 'infra/aws/candidates/sns-dlq-kms-isolated-drill.json']
    for name in files:
        shutil.copyfile(ROOT / name, target / name)
    for bundle, expected in (
        ('scripts/run-sns-dlq-kms-observe.mjs', {'status': 'inconclusive', 'deletePermitted': False, 'phase': 'input'}),
        ('scripts/run-sns-dlq-reconcile.mjs', {'status': 'inconclusive', 'signatureVerified': False, 'deletePermitted': False}),
    ):
        subprocess.run([str(ROOT / 'node_modules/.bin/esbuild'), str(ROOT / bundle), '--bundle', '--platform=node', '--format=esm', '--target=node20', "--banner:js=import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);", f'--outfile={target / bundle}'], check=True, capture_output=True, timeout=60)
        files.append(bundle)
        result = subprocess.run(['node', str(target / bundle)], input='{}', text=True, capture_output=True, timeout=15, check=False)
        if result.returncode != 1 or json.loads(result.stdout) != expected or result.stderr:
            raise RuntimeError('bundle smoke check failed')
    manifest = {name: hashlib.sha256((target / name).read_bytes()).hexdigest() for name in files}
    (target / 'manifest.json').write_text(json.dumps(manifest, indent=2, sort_keys=True) + '\n')
    print(json.dumps({'directory': str(target), 'sha256': manifest, 'aws_contacted': False}))
except Exception:
    shutil.rmtree(target)
    raise
