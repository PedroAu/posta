"""0.2.1 lote E2: the owner SES first write on a TLS transport, lab only.

This writer is the only process that holds the outbound TCP socket. OpenSSL
runs over memory BIOs, so neither the TLS layer nor the Node SDK owns a
descriptor that could emit request bytes. The writer completes the handshake,
seals the single request record in memory, takes the per-installation
arbitration byte with a POSIX process lock (fcntl F_SETLK, F_RDLCK), asks for
a fresh observation bound to the attempt and then performs exactly one
nonblocking sendmsg, with no retry and no other write after it.

`first_write` (E2) stays a lab function: it refuses outside NODE_ENV=test with
POSTA_TEST_SLICE=1 and connects only to a loopback literal. The authenticated
session (E4), real credentials, DNS and CA policy for the SES endpoint are
separate dependencies.

Lot S3: production entry (`main`, run as ``__main__``)
------------------------------------------------------
Since lot S4b-2 the entry reaches `deliver` in production too: it uses
`SupervisorChallengeVeto` (constructible only in production, never in the
fixture), and the endpoint must be a pinned global IPv4 literal on port 443,
checked before the handoff read and before any TLS state, socket or lock.
The lab boundary (`in_fixture`) uses `HmacChallengeVeto` with loopback only.
Both classes share one wire. No byte leaves before the supervisor veto owner
(lot S4b-1) answers the HMAC challenge on fd 36 with a clear authorization
that it recorded first.

Command line: exactly ``/usr/bin/python3 -I -B
/opt/posta/libexec/posta_owner_ses_tls_writer.py`` with no argument.

The platform, command line and environment checks run first, in a bootstrap
that has imported only os and sys: ssl, hashlib and every other module are
imported only after them, so OpenSSL never initialises (and never reads
OPENSSL_CONF, OPENSSL_MODULES or any other OPENSSL_*) for a refused run.

Environment (allow list, anything else refuses, in particular every AWS_*,
OPENSSL_*, SSLKEYLOGFILE, SSL_CERT_FILE/SSL_CERT_DIR, PYTHON* and proxy):
  POSTA_INTAKE_ROLE=owner-ses-writer       required
  NODE_ENV=production                      production mode, or
  NODE_ENV=test + POSTA_TEST_SLICE=1       lab mode (Linux only, `in_fixture`)
  CREDENTIALS_DIRECTORY=<absolute path>    required (systemd LoadCredential)
  PATH, LANG, LC_CTYPE, INVOCATION_ID, JOURNAL_STREAM, SYSTEMD_EXEC_PID  tolerated

$CREDENTIALS_DIRECTORY holds exactly two files and never an SES credential:
  posta-owner-ses-writer-config   POSTA_OWNER_SES_WRITER_CONFIG_V1 JSON with
      serverName (email.<region>.amazonaws.com), port (443 in production),
      endpoint (IPv4 literal, one of pinnedAddresses), pinnedAddresses (1..16
      canonical IPv4 literals, global in production and loopback only in the
      lab; the unit's IPAddressAllow must list the same set), arbitrationPath
      (fixed in production), sender {uid,gid} (the account that created the
      handoff pair), ownerAddress (the single admissible recipient) and
      fromAddress (bare addr-specs, compared exactly), appUrl (the https
      origin of the public app: lowercase DNS name with at least one dot, no
      port, userinfo, path, query, fragment or trailing slash), budgetMs
      (100..3000, the authorization window) and responseBudgetMs (100..30000).
      Exactly these keys plus configurationSetName ([A-Za-z0-9_-]{1,64};
      required in production, optional in the lab); when present the body must carry exactly that
      ConfigurationSetName, when absent the body must not carry the key.
  posta-owner-ses-writer-ca.pem   CA bundle that verifies the SES endpoint.

Recipient policy: the signed SendEmail body is parsed strictly (UTF-8 JSON
object, no duplicate key, top-level keys and order exactly as
server/intake/owner-ses-signed-request.mjs emits them: FromEmailAddress,
Destination, optional ReplyToAddresses (one address), optional
ConfigurationSetName, EmailTags, Content.Simple with the two List-Unsubscribe
headers). Destination must be exactly {"ToAddresses": [ownerAddress]} (no
CcAddresses/BccAddresses, not even empty) and FromEmailAddress must equal
fromAddress. The header-bound strings (Subject, List-Unsubscribe, List-Unsubscribe-Post,
ReplyToAddresses, tag values) carry no control character (C0, DEL, C1, U+2028,
U+2029), surrogate or format character (Cf); the body Html is free text. List-Unsubscribe must be exactly
`<{appUrl}/u/{token}/one-click>` with token 64 lowercase hex (every Node
producer uses randomBytes(32).toString("hex")), List-Unsubscribe-Post exactly
`List-Unsubscribe=One-Click`, and the posta_job / posta_attempt tags must equal
the jobId / attemptId of the handoff header. Anything else refuses
("recipient") before any TLS state, TCP socket or lock exists.

Inherited descriptors, exactly {0, 1, 2, 35, 36, 37, 38} (scanned at start;
installed by the supervisor broker in S4, never by systemd itself):
  35 handoff      AF_UNIX SOCK_SEQPACKET, writer end of the pair the Node sender
                  created in its own network namespace. SO_PEERCRED must be the
                  configured sender uid/gid. One frame, then EOF.
  36 control      AF_UNIX SOCK_SEQPACKET to the supervisor veto owner: E2 challenge and
                  answer, E2 write report, then the S3 result frame.
  37 arbitration  O_RDONLY regular file, the arbitration inode at
                  arbitrationPath (E2 F_RDLCK veto section).
  38 attempt      O_RDONLY regular file (memfd allowed), per-attempt material:
                  POSTA_OWNER_SES_WRITER_ATTEMPT_V1 {key: 64 hex HMAC key shared
                  with the veto owner, head: 64 hex journal head}. Closed after
                  it is read.

Writer -> supervisor veto owner result channel (fd 36, one SEQPACKET datagram each,
canonical JSON, `mac` = HMAC-SHA256(key, canonical value without mac)):
  1. challenge  POSTA_OWNER_SES_FIRST_WRITE_V1 (E2, unchanged, unsigned).
  2. answer     veto owner -> writer, E2 shape: the challenge plus coverage,
                pending, veto and mac. Late or different answers refuse.
  3. report     E2: the challenge plus result (written|partial|failed|refused)
                and sent, signed. Sent right after the single sendmsg; the
                arbitration lock is released right after it.
  4. result     POSTA_OWNER_SES_WRITER_RESULT_V1, only after a report other
                than refused: identity, pid, nonce, requestSha256,
                recordSha256, outcome (accepted|uncertain), messageId (string
                or null), status (HTTP status or null), reason (null for
                accepted; status|unparsed|transport|timeout|partial|failed).
  accepted means HTTP 200 with a body that is exactly {"MessageId": id}.
  Anything else after a possible start is uncertain. A missing report or
  result is uncertain too. No challenge means no byte left. The writer is
  single use and never resends; reconciliation belongs to the supervisor veto owner.

Exit status: 0 accepted, 2 uncertain, 1 refused or unavailable, computed
before the diagnostic and then delivered with os._exit (no interpreter
shutdown can remap it). One best-effort JSON line on stderr
({"ownerSesTlsWriter": state[, "reason": token]}), never a MessageId, request
or response byte; a closed or broken stderr is ignored. Only the signed
result frame on fd 36 is authoritative. The supervisor must treat any exit
status outside {0, 1, 2}, death by a signal, or a 0/1 without the matching
signed frames after a challenge, as uncertain.
"""
import os
import sys

