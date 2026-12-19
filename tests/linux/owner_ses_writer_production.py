"""0.2.1 lot S3: the TLS writer entry end to end, on loopback, lab only.

Processes: this controller (coordinator, test double of the S4 veto owner and a
local TLS 1.3 "SES" endpoint on 127.0.0.1 with a test CA), the sender launcher
(creates the fd 35 pair in its own network namespace with
posta_owner_ses_handoff_pair, hands the writer end over SCM_RIGHTS like the S4
broker, then execs the real S2 Node runtime) and the writer, started through
its real ``__main__`` with fds 35-38 and a credentials directory. No external
network, no AWS, synthetic credentials only.

Docker (from the repository root):
  docker run --rm --network none --cap-add SYS_PTRACE \
    -v "$PWD:/workspace:ro" -v <linux node_modules>:/workspace/node_modules:ro \
    -w /tmp node:26.14.0-bookworm \
    python3 -I -B /workspace/tests/linux/owner_ses_writer_production.py run accepted /usr/local/bin/node
"""
import hashlib
import hmac
import importlib.util
import json
import os
from pathlib import Path
import select
import socket
import struct
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
WRITER = ROOT / 'scripts/posta_owner_ses_tls_writer.py'
PAIR = ROOT / 'scripts/posta_owner_ses_handoff_pair.py'
CHILD = ROOT / 'tests/helpers/owner-ses-v11-child.mjs'
NAME = 'email.us-east-2.amazonaws.com'
HEAD = '7' * 64
MESSAGE_ID = '0100018c3f5e2b7a-1c2d3e4f-5a6b-7c8d-9e0f-a1b2c3d4e5f6-000000'
ATTEMPT_ID = '22222222-2222-4222-8222-222222222222'
JOB_ID = '11111111-1111-4111-8111-111111111111'
TOKEN = 'ab' * 32
NODE_USER = 1000
OWNER, FROM = 'owner@example.invalid', 'sender@example.invalid'
PRODUCTION_ARBITRATION = Path('/run/posta-owner-ses-arbitration/sender.lock')

ACCEPTED = {'outcome': 'accepted', 'messageId': MESSAGE_ID, 'status': 200, 'reason': None}
# The real S2 runtime always ends uncertain on its side: it never sees the SES response.
NODE = {'error': 'owner SES service unavailable', 'providerId': None, 'coordinatorFrames': 2, 'guardHits': 0,
        'inetSockets': 0}
# The handoff is checked before any socket exists: refusals open no connection.
REFUSED_HANDOFF = {'writer': 'refused', 'reason': 'handoff', 'exit': 1, 'connections': 0, 'records': 0,
                   'report': None, 'result': None, 'node': None, 'netAudit': True}
REFUSED_RECIPIENT = {**REFUSED_HANDOFF, 'reason': 'recipient'}
ACCEPTED_RUN = {'writer': 'accepted', 'reason': None, 'exit': 0, 'connections': 1, 'records': 1,
                'report': 'written', 'result': ACCEPTED, 'node': NODE, 'netAudit': False}
