"""0.2.1 lote E2: the owner SES first write on a TLS transport, lab only.

This writer is the only process that holds the outbound TCP socket. OpenSSL
runs over memory BIOs, so neither the TLS layer nor the Node SDK owns a
descriptor that could emit request bytes. The writer completes the handshake,
seals the single request record in memory, takes the per-installation
arbitration byte with a POSIX process lock (fcntl F_SETLK, F_RDLCK), asks for
a fresh observation bound to the attempt and then performs exactly one
nonblocking sendmsg, with no retry and no other write after it.

Not enabled in any production path. The module refuses outside
NODE_ENV=test with POSTA_TEST_SLICE=1 and has no runnable entry point. The
authenticated session (E4), real credentials, DNS and CA policy for the SES
endpoint and kernel custody of this process are separate dependencies.
"""
import errno
import fcntl
import hashlib
import hmac
import ipaddress
import json
import os
import select
import socket
import ssl
import stat
import struct
import sys
import time

PROTOCOL = 'POSTA_OWNER_SES_FIRST_WRITE_V1'
HANDOFF = 'POSTA_OWNER_SES_WRITER_HANDOFF_V1'
PATH = b'POST /v2/email/outbound-emails HTTP/1.1\r\n'
# Linux LP64 struct flock. Byte zero, process locks (never OFD locks).
LOCK = struct.Struct('@hhqqi4x')
IDENTITY = ('installationId', 'generationId', 'epochId', 'attemptId', 'jobId')
HEX64 = frozenset('0123456789abcdef')
MAX_REQUEST = 16384
OBSERVATION_BUDGET = 3.0


class Unavailable(RuntimeError):
    pass


def _require(ok):
    if not ok:
        raise Unavailable('owner SES TLS writer unavailable')


def in_fixture():
    return (sys.platform == 'linux' and os.environ.get('NODE_ENV') == 'test'
            and os.environ.get('POSTA_TEST_SLICE') == '1'
            and 'AWS_LAMBDA_FUNCTION_NAME' not in os.environ)


def _canonical(value):
    # Same bytes as JSON.stringify for ASCII objects in insertion order.
    return json.dumps(value, separators=(',', ':'), ensure_ascii=True).encode('ascii')


def sign(key, value):
    return hmac.new(key, _canonical(value), hashlib.sha256).hexdigest()


def _hex64(value):
    return isinstance(value, str) and len(value) == 64 and set(value) <= HEX64


def _seqpacket(sock):
    _require(isinstance(sock, socket.socket) and sock.family == socket.AF_UNIX
             and sock.type == socket.SOCK_SEQPACKET)
    return sock


def parse_handoff(frame, server_name):
    """Validate the one frame from the SDK side. Returns (identity, request)."""
    _require(isinstance(frame, bytes) and 0 < len(frame) <= 4096 + MAX_REQUEST)
    head, sep, request = frame.partition(b'\n')
    _require(sep == b'\n' and len(head) <= 4096)
    header = json.loads(head.decode('ascii'), object_pairs_hook=_unique)
    _require(isinstance(header, dict)
             and list(header) == ['protocol', *IDENTITY, 'requestSha256']
             and header['protocol'] == HANDOFF
             and all(isinstance(header[k], str) and 0 < len(header[k]) <= 128 for k in IDENTITY)
             and _hex64(header['requestSha256'])
             and hmac.compare_digest(hashlib.sha256(request).hexdigest(), header['requestSha256']))
    _require(0 < len(request) <= MAX_REQUEST and request.startswith(PATH))
    fields, sep, body = request.partition(b'\r\n\r\n')
    _require(sep == b'\r\n\r\n' and body)
    values = {}
    for line in fields.split(b'\r\n')[1:]:
        name, colon, value = line.partition(b':')
        _require(colon == b':' and name.lower() not in values)
        values[name.lower()] = value.strip()
    _require(values.get(b'host') == server_name.encode('ascii')
             and values.get(b'content-length') == str(len(body)).encode('ascii')
             and values.get(b'connection', b'').lower() == b'close'
             and b'transfer-encoding' not in values)
    return {k: header[k] for k in IDENTITY}, request


