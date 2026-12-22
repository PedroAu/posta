"""Lot S4b-1: the S3 TLS writer against the REAL veto owner, with SIGKILL crash points (lab only).

Processes: this controller (the lab "SES" endpoint on 127.0.0.1 with a test CA,
the sender-pair generator and the killer), the veto owner (scripts/
posta_supervisor_owner_ses_veto.py, real arbitration lock file, real ledger,
real SEQPACKET control pair, real sealed memfd) and the real writer
(scripts/posta_owner_ses_tls_writer.py, lab mode) started through a launcher
that opens fd 37 itself, as the production launcher will (the owner never opens
the arbitration path a second time). Every crash point is a SIGKILL of the
owner at a pipe barrier, followed by a fresh owner process on the same ledger
that reconciles and then tries to re-arm the same job. Nothing is wired and no
external network is used.

Docker (from the repository root):
  docker run --rm --init --network none --cap-add SYS_PTRACE -v "$PWD:/w:ro" \
    -v <linux node_modules>:/w/node_modules:ro -w /tmp node:26.14.0-bookworm \
    python3 -I -B /w/tests/linux/owner_ses_veto_interlock.py run accepted
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import select
import signal
import socket
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
VETO = ROOT / 'scripts/posta_supervisor_owner_ses_veto.py'
WRITER = ROOT / 'scripts/posta_owner_ses_tls_writer.py'
PRODUCTION_HARNESS = ROOT / 'tests/linux/owner_ses_writer_production.py'
E2_HARNESS = ROOT / 'tests/linux/owner_ses_tls_first_write.py'
SENDER_USER = 1000
ALTERNATE_ATTEMPT = '33333333-3333-4333-8333-333333333333'

# crash: (owner event, ledger name fragment) | None; audit: writer under the audit wrapper
# (any sendmsg on an INET socket kills it with 78); notice: a notice is recorded after arming.
SCENARIOS = {
    'accepted': {},
    'veto': {'notice': True, 'audit': True},
    'crash-armed': {'crash': ['armed', None], 'audit': True},
    'crash-dispatched-record': {'crash': ['dispatched-record', None], 'audit': True},
    'crash-dispatched': {'crash': ['dispatched', None], 'audit': True},
    'crash-authorized': {'crash': ['authorized', None], 'audit': True},
    'crash-answered': {'crash': ['answered', None]},
    'crash-started': {'crash': ['started', None]},
    'crash-outcome': {'crash': ['half', '.outcome']},
    # The writer in PRODUCTION mode (SupervisorChallengeVeto, global pinned endpoint, fixed arbitration path)
    # answered by the real veto owner. Needs root for /run/posta-owner-ses-arbitration. The connect to the
    # pinned global address fails (ENETUNREACH: by the audit hook, which is what `--network none` does too).
    'production-refused': {'production': True, 'audit': True},
}
RECORDS = ['armed', 'authorized', 'claim', 'dispatched', 'outcome', 'started']
# After an accepted or uncertain attempt the ledger refuses any job, before the same-job check.
SENT = ['ledger-has-send', 'ledger-has-send']
REARM = ['job-claimed', 'job-claimed']
ACCEPTED = {'phase': 'live', 'outcome': ['accepted', None], 'writerExit': 0,
            'order': ['claim', 'armed', 'dispatched', 'authorized', 'started', 'outcome'], 'ledger': RECORDS,
            'connections': 1, 'records': 1, 'recordMatches': True, 'rearm': SENT, 'writers': 1}
EXPECTED = {
    'accepted': ACCEPTED,
    # The veto: the notice is durable before the challenge, so no authorization and no byte.
    'veto': {'phase': 'live', 'outcome': ['refused', 'never-authorized'], 'writerExit': 1,
             'order': ['claim', 'armed', 'veto', 'dispatched', 'outcome'],
             'ledger': ['armed', 'claim', 'dispatched', 'outcome', 'veto'], 'connections': 1, 'records': 0,
             'recordMatches': None, 'rearm': ['notice-veto', 'notice-veto'], 'writers': 1},
    # Refused at connect, before the challenge: never authorized, no byte, the job stays consumed.
    'production-refused': {'phase': 'live', 'outcome': ['refused', 'never-authorized'], 'writerExit': 1,
                           'order': ['claim', 'armed', 'dispatched', 'outcome'],
                           'ledger': ['armed', 'claim', 'dispatched', 'outcome'], 'connections': 0, 'records': 0,
                           'recordMatches': None, 'rearm': REARM, 'writers': 1},
    'crash-armed': {'phase': 'recovered', 'outcome': ['refused', 'never-dispatched'], 'writerExit': None,
                    'order': ['claim', 'armed'], 'ledger': ['armed', 'claim', 'outcome'], 'connections': 0,
                    'records': 0, 'recordMatches': None, 'rearm': REARM, 'writers': 0},
    'crash-dispatched-record': {'phase': 'recovered', 'outcome': ['refused', 'never-authorized'],
                                'writerExit': None, 'order': ['claim', 'armed', 'dispatched'],
                                'ledger': ['armed', 'claim', 'dispatched', 'outcome'], 'connections': 0,
                                'records': 0, 'recordMatches': None, 'rearm': REARM, 'writers': 0},
    'crash-dispatched': {'phase': 'recovered', 'outcome': ['refused', 'never-authorized'], 'writerExit': None,
                         'order': ['claim', 'armed', 'dispatched'],
                         'ledger': ['armed', 'claim', 'dispatched', 'outcome'], 'connections': 1, 'records': 0,
                         'recordMatches': None, 'rearm': REARM, 'writers': 1},
    # Authorized and durable, killed before the answer left: no byte left, still uncertain.
    'crash-authorized': {'phase': 'recovered', 'outcome': ['uncertain', 'authorized-no-report'],
                         'writerExit': None, 'order': ['claim', 'armed', 'dispatched', 'authorized'],
                         'ledger': ['armed', 'authorized', 'claim', 'dispatched', 'outcome'], 'connections': 1,
                         'records': 0, 'recordMatches': None, 'rearm': SENT, 'writers': 1},
    'crash-answered': {'phase': 'recovered', 'outcome': ['uncertain', 'authorized-no-report'],
                       'writerExit': None, 'order': ['claim', 'armed', 'dispatched', 'authorized'],
                       'ledger': ['armed', 'authorized', 'claim', 'dispatched', 'outcome'], 'connections': 1,
                       'records': 1, 'recordMatches': True, 'rearm': SENT, 'writers': 1},
    'crash-started': {'phase': 'recovered', 'outcome': ['uncertain', 'started-no-result'], 'writerExit': None,
                      'order': ['claim', 'armed', 'dispatched', 'authorized', 'started'],
                      'ledger': RECORDS, 'connections': 1, 'records': 1, 'recordMatches': True, 'rearm': SENT,
                      'writers': 1},
    # Killed with half of the outcome on disk: the partial record stays, a reconciled record is appended.
    'crash-outcome': {'phase': 'recovered', 'outcome': ['uncertain', 'started-no-result'], 'writerExit': None,
                      'order': ['claim', 'armed', 'dispatched', 'authorized', 'started'],
                      'ledger': ['armed', 'authorized', 'claim', 'dispatched', 'outcome', 'reconciled', 'started'],
                      'connections': 1, 'records': 1, 'recordMatches': True, 'rearm': SENT, 'writers': 1},
}
# The writer's real __main__ under an audit hook. `-c` keeps sys.argv at length one, as the writer requires.
# 77: anything but a loopback connect, a bind or a name lookup. 78: any sendmsg on an INET socket
# (the one that would carry the signed request). Everything else (the TLS handshake, the control
# channel) is untouched.
AUDIT = r"""
import os, sys
def _hook(event, args):
    if event == 'socket.sendmsg' and getattr(args[0], 'family', None) in (2, 10):
        os.write(2, b'NET-AUDIT sendmsg\n')
        os._exit(78)
    if ((event == 'socket.connect' and args[1][0] != '127.0.0.1') or event in (
            'socket.bind', 'socket.sendto', 'socket.getaddrinfo', 'socket.gethostbyname',
            'socket.gethostbyaddr', 'socket.getnameinfo')):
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


