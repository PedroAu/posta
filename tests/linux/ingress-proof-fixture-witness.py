#!/usr/bin/python3
"""Disposable-container witness with its own UID, state directory and key.

It proves ordering and refusal only, never custody or independence. The
Ed25519 key is generated in its runtime directory; the driver pins the public
half in the fixture manifest. Flags in /run/posta-fixture select a replayed
observation or a signature from a different key.
"""
import base64
import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile

RUNTIME = Path('/run/posta-fixture-witness')
STATE = Path('/var/lib/posta-fixture-witness/state.json')
FLAGS = Path('/run/posta-fixture')
# The composition fixture pins the anchor installation here; the standalone
# runner keeps the constant.
_PINNED = Path('/etc/posta-fixture/installation')
INSTALLATION = _PINNED.read_text(encoding='ascii').strip() if _PINNED.is_file() else 'installation-fixture'
specification = importlib.util.spec_from_file_location('witness_ingress_proof', '/opt/posta-fixture-witness/posta_ingress_proof.py')
proof = importlib.util.module_from_spec(specification)
specification.loader.exec_module(proof)


def openssl(*arguments, data=None):
    return subprocess.run(['/usr/bin/openssl', *arguments], input=data, capture_output=True, check=True, timeout=5).stdout


def ensure_keys():
    os.umask(0o077)
    for name in ('key.pem', 'other.pem'):
        if not (RUNTIME / name).exists():
            openssl('genpkey', '-algorithm', 'ed25519', '-out', str(RUNTIME / name))
    public = openssl('pkey', '-in', str(RUNTIME / 'key.pem'), '-pubout', '-outform', 'DER')[-32:]
    target = RUNTIME / 'public.b64'
    target.write_text(base64.urlsafe_b64encode(public).decode('ascii').rstrip('='), encoding='ascii')
    target.chmod(0o644)


def sign(payload):
    key = RUNTIME / ('other.pem' if (FLAGS / 'wrong-key').exists() else 'key.pem')
    with tempfile.TemporaryDirectory(dir=RUNTIME) as directory:
        message = Path(directory, 'message')
        message.write_bytes(proof.signed_message(payload))
        signature = openssl('pkeyutl', '-sign', '-inkey', str(key), '-rawin', '-in', str(message))
    return {'payload': payload, 'signature': base64.urlsafe_b64encode(signature).decode('ascii').rstrip('=')}


def observation(request, state):
    return {'protocol': proof.PROTOCOL, 'op': 'observation', 'requestSha256': proof.request_sha256(request),
            'nonce': request['nonce'], 'installationId': INSTALLATION, 'witnessRevision': str(state['revision']),
            'state': state['state'], 'record': state['record'],
            'recordSha256': None if state['record'] is None else proof.record_sha256(state['record'])}


def save(state):
    temporary = STATE.with_suffix('.tmp')
    temporary.write_text(json.dumps(state, sort_keys=True), encoding='ascii')
    os.replace(temporary, STATE)


def handle(message):
    state = json.loads(STATE.read_text(encoding='ascii'))
    if message.get('op') == 'observe':
        request = proof.validate_observe_request(message['request'])
        cached = RUNTIME / 'last-observation.json'
        if (FLAGS / 'replay').exists() and cached.exists():
            return json.loads(cached.read_text(encoding='ascii'))
        response = sign(observation(request, state))
        cached.write_text(json.dumps(response, sort_keys=True), encoding='ascii')
        return response
    if message.get('op') == 'open':
        record = proof.validate_record(message['record'])
        request = proof.validate_observe_request(message['request'])
        current = None if state['record'] is None else proof.record_sha256(state['record'])
        if (record['kind'] != 'open' or state['state'] not in ('sealed', 'genesis') or
                record['previousRecordSha256'] != current or record['installationId'] != INSTALLATION or
                request['predecessorSha256'] != record['ledgerTipSha256']):
            raise RuntimeError('open refused')
        state = {'state': 'open', 'record': record, 'revision': state['revision'] + 1}
        save(state)
        return sign(observation(request, state))
    raise RuntimeError('unknown operation')


def main():
    ensure_keys()
    path = RUNTIME / 'witness.sock'
    try:
        path.unlink()
    except FileNotFoundError:
        pass
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(str(path))
    path.chmod(0o666)
    listener.listen(4)
    while True:
        channel, _ = listener.accept()
        with channel:
            try:
                channel.settimeout(5)
                data = b''
                while not data.endswith(b'\n') and len(data) < 65536:
                    chunk = channel.recv(65536)
                    if not chunk:
                        break
                    data += chunk
                response = handle(json.loads(data))
            except (RuntimeError, ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError) as error:
                response = {'error': type(error).__name__}
            channel.sendall(json.dumps(response, sort_keys=True).encode('ascii') + b'\n')


if __name__ == '__main__':
    main()