# ------------------------------------------------ bootstrap (os and sys only)
# Everything up to the implementation imports below runs with os and sys only,
# so that `__main__` refuses a foreign platform, argument or environment (for
# instance OPENSSL_CONF or OPENSSL_MODULES) before ssl/hashlib initialise
# OpenSSL and before any other module could read the environment.
WRITER_ROLE = 'owner-ses-writer'
REQUIRED_ENV = frozenset({'POSTA_INTAKE_ROLE', 'NODE_ENV', 'CREDENTIALS_DIRECTORY'})
# LC_CTYPE: CPython's own C-locale coercion (PEP 538) may add it.
TOLERATED_ENV = frozenset({'PATH', 'LANG', 'LC_CTYPE', 'INVOCATION_ID', 'JOURNAL_STREAM', 'SYSTEMD_EXEC_PID'})
EXIT_CODES = {'accepted': 0, 'uncertain': 2}


class Unavailable(RuntimeError):
    pass


def _require(ok):
    if not ok:
        raise Unavailable('owner SES TLS writer unavailable')


def _single_threaded():
    # The writer process must have exactly one thread when it acts.
    return len(os.listdir('/proc/self/task')) == 1


class Refused(Unavailable):
    """Fail-closed refusal before any byte could leave. `reason` is a log token."""

    def __init__(self, reason):
        super().__init__('owner SES TLS writer refused')
        self.reason = reason


def _refuse_unless(ok, reason):
    if not ok:
        raise Refused(reason)


def in_fixture(environ=None, platform=None):
    environ = os.environ if environ is None else environ
    return ((sys.platform if platform is None else platform) == 'linux'
            and environ.get('NODE_ENV') == 'test' and environ.get('POSTA_TEST_SLICE') == '1'
            and 'AWS_LAMBDA_FUNCTION_NAME' not in environ)


def writer_mode(environ, platform=None):
    """'production' or 'test'. Production needs no lab variable at all."""
    platform = sys.platform if platform is None else platform
    _refuse_unless(platform == 'linux', 'platform')
    _refuse_unless(environ.get('POSTA_INTAKE_ROLE') == WRITER_ROLE, 'role')
    if (environ.get('NODE_ENV') == 'production' and 'POSTA_TEST_SLICE' not in environ
            and 'AWS_LAMBDA_FUNCTION_NAME' not in environ):
        return 'production'
    _refuse_unless(in_fixture(environ, platform), 'mode')
    return 'test'


def _env_value(value):
    # Printable ASCII, 1..4096 characters (no regular expression module here).
    return isinstance(value, str) and 0 < len(value) <= 4096 and all(' ' <= char <= '~' for char in value)