def alive(pid):
    try:
        state = Path('/proc/%d/stat' % pid).read_text().rsplit(')', 1)[1].split()[0]
    except (OSError, IndexError):
        return False
    return state not in ('Z', 'X')


# ----------------------------------------------------------------- launcher
def launcher(config_path):
    """The writer launcher: opens fd 37 itself (never the owner), then execs the writer."""
    config = json.loads(Path(config_path).read_text())
    gate = os.open(config['lock'], os.O_RDONLY)
    os.dup2(gate, 37, inheritable=True)
    if gate != 37:
        os.close(gate)
    environment = {'POSTA_INTAKE_ROLE': 'owner-ses-writer', 'CREDENTIALS_DIRECTORY': config['credentials'],
                   'PATH': '/usr/bin:/bin', **({'NODE_ENV': 'production'} if config.get('production')
                                               else {'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'})}
    if config.get('production'):
        command = audited(WRITER, load('posta_owner_ses_production_harness_s4b2', PRODUCTION_HARNESS).CONNECT_AUDIT)
    else:
        command = audited(WRITER) if config['audit'] else [sys.executable, '-I', '-B', str(WRITER)]
    os.execve(sys.executable, command, environment)


# -------------------------------------------------------------- owner roles
def owner(config_path, mode, extra):
    """The supervisor process. `run` arms and drives one attempt; `recover` restarts on the ledger."""
    config = json.loads(Path(config_path).read_text())
    veto = load('posta_supervisor_owner_ses_veto_interlock', VETO)
    identity = {'installationId': 'fixture', 'generationId': 'generation', 'epochId': 'epoch',
                'attemptId': config['attemptId'], 'jobId': config['jobId']}
    pids = []

    def emit(**value):
        sys.stdout.write(json.dumps(value, sort_keys=True) + '\n')
        sys.stdout.flush()

    def trace(event, subject):
        name = subject if isinstance(subject, str) else 'attempt'
        info = {}
        if not isinstance(subject, str) and event == 'answered':
            info = {'recordSha256': subject.challenge['recordSha256'],
                    'requestSha256': subject.challenge['requestSha256']}
        emit(event=event, name=name, **info)
        crash = config['crash'] if mode == 'run' else None
        if crash and event == crash[0] and (crash[1] is None or crash[1] in name):
            emit(event='barrier', point=crash)
            time.sleep(300)  # The controller kills this process here.

    def proof(pid):
        try:
            argv = Path('/proc/%d/cmdline' % pid).read_bytes().split(b'\0')[:-1]
            return (pid in pids and argv[1:3] == [b'-I', b'-B'] and str(WRITER).encode() in b' '.join(argv)
                    and os.stat('/proc/%d' % pid).st_uid == os.getuid())
        except OSError:
            return False

    def contained(_armed):
        known = [int(item) for item in json.loads(extra)] if mode == 'recover' else list(pids)
        if any(alive(pid) for pid in known):
            return None
        return {'writerPids': len(known), 'state': 'gone'}

    boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    arbitration = veto.ArbitrationOwner(config['lock'], boot)
    ledger = veto.AttemptLedger(config['ledger'], trace=trace)
    process = veto.VetoOwner(
        installation=identity['installationId'], arbitration=arbitration, ledger=ledger, supervisor={'generation': 'gen-1', 'bootId': boot, 'invocation': 'inv'},
        generation_ok=lambda: True, sender_ok=lambda: True, writer_inactive=lambda: True, writer_proof=proof,
        writer_contained=contained, coverage=lambda: 'complete', pending=lambda: False, trace=trace)
    resolutions = process.reconcile()
    reservation = {**identity, 'head': config['head']}
    if mode == 'recover':
        rearm = []
        for attempt_id in (identity['attemptId'], ALTERNATE_ATTEMPT):
            try:
                process.arm({**reservation, 'attemptId': attempt_id})
                rearm.append('ARMED')
            except veto.Refused as refused:
                rearm.append(refused.reason)
        emit(event='final', resolutions=[[item[1], item[2]] for item in resolutions], rearm=rearm)
        return 0
    handoff = int(extra)
    attempt = process.arm(reservation)
    if config.get('notice'):
        emit(event='notice', result=process.record_notice('unsubscribe', 'owner-notice'))
    holder = {}

    def start(item):
        targets = ((35, handoff), (36, item.writer_end.fileno()), (38, item.material_fd))
        for target, fd in targets:
            try:
                os.fstat(target)
            except OSError:
                os.dup2(fd, target, inheritable=True)
                continue
            raise AssertionError('descriptor %d busy in the owner' % target)
        try:
            child = subprocess.Popen([sys.executable, '-I', '-B', str(Path(__file__).resolve()), 'launcher',
                                      config_path], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.PIPE, pass_fds=(35, 36, 38), cwd='/')
        finally:
            for target, _fd in targets:
                os.close(target)
            os.close(handoff)
        holder['child'] = child
        pids.append(child.pid)
        emit(event='writer-pid', pid=child.pid)
        return child.pid

    process.dispatch(attempt, start)

    def wait_exit():
        child = holder['child']
        _out, err = child.communicate(timeout=60)
        emit(event='writer-stderr', text=err.decode('ascii', 'replace')[-300:])
        return child.returncode
    outcome = process.run(attempt, wait_exit)
    emit(event='final', outcome=[outcome['outcome'], outcome['reason']], writerExit=holder['child'].returncode)
    return 0