EXPECTED = {
    'accepted': ACCEPTED_RUN,
    # stderr is a pipe whose reader is gone: the status stays the computed 0.
    'broken-stderr': {**ACCEPTED_RUN, 'writer': None},
    'second-frame': REFUSED_HANDOFF,
    'malformed': REFUSED_HANDOFF,
    'crlf-header': REFUSED_HANDOFF,
    'wrong-to': REFUSED_RECIPIENT,
    'bcc': REFUSED_RECIPIENT,
    'unpinned': {'writer': 'refused', 'reason': 'endpoint', 'exit': 1, 'connections': 0, 'records': 0,
                 'report': None, 'result': None, 'node': None, 'netAudit': True},
    'expired': {'writer': 'refused', 'reason': 'veto', 'exit': 1, 'connections': 1, 'records': 0,
                'report': 'refused', 'result': None, 'node': NODE, 'netAudit': False},
    'reset': {'writer': 'uncertain', 'reason': 'transport', 'exit': 2, 'connections': 1, 'records': 1,
              'report': 'written',
              'result': {'outcome': 'uncertain', 'messageId': None, 'status': None, 'reason': 'transport'},
              'node': NODE, 'netAudit': False},
    # Production now reaches the veto and the connect. The listener is on
    # loopback while the endpoint is 52.94.0.10: the audit hook (CONNECT_AUDIT)
    # fails the connect with ENETUNREACH and kills any sendmsg, bind, sendto or
    # lookup, so nothing can leave and the writer refuses at connect, before the
    # challenge (exactly what `--network none` does without the hook).
    'production': {'writer': 'refused', 'reason': 'connect', 'exit': 1, 'connections': 0, 'records': 0,
                   'report': None, 'result': None, 'node': NODE, 'netAudit': True},
}
# Runs the writer's real __main__ under an audit hook that kills the process
# with status 77 on any INET socket, connect, bind, sendto or name lookup.
# `-c` keeps sys.argv at length one, as the writer requires.
AUDIT = r"""
import os, sys
def _hook(event, args):
    if ((event == 'socket.__new__' and args[1] in (2, 10)) or event in (
            'socket.connect', 'socket.bind', 'socket.sendto', 'socket.sendmsg', 'socket.getaddrinfo',
            'socket.gethostbyname', 'socket.gethostbyaddr', 'socket.getnameinfo')):
        os.write(2, ('NET-AUDIT ' + event + '\n').encode())
        os._exit(77)
sys.addaudithook(_hook)
import runpy
runpy.run_path(%r, run_name='__main__')
"""


# Production variant: the connect itself fails with ENETUNREACH (no packet is
# ever sent, with or without a network namespace); every other way out kills.
CONNECT_AUDIT = r"""
import os, sys
def _hook(event, args):
    if event == 'socket.connect':
        raise OSError(101, 'ENETUNREACH (audit hook)')
    if event in ('socket.bind', 'socket.sendto', 'socket.sendmsg', 'socket.getaddrinfo',
                 'socket.gethostbyname', 'socket.gethostbyaddr', 'socket.getnameinfo'):
        os.write(2, ('NET-AUDIT ' + event + '\n').encode())
        os._exit(77)
sys.addaudithook(_hook)
import runpy
runpy.run_path(%r, run_name='__main__')
"""


def audited(path, template=AUDIT):
    return [sys.executable, '-I', '-B', '-c', template % str(path)]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def canonical(value):
    return json.dumps(value, separators=(',', ':'), ensure_ascii=True).encode('ascii')


# -------------------------------------------------------------- sender role
def sender(broker_fd, node):
    """The sender launcher: pair in this namespace, writer end to the broker, exec Node on fd 35."""
    pair = load('posta_owner_ses_handoff_pair', PAIR)
    node_end, writer_end = pair.create_handoff_pair()
    pair.install_node_end(node_end, 35)
    broker = socket.socket(fileno=int(broker_fd))
    socket.send_fds(broker, [b'w'], [writer_end.fileno()])
    writer_end.close()
    broker.close()
    os.execve(node, [node, str(CHILD), 'runtime', '35'],
              {'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1', 'PATH': '/usr/bin:/bin',
               'AWS_SHARED_CREDENTIALS_FILE': '/dev/null', 'AWS_CONFIG_FILE': '/dev/null'})


def generator(broker_fd, scenario):
    """A non-Node sender for refusal cases: crafted frames on a pair it created itself."""
    pair = load('posta_owner_ses_handoff_pair', PAIR)
    node_end, writer_end = pair.create_handoff_pair()
    for item in crafted(scenario):
        assert node_end.send(item) == len(item)
    node_end.close()
    broker = socket.socket(fileno=int(broker_fd))
    socket.send_fds(broker, [b'w'], [writer_end.fileno()])


