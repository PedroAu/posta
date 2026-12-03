"""Functional FD33 protocol checks with a synthetic peer; no TLS or AWS claim."""
import base64
import json
import os
from pathlib import Path
import socket
import subprocess
import time


ROOT = Path(__file__).resolve().parents[2]
results = []
for mode in ('sequence', 'request-id', 'extra', 'base64', 'oversize', 'unavailable', 'busy', 'abort'):
    left, right = socket.socketpair()
    left.setblocking(False)
    right.settimeout(15)
    os.dup2(left.fileno(), 33, inheritable=True)
    child = subprocess.Popen(
        ['node', str(ROOT / 'tests/helpers/qa-sns-certificate-channel-child.mjs'), mode],
        pass_fds=(33,), env={**os.environ, 'NODE_ENV': 'test'},
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    os.close(33)
    left.close()
    try:
        first = child.stdout.readline()
        if not first:
            raise RuntimeError(child.stderr.read()[-2500:])
        assert json.loads(first) == {'ready': True}
        raw = b''
        while not raw.endswith(b'\n'):
            part = right.recv(2048)
            assert part
            raw += part
            assert len(raw) <= 2048
        request = json.loads(raw)
        response = dict(request, status='ok', certificate=base64.b64encode(b'fixture').decode())
        if mode == 'sequence':
            response['sequence'] += 1
        if mode == 'request-id':
            response['requestId'] = '0' * 32
        if mode == 'extra':
            response['extra'] = True
        if mode == 'base64':
            response['certificate'] = 'Zh=='  # Decodes, but is not canonical Zg==.
        if mode == 'oversize':
            response['certificate'] = base64.b64encode(b'x' * 20001).decode()
        if mode == 'unavailable':
            response.update(status='unavailable', certificate=None)
        if mode in ('busy', 'abort'):
            time.sleep(.1)
        if mode != 'abort':
            right.sendall((json.dumps(response, sort_keys=True, separators=(',', ':')) + '\n').encode())
        stdout, stderr = child.communicate(timeout=15)
        if child.returncode:
            raise RuntimeError(stderr[-2500:])
        outcome = json.loads(stdout)
        assert outcome['passed'] and outcome['reserves'] == 0
        results.append(outcome)
    finally:
        if child.poll() is None:
            child.kill()
            child.communicate()
        right.close()
print(json.dumps({'cases': results, 'realFD33': True, 'syntheticPeer': True,
                  'TLS': False, 'productionPeerAuthenticated': False}))
