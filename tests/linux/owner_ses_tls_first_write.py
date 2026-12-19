"""0.2.1 lote E2: veto until the first write on a local TLS transport.

Four real processes: this controller (coordinator holding the global flock,
relay and fake TLS endpoint on 127.0.0.1), the supervisor (durable veto,
F_WRLCK), the Python TLS writer (F_RDLCK, single sendmsg) and the Node sender
runtime with the SDK (signed request, no socket). Pauses use pipes, never the
clock. No external network, no AWS, synthetic credentials only.
"""
from contextlib import ExitStack
import fcntl
import hashlib
import hmac
import importlib.util
import json
import os
from pathlib import Path
import select
import signal
import socket
import sqlite3
import ssl
import struct
import subprocess
import sys
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[2]
NAME = 'email.us-east-2.amazonaws.com'
KEY = b'\x2a' * 32
HEAD = '7' * 64
GENERATION = 'generation'
LOCK = struct.Struct('@hhqqi4x')
GATE = Path('sender.lock').absolute()
GLOBAL = Path('posta-maintenance.lock').absolute()
POISON = Path('unavailable')
DB = Path('notice.sqlite')
SCENARIOS = ('complete', 'second-call', 'notice-before', 'challenge-notice',
             'crash-before', 'crash-after', 'lost-control', 'double-frame')