def _unique(pairs):
    result = {}
    for key, value in pairs:
        _require(key not in result)
        result[key] = value
    return result


class ArbitrationGate:
    """The sender's single read-only descriptor of the arbitration inode."""

    def __init__(self, fd, path):
        _require(isinstance(fd, int) and fd > 2 and isinstance(path, str) and os.path.isabs(path))
        info = os.fstat(fd)
        _require(stat.S_ISREG(info.st_mode)
                 and fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY
                 and os.path.samestat(info, os.lstat(path)))
        self.fd, self.path, self.pin = fd, path, (info.st_dev, info.st_ino)

    def intact(self):
        # lstat opens nothing. Never open or close another descriptor of this
        # inode: closing any of them would drop this process's lock.
        info, entry = os.fstat(self.fd), os.lstat(self.path)
        return (info.st_dev, info.st_ino) == self.pin == (entry.st_dev, entry.st_ino)

    def acquire_read(self):
        try:
            fcntl.fcntl(self.fd, fcntl.F_SETLK, LOCK.pack(fcntl.F_RDLCK, os.SEEK_SET, 0, 1, 0))
        except OSError as error:
            if error.errno in (errno.EAGAIN, errno.EACCES):
                return False
            raise
        return True

    def release(self):
        fcntl.fcntl(self.fd, fcntl.F_SETLK, LOCK.pack(fcntl.F_UNLCK, os.SEEK_SET, 0, 1, 0))


class MemoryTLS:
    """TLS 1.3 client over memory BIOs. OpenSSL never sees the socket."""

    def __init__(self, server_name, ca_file):
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.minimum_version = context.maximum_version = ssl.TLSVersion.TLSv1_3
        context.options |= ssl.OP_NO_TICKET
        context.load_verify_locations(cafile=ca_file)
        context.check_hostname = True
        context.verify_mode = ssl.CERT_REQUIRED
        self.incoming, self.outgoing = ssl.MemoryBIO(), ssl.MemoryBIO()
        self.stream = context.wrap_bio(self.incoming, self.outgoing, server_hostname=server_name)
        self.handshake_writes = 0

    def handshake(self, sock, deadline):
        # Handshake flights carry no request data and no early data.
        while True:
            try:
                self.stream.do_handshake()
                done = True
            except ssl.SSLWantReadError:
                done = False
            if self.outgoing.pending:
                frame = self.outgoing.read()
                sock.sendall(frame)
                self.handshake_writes += 1
            if done:
                _require(self.stream.version() == 'TLSv1.3' and not self.stream.session_reused
                         and not self.outgoing.pending and not self.stream.pending())
                return
            remaining = deadline - time.monotonic()
            _require(remaining > 0)
            sock.settimeout(remaining)
            incoming = sock.recv(32768)
            _require(incoming and self.incoming.write(incoming) == len(incoming))

    def seal(self, request):
        _require(0 < len(request) <= MAX_REQUEST and not self.outgoing.pending)
        _require(self.stream.write(request) == len(request))
        record = self.outgoing.read()
        # Exactly one sealed application record. No kernel write yet.
        _require(record[:3] == b'\x17\x03\x03'
                 and int.from_bytes(record[3:5], 'big') == len(record) - 5
                 and not self.outgoing.pending and request not in record)
        return record


def _no_control_input(control):
    try:
        control.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT)
    except BlockingIOError:
        return True
    # EOF (b'') or an unsolicited frame after the observation: abort.
    return False


def _receive(sock, limit, deadline):
    remaining = deadline - time.monotonic()
    _require(remaining > 0 and select.select([sock], [], [], remaining)[0])
    return sock.recv(limit)