def check_environment(environ, mode):
    allowed = REQUIRED_ENV | TOLERATED_ENV | ({'POSTA_TEST_SLICE'} if mode == 'test' else frozenset())
    names = set(environ)
    _refuse_unless(REQUIRED_ENV <= names <= allowed, 'environment')
    _refuse_unless(all(_env_value(value) for value in environ.values()), 'environment')
    _refuse_unless(os.path.isabs(environ['CREDENTIALS_DIRECTORY']), 'environment')


def preflight(argv, environ, platform=None):
    """Platform, command line and environment allow list. Returns the mode."""
    _refuse_unless((sys.platform if platform is None else platform) == 'linux', 'platform')
    _refuse_unless(len(argv) == 1, 'argv')
    mode = writer_mode(environ, platform)
    check_environment(environ, mode)
    return mode


def _emit(state, reason=None):
    """The one diagnostic line on fd 2. Never raises: a closed or broken stderr
    must not change the exit status computed from what happened."""
    try:
        line = '{"ownerSesTlsWriter":"%s"' % state
        if state == 'refused' and reason:
            line += ',"reason":"%s"' % reason
        os.write(2, (line + '}\n').encode('ascii'))
    except BaseException:  # noqa: BLE001 - diagnostics are best effort only
        pass


if __name__ == '__main__':
    try:
        preflight(sys.argv, os.environ)
    except Refused as _error:
        _emit('refused', _error.reason)
        os._exit(1)
    except BaseException:  # noqa: BLE001 - nothing was opened yet
        _emit('unavailable')
        os._exit(1)

# ------------------------------------------------------------ implementation
import errno  # noqa: E402
import fcntl  # noqa: E402
import hashlib  # noqa: E402
import hmac  # noqa: E402
import ipaddress  # noqa: E402
import json  # noqa: E402
import re  # noqa: E402
import select  # noqa: E402
import socket  # noqa: E402
import ssl  # noqa: E402
import stat  # noqa: E402
import struct  # noqa: E402
import time  # noqa: E402
import unicodedata  # noqa: E402

PROTOCOL = 'POSTA_OWNER_SES_FIRST_WRITE_V1'
HANDOFF = 'POSTA_OWNER_SES_WRITER_HANDOFF_V1'
PATH = b'POST /v2/email/outbound-emails HTTP/1.1\r\n'
# Linux LP64 struct flock. Byte zero, process locks (never OFD locks).
LOCK = struct.Struct('@hhqqi4x')
IDENTITY = ('installationId', 'generationId', 'epochId', 'attemptId', 'jobId')
HEX64 = frozenset('0123456789abcdef')
MAX_REQUEST = 16384
OBSERVATION_BUDGET = 3.0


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
    values = _header_fields(fields.split(b'\r\n')[1:])
    _require(values.get(b'host') == server_name.encode('ascii')
             and values.get(b'content-length') == str(len(body)).encode('ascii')
             and values.get(b'connection', b'').lower() == b'close'
             and b'transfer-encoding' not in values)
    return {k: header[k] for k in IDENTITY}, request


_TOKEN = re.compile(rb"[!#$%&'*+.^_`|~0-9A-Za-z-]+")
_FIELD_VALUE = re.compile(rb'[\x21-\x7e]+(?:[ \t]+[\x21-\x7e]+)*')


def _header_fields(lines):
    """Strict field lines: RFC 9110 token names, visible ASCII values, no bare
    CR/LF/NUL, no obs-fold and no repeated name. Returns lowercase names."""
    values = {}
    for line in lines:
        name, colon, value = line.partition(b':')
        value = value.strip(b' \t')
        _require(colon == b':' and _TOKEN.fullmatch(name) is not None
                 and _FIELD_VALUE.fullmatch(value) is not None and name.lower() not in values)
        values[name.lower()] = value
    return values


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

    def __init__(self, server_name, ca_file=None, *, ca_data=None):
        _require((ca_file is None) != (ca_data is None))
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.minimum_version = context.maximum_version = ssl.TLSVersion.TLSv1_3
        context.options |= ssl.OP_NO_TICKET
        context.load_verify_locations(cafile=ca_file, cadata=ca_data)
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
    _require(_single_threaded())
    _seqpacket(control)
    _seqpacket(handoff)
    stage = barrier or (lambda _stage: None)
    host, port = endpoint
    # An address literal only: this writer never resolves names. Endpoint
    # selection and DNS for the real SES service are a separate dependency.
    # Lab only: a loopback literal, never a global or private address.
    _require(isinstance(port, int) and 0 < port < 65536 and _pinnable(host, 'test'))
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


# ---------------------------------------------------------------- lot S3
CONFIG_PROTOCOL = 'POSTA_OWNER_SES_WRITER_CONFIG_V1'
ATTEMPT_PROTOCOL = 'POSTA_OWNER_SES_WRITER_ATTEMPT_V1'
RESULT_PROTOCOL = 'POSTA_OWNER_SES_WRITER_RESULT_V1'
HANDOFF_FD, CONTROL_FD, ARBITRATION_FD, ATTEMPT_FD = 35, 36, 37, 38
INHERITED = (0, 1, 2, HANDOFF_FD, CONTROL_FD, ARBITRATION_FD, ATTEMPT_FD)
CONFIG_NAME = 'posta-owner-ses-writer-config'
CA_NAME = 'posta-owner-ses-writer-ca.pem'
PRODUCTION_ARBITRATION = '/run/posta-owner-ses-arbitration/sender.lock'
CONFIG_KEYS = ('protocol', 'serverName', 'port', 'endpoint', 'pinnedAddresses', 'arbitrationPath', 'sender',
               'ownerAddress', 'fromAddress', 'appUrl', 'budgetMs', 'responseBudgetMs')
