#!/usr/bin/python3
"""Disposable-container stand-in for the pinned preauthorization peer.

It attests the supervisor with the real ``Peer`` class, reports MAIN as
CONFIRMED synthetically (no AWS), relays one witness request and verifies the
witness Ed25519 signature with OpenSSL against the key pinned in the manifest.
The supervisor never verifies signatures itself.
"""
import base64
import json
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import types

LIB = '/opt/posta-supervisor/lib/'
# Standalone runner: fixture manifest and modules under current/. Composition:
# the real integrity manifest (its digest pins this script and the witness key)
# and the modules installed beside it.
if Path(LIB + 'fixture-manifest.json').exists():
    MANIFEST, MODULES = LIB + 'fixture-manifest.json', LIB + 'current/'
else:
    MANIFEST, MODULES = LIB + 'posta-supervisor-v2-integrity.json', LIB
WITNESS = '/run/posta-fixture-witness/witness.sock'
FLAGS = Path('/run/posta-fixture')
_PINNED = Path('/etc/posta-fixture/installation')
INSTALLATION = _PINNED.read_text(encoding='ascii').strip() if _PINNED.is_file() else 'installation-fixture'


def module(name, relative):
    path = MODULES + relative
    value = types.ModuleType(name)
    value.__file__ = path
    exec(compile(Path(path).read_bytes(), path, 'exec'), value.__dict__)
    return value


h = module('fixture_peer_preauthorization', 'posta_main_checkpoint_preauthorization.py')
proof = module('fixture_peer_ingress_proof', 'posta_ingress_proof.py')
manifest = json.loads(Path(MANIFEST).read_text(encoding='ascii'))


def witness(message):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as channel:
        channel.settimeout(5)
        channel.connect(WITNESS)
        channel.sendall(json.dumps(message, sort_keys=True).encode('ascii') + b'\n')
        data = b''
        while not data.endswith(b'\n'):
            chunk = channel.recv(65536)
            if not chunk:
                break
            data += chunk
    value = json.loads(data)
    if type(value) is not dict or set(value) != {'payload', 'signature'}:
        raise RuntimeError('witness refused')
    return value


def verify(value):
    raw_key = base64.urlsafe_b64decode(manifest['ingressWitness']['publicKeyEd25519'] + '=')
    der = bytes.fromhex('302a300506032b6570032100') + raw_key
    pem = b'-----BEGIN PUBLIC KEY-----\n' + base64.b64encode(der) + b'\n-----END PUBLIC KEY-----\n'
    with tempfile.TemporaryDirectory() as directory:
        Path(directory, 'key.pem').write_bytes(pem)
        Path(directory, 'message').write_bytes(proof.signed_message(value['payload']))
        Path(directory, 'signature').write_bytes(base64.urlsafe_b64decode(value['signature'] + '=='))
        result = subprocess.run(['/usr/bin/openssl', 'pkeyutl', '-verify', '-pubin', '-inkey', directory + '/key.pem',
                                 '-rawin', '-in', directory + '/message', '-sigfile', directory + '/signature'],
                                capture_output=True, timeout=5)
    if result.returncode != 0 or b'Signature Verified Successfully' not in result.stdout:
        raise RuntimeError('witness signature rejected')
    return value


def main():
    channel = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
    channel.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
    channel.connect(h.SOCKET)
    peer = h.Peer(channel, h.SUPERVISOR_UNIT, h.SUPERVISOR_ENTRY, manifest, time.monotonic() + 20)
    try:
        challenge = peer.receive()
        if challenge.get('protocol') == h.PROTOCOL:
            h.validate_challenge(challenge)
            peer.send({'protocol': h.PROTOCOL, 'op': 'observed', 'request': challenge, 'remoteState': 'CONFIRMED'})
            receipt = peer.receive()
            peer.send(receipt)
        else:
            h.validate_challenge_v2(challenge)
            request = {'protocol': proof.PROTOCOL, 'op': 'observe-request', 'installationId': INSTALLATION,
                       'predecessorSha256': challenge['predecessorSha256'], 'bootId': challenge['bootId'],
                       'supervisorInvocationId': challenge['supervisorInvocation'], 'nonce': challenge['ingress']['nonce']}
            if proof.request_sha256(request) != challenge['ingress']['observeRequestSha256']:
                raise RuntimeError('observe request binding differs')
            observation = verify(witness({'op': 'observe', 'request': request}))
            peer.send({'protocol': h.PROTOCOL_V2, 'op': 'observed', 'request': challenge, 'remoteState': 'CONFIRMED',
                       'ingress': observation})
            receipt = peer.receive()
            if set(receipt) != {'protocol', 'op', 'claimSha256', 'ingress'} or receipt['op'] != 'claimed':
                raise RuntimeError('receipt unavailable')
            record = proof.validate_record(receipt['ingress']['open'])
            opened = {'protocol': proof.PROTOCOL, 'op': 'observe-request', 'installationId': record['installationId'],
                      'predecessorSha256': record['ledgerTipSha256'], 'bootId': record['bootId'],
                      'supervisorInvocationId': record['supervisorInvocationId'], 'nonce': receipt['ingress']['nonce']}
            if (record['ledgerTipSha256'] != receipt['claimSha256'] or
                    proof.request_sha256(opened) != receipt['ingress']['observeRequestSha256']):
                raise RuntimeError('open binding differs')
            if (FLAGS / 'start-receiver-after-claim').exists():
                subprocess.run(['/usr/bin/systemctl', '--system', 'start', 'posta-receiver.socket'], check=True, timeout=10)
            confirmation = verify(witness({'op': 'open', 'record': record, 'request': opened}))
            peer.send({'protocol': h.PROTOCOL_V2, 'op': 'opened', 'claimSha256': receipt['claimSha256'],
                       'ingress': confirmation})
        channel.settimeout(h.remaining(peer.end))
        if channel.recv(1) != b'':
            raise RuntimeError('unexpected supervisor data')
    finally:
        peer.close()
        channel.close()


if __name__ == '__main__':
    main()
