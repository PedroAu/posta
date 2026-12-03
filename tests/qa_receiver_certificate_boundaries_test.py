"""Independent bounded transport/session checks; no remote endpoints or persistence."""
import importlib.util
from pathlib import Path
import signal
import socket
import ssl
import threading
import types
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'scripts' / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SERVICE = load('qa_certificate_service', 'posta-sns-certificate-service.py')
TRANSPORT = load('qa_certificate_transport', 'posta_sns_certificate_transport.py')
UUID = '11111111-1111-4111-8111-111111111111'
SESSION = {'localGeneration': UUID, 'bootId': UUID, 'supervisorInvocationId': 'b' * 32}
CONFIG = {'protocol': 'POSTA_SNS_CERTIFICATE_CONFIG_V1', 'installationId': UUID,
          'tenantId': 'tenant', 'storeId': 'main', 'generationId': UUID, 'epochId': UUID,
          'policyVersion': 'p1', 'region': 'us-east-2', 'mainAnchorSha256': 'a' * 64}
URL = 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-abc.pem'


class CertificateBoundariesTest(unittest.TestCase):
    def test_configuration_accepts_existing_main_textual_identity(self):
        config = dict(CONFIG, installationId='installation-qa',
                      generationId='generation-qa', epochId='epoch-qa')
        self.assertEqual(SERVICE._config(SERVICE._canonical(config)), config)

    def request(self, sequence=1):
        return dict(protocol=SERVICE.PROTOCOL, sequence=sequence,
                    requestId=f'{sequence:032x}', url=URL, session=SESSION)

    def session(self, fetch):
        client, server = socket.socketpair()
        client.settimeout(2)
        errors = []

        def run():
            try:
                SERVICE.run_session(server.detach(), SESSION, CONFIG,
                                    types.SimpleNamespace(fetch_sns_certificate=fetch))
            except Exception as error:
                errors.append(type(error))

        worker = threading.Thread(target=run)
        worker.start()
        self.addCleanup(worker.join, 2)
        self.addCleanup(client.close)
        return client, worker, errors

    def receive(self, client):
        raw = b''
        while not raw.endswith(b'\n'):
            part = client.recv(32768)
            self.assertTrue(part)
            raw += part
            self.assertLessEqual(len(raw), 32768)
        return SERVICE._parse(raw)

    def test_maximum_certificate_and_sequential_binding(self):
        calls = []

        def fetch(region, url):
            calls.append((region, url))
            return b'x' * 20000

        client, worker, _ = self.session(fetch)
        for sequence in (1, 2):
            request = self.request(sequence)
            client.sendall(SERVICE._canonical(request))
            response = self.receive(client)
            self.assertEqual({key: response[key] for key in request}, request)
            self.assertEqual(response['status'], 'ok')
            self.assertEqual(len(response['certificate']), 26668)
        client.close()
        worker.join(2)
        self.assertFalse(worker.is_alive())
        self.assertEqual(calls, [('us-east-2', URL)] * 2)

    def test_oversize_certificate_is_unavailable_then_closed(self):
        client, worker, _ = self.session(lambda *_: b'x' * 20001)
        client.sendall(SERVICE._canonical(self.request()))
        response = self.receive(client)
        self.assertEqual(response['status'], 'unavailable')
        self.assertIsNone(response['certificate'])
        self.assertEqual(client.recv(1), b'')
        worker.join(2)
        self.assertFalse(worker.is_alive())

    def test_frame_bound_and_no_pipelining_before_fetch(self):
        for raw in (b' ' * 2049, SERVICE._canonical(self.request()) * 2):
            with self.subTest(length=len(raw)):
                calls = []
                client, worker, _ = self.session(lambda *args: calls.append(args))
                client.sendall(raw)
                self.assertEqual(client.recv(1), b'')
                worker.join(2)
                self.assertFalse(worker.is_alive())
                self.assertEqual(calls, [])

    def test_hostname_path_variants_do_not_open_connection(self):
        candidates = (
            URL.replace('amazonaws.com/', 'amazonaws.com@127.0.0.1/'),
            URL.replace('amazonaws.com/', 'amazonaws.com./'),
            URL.replace('SimpleNotificationService-', '%53impleNotificationService-'),
            URL + '#fragment', URL + '\n', URL.replace('/Simple', '//Simple'),
        )
        with mock.patch.object(TRANSPORT.http.client, 'HTTPSConnection') as connection:
            for url in candidates:
                with self.subTest(url=url), self.assertRaises(RuntimeError):
                    TRANSPORT.fetch_sns_certificate('us-east-2', url)
            connection.assert_not_called()

    def test_deadline_failure_restores_alarm_and_closes_connection(self):
        previous = signal.getsignal(signal.SIGALRM)
        context = types.SimpleNamespace(check_hostname=True, verify_mode=ssl.CERT_REQUIRED)
        connection = mock.Mock()
        connection.getresponse.side_effect = TimeoutError('local test deadline')
        with mock.patch.object(TRANSPORT.ssl, 'create_default_context', return_value=context), \
             mock.patch.object(TRANSPORT.http.client, 'HTTPSConnection', return_value=connection):
            with self.assertRaises(RuntimeError):
                TRANSPORT.fetch_sns_certificate('us-east-2', URL)
        connection.close.assert_called_once()
        self.assertEqual(signal.getsignal(signal.SIGALRM), previous)
        self.assertEqual(signal.getitimer(signal.ITIMER_REAL), (0.0, 0.0))


if __name__ == '__main__':
    unittest.main()
