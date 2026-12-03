#!/usr/bin/env python3
"""Node22 witness tests with only the enumerated dependency graph mounted."""
import json
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
TESTS = ['tests/operational-spool-key-witness.test.mjs', 'tests/spool-key-witness-store.test.mjs']


def main():
    code = "import {build} from 'esbuild';const r=await build({entryPoints:JSON.parse(process.argv[1]),bundle:true,platform:'node',format:'esm',outdir:'/not-written',write:false,metafile:true});process.stdout.write(JSON.stringify(Object.keys(r.metafile.inputs)));"
    result = subprocess.run(['node', '--input-type=module', '-e', code, json.dumps(TESTS)], cwd=ROOT, check=True, capture_output=True, text=True)
    inputs = json.loads(result.stdout)
    with tempfile.TemporaryDirectory(prefix='posta-spool-witness-') as temporary:
        os.chmod(temporary, 0o755)
        directory = Path(temporary)
        (directory/'package.json').write_text('{"type":"module"}\n')
        for name in inputs:
            source = (ROOT/name).resolve()
            if not source.is_relative_to(ROOT) or source.suffix != '.mjs':
                raise RuntimeError('witness test source unavailable')
            target = directory/name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(source.read_bytes())
            target.chmod(0o444)
        subprocess.run(['docker','run','--rm','--pull','never','--network','none','--read-only',
            '--tmpfs','/tmp:rw,nosuid,nodev,size=32m,mode=1777','--cap-drop','ALL',
            '--security-opt','no-new-privileges','--pids-limit','128','--user','node',
            '--mount',f'type=bind,src={directory},dst=/fixture,readonly','--workdir','/fixture',
            '-e','NODE_ENV=test','node:22.23.5-bookworm','node','--test',*TESTS],check=True,timeout=60)


if __name__ == '__main__':
    main()
