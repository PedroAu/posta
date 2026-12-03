import base64
import importlib.util
import json
import os
from pathlib import Path
import socket
import threading
import types
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('sns_certificate_service_test',
                                              ROOT / 'scripts/posta-sns-certificate-service.py')
SERVICE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SERVICE)
UUID = '11111111-1111-4111-8111-111111111111'
CONFIG = {'protocol': 'POSTA_SNS_CERTIFICATE_CONFIG_V1', 'installationId': UUID,
          'tenantId': 'tenant', 'storeId': 'main', 'generationId': UUID,
          'epochId': UUID, 'policyVersion': 'p1', 'region': 'us-east-2',
          'mainAnchorSha256': 'a' * 64}
SESSION = {'localGeneration': UUID, 'bootId': UUID, 'supervisorInvocationId': 'b' * 32}
URL = 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-abc.pem'


class CertificateSessionTest(unittest.TestCase):
    def test_legacy_coordinator_digest_accepts_both_existing_encodings(self):
        for suffix in (b'', b'\n'):
            with mock.patch.object(SERVICE, '_credential', return_value=b'a' * 64 + suffix):
                self.assertEqual(SERVICE._coordinator_digest(1), 'a' * 64)
        with mock.patch.object(SERVICE, '_credential', return_value=b'a' * 64 + b'\n\n'):
            with self.assertRaises(RuntimeError):
                SERVICE._coordinator_digest(1)

    def _start(self, fetch):
        client, server = socket.socketpair()
        client.settimeout(3)
        descriptor = os.dup(server.fileno())
        server.close()
        calls = []
        errors = []

        def run():
            try:
                SERVICE.run_session(descriptor, SESSION, CONFIG,
                                    types.SimpleNamespace(fetch_sns_certificate=fetch))
            except Exception as error:
                errors.append(error)

        worker = threading.Thread(target=run, daemon=True)
        worker.start()
        return client, worker, errors, calls

    def _request(self, sequence=1, session=SESSION):
        return {'protocol': SERVICE.PROTOCOL, 'sequence': sequence, 'requestId': 'c' * 32,
                'url': URL, 'session': session}

    def test_response_is_bound_to_request_and_repeat_sequence_is_rejected(self):
        calls = []
        def fetch(region, url):
            calls.append((region, url))
            return b'fixture certificate'
        client, worker, errors, _ = self._start(fetch)
        try:
            client.sendall(SERVICE._canonical(self._request()))
            response = json.loads(client.recv(32768))
            self.assertEqual(response['status'], 'ok')
            self.assertEqual(base64.b64decode(response['certificate']), b'fixture certificate')
            self.assertEqual(response['session'], SESSION)
            client.sendall(SERVICE._canonical(self._request()))
            self.assertEqual(client.recv(1024), b'')
        finally:
            client.close()
            worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual(calls, [('us-east-2', URL)])
        self.assertEqual(len(errors), 1)

    def test_wrong_session_is_rejected_before_fetch(self):
        calls = []
        client, worker, errors, _ = self._start(lambda *args: calls.append(args))
        wrong = dict(SESSION, supervisorInvocationId='d' * 32)
        try:
            client.sendall(SERVICE._canonical(self._request(session=wrong)))
            self.assertEqual(client.recv(1024), b'')
        finally:
            client.close()
            worker.join(3)
        self.assertEqual(calls, [])
        self.assertEqual(len(errors), 1)

    def test_transport_failure_returns_unavailable_and_closes(self):
        def fetch(*_args):
            raise RuntimeError('unavailable')
        client, worker, errors, _ = self._start(fetch)
        try:
            client.sendall(SERVICE._canonical(self._request()))
            response = json.loads(client.recv(32768))
            self.assertEqual(response['status'], 'unavailable')
            self.assertIsNone(response['certificate'])
            self.assertEqual(client.recv(1024), b'')
        finally:
            client.close()
            worker.join(3)
        self.assertEqual(len(errors), 1)

    def test_config_requires_exact_binding_and_store(self):
        self.assertEqual(SERVICE._config(SERVICE._canonical(CONFIG)), CONFIG)
        for value in (dict(CONFIG, storeId='spool'), dict(CONFIG, region='us-east-2.evil'),
                      dict(CONFIG, mainAnchorSha256='z' * 64), dict(CONFIG, extra=True)):
            with self.subTest(value=value), self.assertRaises(RuntimeError):
                SERVICE._config(SERVICE._canonical(value))


if __name__ == '__main__':
    unittest.main()
