"""V2 branch of the real preauthorization peer; the V1 path keeps its exact behavior."""
import base64
import importlib.util
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SOURCE = (ROOT / 'scripts/posta-main-checkpoint-preauthorize.py').read_text()


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


P = load('preauthorize_peer', 'scripts/posta-main-checkpoint-preauthorize.py')
PROOF = load('preauthorize_proof', 'scripts/posta_ingress_proof.py')
KEY = base64.urlsafe_b64encode(bytes(range(32))).decode().rstrip('=')
VALUE = {'payload': {'x': 1}, 'signature': base64.urlsafe_b64encode(b'\0' * 64).decode().rstrip('=')}


class V1UnchangedTest(unittest.TestCase):
    def test_v1_authority_read_and_reply_lines_are_exact(self):
        for line in ("observed=host.worker('observe-current')",
                     "if observed.get('remoteState')!='CONFIRMED' or observed.get('head')!=request['head'] or observed.get('handoverSha256')!=request['handoverSha256'] or observed.get('admission') is not False or observed.get('send') is not False:fail()",
                     "peer.send({'protocol':helper.PROTOCOL,'op':'observed','request':request,'remoteState':'CONFIRMED'})",
                     "if set(receipt)!={'protocol','op','claimSha256'} or receipt['protocol']!=helper.PROTOCOL or receipt['op']!='claimed':fail()",
                     "peer.send(receipt)"):
            self.assertEqual(SOURCE.count(line), 1, line)

    def test_v2_witness_relay_runs_only_after_the_authority_read(self):
        read = SOURCE.index("host.worker('observe-current')")
        check = SOURCE.index("observed.get('send') is not False:fail()")
        observe = SOURCE.index("witness_call({'op':'observe'")
        opened = SOURCE.index("witness_call({'op':'open'")
        v1_reply = SOURCE.index("peer.send({'protocol':helper.PROTOCOL,'op':'observed'")
        self.assertTrue(read < check < observe < opened < v1_reply)
        self.assertEqual(SOURCE.count("host.worker("), 1)


RFC8032 = ('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a', '',
           'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b')


class WitnessVerifyTest(unittest.TestCase):
    def value(self, signature):
        # The RFC 8032 vector signs the empty message; use it through ed25519_verify directly.
        return {'payload': {}, 'signature': base64.urlsafe_b64encode(signature).decode().rstrip('=')}

    def test_rfc8032_vector_and_refusals(self):
        key, message, signature = (bytes.fromhex(v) for v in RFC8032)
        self.assertTrue(PROOF.ed25519_verify(key, message, signature))
        self.assertFalse(PROOF.ed25519_verify(key, message + b'x', signature))
        self.assertFalse(PROOF.ed25519_verify(key, message, bytes([signature[0] ^ 1]) + signature[1:]))
        self.assertFalse(PROOF.ed25519_verify(bytes(32), message, signature))

    def test_peer_refuses_a_signature_that_does_not_verify(self):
        with self.assertRaises(RuntimeError):
            P.witness_verify(PROOF, KEY, VALUE)
        with self.assertRaises(RuntimeError):
            P.witness_verify(PROOF, KEY, {'payload': {}, 'signature': '!!'})

    def test_peer_uses_no_external_binary(self):
        self.assertNotIn('openssl', SOURCE)
        self.assertNotIn('subprocess', SOURCE)


class RealOpensslSignatureLinuxTest(unittest.TestCase):
    def test_real_ed25519_keys_in_a_disposable_container(self):
        image = 'posta-systemd-fixture:20261202'
        try:
            present = subprocess.run(['docker', 'image', 'inspect', image], capture_output=True, timeout=20).returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            present = False
        if not present:
            self.skipTest('fixture image unavailable')
        result = subprocess.run(['docker', 'run', '--rm', '--network', 'none', '--mount', f'type=bind,src={ROOT},dst=/workspace,readonly',
                                 '--entrypoint', '/usr/bin/python3', image, '-I', '-B', '/workspace/tests/linux/ed25519-verify-check.py'],
                                capture_output=True, text=True, timeout=120)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('ed25519-check OK', result.stdout)