# ---------------------------------------------------------- controller role
def node_body(destination=None, sender=FROM):
    """The SendEmail body in the shape server/intake/owner-ses-signed-request.mjs emits."""
    return canonical({'FromEmailAddress': sender, 'Destination': destination or {'ToAddresses': [OWNER]},
                      'ReplyToAddresses': [FROM], 'ConfigurationSetName': 'owner-test',
                      'EmailTags': [{'Name': 'posta_job', 'Value': JOB_ID}, {'Name': 'posta_attempt', 'Value': ATTEMPT_ID}],
                      'Content': {'Simple': {'Subject': {'Data': 'Teste', 'Charset': 'UTF-8'},
                                             'Body': {'Html': {'Data': '<p>Teste</p>', 'Charset': 'UTF-8'}},
                                             'Headers': [{'Name': 'List-Unsubscribe',
                                                          'Value': '<https://posta.example.invalid/u/' + TOKEN + '/one-click>'},
                                                         {'Name': 'List-Unsubscribe-Post',
                                                          'Value': 'List-Unsubscribe=One-Click'}]}}})


def signed_request(extra=b'', body=None):
    body = node_body() if body is None else body
    return (b'POST /v2/email/outbound-emails HTTP/1.1\r\nhost: ' + NAME.encode() +
            b'\r\ncontent-type: application/json\r\ncontent-length: ' + str(len(body)).encode() +
            b'\r\nx-amz-content-sha256: ' + hashlib.sha256(body).hexdigest().encode() +
            b'\r\nx-amz-date: 20261219T000000Z\r\nauthorization: AWS4-HMAC-SHA256 Credential=x, Signature=' +
            b'0' * 64 + b'\r\n' + extra + b'connection: close\r\n\r\n' + body)


def frame(request):
    header = {'protocol': 'POSTA_OWNER_SES_WRITER_HANDOFF_V1', 'installationId': 'fixture',
              'generationId': 'generation', 'epochId': 'epoch', 'attemptId': ATTEMPT_ID, 'jobId': JOB_ID,
              'requestSha256': hashlib.sha256(request).hexdigest()}
    return canonical(header) + b'\n' + request


def crafted(scenario):
    if scenario == 'second-frame':
        return [frame(signed_request()), frame(signed_request())]
    if scenario == 'malformed':
        return [b'{"protocol":"POSTA_OWNER_SES_WRITER_HANDOFF_V1",\n' + signed_request()]
    if scenario == 'crlf-header':
        return [frame(signed_request(extra=b'x-amz-meta-note: a\nx-evil: injected\r\n'))]
    if scenario == 'wrong-to':
        return [frame(signed_request(body=node_body({'ToAddresses': ['other@example.invalid']})))]
    if scenario == 'bcc':
        return [frame(signed_request(body=node_body({'ToAddresses': [OWNER],
                                                     'BccAddresses': ['other@example.invalid']})))]
    return [frame(signed_request())]


def verify_request(request, challenge):
    assert hashlib.sha256(request).hexdigest() == challenge['requestSha256']
    head, body = request.split(b'\r\n\r\n', 1)
    line, *fields = head.split(b'\r\n')
    assert line == b'POST /v2/email/outbound-emails HTTP/1.1'
    values = {k.lower(): v.strip() for k, v in (field.split(b':', 1) for field in fields)}
    assert values[b'host'] == NAME.encode() and int(values[b'content-length']) == len(body)
    assert values[b'authorization'].startswith(b'AWS4-HMAC-SHA256 Credential=ASIA')
    assert values[b'x-amz-content-sha256'] == hashlib.sha256(body).hexdigest().encode()
    assert values[b'x-amz-security-token'] == b'syntheticOnly' and values[b'connection'] == b'close'
    data = json.loads(body)
    assert data['Destination'] == {'ToAddresses': ['owner@example.invalid']}
    assert {'Name': 'posta_attempt', 'Value': ATTEMPT_ID} in data['EmailTags']