# ---------------------------------------------------------------- controller
class Endpoint:
    """The lab SES endpoint: one TLS 1.3 connection at most, records counted on the raw stream."""

    def __init__(self, listener, context, e2):
        self.listener, self.context, self.e2 = listener, context, e2
        self.conn = self.observer = None
        self.connections = self.records = 0
        self.record_sha = None

    def poll(self, timeout):
        readers = [self.listener] + ([self.conn] if self.conn else [])
        for item in select.select(readers, [], [], timeout)[0]:
            if item is self.listener:
                conn = self.listener.accept()[0]
                self.connections += 1
                if self.conn is not None or self.observer is not None:
                    conn.close()  # A second connection is counted and refused.
                    continue
                self.conn = conn
                self.observer = self.e2.Observer(self.context, conn)
            else:
                if not self.conn.recv(1, socket.MSG_PEEK):
                    self.conn.close()
                    self.conn = None
                    continue
                record = self.observer.record()
                self.records += 1
                if self.records == 1:
                    self.record_sha = hashlib.sha256(record).hexdigest()
                    self.respond(record)

    def respond(self, record):
        observer = self.observer
        assert observer.incoming.write(record) == len(record)
        assert observer.stream.read(32768).startswith(b'POST /v2/email/outbound-emails HTTP/1.1')
        body = canonical({'MessageId': '0100018c3f5e2b7a-1c2d3e4f-5a6b-7c8d-9e0f-a1b2c3d4e5f6-000000'})
        observer.stream.write(b'HTTP/1.1 200 OK\r\ndate: Sat, 19 Dec 2026 00:00:00 GMT\r\n'
                              b'content-type: application/json\r\ncontent-length: %d\r\n'
                              b'connection: close\r\n\r\n%s' % (len(body), body))
        self.conn.sendall(observer.outgoing.read())