def writer_module():
    spec = importlib.util.spec_from_file_location(
        'posta_owner_ses_tls_writer', ROOT / 'scripts/posta_owner_ses_tls_writer.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def canonical(value):
    return json.dumps(value, separators=(',', ':'), ensure_ascii=True).encode('ascii')


def mac(value):
    return hmac.new(KEY, canonical(value), hashlib.sha256).hexdigest()


def reply(message):
    print(message, flush=True)


def lock(fd, kind):
    fcntl.fcntl(fd, fcntl.F_SETLK, LOCK.pack(kind, os.SEEK_SET, 0, 1, 0))


def writer_blocked_by(fd, pid):
    query = LOCK.pack(fcntl.F_WRLCK, os.SEEK_SET, 0, 1, 0)
    held = LOCK.unpack(fcntl.fcntl(fd, fcntl.F_GETLK, query))
    assert held == (fcntl.F_RDLCK, os.SEEK_SET, 0, 1, pid), held
    try:
        lock(fd, fcntl.F_WRLCK)
    except BlockingIOError:
        return True
    raise AssertionError('supervisor entered the sender section')


# ---------------------------------------------------------------- writer role
def writer(gate_fd, gate_path, control_fd, handoff_fd, port):
    module = writer_module()

    def barrier(stage):
        reply(stage)
        assert input() == 'resume'

    control = socket.socket(fileno=int(control_fd))
    handoff = socket.socket(fileno=int(handoff_fd))
    try:
        result = module.first_write(
            gate=module.ArbitrationGate(int(gate_fd), gate_path), control=control, handoff=handoff,
            endpoint=('127.0.0.1', int(port)), server_name=NAME, ca_file='observer.crt',
            key=KEY, head=HEAD, barrier=barrier)
    except module.Unavailable:
        result = 'unavailable'
    reply('result:' + result)


# ------------------------------------------------------------ supervisor role
def state(db):
    [row] = db.execute('SELECT generation,attempt,phase,pending FROM veto')
    return row


def supervisor(writer_pid, control_fd):
    pid = int(writer_pid)
    gate = os.open(GATE, os.O_RDWR)
    control = socket.socket(fileno=int(control_fd))
    control.settimeout(5)
    db = sqlite3.connect(DB, timeout=0)
    db.execute('PRAGMA synchronous=FULL')
    deferred = observed = False

    def exclusive(change):
        lock(gate, fcntl.F_WRLCK)
        try:
            with db:
                return change()
        finally:
            lock(gate, fcntl.F_UNLCK)

    for line in sys.stdin:
        command, *args = line.split()
        if command == 'arm':
            def arm():
                if state(db) != (GENERATION, None, 'idle', 0) or POISON.exists():
                    return 'refused'
                db.execute("UPDATE veto SET phase='armed',attempt=?", (args[0],))
                return 'armed'
            reply(exclusive(arm))
        elif command == 'notice':
            try:
                lock(gate, fcntl.F_WRLCK)
            except BlockingIOError:
                # The writer holds the section. Never wait for it here: keep
                # the notice pending so the live observation vetoes the send.
                writer_blocked_by(gate, pid)
                deferred = True
                reply('deferred')
                continue
            try:
                with db:
                    db.execute('UPDATE veto SET pending=1')
            finally:
                lock(gate, fcntl.F_UNLCK)
            reply('persisted')
        elif command == 'flush':
            assert deferred
            exclusive(lambda: db.execute('UPDATE veto SET pending=1'))
            deferred = False
            reply('persisted')
        elif command == 'observe':
            challenge = json.loads(control.recv(4096))
            writer_blocked_by(gate, pid)
            generation, attempt, phase, pending = state(db)
            bound = (challenge.get('protocol') == 'POSTA_OWNER_SES_FIRST_WRITE_V1'
                     and challenge.get('generationId') == generation and challenge.get('attemptId') == attempt
                     and challenge.get('pid') == pid and challenge.get('head') == HEAD)
            clear = bound and phase == 'armed' and not pending and not deferred and not observed and not POISON.exists()
            observed = True
            answer = {**challenge, 'coverage': 'complete', 'pending': deferred, 'veto': not clear}
            assert control.send(canonical({**answer, 'mac': mac(answer)})) > 0
            reply('clear' if clear else 'pending' if deferred else 'veto')
        elif command == 'contend':
            writer_blocked_by(gate, pid)
            reply('busy')
        elif command == 'started':
            def start():
                assert state(db)[2] == 'armed'
                db.execute("UPDATE veto SET phase='started'")
            exclusive(start)
            reply('started')
        elif command == 'recover':
            # Only after the writer is gone. A missing result is never a
            # cancellation: the attempt stays uncertain and blocks retries.
            def recover():
                assert state(db)[2] in ('armed', 'started')
                db.execute("UPDATE veto SET phase='uncertain'")
                POISON.touch(exist_ok=False)
            exclusive(recover)
            reply('uncertain')
        else:
            raise AssertionError(command)


# ------------------------------------------------------------ controller role
def certificate():
    subprocess.run([
        '/usr/bin/openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
        '-nodes', '-days', '1', '-subj', '/CN=' + NAME, '-addext', 'subjectAltName=DNS:' + NAME,
        '-keyout', 'observer.key', '-out', 'observer.crt',
    ], check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    try:
        context.load_cert_chain('observer.crt', 'observer.key')
    finally:
        Path('observer.key').unlink()
    context.minimum_version = context.maximum_version = ssl.TLSVersion.TLSv1_3
    context.num_tickets = 0
    return context


class Observer:
    """Fake TLS endpoint. Counts application records on the raw TCP stream."""

    def __init__(self, context, conn):
        self.conn = conn
        self.incoming, self.outgoing = ssl.MemoryBIO(), ssl.MemoryBIO()
        self.stream = context.wrap_bio(self.incoming, self.outgoing, server_side=True)
        self.records = []
        conn.settimeout(5)
        while True:
            try:
                self.stream.do_handshake()
                done = True
            except ssl.SSLWantReadError:
                done = False
            if self.outgoing.pending:
                conn.sendall(self.outgoing.read())
            if done:
                break
            # One whole TLS record at a time: a bulk recv could also take the
            # client's first application record, which arrives right behind
            # its Finished, and leave it inside the TLS layer instead of on
            # the wire for `record()`.
            header = self.exact(5)
            data = header + self.exact(int.from_bytes(header[3:5], 'big'))
            assert self.incoming.write(data) == len(data)
        assert self.stream.version() == 'TLSv1.3' and not self.incoming.pending

    def quiet(self):
        return not select.select([self.conn], [], [], 0)[0]

    def exact(self, count):
        data = b''
        while len(data) < count:
            chunk = self.conn.recv(count - len(data))
            assert chunk, 'stream ended inside a record'
            data += chunk
        return data

    def record(self):
        header = self.exact(5)
        assert header[:3] == b'\x17\x03\x03', header
        body = self.exact(int.from_bytes(header[3:5], 'big'))
        self.records.append(header + body)
        return header + body

    def drain(self):
        # Everything after the last record must be EOF: no late start, no
        # second call and no close_notify flushed by the TLS layer.
        assert self.conn.recv(1) == b''
        return len(self.records)


def verify(record, challenge, attempt, observer):
    assert hashlib.sha256(record).hexdigest() == challenge['recordSha256']
    assert observer.incoming.write(record) == len(record)
    request = observer.stream.read(32768)
    assert hashlib.sha256(request).hexdigest() == challenge['requestSha256']
    header, body = request.split(b'\r\n\r\n', 1)
    line, *fields = header.split(b'\r\n')
    assert line == b'POST /v2/email/outbound-emails HTTP/1.1'
    values = {k.lower(): v.strip() for k, v in (field.split(b':', 1) for field in fields)}
    assert values[b'host'] == NAME.encode() and int(values[b'content-length']) == len(body)
    assert values[b'authorization'].startswith(b'AWS4-HMAC-SHA256 ')
    assert values[b'x-amz-security-token'] == b'syntheticOnly'
    data = json.loads(body)
    assert data['Destination'] == {'ToAddresses': ['owner@example.invalid']}
    assert {'Name': 'posta_attempt', 'Value': attempt} in data['EmailTags']


def tcp_inodes():
    inodes = {}
    for table in ('/proc/net/tcp', '/proc/net/tcp6'):
        for line in Path(table).read_text().splitlines()[1:]:
            fields = line.split()
            inodes[fields[9]] = fields[1]
    return inodes


def tcp_sockets(pid):
    inodes = tcp_inodes()
    found = []
    for name in os.listdir(f'/proc/{pid}/fd'):
        try:
            link = os.readlink(f'/proc/{pid}/fd/{name}')
        except FileNotFoundError:
            continue
        if link.startswith('socket:[') and link[8:-1] in inodes:
            found.append(inodes[link[8:-1]])
    return found


def expect(child, message):
    assert select.select([child.stdout], [], [], 8)[0], message
    actual = child.stdout.readline().strip()
    if actual != message and child.stderr is not None and child.poll() is not None:
        raise AssertionError((actual, message, child.stderr.read()[-1500:]))
    assert actual == message, (actual, message)


def command(child, message, expected=None):
    print(message, file=child.stdin, flush=True)
    if expected:
        expect(child, expected)


def global_busy():
    with GLOBAL.open('rb') as fence:
        try:
            fcntl.flock(fence, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        raise AssertionError('global released before drain')


def handoff_frame(attempt, job):
    body = b'{"Destination":{"ToAddresses":["owner@example.invalid"]}}'
    request = (b'POST /v2/email/outbound-emails HTTP/1.1\r\nhost: ' + NAME.encode() +
               b'\r\ncontent-length: ' + str(len(body)).encode() + b'\r\nConnection: close\r\n\r\n' + body)
    header = {'protocol': 'POSTA_OWNER_SES_WRITER_HANDOFF_V1', 'installationId': 'fixture',
              'generationId': GENERATION, 'epochId': 'epoch', 'attemptId': attempt, 'jobId': job,
              'requestSha256': hashlib.sha256(request).hexdigest()}
    return canonical(header) + b'\n' + request


def run(scenario, node, helper):
    assert scenario in SCENARIOS and os.environ['NODE_ENV'] == 'test'
    assert LOCK.size == 32 and struct.calcsize('P') == 8
    context = certificate()
    GLOBAL.touch(exist_ok=False)
    GATE.touch(exist_ok=False)
    with sqlite3.connect(DB) as db:
        db.execute('CREATE TABLE veto(generation TEXT,attempt TEXT,phase TEXT,pending INTEGER)')
        db.execute("INSERT INTO veto VALUES(?,NULL,'idle',0)", (GENERATION,))
    job, attempt = str(uuid4()), str(uuid4())
    report = {'scenario': scenario}
    with ExitStack() as stack:
        def pair():
            left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
            left.settimeout(5)
            return stack.enter_context(left), stack.enter_context(right)

        def launch(args, fds=(), stderr=subprocess.PIPE):
            child = stack.enter_context(subprocess.Popen(
                args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, text=True, pass_fds=fds))

            def stop():
                if child.poll() is None:
                    child.kill()
                    child.wait(5)
            stack.callback(stop)
            return child

        # Coordinator: the global exclusion is held from before the
        # attempt is armed until the result is drained.
        fence = stack.enter_context(GLOBAL.open('rb'))
        fcntl.flock(fence, fcntl.LOCK_EX | fcntl.LOCK_NB)
        listener = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_STREAM))
        listener.bind(('127.0.0.1', 0))
        listener.listen(1)
        listener.settimeout(5)
        coordinator, control = pair()
        authority, link = pair()
        # The writer receives one end, the SDK process the other.
        generator, handoff = pair()
        generator.setblocking(False)
        read_only = stack.enter_context(GATE.open('rb'))
        fds = (read_only.fileno(), control.fileno(), handoff.fileno())
        writer_proc = launch([sys.executable, '-I', '-B', __file__, 'writer', str(fds[0]), str(GATE),
                              str(fds[1]), str(fds[2]), str(listener.getsockname()[1])], fds=fds)
        read_only.close()
        control.close()
        handoff.close()
        conn = stack.enter_context(listener.accept()[0])
        observer = Observer(context, conn)
        expect(writer_proc, 'connected')
        # The accepted connection belongs to the writer, its only TCP socket.
        peer = '0100007F:%04X' % conn.getpeername()[1]
        assert tcp_sockets(writer_proc.pid) == [peer], tcp_sockets(writer_proc.pid)
        owner = launch([sys.executable, '-I', '-B', __file__, 'supervisor', str(writer_proc.pid),
                        str(link.fileno())], fds=(link.fileno(),))
        link.close()
        command(owner, 'arm ' + attempt, 'armed')
        db = stack.enter_context(sqlite3.connect('file:notice.sqlite?mode=ro', uri=True))

        if scenario == 'double-frame':
            frame = handoff_frame(attempt, job)
            assert generator.send(frame) == len(frame) and generator.send(frame) == len(frame)
            generator.close()
            command(writer_proc, 'resume', 'result:unavailable')
            assert writer_proc.wait(5) == 0
            assert coordinator.recv(4096) == b''
            report.update(records=observer.drain(), outcome='none')
        else:
            sdk = launch([node, helper, scenario, str(generator.fileno()), str(GLOBAL), str(os.getpid()), job, attempt],
                         fds=(generator.fileno(),))
            generator.close()
            _, sdk_err = sdk.communicate(timeout=20)
            assert sdk.returncode == 0 and not sdk_err, sdk_err
            command(writer_proc, 'resume', 'prepared')
            # Record sealed in the writer's memory, handshake done: still no
            # application byte on the wire.
            assert observer.quiet() and global_busy()
            if scenario == 'notice-before':
                command(owner, 'notice', 'persisted')
            command(writer_proc, 'resume')
            challenge_bytes = coordinator.recv(4096)
            challenge = json.loads(challenge_bytes)
            assert challenge['attemptId'] == attempt and challenge['jobId'] == job
            assert challenge['pid'] == writer_proc.pid and challenge['generationId'] == GENERATION
            assert authority.send(challenge_bytes) == len(challenge_bytes)
            if scenario == 'challenge-notice':
                # Unsubscribe inside the challenge window: the writer holds
                # the read lock, so the supervisor cannot persist yet.
                command(owner, 'notice', 'deferred')
            verdict = {'notice-before': 'veto', 'challenge-notice': 'pending'}.get(scenario, 'clear')
            command(owner, 'observe', verdict)
            answer = authority.recv(4096)
            assert coordinator.send(answer) == len(answer)

            def outcome():
                try:
                    frame = coordinator.recv(4096)
                except OSError:
                    return 'unknown'
                if not frame:
                    return 'unknown'
                result = json.loads(frame)
                signature = result.pop('mac')
                assert hmac.compare_digest(signature, mac(result))
                assert {k: result[k] for k in challenge} == challenge
                return result['result']

            if verdict != 'clear':
                assert outcome() == 'refused'
                expect(writer_proc, 'result:refused')
                assert writer_proc.wait(5) == 0
                if scenario == 'challenge-notice':
                    command(owner, 'flush', 'persisted')
                report.update(records=observer.drain(), outcome='refused')
            else:
                expect(writer_proc, 'observed')
                assert observer.quiet() and global_busy()
                command(owner, 'contend', 'busy')
                if scenario == 'crash-before':
                    writer_proc.kill()
                    assert writer_proc.wait(5) == -signal.SIGKILL
                    report.update(outcome=outcome(), records=observer.drain())
                    command(owner, 'recover', 'uncertain')
                elif scenario == 'lost-control':
                    coordinator.close()
                    command(writer_proc, 'resume', 'result:refused')
                    assert writer_proc.wait(5) == 0
                    report.update(outcome='unknown', records=observer.drain())
                    command(owner, 'recover', 'uncertain')
                else:
                    command(writer_proc, 'resume', 'written')
                    # The first packet is on the wire while the writer still
                    # holds the section under its own PID.
                    verify(observer.record(), challenge, attempt, observer)
                    command(owner, 'contend', 'busy')
                    assert global_busy()
                    if scenario == 'crash-after':
                        writer_proc.kill()
                        assert writer_proc.wait(5) == -signal.SIGKILL
                        report.update(outcome=outcome(), records=observer.drain())
                        command(owner, 'recover', 'uncertain')
                    else:
                        command(writer_proc, 'resume', 'result:written')
                        assert writer_proc.wait(5) == 0
                        report.update(outcome=outcome())
                        command(owner, 'started', 'started')
                        # A notice after the start is still recorded.
                        command(owner, 'notice', 'persisted')
                        report.update(records=observer.drain())
        # Zero late start: no second connection and no new attempt.
        assert not select.select([listener], [], [], 0.2)[0]
        command(owner, 'arm ' + str(uuid4()), 'refused')
        assert global_busy()
        owner.stdin.close()
        assert owner.wait(5) == 0
        _, _, phase, pending = state(db)
        report.update(phase=phase, pending=pending, poisoned=POISON.exists())
    print(json.dumps(report, sort_keys=True))


if __name__ == '__main__':
    {'run': run, 'writer': writer, 'supervisor': supervisor}[sys.argv[1]](*sys.argv[2:])
