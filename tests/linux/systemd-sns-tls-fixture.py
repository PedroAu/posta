#!/usr/bin/env python3
"""Disposable container-only SNS HTTPS origin; never imported by production."""
import base64
from datetime import datetime, timezone
import hashlib
import http.server
import json
import os
from pathlib import Path
import ssl
import subprocess
import sys
import time

ROOT = Path('/run/posta-sns-tls-fixture')
CERT_PATH = '/SimpleNotificationService-fixture.pem'


def run(args, **kwargs):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **kwargs)


def prepare(config):
    if os.geteuid() != 0 or os.getpid() != 1 or os.environ.get('POSTA_SYSTEMD_CERTIFICATE_TLS_FIXTURE') != '1':
        raise RuntimeError('disposable TLS fixture unavailable')
    ROOT.mkdir(mode=0o700)
    host = 'sns.' + config['region'] + '.amazonaws.com'
    run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', str(ROOT/'ca.key'), '-out', str(ROOT/'ca.crt'), '-days', '1', '-subj', '/CN=Posta disposable SNS fixture CA', '-addext', 'basicConstraints=critical,CA:TRUE'])
    run(['openssl', 'req', '-newkey', 'rsa:2048', '-nodes', '-keyout', str(ROOT/'tls.key'), '-out', str(ROOT/'tls.csr'), '-subj', '/CN='+host])
    (ROOT/'tls.ext').write_text('subjectAltName=DNS:'+host+'\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n')
    run(['openssl', 'x509', '-req', '-in', str(ROOT/'tls.csr'), '-CA', str(ROOT/'ca.crt'), '-CAkey', str(ROOT/'ca.key'), '-CAcreateserial', '-out', str(ROOT/'tls.crt'), '-days', '1', '-extfile', str(ROOT/'tls.ext')])
    run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', str(ROOT/'signing.key'), '-out', str(ROOT/'signing.pem'), '-days', '1', '-subj', '/CN=sns.amazonaws.com'])
    envelope = dict(Type='Notification', Message='{"eventType":"Delivery"}', MessageId='systemd-tls-fixture', Timestamp=datetime.now(timezone.utc).isoformat(), TopicArn=config['topicArn'], SignatureVersion='2', SigningCertURL='https://'+host+CERT_PATH)
    signed = ''.join(key+'\n'+envelope[key]+'\n' for key in ('Message','MessageId','Timestamp','TopicArn','Type')).encode()
    signature = run(['openssl', 'dgst', '-sha256', '-sign', str(ROOT/'signing.key')], input=signed).stdout
    envelope['Signature'] = base64.b64encode(signature).decode()
    (ROOT/'envelope.json').write_text(json.dumps(envelope, separators=(',', ':')))
    ca = (ROOT/'ca.crt').read_bytes()
    Path('/usr/local/share/ca-certificates/posta-sns-fixture.crt').write_bytes(ca)
    run(['update-ca-certificates'])
    with Path('/etc/hosts').open('a') as output:
        output.write('\n127.0.0.1 '+host+'\n')
    child = subprocess.Popen(['/usr/bin/python3', '-I', '-B', str(Path(__file__).resolve()), '--serve'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=(ROOT/'server.stderr').open('wb'))
    for _ in range(100):
        if (ROOT/'status.json').exists():
            return dict(fixtureCA=True, fixtureDNS=True, caSha256=hashlib.sha256(ca).hexdigest(), hostname=host, serverPid=child.pid, externalAWS=False)
        if child.poll() is not None:
            raise RuntimeError('TLS fixture server failed')
        time.sleep(.02)
    raise RuntimeError('TLS fixture server unavailable')


def serve():
    if os.geteuid() != 0 or os.environ.get('POSTA_SYSTEMD_CERTIFICATE_TLS_FIXTURE') != '1':
        raise RuntimeError('disposable TLS server unavailable')
    calls = []
    def status():
        (ROOT/'status.json').write_text(json.dumps(dict(paths=calls, cgroup=Path('/proc/self/cgroup').read_text(), pid=os.getpid())))
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            calls.append(self.path)
            status()
            body = (ROOT/'signing.pem').read_bytes() if self.path == CERT_PATH else b''
            self.send_response(200 if body else 404)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def log_message(self, *_args):
            pass
    server = http.server.HTTPServer(('127.0.0.1', 443), Handler)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(ROOT/'tls.crt', ROOT/'tls.key')
    server.socket = context.wrap_socket(server.socket, server_side=True)
    status()
    server.serve_forever()


if __name__ == '__main__':
    if sys.argv[1:] != ['--serve']:
        raise RuntimeError('TLS fixture command unavailable')
    serve()