CONFIG_OPTIONAL = ('configurationSetName',)
# https origin only: lowercase DNS name (alphabetic TLD, so never an IP literal), at least one dot, no port/userinfo/path/query/fragment/trailing slash.
APP_URL = re.compile(r'https://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?')
UNSUBSCRIBE_TOKEN = re.compile(r'[0-9a-f]{64}')
UNSUBSCRIBE_POST = 'List-Unsubscribe=One-Click'
# A bare addr-spec (no display name, no comment, no quoted local part).
ADDRESS = re.compile(r"[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?")
CONFIGURATION_SET = re.compile(r'[A-Za-z0-9_-]{1,64}')
PRINTABLE = re.compile(r'[\x20-\x7e]{1,2048}')
# Top-level SendEmail keys in the order server/intake/owner-ses-signed-request.mjs
# emits them (JSON.stringify drops the optional ones when undefined).
BODY_KEYS = ('FromEmailAddress', 'Destination', 'ReplyToAddresses', 'ConfigurationSetName', 'EmailTags', 'Content')
BODY_OPTIONAL = frozenset({'ReplyToAddresses', 'ConfigurationSetName'})
BODY_TAGS = ('posta_job', 'posta_attempt')
BODY_HEADERS = ('List-Unsubscribe', 'List-Unsubscribe-Post')
SES_HOST = re.compile(r'email\.[a-z]{2}(?:-[a-z]+)+-[0-9]\.amazonaws\.com')
MESSAGE_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,255}')
STATUS_LINE = re.compile(rb'HTTP/1\.1 ([1-5][0-9]{2})(?: [\x20-\x7e\t]*)?')
MAX_RESPONSE = 65536
MAX_RESPONSE_HEAD = 16384
REASONS = frozenset({'status', 'unparsed', 'transport', 'timeout', 'partial', 'failed'})
PEERCRED = struct.Struct('3i')


def open_descriptors():
    """Sorted open descriptors of this process, without the listing's own one."""
    found = []
    for name in os.listdir('/proc/self/fd'):
        try:
            os.fstat(int(name))
        except OSError:
            continue  # The descriptor of the listing itself, already closed.
        found.append(int(name))
    return tuple(sorted(found))


def _read_at(directory, name, limit):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory)
    try:
        info = os.fstat(fd)
        _refuse_unless(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= limit, 'credentials')
        raw = os.pread(fd, info.st_size + 1, 0)
        _refuse_unless(len(raw) == info.st_size, 'credentials')
        return raw
    finally:
        os.close(fd)


def read_credentials(directory):
    """(config bytes, CA PEM text). Exactly two files; an SES credential refuses."""
    try:
        handle = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except (OSError, TypeError, ValueError):
        raise Refused('credentials') from None
    try:
        _refuse_unless(sorted(os.listdir(handle)) == sorted((CA_NAME, CONFIG_NAME)), 'credentials')
        config, ca = _read_at(handle, CONFIG_NAME, 8192), _read_at(handle, CA_NAME, 262144)
    except OSError:
        raise Refused('credentials') from None
    finally:
        os.close(handle)
    try:
        ca_data = ca.decode('ascii')
    except UnicodeError:
        raise Refused('credentials') from None
    _refuse_unless('-----BEGIN CERTIFICATE-----' in ca_data, 'credentials')
    return config, ca_data


def _strict_json(raw, reason):
    try:
        return json.loads(raw.decode('ascii'), object_pairs_hook=_unique,
                          parse_constant=lambda _value: _require(False))
    except (UnicodeError, ValueError, Unavailable):
        raise Refused(reason) from None


def _pinnable(text, mode):
    if not isinstance(text, str):
        return False
    try:
        address = ipaddress.ip_address(text)
    except ValueError:
        return False
    if address.version != 4 or str(address) != text:
        return False
    # Production: global unicast only (loopback, private, link-local, CGNAT,
    # unspecified, multicast and reserved ranges all refuse; IPv6 and its
    # mapped/compatible forms never reach here). Lab: loopback only, never a
    # global or private address, so a lab run can never reach the real service.
    if mode == 'production':
        return (address.is_global and not (address.is_loopback or address.is_private or address.is_link_local
                                           or address.is_unspecified or address.is_multicast or address.is_reserved))
    return mode == 'test' and address.is_loopback