def free_target(target):
    try:
        os.fstat(target)
    except OSError:
        return
    raise AssertionError('descriptor %d busy in the controller' % target)


def run(scenario, node):
    assert scenario in EXPECTED and sys.platform == 'linux'
    production = scenario == 'production'
    assert not production or os.geteuid() == 0, 'the production scenario needs root for its fixed paths'
    e2 = load('posta_owner_ses_e2_harness', ROOT / 'tests/linux/owner_ses_tls_first_write.py')
    key = os.urandom(32)

    def mac(value):
        return hmac.new(key, canonical(value), hashlib.sha256).hexdigest()

    work = Path(tempfile.mkdtemp(prefix='posta-s3-writer-'))
    os.chdir(work)
    context = e2.certificate()  # observer.crt is the test CA and the server certificate.
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.bind(('127.0.0.1', 0))
    listener.listen(4)
    listener.settimeout(10)
    if production:
        PRODUCTION_ARBITRATION.parent.mkdir(mode=0o755, exist_ok=True)
        PRODUCTION_ARBITRATION.touch()
        gate_path = PRODUCTION_ARBITRATION
    else:
        gate_path = work / 'sender.lock'
        gate_path.touch()
    coordinator, control = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    coordinator.settimeout(10)
    report = {'scenario': scenario, 'node': None}

    # The sender (Node, or a frame generator for refusal cases) never runs as root.
    uses_node = EXPECTED[scenario]['node'] is not None
    broker, broker_peer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    drop = {'user': NODE_USER, 'group': NODE_USER, 'extra_groups': []} if os.geteuid() == 0 else {}
    role = ['sender', str(broker_peer.fileno()), node] if uses_node else ['generator', str(broker_peer.fileno()), scenario]
    sender_proc = subprocess.Popen([sys.executable, '-I', '-B', __file__, *role],
                                   stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   pass_fds=(broker_peer.fileno(),), cwd='/', **drop)
    start = int(Path(f'/proc/{sender_proc.pid}/stat').read_text().rsplit(')', 1)[1].split()[19])
    broker_peer.close()
    broker.settimeout(20)
    _, fds, _, _ = socket.recv_fds(broker, 16, 1)
    broker.close()
    handoff = socket.socket(fileno=fds[0])
    sender_ids = (NODE_USER, NODE_USER) if os.geteuid() == 0 else (os.getuid(), os.getgid())
    # The receiver verifies who created the pair: the sender pid, its account, its start time.
    load('posta_owner_ses_handoff_pair', PAIR).verify_handoff_peer(
        handoff, pid=sender_proc.pid, uid=sender_ids[0], gid=sender_ids[1], start=start)
    node_proc = sender_proc if uses_node else None

    credentials = work / 'credentials'
    credentials.mkdir(mode=0o700)
    endpoint = '52.94.0.10' if production else '127.0.0.2' if scenario == 'unpinned' else '127.0.0.1'
    config = {'protocol': 'POSTA_OWNER_SES_WRITER_CONFIG_V1', 'serverName': NAME,
              'port': 443 if production else listener.getsockname()[1], 'endpoint': endpoint,
              'pinnedAddresses': ['52.94.0.10'] if production else ['127.0.0.1'],
              'arbitrationPath': str(gate_path), 'sender': {'uid': sender_ids[0], 'gid': sender_ids[1]},
              'ownerAddress': OWNER, 'fromAddress': FROM, 'appUrl': 'https://posta.example.invalid',
              'configurationSetName': 'owner-test',
              'budgetMs': 1000 if scenario == 'expired' else 2500, 'responseBudgetMs': 5000}
    (credentials / 'posta-owner-ses-writer-config').write_bytes(canonical(config))
    (credentials / 'posta-owner-ses-writer-ca.pem').write_bytes(Path('observer.crt').read_bytes())
    attempt = work / 'attempt.json'
    attempt.write_bytes(canonical({'protocol': 'POSTA_OWNER_SES_WRITER_ATTEMPT_V1', 'key': key.hex(), 'head': HEAD}))
    gate_ro = os.open(gate_path, os.O_RDONLY)
    attempt_ro = os.open(attempt, os.O_RDONLY)
    environment = {'POSTA_INTAKE_ROLE': 'owner-ses-writer', 'CREDENTIALS_DIRECTORY': str(credentials),
                   'PATH': '/usr/bin:/bin', **({'NODE_ENV': 'production'} if production
                                               else {'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'})}
    targets = {35: handoff.fileno(), 36: control.fileno(), 37: gate_ro, 38: attempt_ro}
    for target, fd in targets.items():
        free_target(target)
        os.dup2(fd, target, inheritable=True)
    expected = EXPECTED[scenario]
    command = (audited(WRITER, CONNECT_AUDIT if production else AUDIT) if expected['netAudit']
               else [sys.executable, '-I', '-B', str(WRITER)])
    broken = scenario == 'broken-stderr'
    if broken:
        stderr_read, stderr_target = os.pipe()
        os.close(stderr_read)  # Any write to the writer's stderr fails with EPIPE.
    else:
        stderr_target = subprocess.PIPE
    try:
        writer = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=stderr_target,
                                  pass_fds=tuple(targets), env=environment, cwd='/')
    finally:
        for target in targets:
            os.close(target)
        if broken:
            os.close(stderr_target)
    for item in (handoff, control):
        item.close()
    os.close(gate_ro)
    os.close(attempt_ro)

    observer, frames = None, []
    if expected['connections']:
        if not select.select([listener], [], [], 10)[0]:
            writer.kill()
            raise AssertionError(('no connection', writer.communicate(timeout=5)))
        conn = listener.accept()[0]
        observer = e2.Observer(context, conn)
    if expected['report'] is not None:
        challenge_bytes = coordinator.recv(4096)
        challenge = json.loads(challenge_bytes)
        assert challenge['protocol'] == 'POSTA_OWNER_SES_FIRST_WRITE_V1' and challenge['pid'] == writer.pid
        assert (challenge['attemptId'], challenge['jobId'], challenge['head']) == (ATTEMPT_ID, JOB_ID, HEAD)
        # Inside the challenge window the writer holds the arbitration read lock.
        with open(gate_path, 'r+b') as gate_rw:
            assert e2.writer_blocked_by(gate_rw.fileno(), writer.pid)
        assert observer.quiet(), 'no application byte before the authorization'
        if scenario == 'expired':
            time.sleep(config['budgetMs'] / 1000 + 0.5)
        answer = {**challenge, 'coverage': 'complete', 'pending': False, 'veto': False}
        try:
            coordinator.send(canonical({**answer, 'mac': mac(answer)}))
        except BrokenPipeError:
            assert scenario == 'expired'  # The writer already refused and left.
        if expected['records']:
            record = observer.record()
            assert hashlib.sha256(record).hexdigest() == challenge['recordSha256']
            assert observer.incoming.write(record) == len(record)
            verify_request(observer.stream.read(32768), challenge)
            if scenario == 'reset':
                conn.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack('ii', 1, 0))
                conn.close()
            else:
                body = canonical({'MessageId': MESSAGE_ID})
                observer.stream.write(b'HTTP/1.1 200 OK\r\ndate: Sat, 19 Dec 2026 00:00:00 GMT\r\n'
                                      b'content-type: application/json\r\ncontent-length: %d\r\n'
                                      b'x-amzn-requestid: 11111111-2222-3333-4444-555555555555\r\n'
                                      b'connection: close\r\n\r\n%s' % (len(body), body))
                conn.sendall(observer.outgoing.read())
        while True:
            try:
                item = coordinator.recv(65536)
            except socket.timeout:
                raise AssertionError('writer stalled') from None
            if not item:
                break
            frames.append(json.loads(item))
    _, stderr = writer.communicate(timeout=20)
    status = {'ownerSesTlsWriter': None} if broken else json.loads(stderr)
    report.update(writer=status['ownerSesTlsWriter'], reason=status.get('reason'), exit=writer.returncode,
                  netAudit=expected['netAudit'])
    if not expected['report']:
        assert coordinator.recv(4096) == b'', 'no challenge without a parsed handoff'
    if frames:
        written = frames[0]
        signature = written.pop('mac')
        assert hmac.compare_digest(signature, mac(written)) and written['protocol'] == challenge['protocol']
        assert {k: written[k] for k in challenge} == challenge
        report['report'] = written['result']
    else:
        report['report'] = None
    report['result'] = None
    if len(frames) > 1:
        result = frames[1]
        signature = result.pop('mac')
        assert hmac.compare_digest(signature, mac(result))
        assert result['protocol'] == 'POSTA_OWNER_SES_WRITER_RESULT_V1'
        assert all(result[k] == challenge[k] for k in ('installationId', 'generationId', 'epochId', 'attemptId',
                                                       'jobId', 'pid', 'nonce', 'requestSha256', 'recordSha256'))
        report['result'] = {k: result[k] for k in ('outcome', 'messageId', 'status', 'reason')}
    assert len(frames) <= 2
    if report['writer'] == 'uncertain':
        report['reason'] = report['result']['reason']
    if broken:
        report['reason'] = report['result']['reason']
    # Records on the wire. After a reset there is nothing left to drain.
    if observer is None:
        report['records'] = 0
    elif scenario == 'reset':
        report['records'] = len(observer.records)
    else:
        report['records'] = observer.drain()
    # Never a second connection: no resend, no retry.
    report['connections'] = (1 if observer else 0) + len(select.select([listener], [], [], 0.3)[0])
    if node_proc is None:
        assert sender_proc.wait(20) == 0, sender_proc.stderr.read()
    else:
        stdout, node_err = node_proc.communicate(timeout=20)
        assert node_proc.returncode == 0, node_err
        child = json.loads(stdout)
        assert child['guardArmed'] is True
        report['node'] = {k: child.get(k) for k in ('error', 'providerId', 'coordinatorFrames', 'guardHits',
                                                     'inetSockets')}
    print(json.dumps(report, sort_keys=True))


