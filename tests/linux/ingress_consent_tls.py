"""Synthetic HTTP over TLS 1.3 memory BIOs. Only the Unix fixture moves records."""
import json
import ssl
import subprocess
from pathlib import Path

NAME = 'observer.invalid'


class LocalTLS:
    def __init__(self, *, server):
        if server:
            subprocess.run([
                '/usr/bin/openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt',
                'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
                '-subj', '/CN=' + NAME, '-addext', 'subjectAltName=DNS:' + NAME,
                '-keyout', 'observer.key', '-out', 'observer.crt',
            ], check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            try:
                context.load_cert_chain('observer.crt', 'observer.key')
            finally:
                Path('observer.key').unlink()
            context.num_tickets = 0
        else:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            context.load_verify_locations(cafile='observer.crt')
        context.minimum_version = context.maximum_version = ssl.TLSVersion.TLSv1_3
        context.options |= ssl.OP_NO_TICKET
        self.incoming, self.outgoing = ssl.MemoryBIO(), ssl.MemoryBIO()
        self.stream = context.wrap_bio(self.incoming, self.outgoing, server_side=server,
                                       server_hostname=None if server else NAME)

    def handshake(self, peer):
        # No early data or application payload. No sockets owned by OpenSSL.
        for _ in range(8):
            try:
                self.stream.do_handshake()
                done = True
            except ssl.SSLWantReadError:
                done = False
            if self.outgoing.pending:
                frame = self.outgoing.read()
                assert peer.send(frame) == len(frame)
            if done:
                assert not self.stream.session_reused and self.stream.version() == 'TLSv1.3'
                assert not self.incoming.pending and not self.outgoing.pending and not self.stream.pending()
                return
            incoming = peer.recv(32768)
            assert incoming and self.incoming.write(incoming) == len(incoming)
        raise RuntimeError('incomplete local handshake')

    def prepare(self, request):
        assert 0 < len(request) <= 8192 and not self.outgoing.pending
        assert self.stream.write(request) == len(request)
        record = self.outgoing.read()
        # Exactly one sealed TLS record. The kernel has seen no HTTP data yet.
        assert record[:3] == b'\x17\x03\x03' and int.from_bytes(record[3:5], 'big') == len(record) - 5
        assert not self.outgoing.pending and request not in record
        return record

    def verify(self, record, expected, attempt):
        assert self.incoming.write(record) == len(record)
        request = self.stream.read(16384)
        if request != expected:
            raise RuntimeError('different request at observer')
        assert not self.incoming.pending and not self.stream.pending()
        header, body = request.split(b'\r\n\r\n', 1)
        line, *fields = header.split(b'\r\n')
        assert line == b'POST /v2/email/outbound-emails HTTP/1.1'
        values = {k.lower(): v.strip() for k, v in (field.split(b':', 1) for field in fields)}
        assert len(fields) == len(values) and b'transfer-encoding' not in values
        assert values[b'host'] == b'email.us-east-2.amazonaws.com'
        assert values[b'connection'].lower() == b'close' and int(values[b'content-length']) == len(body)
        assert values[b'authorization'].startswith(b'AWS4-HMAC-SHA256 ')
        data = json.loads(body)
        assert data['Destination'] == {'ToAddresses': ['owner@example.invalid']}
        assert data['FromEmailAddress'] == 'owner@example.invalid'
        assert {'Name': 'posta_attempt', 'Value': attempt} in data['EmailTags']