def parse_config(raw, mode, *, own_ids):
    value = _strict_json(raw, 'config')
    production = mode == 'production'

    def check(ok):
        _refuse_unless(ok, 'config')

    check(isinstance(value, dict) and set(CONFIG_KEYS) <= set(value) <= {*CONFIG_KEYS, *CONFIG_OPTIONAL}
          and value['protocol'] == CONFIG_PROTOCOL)
    name, port, pins = value['serverName'], value['port'], value['pinnedAddresses']
    check(isinstance(name, str) and SES_HOST.fullmatch(name) is not None)
    check(type(port) is int and (port == 443 if production else 0 < port < 65536))
    check(isinstance(pins, list) and 1 <= len(pins) <= 16 and len(set(pins)) == len(pins)
          and all(_pinnable(pin, mode) for pin in pins))
    # The endpoint must be one of the pinned literals. No name is ever resolved.
    _refuse_unless(isinstance(value['endpoint'], str) and value['endpoint'] in pins, 'endpoint')
    path = value['arbitrationPath']
    check(isinstance(path, str) and '\0' not in path
          and (path == PRODUCTION_ARBITRATION if production else os.path.isabs(path)))
    sender = value['sender']
    check(isinstance(sender, dict) and sorted(sender) == ['gid', 'uid']
          and all(type(sender[key]) is int and 0 < sender[key] < 2 ** 31 for key in ('uid', 'gid')))
    if production:
        # The credential holder and the network holder are never one account.
        check(sender['uid'] != own_ids[0] and sender['gid'] != own_ids[1])
    owner, from_address = value['ownerAddress'], value['fromAddress']
    check(all(isinstance(item, str) and len(item) <= 254 and ADDRESS.fullmatch(item) is not None
              for item in (owner, from_address)))
    app_url = value['appUrl']
    check(isinstance(app_url, str) and len(app_url) <= 253 and APP_URL.fullmatch(app_url) is not None)
    configuration_set = value.get('configurationSetName')
    # The Node sender always sets one in production; a writer without it would refuse every send.
    check(not production or 'configurationSetName' in value)
    check('configurationSetName' not in value
          or (isinstance(configuration_set, str) and CONFIGURATION_SET.fullmatch(configuration_set) is not None))
    budget, response_budget = value['budgetMs'], value['responseBudgetMs']
    check(type(budget) is int and 100 <= budget <= int(OBSERVATION_BUDGET * 1000))
    check(type(response_budget) is int and 100 <= response_budget <= 30000)
    return {'serverName': name, 'port': port, 'endpoint': value['endpoint'], 'pinned': frozenset(pins),
            'arbitrationPath': path, 'sender': (sender['uid'], sender['gid']), 'owner': owner,
            'from': from_address, 'appUrl': app_url, 'configurationSet': configuration_set,
            'budget': budget / 1000, 'responseBudget': response_budget / 1000}


def parse_attempt(raw):
    value = _strict_json(raw, 'attempt')
    _refuse_unless(isinstance(value, dict) and list(value) == ['protocol', 'key', 'head']
                   and value['protocol'] == ATTEMPT_PROTOCOL and _hex64(value['key'])
                   and _hex64(value['head']), 'attempt')
    return bytes.fromhex(value['key']), value['head']


def read_attempt(fd):
    try:
        info = os.fstat(fd)
        _refuse_unless(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= 1024
                       and fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY, 'attempt')
        raw = os.pread(fd, info.st_size + 1, 0)
    except OSError:
        raise Refused('attempt') from None
    _refuse_unless(len(raw) == info.st_size, 'attempt')
    return parse_attempt(raw)


def _adopt(fd):
    try:
        return _seqpacket(socket.socket(fileno=fd))
    except (OSError, Unavailable):
        raise Refused('descriptors') from None


def handoff_peer(handoff, sender):
    """The pair must have been created by the configured sender account.

    For a socketpair, SO_PEERCRED on both ends names the creating process. The
    supervisor verifier (S4) binds that pid to the sender's MainPID and start
    time; the sender may already have exited when the writer runs.
    """
    try:
        pid, uid, gid = PEERCRED.unpack(handoff.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, PEERCRED.size))
    except (OSError, struct.error):
        raise Refused('handoff-peer') from None
    _refuse_unless(pid > 1 and pid != os.getpid() and (uid, gid) == tuple(sender), 'handoff-peer')
    return pid


def _object(value, keys):
    return type(value) is dict and list(value) == list(keys)


def _text(value, pattern=PRINTABLE):
    return type(value) is str and pattern.fullmatch(value) is not None


def _named_list(value, names, values):
    """[{Name, Value}] with exactly `names` in order; `values` checks each Value."""
    return (type(value) is list and len(value) == len(names)
            and all(_object(item, ('Name', 'Value')) and item['Name'] == name and values(item['Value'])
                    for item, name in zip(value, names)))


def _no_control(value):
    """No C0, DEL, C1, U+2028/U+2029, surrogate or format (Cf: bidi, zero-width,
    BOM) character (header-bound strings only)."""
    return type(value) is str and not any(
        ord(c) < 0x20 or 0x7f <= ord(c) <= 0x9f or ord(c) in (0x2028, 0x2029) or 0xd800 <= ord(c) <= 0xdfff
        or unicodedata.category(c) == 'Cf' for c in value)


