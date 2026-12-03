#!/usr/bin/env python3
"""Explicit-source fixture, internal Docker network, no AWS or credentials."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[2]

def command(args, **options):
    return subprocess.run(args, check=True, text=True, **options)

def main():
    images = {}
    for alias in ('amazon/dynamodb-local:latest', 'node:22.23.5-bookworm'):
        images[alias] = command(['docker','image','inspect','--format','{{.Id}}',alias], capture_output=True).stdout.strip()
    suffix = uuid.uuid4().hex[:12]
    network = 'posta-spool-registry-' + suffix
    container = network + '-db'
    created = started = False
    with tempfile.TemporaryDirectory(prefix='posta-spool-registry-bundle-') as temporary:
        directory = Path(temporary)
        os.chmod(directory, 0o755)
        bundle = directory / 'probe.mjs'
        code = "import {build} from 'esbuild'; await build({entryPoints:['tests/helpers/spool-key-registry-dynamo-local.mjs'],bundle:true,platform:'node',format:'esm',target:'node22',outfile:process.argv[1],banner:{js:'import {createRequire as __postaFixtureRequire} from \\\"node:module\\\";const require=__postaFixtureRequire(import.meta.url);'}});"
        # No repository-wide copy or mount; only the fixture's bundled import
        # graph (source + SDK code) is readable in the child, no .env/keys.
        command(['node','--input-type=module','--eval',code,str(bundle)], cwd=ROOT)
        os.chmod(bundle, 0o444)
        for source, name in ((ROOT / 'scripts/posta_spool_key_issuer_ledger.py', 'posta_spool_key_issuer_ledger.py'),
                             (ROOT / 'tests/helpers/spool-key-issuer-ledger-probe.py', 'issuer-probe.py')):
            target = directory / name
            target.write_bytes(source.read_bytes())
            target.chmod(0o444)
        try:
            command(['docker','network','create','--internal',network], capture_output=True)
            created = True
            command(['docker','run','--detach','--rm','--pull','never','--name',container,'--network',network,'--network-alias','dynamo','--read-only','--tmpfs','/tmp:rw,exec,nosuid,nodev,size=128m','--cap-drop','ALL','--security-opt','no-new-privileges','--pids-limit','128',images['amazon/dynamodb-local:latest'],'-jar','DynamoDBLocal.jar','-inMemory','-sharedDb'], capture_output=True)
            started = True
            for _ in range(60):
                log = command(['docker','logs',container], capture_output=True).stdout
                if 'Initializing DynamoDB Local' in log:
                    break
                time.sleep(0.1)
            else:
                raise RuntimeError('DynamoDB Local startup unavailable')
            print(json.dumps({'fixtureImages':images,'networkInternal':True,'publishedPorts':False}),flush=True)
            command(['docker','run','--rm','--pull','never','--network',network,'--read-only','--tmpfs','/tmp:rw,nosuid,nodev,size=32m,mode=1777','--cap-drop','ALL','--security-opt','no-new-privileges','--pids-limit','128','--user','node','-e','NODE_ENV=test','--mount',f'type=bind,src={directory},dst=/fixture,readonly',images['node:22.23.5-bookworm'],'node','/fixture/probe.mjs'], timeout=120)
        finally:
            if started:
                subprocess.run(['docker','stop','--time','1',container], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
            if created:
                subprocess.run(['docker','network','rm',network], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)

if __name__ == '__main__':
    main()