def expected():
    print(json.dumps(EXPECTED, sort_keys=True))


def audit_selftest():
    """The audit wrappers: an INET socket or a lookup ends in 77; in production the connect fails with ENETUNREACH."""
    results = {}
    refused = ('import socket\nc = socket.socket()\n'
               'try:\n    c.connect(("52.94.0.10", 443))\nexcept OSError as error:\n    raise SystemExit(0 if error.errno == 101 else 5)\n'
               'raise SystemExit(6)\n')
    with tempfile.TemporaryDirectory() as directory:
        for name, code, template in (('inet', 'import socket\nsocket.socket(socket.AF_INET, socket.SOCK_STREAM)\n', AUDIT),
                                     ('lookup', 'import socket\nsocket.getaddrinfo("127.0.0.1", 443)\n', AUDIT),
                                     ('unix', 'import socket\nsocket.socketpair()\n', AUDIT),
                                     ('connect-fails', refused, CONNECT_AUDIT),
                                     ('connect-sendmsg', 'import socket\nsocket.socket().sendmsg([b"x"])\n', CONNECT_AUDIT)):
            path = Path(directory, name + '.py')
            path.write_text(code)
            results[name] = subprocess.run(audited(path, template), capture_output=True, timeout=20).returncode
    print(json.dumps(results, sort_keys=True))


if __name__ == '__main__':
    {'run': run, 'sender': sender, 'generator': generator, 'expected': expected,
     'audit-selftest': audit_selftest}[sys.argv[1]](*sys.argv[2:])