def check_body(body, owner, from_address, app_url, configuration_set, identity):
    """Recipient policy on the signed SendEmail body: the configured owner is
    the single recipient. The accepted shape is exactly what
    server/intake/owner-ses-signed-request.mjs emits; anything else refuses."""
    def check(ok):
        _refuse_unless(ok, 'recipient')

    try:
        value = json.loads(body.decode('utf-8'), object_pairs_hook=_unique,
                           parse_constant=lambda _value: _require(False))
    except (UnicodeError, ValueError, Unavailable, RecursionError):
        raise Refused('recipient') from None
    check(type(value) is dict and set(BODY_KEYS) - BODY_OPTIONAL <= set(value)
          and list(value) == [name for name in BODY_KEYS if name in value])
    # Exact, case-sensitive: the Node side copies the configured owner verbatim.
    check(type(value['FromEmailAddress']) is str and value['FromEmailAddress'] == from_address)
    destination = value['Destination']
    check(_object(destination, ('ToAddresses',)) and type(destination['ToAddresses']) is list
          and len(destination['ToAddresses']) == 1 and type(destination['ToAddresses'][0]) is str
          and destination['ToAddresses'][0] == owner)
    if 'ReplyToAddresses' in value:
        # Not a recipient. The Node side sends at most the job's single reply-to.
        reply = value['ReplyToAddresses']
        check(type(reply) is list and len(reply) == 1 and _text(reply[0], ADDRESS) and len(reply[0]) <= 254)
        check(_no_control(reply[0]))
    # Present exactly when configured, with exactly the configured value.
    check(('ConfigurationSetName' in value) == (configuration_set is not None)
          and value.get('ConfigurationSetName') == configuration_set)
    check(_named_list(value['EmailTags'], BODY_TAGS, _text)
          and [tag['Value'] for tag in value['EmailTags']] == [identity['jobId'], identity['attemptId']]
          and all(_no_control(tag['Value']) for tag in value['EmailTags']))
    content = value['Content']
    check(_object(content, ('Simple',)) and _object(content['Simple'], ('Subject', 'Body', 'Headers')))
    simple = content['Simple']
    check(_object(simple['Subject'], ('Data', 'Charset')) and type(simple['Subject']['Data']) is str
          and _no_control(simple['Subject']['Data']) and simple['Subject']['Charset'] == 'UTF-8')
    check(_object(simple['Body'], ('Html',)) and _object(simple['Body']['Html'], ('Data', 'Charset'))
          and type(simple['Body']['Html']['Data']) is str and simple['Body']['Html']['Charset'] == 'UTF-8')
    # No Raw or Template content and no other header: neither can add a recipient.
    check(_named_list(simple['Headers'], BODY_HEADERS, _text))
    unsubscribe, post = simple['Headers'][0]['Value'], simple['Headers'][1]['Value']
    prefix, suffix = '<' + app_url + '/u/', '/one-click>'
    check(_no_control(unsubscribe) and _no_control(post) and post == UNSUBSCRIBE_POST
          and unsubscribe.startswith(prefix) and unsubscribe.endswith(suffix)
          and UNSUBSCRIBE_TOKEN.fullmatch(unsubscribe[len(prefix):len(unsubscribe) - len(suffix)]) is not None)


def parse_production_handoff(frame, server_name, owner, from_address, app_url, configuration_set):
    """parse_handoff plus the S2 signed shape (SigV4 header, bound payload hash)
    and the recipient policy (`check_body`, refuses with reason 'recipient')."""
    identity, request = parse_handoff(frame, server_name)
    fields, _, body = request.partition(b'\r\n\r\n')
    values = _header_fields(fields.split(b'\r\n')[1:])
    _require(values.get(b'x-amz-content-sha256') == hashlib.sha256(body).hexdigest().encode('ascii')
             and values.get(b'authorization', b'').startswith(b'AWS4-HMAC-SHA256 ')
             and b'x-amz-date' in values and values.get(b'content-type') == b'application/json')
    check_body(body, owner, from_address, app_url, configuration_set, identity)
    return identity, request


class _ChallengeVeto:
    """The one wire of the E2 challenge, shared by the lab double and the
    production class so that both are byte-identical: challenge, answer and
    signed report on fd 36, then the S3 result frame. Not constructible on its
    own: a subclass decides where it may exist."""

    def __init__(self, control, key, head):
        _require(type(self) is not _ChallengeVeto and isinstance(key, bytes) and len(key) == 32 and _hex64(head))
        self.control, self.key, self.head = _seqpacket(control), key, head
        self.started = False

    def challenge(self, identity, request, record):
        return {'protocol': PROTOCOL, **identity, 'pid': os.getpid(), 'nonce': os.urandom(32).hex(),
                'requestSha256': hashlib.sha256(request).hexdigest(),
                'recordSha256': hashlib.sha256(record).hexdigest(), 'head': self.head}

    def authorize(self, challenge, budget):
        """Send the challenge; return the authorization deadline, or None."""
        wire = _canonical(challenge)
        deadline = time.monotonic() + budget
        _require(self.control.send(wire) == len(wire))
        try:
            answer = _receive(self.control, 4096, deadline)
        except (Unavailable, OSError):
            answer = b''
        expected = {**challenge, 'coverage': 'complete', 'pending': False, 'veto': False}
        authorized = _canonical({**expected, 'mac': sign(self.key, expected)})
        if hmac.compare_digest(answer, authorized) and time.monotonic() < deadline:
            return deadline
        return None

    def report(self, challenge, result, sent):
        _report(self.control, self.key, challenge, result, sent)

    def result(self, challenge, outcome):
        try:
            self.control.send(result_frame(self.key, challenge, outcome), socket.MSG_DONTWAIT | socket.MSG_NOSIGNAL)
        except (OSError, Unavailable):
            pass  # A missing result is uncertain for the coordinator.


