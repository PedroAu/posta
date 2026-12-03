"""Independent functional fixture cases. No network/provider/runtime deployment."""
import json
import os
from pathlib import Path
import socket
import subprocess

child = Path(__file__).resolve().parents[1] / 'helpers/qa-ingress-ordered-spool-child.mjs'
results = []
for mode in ('invalid', 'reopen', 'conflict', 'uncertain', 'partial'):
    left, right = socket.socketpair()
    try:
        left.setblocking(False)
        right.setblocking(False)
        os.dup2(left.fileno(), 32, inheritable=True)
        os.dup2(right.fileno(), 33, inheritable=True)
        result = subprocess.run(['node', str(child), mode], pass_fds=(32, 33),
                                env={**os.environ, 'NODE_ENV': 'test'},
                                capture_output=True, text=True, timeout=30, check=False)
        if result.returncode:
            raise RuntimeError(mode + ': ' + result.stderr[-3000:])
        outcome = json.loads(result.stdout)
        assert outcome['passed']
        results.append(outcome)
    finally:
        left.close()
        right.close()
        os.close(32)
        os.close(33)
print(json.dumps({'cases': results, 'fixtureOnly': True, 'systemd': False, 'TLS': False}))
