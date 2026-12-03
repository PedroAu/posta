import importlib.util
import http.server
from pathlib import Path
import shutil
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import types
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    'sns_certificate_transport_test', ROOT / 'scripts/posta_sns_certificate_transport.py'
)
TRANSPORT = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TRANSPORT)
URL = 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-abc_123.pem'


class Headers:
    def __init__(self, values):
        self.values = values

    def get_all(self, name, default):
        return self.values.get(name, default)


class Response:
    def __init__(self, status=200, body=b'certificate', headers=None):
        self.status = status
        self.body = body
        self.headers = Headers(headers or {})

    def read(self, limit):
        return self.body[:limit]


class Connection:
    def __init__(self, response):
        self.response = response
        self.sock = types.SimpleNamespace(settimeout=lambda _seconds: None)
        self.requested = None
        self.closed = False

    def request(self, method, path, headers):
        self.requested = (method, path, headers)

    def getresponse(self):
        return self.response

    def close(self):
        self.closed = True


class SnsCertificateTransportTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which('openssl'), 'openssl is required for TLS fixture')
    def test_real_tls_checks_ca_hostname_and_redirect_on_loopback(self):
        original_context = ssl.create_default_context
        original_connection = socket.create_connection
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            for label, hostname in (('good', 'sns.us-east-2.amazonaws.com'), ('bad', 'wrong.example.com')):
                subprocess.run(
                    ['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
                     '-keyout', str(root / (label + '.key')), '-out', str(root / (label + '.crt')),
                     '-days', '1', '-subj', '/CN=' + hostname, '-addext', 'subjectAltName=DNS:' + hostname],
                    check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20,
                )

            class Handler(http.server.BaseHTTPRequestHandler):
                status = 200

                def do_GET(self):
                    body = b'synthetic signing certificate'
                    self.send_response(self.status)
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

                def log_message(self, *_args):
                    pass

            def exercise(label, trusted, expected_success, status=200):
                Handler.status = status
                server = http.server.HTTPServer(('127.0.0.1', 0), Handler)
                server_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                server_context.load_cert_chain(root / (label + '.crt'), root / (label + '.key'))
                server.socket = server_context.wrap_socket(server.socket, server_side=True)
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                port = server.server_port
                context = original_context(cafile=str(root / (trusted + '.crt')))
                def connect(_address, *args, **kwargs):
                    return original_connection(('127.0.0.1', port), *args, **kwargs)
                try:
                    with mock.patch.object(TRANSPORT.ssl, 'create_default_context', return_value=context), \
                         mock.patch.object(socket, 'create_connection', side_effect=connect):
                        if expected_success:
                            self.assertEqual(TRANSPORT.fetch_sns_certificate('us-east-2', URL),
                                             b'synthetic signing certificate')
                        else:
                            with self.assertRaises(RuntimeError):
                                TRANSPORT.fetch_sns_certificate('us-east-2', URL)
                finally:
                    server.shutdown()
                    server.server_close()
                    thread.join(5)

            exercise('good', 'good', True)
            exercise('bad', 'bad', False)
            exercise('good', 'bad', False)
            exercise('good', 'good', False, status=302)

    def _fetch(self, response, url=URL, region='us-east-2'):
        connection = Connection(response)
        context = types.SimpleNamespace(check_hostname=True, verify_mode=ssl.CERT_REQUIRED)
        with mock.patch.object(TRANSPORT.ssl, 'create_default_context', return_value=context), \
             mock.patch.object(TRANSPORT.http.client, 'HTTPSConnection', return_value=connection) as factory:
            result = TRANSPORT.fetch_sns_certificate(region, url)
        factory.assert_called_once_with('sns.us-east-2.amazonaws.com', 443, timeout=5, context=context)
        self.assertTrue(connection.closed)
        self.assertEqual(connection.requested[0:2], ('GET', '/SimpleNotificationService-abc_123.pem'))
        self.assertEqual(connection.requested[2]['Accept-Encoding'], 'identity')
        return result

    def test_fetch_accepts_only_bounded_200_response(self):
        self.assertEqual(self._fetch(Response(body=b'certificate', headers={'Content-Length': ['11']})), b'certificate')

    def test_rejects_redirect_empty_oversize_and_ambiguous_headers(self):
        responses = (
            Response(status=302), Response(body=b''), Response(body=b'x' * 20001),
            Response(headers={'Content-Length': ['20001']}),
            Response(headers={'Content-Length': ['11', '11']}),
            Response(headers={'Content-Length': ['9']}),
            Response(headers={'Content-Encoding': ['gzip']}),
        )
        for response in responses:
            with self.subTest(response=response), self.assertRaises(RuntimeError):
                self._fetch(response)

    def test_rejects_untrusted_urls_without_network_access(self):
        urls = (
            'http://sns.us-east-2.amazonaws.com/SimpleNotificationService-a.pem',
            'https://sns.us-east-2.amazonaws.com.evil.test/SimpleNotificationService-a.pem',
            'https://sns.us-east-2.amazonaws.com:443/SimpleNotificationService-a.pem',
            'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-a.pem?x=1',
            'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-a.pem/other',
            'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-a.pem',
        )
        with mock.patch.object(TRANSPORT.http.client, 'HTTPSConnection') as factory:
            for url in urls:
                with self.subTest(url=url), self.assertRaises(RuntimeError):
                    TRANSPORT.fetch_sns_certificate('us-east-2', url)
            factory.assert_not_called()

    def test_rejects_tls_context_without_hostname_or_ca_verification(self):
        for context in (types.SimpleNamespace(check_hostname=False, verify_mode=ssl.CERT_REQUIRED),
                        types.SimpleNamespace(check_hostname=True, verify_mode=ssl.CERT_NONE)):
            with self.subTest(context=context), \
                 mock.patch.object(TRANSPORT.ssl, 'create_default_context', return_value=context), \
                 mock.patch.object(TRANSPORT.http.client, 'HTTPSConnection') as factory:
                with self.assertRaises(RuntimeError):
                    TRANSPORT.fetch_sns_certificate('us-east-2', URL)
                factory.assert_not_called()

    def test_total_timeout_interrupts_a_stalled_response(self):
        connection = Connection(Response())
        def stalled():
            time.sleep(8)
            return Response()
        connection.getresponse = stalled
        context = types.SimpleNamespace(check_hostname=True, verify_mode=ssl.CERT_REQUIRED)
        start = time.monotonic()
        with mock.patch.object(TRANSPORT.ssl, 'create_default_context', return_value=context), \
             mock.patch.object(TRANSPORT.http.client, 'HTTPSConnection', return_value=connection):
            with self.assertRaises(RuntimeError):
                TRANSPORT.fetch_sns_certificate('us-east-2', URL)
        self.assertLess(time.monotonic() - start, 7)
        self.assertTrue(connection.closed)


if __name__ == '__main__':
    unittest.main()