class HmacChallengeVeto(_ChallengeVeto):
    """Writer side of the E2 challenge, answered in the lab by a test double of
    the S4 supervisor veto owner. Constructible only inside the lab boundary."""

    def __init__(self, control, key, head):
        _require(in_fixture())
        super().__init__(control, key, head)


class SupervisorChallengeVeto(_ChallengeVeto):
    """Writer side of the E2 challenge in production: the peer on fd 36 is the
    supervisor veto owner (this file never imports it). Same wire as the lab
    double. Constructible only in production mode and never inside the lab
    boundary."""

    def __init__(self, control, key, head, *, mode):
        _require(mode == 'production' and not in_fixture())
        super().__init__(control, key, head)


def resolve_veto_owner(mode, control, key, head):
    if mode == 'production':
        return SupervisorChallengeVeto(control, key, head, mode=mode)
    _refuse_unless(mode == 'test' and in_fixture(), 'veto-owner-absent')
    return HmacChallengeVeto(control, key, head)


def _outcome(outcome, reason=None, message=None, status=None):
    return {'outcome': outcome, 'messageId': message, 'status': status, 'reason': reason}


def parse_http_response(data, eof):
    """(status, body) once complete, None while incomplete; malformed raises."""
    head, sep, body = data.partition(b'\r\n\r\n')
    if not sep:
        _require(not eof and len(data) <= MAX_RESPONSE_HEAD)
        return None
    _require(len(head) <= MAX_RESPONSE_HEAD)
    lines = head.split(b'\r\n')
    match = STATUS_LINE.fullmatch(lines[0])
    _require(match is not None)
    fields = _header_fields(lines[1:])
    length = fields.get(b'content-length')
    _require(b'transfer-encoding' not in fields and length is not None and length.isdigit()
             and len(length) <= 6 and int(length) <= MAX_RESPONSE)
    if len(body) < int(length):
        _require(not eof)
        return None
    _require(len(body) == int(length))
    return int(match.group(1)), bytes(body)


def classify_response(status, body):
    if status != 200:
        return _outcome('uncertain', 'status', status=status)
    try:
        value = json.loads(body.decode('utf-8'), object_pairs_hook=_unique)
    except (UnicodeError, ValueError, Unavailable):
        value = None
    message = value.get('MessageId') if isinstance(value, dict) and list(value) == ['MessageId'] else None
    if isinstance(message, str) and MESSAGE_ID.fullmatch(message):
        return _outcome('accepted', message=message, status=200)
    return _outcome('uncertain', 'unparsed', status=status)


def read_response(output, tls, budget):
    """Read the single response. Never writes: pending TLS output is discarded."""
    deadline = time.monotonic() + budget
    data, eof = bytearray(), False
    try:
        while True:
            while not eof:
                try:
                    chunk = tls.stream.read(32768)
                except ssl.SSLWantReadError:
                    break
                except (ssl.SSLZeroReturnError, ssl.SSLEOFError):
                    eof = True
                    break
                if not chunk:
                    eof = True
                    break
                data += chunk
                _require(len(data) <= MAX_RESPONSE + MAX_RESPONSE_HEAD)
            parsed = parse_http_response(bytes(data), eof)
            if parsed is not None:
                return classify_response(*parsed)
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([output], [], [], remaining)[0]:
                return _outcome('uncertain', 'timeout')
            incoming = output.recv(32768)
            if incoming:
                _require(tls.incoming.write(incoming) == len(incoming))
            else:
                tls.incoming.write_eof()
    except Unavailable:
        return _outcome('uncertain', 'unparsed')
    except OSError:  # Includes ssl.SSLError and a connection reset.
        return _outcome('uncertain', 'transport')


def result_frame(key, challenge, outcome):
    kind, message, reason = outcome.get('outcome'), outcome.get('messageId'), outcome.get('reason')
    _require(set(outcome) == {'outcome', 'messageId', 'status', 'reason'}
             and ((kind == 'accepted' and isinstance(message, str) and reason is None)
                  or (kind == 'uncertain' and message is None and reason in REASONS))
             and (outcome['status'] is None or type(outcome['status']) is int))
    value = {'protocol': RESULT_PROTOCOL, **{name: challenge[name] for name in IDENTITY},
             'pid': challenge['pid'], 'nonce': challenge['nonce'], 'requestSha256': challenge['requestSha256'],
             'recordSha256': challenge['recordSha256'], 'outcome': kind, 'messageId': message,
             'status': outcome['status'], 'reason': reason}
    return _canonical({**value, 'mac': sign(key, value)})


def _final_checks(deadline, gate, control, expected, output, peer):
    # Synchronous, immediately before the single sendmsg; no wait after them.
    try:
        return (time.monotonic() < deadline and gate.intact() and _no_control_input(control)
                and open_descriptors() == expected and output.getpeername() == peer
                and _single_threaded())
    except OSError:
        return False