def run(scenario):
    assert scenario in SCENARIOS and sys.platform == 'linux'
    spec = SCENARIOS[scenario]
    e2 = load('posta_owner_ses_e2_harness_s4b1', E2_HARNESS)
    production = load('posta_owner_ses_production_harness_s4b1', PRODUCTION_HARNESS)
    work = Path(tempfile.mkdtemp(prefix='posta-veto-interlock-'))
    os.chdir(work)
    context = e2.certificate()
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.bind(('127.0.0.1', 0))
    listener.listen(4)
    endpoint = Endpoint(listener, context, e2)
    (work / 'attempts').mkdir(mode=0o700)
    production_mode = bool(spec.get('production'))
    if production_mode:
        assert os.geteuid() == 0, 'the production scenario needs root for /run/posta-owner-ses-arbitration'
        lock = Path(production.PRODUCTION_ARBITRATION)
        lock.parent.mkdir(mode=0o755, exist_ok=True)
        lock.touch()
        os.chmod(lock, 0o644)  # explicit: touch() is subject to the umask (the supervisor runs with 0077)
    else:
        lock = work / 'sender.lock'

    # The sender: a frame generator that creates the handoff pair in its own account.
    broker, broker_peer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    drop = {'user': SENDER_USER, 'group': SENDER_USER, 'extra_groups': []} if os.geteuid() == 0 else {}
    sender = subprocess.Popen([sys.executable, '-I', '-B', str(PRODUCTION_HARNESS), 'generator',
                               str(broker_peer.fileno()), 'accepted'], stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, pass_fds=(broker_peer.fileno(),),
                              cwd='/', **drop)
    broker_peer.close()
    broker.settimeout(20)
    _, fds, _, _ = socket.recv_fds(broker, 16, 1)
    broker.close()
    handoff = socket.socket(fileno=fds[0])
    sender_ids = (SENDER_USER, SENDER_USER) if os.geteuid() == 0 else (os.getuid(), os.getgid())
    assert sender.wait(20) == 0, sender.stderr.read()

    credentials = work / 'credentials'
    credentials.mkdir(mode=0o700)
    config = {'protocol': 'POSTA_OWNER_SES_WRITER_CONFIG_V1', 'serverName': production.NAME,
              'port': 443 if production_mode else listener.getsockname()[1],
              'endpoint': '52.94.0.10' if production_mode else '127.0.0.1',
              'pinnedAddresses': ['52.94.0.10'] if production_mode else ['127.0.0.1'],
              'arbitrationPath': str(lock), 'sender': {'uid': sender_ids[0], 'gid': sender_ids[1]},
              'ownerAddress': production.OWNER, 'fromAddress': production.FROM,
              'appUrl': 'https://posta.example.invalid', 'configurationSetName': 'owner-test',
              'budgetMs': 3000, 'responseBudgetMs': 5000}
    (credentials / 'posta-owner-ses-writer-config').write_bytes(canonical(config))
    (credentials / 'posta-owner-ses-writer-ca.pem').write_bytes(Path('observer.crt').read_bytes())
    settings = work / 'owner.json'
    settings.write_text(json.dumps({'lock': str(lock), 'ledger': str(work / 'attempts'), 'credentials': str(credentials),
                                    'audit': bool(spec.get('audit')), 'crash': spec.get('crash'),
                                    'production': production_mode,
                                    'notice': bool(spec.get('notice')), 'attemptId': production.ATTEMPT_ID,
                                    'jobId': production.JOB_ID, 'head': production.HEAD}))

    command = [sys.executable, '-I', '-B', str(Path(__file__).resolve()), 'owner', str(settings)]
    process = subprocess.Popen([*command, 'run', str(handoff.fileno())], stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, pass_fds=(handoff.fileno(),),
                               cwd=str(work))
    handoff.close()
    events, writers, buffer, killed, closed = [], [], b'', False, False
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        readers = select.select([process.stdout], [], [], 0)[0] if not closed else []
        if readers:
            chunk = os.read(process.stdout.fileno(), 65536)
            if not chunk:
                closed = True
            buffer += chunk
            while b'\n' in buffer:
                line, buffer = buffer.split(b'\n', 1)
                item = json.loads(line)
                events.append(item)
                if item['event'] == 'writer-pid':
                    writers.append(item['pid'])
                if item['event'] == 'barrier' and not killed:
                    os.kill(process.pid, signal.SIGKILL)  # The crash point.
                    killed = True
        endpoint.poll(0.05)
        if process.poll() is not None and closed and not any(alive(pid) for pid in writers):
            break
    else:
        process.kill()
        raise AssertionError(('timeout', events[-5:], process.stderr.read()[-2000:]))
    process.wait()
    for _ in range(8):
        endpoint.poll(0.1)
    owner_error = process.stderr.read().decode('ascii', 'replace')
    final = next((item for item in events if item['event'] == 'final'), None)
    assert killed == bool(spec.get('crash')), (killed, owner_error[-2000:])
    assert (final is not None) != killed, (events[-4:], owner_error[-2000:])

    # Restart: a fresh owner process on the same ledger reconciles, then tries to re-arm the same job.
    recovery = subprocess.run([*command, 'recover', json.dumps(writers)], stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, timeout=60, cwd=str(work))
    assert recovery.returncode == 0, recovery.stderr[-2000:]
    after = json.loads(recovery.stdout.strip().splitlines()[-1])
    assert after['event'] == 'final'
    if final is None:
        assert len(after['resolutions']) == 1, after
        outcome, phase, exit_status = after['resolutions'][0], 'recovered', None
    else:
        assert after['resolutions'] == [], after
        outcome, phase, exit_status = final['outcome'], 'live', final['writerExit']
    # Never a second connection and never a second send, in any scenario.
    time.sleep(0.3)
    endpoint.poll(0.3)
    names = sorted(entry.name for entry in (work / 'attempts').iterdir())
    assert 'owner.installation' in names, names  # The durable installation pin, not an attempt record.
    names = [name for name in names if name != 'owner.installation']
    kinds = sorted(name.rsplit('.', 1)[1] for name in names)
    order = [item['name'].rsplit('.', 1)[1] for item in events if item['event'] == 'durable']
    answered = next((item for item in events if item['event'] == 'answered'), None)
    matches = None if endpoint.record_sha is None else (answered is not None
                                                        and endpoint.record_sha == answered['recordSha256'])
    print(json.dumps({'scenario': scenario, 'phase': phase, 'outcome': outcome, 'writerExit': exit_status,
                      'order': order, 'ledger': kinds, 'connections': endpoint.connections,
                      'records': endpoint.records, 'recordMatches': matches, 'rearm': after['rearm'],
                      'writers': len(writers)}, sort_keys=True))


def expected():
    print(json.dumps(EXPECTED, sort_keys=True))


def audit_selftest():
    """The audit wrapper: a sendmsg on an INET socket ends in 78; UNIX sockets and a loopback connect do not."""
    listener = socket.socket()
    listener.bind(('127.0.0.1', 0))
    listener.listen(4)
    connect = 'import socket\nc = socket.socket()\nc.connect(("127.0.0.1", %d))\n' % listener.getsockname()[1]
    codes = {'inet-sendmsg': connect + 'c.sendmsg([b"x"])\n',
             'unix-sendmsg': 'import socket\na, b = socket.socketpair()\na.sendmsg([b"x"])\n',
             'inet-connect': connect}
    results = {}
    with tempfile.TemporaryDirectory() as directory:
        for name, code in codes.items():
            path = Path(directory, name + '.py')
            path.write_text(code)
            results[name] = subprocess.run(audited(path), capture_output=True, timeout=20).returncode
    print(json.dumps(results, sort_keys=True))


if __name__ == '__main__':
    command, arguments = sys.argv[1], sys.argv[2:]
    if command == 'owner':
        sys.exit(owner(*arguments))
    {'run': run, 'launcher': launcher, 'expected': expected, 'audit-selftest': audit_selftest}[command](*arguments)