def first_write(*, gate, control, handoff, endpoint, server_name, ca_file, key, head,
                barrier=None, budget=OBSERVATION_BUDGET):
    """Run one attempt. Returns 'written', 'partial', 'failed' or 'refused'.

    `barrier(stage)` is a synchronous lab hook. It never runs inside an await
    and never between the final checks and sendmsg.
    """
    _require(in_fixture() and isinstance(gate, ArbitrationGate)
             and isinstance(key, bytes) and len(key) == 32 and _hex64(head))
    _require(len(os.listdir('/proc/self/task')) == 1)
    _seqpacket(control)
    _seqpacket(handoff)
    stage = barrier or (lambda _stage: None)
    host, port = endpoint
    # An address literal only: this writer never resolves names. Endpoint
    # selection and DNS for the real SES service are a separate dependency.
    _require(isinstance(host, str) and isinstance(port, int) and 0 < port < 65536)
    try:
        _require(ipaddress.ip_address(host).version == 4)
    except ValueError:
        _require(False)
    tls = MemoryTLS(server_name, ca_file)
    # The writer creates its own outbound socket. Nobody else holds a copy.
    output = socket.socket(socket.AF_INET, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
    try:
        output.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        deadline = time.monotonic() + budget
        output.settimeout(budget)
        output.connect((host, port))
        tls.handshake(output, deadline)
        output.setblocking(False)
        stage('connected')

        handoff.settimeout(budget)
        identity, request = parse_handoff(handoff.recv(4096 + MAX_REQUEST + 1), server_name)
        # One frame only. Any second request refuses before the lock.
        _require(handoff.recv(1) == b'')
        handoff.close()
        record = tls.seal(request)
        stage('prepared')

        if not gate.acquire_read():
            return 'refused'
        try:
            challenge = {'protocol': PROTOCOL, **identity, 'pid': os.getpid(),
                         'nonce': os.urandom(32).hex(),
                         'requestSha256': hashlib.sha256(request).hexdigest(),
                         'recordSha256': hashlib.sha256(record).hexdigest(), 'head': head}
            wire = _canonical(challenge)
            deadline = time.monotonic() + budget
            _require(control.send(wire) == len(wire))
            try:
                answer = _receive(control, 4096, deadline)
            except (Unavailable, OSError):
                answer = b''
            expected = {**challenge, 'coverage': 'complete', 'pending': False, 'veto': False}
            authorized = _canonical({**expected, 'mac': sign(key, expected)})
            if not hmac.compare_digest(answer, authorized):
                _report(control, key, challenge, 'refused', 0)
                return 'refused'
            stage('observed')
            # Final checks: synchronous, no I/O wait, no barrier after them.
            if (time.monotonic() >= deadline or not gate.intact()
                    or not _no_control_input(control)):
                _report(control, key, challenge, 'refused', 0)
                return 'refused'
            try:
                sent = output.sendmsg([record], [], socket.MSG_DONTWAIT | socket.MSG_NOSIGNAL)
            except OSError:
                sent = 0
            # Any positive return is a possible start. Never retry or resume.
            result = 'written' if sent == len(record) else 'partial' if sent > 0 else 'failed'
            stage('written')
            _report(control, key, challenge, result, sent)
            return result
        finally:
            gate.release()
    finally:
        # Never flush close_notify or any later TLS output: discard it.
        output.close()


def _report(control, key, challenge, result, sent):
    outcome = {**challenge, 'result': result, 'sent': sent}
    wire = _canonical({**outcome, 'mac': sign(key, outcome)})
    try:
        control.send(wire, socket.MSG_DONTWAIT | socket.MSG_NOSIGNAL)
    except OSError:
        pass  # The coordinator treats a missing result as uncertain.


if __name__ == '__main__':
    sys.stderr.write('{"ownerSesTlsWriter":"unavailable"}\n')
    sys.exit(1)