def deliver(*, veto, gate, control, handoff, endpoint, pinned, server_name, ca_data, budget,
            response_budget, descriptors, owner, from_address, app_url, configuration_set=None):
    """One attempt behind the veto. Returns an outcome dict, refused before any
    possible write, accepted or uncertain after it. Never resends.

    The handoff is read and checked (framing, signature shape, recipient
    policy) before any TLS state, TCP socket or lock exists.
    `descriptors` are the descriptors that must still be open, besides the
    outbound socket, at the final re-check (the handoff is closed by then).
    """
    production = isinstance(veto, SupervisorChallengeVeto)
    _require((production and not in_fixture()) or (isinstance(veto, HmacChallengeVeto) and in_fixture()))
    host, port = endpoint
    # Production: a pinned global unicast literal on 443. Lab (the veto is the
    # lab test double): a pinned loopback literal. Refused before any TLS
    # state, socket or lock exists.
    mode = 'production' if production else 'test'
    _require(isinstance(host, str) and host in pinned and _pinnable(host, mode)
             and type(port) is int and (port == 443 if production else 0 < port < 65536))
    _require(isinstance(gate, ArbitrationGate) and _single_threaded())
    _seqpacket(control)
    _seqpacket(handoff)
    try:
        handoff.settimeout(budget)
        identity, request = parse_production_handoff(handoff.recv(4096 + MAX_REQUEST + 1), server_name,
                                                     owner, from_address, app_url, configuration_set)
        # One frame only, then EOF. A second frame refuses before any socket.
        _require(handoff.recv(1) == b'')
    except Refused:
        raise
    except (OSError, ValueError, Unavailable):
        raise Refused('handoff') from None
    finally:
        handoff.close()
    tls = MemoryTLS(server_name, ca_data=ca_data)
    output = socket.socket(socket.AF_INET, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
    try:
        try:
            output.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            deadline = time.monotonic() + budget
            output.settimeout(budget)
            output.connect((host, port))
            tls.handshake(output, deadline)
            output.setblocking(False)
        except (OSError, Unavailable):
            raise Refused('connect') from None
        record = tls.seal(request)
        expected = tuple(sorted({*descriptors, output.fileno()}))
        if not gate.acquire_read():
            return _outcome('refused', 'arbitration')
        try:
            challenge = veto.challenge(identity, request, record)
            authorized = veto.authorize(challenge, budget)
            if authorized is None or not _final_checks(authorized, gate, control, expected, output, (host, port)):
                veto.report(challenge, 'refused', 0)
                return _outcome('refused', 'veto')
            veto.started = True
            try:
                sent = output.sendmsg([record], [], socket.MSG_DONTWAIT | socket.MSG_NOSIGNAL)
            except OSError:
                sent = 0
            # Any positive return is a possible start. Never retry or resume.
            written = 'written' if sent == len(record) else 'partial' if sent > 0 else 'failed'
            veto.report(challenge, written, sent)
        finally:
            # The veto section ends with the report: a later unsubscribe must
            # never wait for the SES response.
            gate.release()
        try:
            outcome = (read_response(output, tls, response_budget) if written == 'written'
                       else _outcome('uncertain', written))
        except Exception:  # noqa: BLE001 - after a possible start only uncertain remains
            outcome = _outcome('uncertain', 'transport')
        veto.result(challenge, outcome)
        return outcome
    finally:
        # Never flush close_notify or any later TLS output: discard it.
        output.close()


def main(argv=None, environ=None):
    """Run the entry and return the exit status (0, 1 or 2). Never raises."""
    argv = sys.argv if argv is None else argv
    environ = os.environ if environ is None else environ
    state, reason, veto = 'refused', None, None
    try:
        mode = preflight(argv, environ)
        # Inherited-descriptor scan before any descriptor is used.
        _refuse_unless(open_descriptors() == INHERITED, 'descriptors')
        raw, ca_data = read_credentials(environ['CREDENTIALS_DIRECTORY'])
        config = parse_config(raw, mode, own_ids=(os.getuid(), os.getgid()))
        handoff, control = _adopt(HANDOFF_FD), _adopt(CONTROL_FD)
        try:
            gate = ArbitrationGate(ARBITRATION_FD, config['arbitrationPath'])
        except (OSError, Unavailable):
            raise Refused('arbitration') from None
        key, head = read_attempt(ATTEMPT_FD)
        os.close(ATTEMPT_FD)
        handoff_peer(handoff, config['sender'])
        veto = resolve_veto_owner(mode, control, key, head)
        outcome = deliver(veto=veto, gate=gate, control=control, handoff=handoff,
                          endpoint=(config['endpoint'], config['port']), pinned=config['pinned'],
                          server_name=config['serverName'], ca_data=ca_data, budget=config['budget'],
                          response_budget=config['responseBudget'],
                          descriptors=(0, 1, 2, CONTROL_FD, ARBITRATION_FD), owner=config['owner'],
                          from_address=config['from'], app_url=config['appUrl'],
                          configuration_set=config['configurationSet'])
        state, reason = outcome['outcome'], outcome['reason']
    except Refused as error:
        state, reason = 'refused', error.reason
    except BaseException:  # noqa: BLE001 - every other failure is reported without detail
        state = 'uncertain' if veto is not None and veto.started else 'unavailable'
    # The status is computed before the diagnostic line; a broken stderr
    # cannot change it (_emit never raises).
    code = EXIT_CODES.get(state, 1)
    _emit(state, reason)
    return code


if __name__ == '__main__':
    _status = 2  # Conservative if anything above main itself ever failed.
    try:
        _status = main()
    finally:
        # No interpreter shutdown: nothing may flush late or remap the status.
        os._exit(_status)
