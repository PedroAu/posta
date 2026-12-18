#!/usr/bin/python3
"""Container-side check: scripts/posta_ingress_proof.py Ed25519 against real OpenSSL signatures."""
import importlib.util
import os
import subprocess
import sys
import tempfile

spec = importlib.util.spec_from_file_location('proof', '/workspace/scripts/posta_ingress_proof.py')
proof = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proof)


def run(*args, data=None):
    return subprocess.run(['/usr/bin/openssl', *args], input=data, capture_output=True, check=True, env={}, stdin=None if data else subprocess.DEVNULL).stdout


def keypair(directory, name):
    path = os.path.join(directory, name)
    run('genpkey', '-algorithm', 'ed25519', '-out', path)
    return path, run('pkey', '-in', path, '-pubout', '-outform', 'DER')[-32:]


def sign(directory, key, message):
    source = os.path.join(directory, 'm')
    with open(source, 'wb') as handle:
        handle.write(message)
    return run('pkeyutl', '-sign', '-rawin', '-inkey', key, '-in', source)


with tempfile.TemporaryDirectory() as directory:
    key, public = keypair(directory, 'a')
    other, other_public = keypair(directory, 'b')
    first, second = b'observation payload one', b'observation payload two'
    sig_first, sig_second = sign(directory, key, first), sign(directory, key, second)
    foreign = sign(directory, other, first)
    flipped = bytes([sig_first[0] ^ 1]) + sig_first[1:]
    high_s = sig_first[:32] + (int.from_bytes(sig_first[32:], 'little') + proof._Q).to_bytes(32, 'little')
    cases = {
        'valid': (proof.ed25519_verify(public, first, sig_first), True),
        'valid-second': (proof.ed25519_verify(public, second, sig_second), True),
        'tampered-signature': (proof.ed25519_verify(public, first, flipped), False),
        'swapped-message': (proof.ed25519_verify(public, second, sig_first), False),
        'swapped-signature': (proof.ed25519_verify(public, first, sig_second), False),
        'wrong-key': (proof.ed25519_verify(other_public, first, sig_first), False),
        'signed-by-other-key': (proof.ed25519_verify(public, first, foreign), False),
        'malleable-s': (proof.ed25519_verify(public, first, high_s), False),
        'short-signature': (proof.ed25519_verify(public, first, sig_first[:-1]), False),
    }
bad = {name: result for name, (result, expected) in cases.items() if result is not expected}
print('ed25519-check', 'FAIL ' + repr(bad) if bad else 'OK ' + ','.join(cases))
sys.exit(1 if bad else 0)