class WitnessCallTest(unittest.TestCase):
    def serve(self, reply):
        directory = tempfile.mkdtemp(dir='/tmp')
        path = directory + '/w.sock'
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(path)
        server.listen(1)

        def handle():
            connection, _ = server.accept()
            connection.recv(65536)
            connection.sendall(reply)
            connection.close()
        thread = threading.Thread(target=handle)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.close)
        return path

    def test_reply_shape_is_exact(self):
        with patch.object(P, 'WITNESS_SOCKET', self.serve(b'{"payload":{},"signature":"s"}\n')):
            self.assertEqual(P.witness_call({'op': 'observe'}, time.monotonic() + 2), {'payload': {}, 'signature': 's'})
        with patch.object(P, 'WITNESS_SOCKET', self.serve(b'{"payload":{},"signature":"s","extra":1}\n')):
            with self.assertRaises(RuntimeError):
                P.witness_call({'op': 'observe'}, time.monotonic() + 2)

    def test_overall_deadline_bounds_a_dribbling_witness(self):
        directory = tempfile.mkdtemp(dir='/tmp')
        path = directory + '/w.sock'
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(path)
        server.listen(1)

        def handle():
            connection, _ = server.accept()
            connection.recv(65536)
            try:
                for byte in b'{"payload":{},"signature":"x"}\n':
                    time.sleep(0.3)
                    connection.sendall(bytes([byte]))
            except OSError:
                pass
            connection.close()
        thread = threading.Thread(target=handle)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.close)
        started = time.monotonic()
        with patch.object(P, 'WITNESS_SOCKET', path):
            with self.assertRaises((RuntimeError, OSError)):
                P.witness_call({'op': 'observe'}, time.monotonic() + 0.5)
        self.assertLess(time.monotonic() - started, 1.2)

    def test_expired_deadline_fails_closed_before_connect(self):
        with patch.object(P, 'WITNESS_SOCKET', '/nonexistent/w.sock'):
            with self.assertRaises(RuntimeError):
                P.witness_call({'op': 'observe'}, time.monotonic() - 1)

    def test_reply_framing_is_strict(self):
        good = b'{"payload":{},"signature":"s"}'
        for reply in (good, good + b'\n' + good + b'\n', b'', b'x' * 70000 + b'\n'):
            with patch.object(P, 'WITNESS_SOCKET', self.serve(reply)):
                with self.assertRaises(RuntimeError, msg=reply[:20]):
                    P.witness_call({'op': 'observe'}, time.monotonic() + 2)


class SignatureEncodingTest(unittest.TestCase):
    def test_non_alphabet_or_padded_signatures_are_refused(self):
        good = base64.urlsafe_b64encode(b'\0' * 64).decode().rstrip('=')
        for bad in (good[:-1] + '!', good[:-1] + '+', good + '=', good[:-1], good + 'A', ' ' + good[1:], good[:-1] + 'B'):
            with self.assertRaises(RuntimeError, msg=bad):
                P.witness_verify(PROOF, KEY, {'payload': {}, 'signature': bad})


class WitnessKeyConfigTest(unittest.TestCase):
    def encode(self, raw):
        return {'publicKeyEd25519': base64.urlsafe_b64encode(raw).decode().rstrip('=')}

    def test_small_order_and_undecodable_keys_are_refused(self):
        order8 = bytes.fromhex('26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05')
        order2 = (PROOF._P - 1).to_bytes(32, 'little')
        identity = (1).to_bytes(32, 'little')
        order4 = bytes(32)
        undecodable = (2).to_bytes(32, 'little')
        self.assertIsNone(PROOF._decode_point(undecodable))
        for raw in (bytes(32), identity, order2, order4, order8, undecodable, b'\xff' * 32):
            with self.assertRaises(PROOF.ProofRefused, msg=raw.hex()):
                PROOF.validate_witness_config(self.encode(raw))

    def test_rfc8032_key_is_accepted(self):
        config = self.encode(bytes.fromhex(RFC8032[0]))
        self.assertEqual(PROOF.validate_witness_config(config), config)


class StructureTest(unittest.TestCase):
    def test_v2_must_match_manifest_in_both_directions(self):
        self.assertIn("if v2!=('ingressWitness' in manifest):fail()", SOURCE)
        self.assertLess(SOURCE.index("if v2!=('ingressWitness' in manifest):fail()"), SOURCE.index('helper.validate_challenge_v2(received)'))

    def test_ledger_tip_is_checked_before_witness_open(self):
        tip = SOURCE.index("tip=host.profile.ledger.inspect_succession_predecessor()\n            if receipt")
        self.assertLess(tip, SOURCE.index("witness_call({'op':'open'"))
        self.assertEqual(SOURCE.count("tip['predecessorMode']!='normal'"), 2)

    def test_witness_calls_use_the_overall_deadline(self):
        self.assertNotIn('helper.remaining(end)))', SOURCE.split("witness_call({'op':'observe'")[1].split('\n')[0])
        self.assertIn("witness_call({'op':'open','record':record,'request':opened},end)", SOURCE)
        self.assertIn("witness_call({'op':'observe','request':observe},end)", SOURCE)


if __name__ == '__main__':
    unittest.main()
