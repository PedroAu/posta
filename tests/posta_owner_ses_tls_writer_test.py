"""0.2.1 lote E2: refusals of the lab TLS writer that need no transport."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'scripts/posta_owner_ses_tls_writer.py'
SPEC = importlib.util.spec_from_file_location('posta_owner_ses_tls_writer_under_test', SCRIPT)
WRITER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WRITER)
NAME = 'email.us-east-2.amazonaws.com'


def frame(request=None, **override):
    body = b'{"x":1}'
    if request is None:
        request = (WRITER.PATH + b'host: ' + NAME.encode() + b'\r\ncontent-length: ' +
                   str(len(body)).encode() + b'\r\nConnection: close\r\n\r\n' + body)
    header = {'protocol': WRITER.HANDOFF, 'installationId': 'fixture', 'generationId': 'generation',
              'epochId': 'epoch', 'attemptId': 'attempt', 'jobId': 'job',
              'requestSha256': hashlib.sha256(request).hexdigest()}
    header.update(override)
    return json.dumps(header, separators=(',', ':')).encode() + b'\n' + request


class OwnerSesTlsWriterTest(unittest.TestCase):
    def test_entry_refuses_without_the_writer_role(self):
        # S3 made the entry reachable; without its role it still refuses before any I/O.
        run = subprocess.run([sys.executable, '-I', '-B', str(SCRIPT)], capture_output=True, text=True,
                             env={'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'}, timeout=10)
        self.assertEqual(run.returncode, 1)
        self.assertEqual(run.stdout, '')
        reason = 'role' if sys.platform == 'linux' else 'platform'
        self.assertEqual(run.stderr, '{"ownerSesTlsWriter":"refused","reason":"%s"}\n' % reason)

    def test_refuses_outside_the_lab_fixture(self):
        for environment in ({}, {'NODE_ENV': 'production', 'POSTA_TEST_SLICE': '1'},
                            {'NODE_ENV': 'test'},
                            {'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1', 'AWS_LAMBDA_FUNCTION_NAME': 'x'}):
            with self.subTest(environment=environment), mock.patch.dict(os.environ, environment, clear=True):
                self.assertFalse(WRITER.in_fixture())
                with self.assertRaises(WRITER.Unavailable):
                    WRITER.first_write(gate=None, control=None, handoff=None, endpoint=('127.0.0.1', 1),
                                       server_name=NAME, ca_file='/dev/null', key=b'\0' * 32, head='7' * 64)

    def test_accepts_one_exact_handoff(self):
        identity, request = WRITER.parse_handoff(frame(), NAME)
        self.assertEqual(list(identity), list(WRITER.IDENTITY))
        self.assertTrue(request.startswith(WRITER.PATH))

    def test_refuses_divergent_handoffs(self):
        good = frame()
        request = good.partition(b'\n')[2]
        bad = {
            'digest': frame(requestSha256='0' * 64),
            'protocol': frame(protocol='POSTA_OWNER_SES_WRITER_HANDOFF_V0'),
            'identity': frame(attemptId=''),
            'extra': good.replace(b'"protocol"', b'"extra":1,"protocol"', 1),
            'duplicate': good.replace(b'"jobId":"job"', b'"jobId":"job","jobId":"job"', 1),
            'host': frame(request.replace(NAME.encode(), b'email.us-east-1.amazonaws.com')),
            'length': frame(request.replace(b'content-length: 7', b'content-length: 8')),
            'chunked': frame(request.replace(b'Connection: close', b'Connection: close\r\ntransfer-encoding: x')),
            'keepalive': frame(request.replace(b'Connection: close', b'Connection: keep-alive')),
            'repeated-header': frame(request.replace(b'Connection: close', b'Connection: close\r\nHost: ' + NAME.encode())),
            'path': frame(request.replace(b'/v2/email/outbound-emails', b'/v2/email/identities')),
            'oversize': frame(request + b'x' * WRITER.MAX_REQUEST),
            'no-separator': good.replace(b'\n', b' ', 1),
        }
        for name, value in bad.items():
            with self.subTest(name=name), self.assertRaises((WRITER.Unavailable, ValueError)):
                WRITER.parse_handoff(value, NAME)

    @unittest.skipUnless(sys.platform == 'linux', 'Linux struct flock and process locks')
    def test_gate_requires_one_read_only_pinned_descriptor_and_yields_to_a_writer(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, 'sender.lock')
            Path(path).touch()
            writable = os.open(path, os.O_RDWR)
            read_only = os.open(path, os.O_RDONLY)
            try:
                with self.assertRaises(WRITER.Unavailable):
                    WRITER.ArbitrationGate(writable, path)
                Path(path + '.other').touch()
                with self.assertRaises(WRITER.Unavailable):
                    WRITER.ArbitrationGate(read_only, path + '.other')
                gate = WRITER.ArbitrationGate(read_only, path)
                self.assertTrue(gate.intact())
                left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
                with left, right, mock.patch.dict(os.environ, {'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'}, clear=True):
                    for endpoint in (('localhost', 443), ('::1', 443), ('127.0.0.1', 0), ('52.94.0.10', 443),
                                     ('10.0.0.1', 443)):
                        with self.subTest(endpoint=endpoint), self.assertRaises(WRITER.Unavailable):
                            WRITER.first_write(gate=gate, control=left, handoff=right, endpoint=endpoint,
                                               server_name=NAME, ca_file='/dev/null', key=b'\0' * 32, head='7' * 64)
                holder = subprocess.Popen([sys.executable, '-I', '-B', '-c', (
                    'import fcntl,os,struct,sys\n'
                    'fd=os.open(sys.argv[1],os.O_RDWR)\n'
                    "fcntl.fcntl(fd,fcntl.F_SETLK,struct.pack('@hhqqi4x',fcntl.F_WRLCK,0,0,1,0))\n"
                    "print('held',flush=True)\n"
                    'sys.stdin.read()\n'), path], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
                try:
                    self.assertEqual(holder.stdout.readline(), 'held\n')
                    self.assertFalse(gate.acquire_read())
                finally:
                    holder.stdin.close()
                    holder.wait(5)
                self.assertTrue(gate.acquire_read())
                gate.release()
                os.replace(path, path + '.moved')
                Path(path).touch()
                self.assertFalse(gate.intact())
            finally:
                os.close(writable)
                os.close(read_only)

    def test_seqpacket_only(self):
        left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        with left, right, self.assertRaises(WRITER.Unavailable):
            WRITER._seqpacket(left)


if __name__ == '__main__':
    unittest.main()
