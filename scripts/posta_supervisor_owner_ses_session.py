"""Policy 11 lot S4b-4a: the supervisor's owner SES writer session (wiring, lab only).

The real policy 11 builds one session per generation, next to the FD34 broker
(posta_supervisor_owner_ses_pair.SupervisorOwnerSesPair). The session owns, for
the life of the generation:

- the veto owner (posta_supervisor_owner_ses_veto: ArbitrationOwner,
  AttemptLedger, VetoOwner) and its writer broker (WriterBroker);
- the fd 35 handoff receiver (posta_supervisor_owner_ses_handoff), whose
  `ready` additionally needs the kernel's sock_diag proof that the sender's
  fd 35 and the writer end are the two live ends of ONE socketpair
  (posta_unix_diag.paired_for_pid, run from the sender's netns through a pidfd
  pinned to its start time). The supervisor unit therefore needs CAP_SYS_ADMIN
  and the setns syscall (S4b-4b composes the unit);
- the FD34 relay (decision 2 of 2026-12-20): the SUPERVISOR is the FD34 peer
  of the sender (POSTA_OWNER_SES_CHANNEL_V2, the coordinator side of
  server/intake/operational-owner-ses-channel.mjs). The coordinator never
  receives the FD34 end. The relay arms the veto owner, starts the writer,
  waits until the writer broker handed fds 35, 36 and 38 over, and only then
  writes the one request frame to the sender. Like the Node coordinator did,
  it refuses a hello whose configHash is not the digest of the pinned owner
  SES config (OWNER_SES_CONFIG and its sha256 pin): nothing is armed.

Invariants
- `reconcile()` runs before READY; an attempt the crash rules of design 2.5
  cannot resolve raises, so READY is refused.
- One attempt per job, for ever (decision 5): the ledger's job claim is never
  removed, even when the attempt provably sent nothing. One job per generation:
  the relay latches before `arm()` and never re-enters, whatever happens.
- In doubt, reconcile, never re-arm: every failure after `arm()` leaves an
  outcome (live) or the records reconciliation settles at the next start.
- The session never touches the writer end of the handoff pair (the broker
  takes it from the receiver), never reads the veto control channel (only
  `VetoOwner.pump` does) and passes no test seam (`channel`, `listener`,
  `peercred`) to the modules it builds. tests/owner_ses_read_guard.py lints
  this file under the same rules as the two custody modules.
- No subprocess here: starting the writer and reading its exit status are
  bootstrap functions (`start_owner_ses_writer`, `owner_ses_writer_exit`).

Open, fail closed until later lots: the job source (`job_source`, None in
production: nothing ever arms), `pending` (True until S7 supplies notice
ingestion, so the writer is vetoed) and `coverage` ('complete' only while the
succession pin holds; witness D1-D11 / E5 narrow it).
"""
import grp
import hashlib
import json
import os
import pwd
import re
import secrets
import select
import time

ARBITRATION_PATH = '/run/posta-owner-ses-arbitration/sender.lock'
LEDGER_PATH = '/var/lib/posta-supervisor/owner-ses-attempts'
HANDOFF_SOCKET = '/run/posta-supervisor/owner-ses-handoff.sock'
WRITER_SOCKET = '/run/posta-supervisor/owner-ses-writer.sock'
HANDOFF_GROUP = 'posta-owner-ses-channel'
WRITER_UNIT = 'posta-owner-ses-writer.service'
# The writer's launcher connects to the broker socket as this account, whose unit has no supplementary
# groups (the writer verifier forbids them): the socket and the arbitration lock belong to its primary
# group, which carries the account's name (lot S4b-4b-3).
WRITER_ACCOUNT = 'posta-owner-ses-writer'
ANCHOR = '/etc/posta/intake/posta-intake-main-anchor.json'
ANCHOR_PIN = '/etc/posta/intake/posta-intake-main-anchor.sha256'
# The approved owner SES config: the same root-owned pair the sender's unit loads with LoadCredential
# (posta-owner-ses-config, posta-owner-ses-config-sha256). The hello's configHash must be its digest.
# Both are policy 11 measured sources (entry OWNER_SES_SOURCES, lot S4b-4b-1).
OWNER_SES_CONFIG = '/etc/posta/intake/posta-owner-ses-config.json'
OWNER_SES_CONFIG_PIN = '/etc/posta/intake/posta-owner-ses-config-sha256'
OWNER_SES_CONFIG_PROTOCOL = 'POSTA_OWNER_SES_CONFIG_V1'
OWNER_SES_CONFIG_KEYS = frozenset(('protocol', 'diagnostics', 'senderRoleArn'))
CHANNEL_PROTOCOL = 'POSTA_OWNER_SES_CHANNEL_V2'
HELLO_LIMIT = 1024
REQUEST_LIMIT = 5 * 1024 * 1024 + 1024
SEND_BUDGET = 5.0
EXIT_POLL = 0.1  # between two `owner_ses_writer_exit` queries after EOF on fd 36
JOB_KEYS = frozenset(('id', 'tenant', 'campaign', 'contact', 'email', 'mode', 'status', 'token', 'html', 'subject',
                      'sender', 'reply_to', 'created'))
ITEM_KEYS = frozenset(('attemptId', 'generationId', 'epochId', 'head', 'job'))
UUID = re.compile(r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}')
HEX64 = re.compile(r'[0-9a-f]{64}')
INVOCATION = re.compile(r'[0-9a-f]{32}')
IDENT = re.compile(r'[A-Za-z0-9._:-]{1,128}')


class SessionUnavailable(RuntimeError):
    pass


def _fail(reason='session'):
    raise SessionUnavailable('owner SES writer session unavailable: ' + reason)


def _encode(value):
    """The Node channel's canonical form: sorted keys, no spaces, UTF-8."""
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')


def _digest(value):
    return hashlib.sha256(_encode(value)).hexdigest()


def _unique(pairs):
    value = {}
    for name, item in pairs:
        if name in value:
            _fail('frame')
        value[name] = item
    return value


def parse_hello(line):
    """The sender's first FD34 frame: {configHash, challenge, protocol}, canonical, newline terminated."""
    if type(line) is not bytes or not 0 < len(line) <= HELLO_LIMIT or not line.endswith(b'\n'):
        _fail('hello')
    try:
        value = json.loads(line[:-1].decode('utf-8'), object_pairs_hook=_unique)
    except (ValueError, UnicodeError):
        _fail('hello')
    if (type(value) is not dict or set(value) != {'protocol', 'configHash', 'challenge'}
            or _encode(value) + b'\n' != line or value['protocol'] != CHANNEL_PROTOCOL
            or not all(isinstance(value[name], str) and HEX64.fullmatch(value[name]) for name in
                       ('configHash', 'challenge'))):
        _fail('hello')
    return value


def check_item(item):
    """One job from the job source: the reservation fields plus the job, shape only (Node checks the rest)."""
    if not (type(item) is dict and set(item) == ITEM_KEYS and type(item['job']) is dict
            and set(item['job']) == JOB_KEYS and all(type(value) is str for value in item['job'].values())
            and UUID.fullmatch(item['job']['id']) and type(item['attemptId']) is str and UUID.fullmatch(item['attemptId'])
            and item['job']['mode'] == 'ses-test'
            and all(type(item[name]) is str and IDENT.fullmatch(item[name]) for name in ('generationId', 'epochId'))
            and type(item['head']) is str and HEX64.fullmatch(item['head'])):
        _fail('job')
    return item


class OwnerSesWriterSession:
    """One generation's writer session. Built by the bootstrap; fail closed on every error."""

    def __init__(self, *, bootstrap, profile, generation, before, pin, stop, job_source=None, pending=None,
                 proc_root='/proc', clock=time.monotonic):
        veto = getattr(profile, 'owner_ses_veto_module', None)
        handoff = getattr(profile, 'owner_ses_handoff_module', None)
        diag = getattr(profile, 'owner_ses_unix_diag', None)
        if (veto is None or handoff is None or diag is None
                or getattr(profile, 'owner_ses_writer_verifier', None) is None
                or getattr(profile, 'owner_ses_pair', None) is None
                or getattr(profile, 'recovery_request_bytes', None) is not None
                or not (isinstance(before, tuple) and len(before) == 2
                        and all(isinstance(value, str) and IDENT.fullmatch(value) for value in before))
                or not IDENT.fullmatch(str(generation))
                or (job_source is not None and not callable(job_source))
                or (pending is not None and not callable(pending))):
            _fail('arguments')
        self.bootstrap, self.profile, self.pin, self.stop = bootstrap, profile, pin, stop
        self.before, self.generation = before, str(generation)
        self.pair = profile.owner_ses_pair
        self.writer_verifier = profile.owner_ses_writer_verifier
        self._job_source, self._pending_source = job_source, pending
        self._proc_root, self._clock = proc_root, clock
        self._fd34 = None
        self._buffer = b''
        self._hello = None
        self.state = 'hello'  # hello, idle, armed, dispatched, relayed, spent
        self.attempt = None
        self._item = None
        self.outcome = None
        self._writer = None  # (pid, start, InvocationID) of the dispatched writer
        self._exit_query = None  # clock of the last exit query after EOF on fd 36
        self.closed = False
        self.arbitration = self.ledger = self.owner = self.handoff = self.broker = None
        try:
            installation = self._installation()
            # The measured config must match its pin before READY: a mismatch refuses the session, hence READY.
            self._config_hash()
            self.arbitration = veto.ArbitrationOwner(ARBITRATION_PATH, before[0], group_id=self._writer_ids()[1])
            self.ledger = veto.AttemptLedger(LEDGER_PATH)
            self.owner = veto.VetoOwner(
                installation=installation, arbitration=self.arbitration, ledger=self.ledger,
                supervisor={'bootId': before[0], 'generation': self.generation, 'invocation': before[1]},
                generation_ok=self._generation_ok, sender_ok=self._sender_ok, writer_inactive=self._writer_inactive,
                writer_proof=self._writer_proof, writer_contained=self._writer_contained,
                coverage=self._coverage, pending=self._pending)
            self.handoff = handoff.HandoffReceiver(
                path=HANDOFF_SOCKET, group_id=grp.getgrnam(HANDOFF_GROUP).gr_gid, sender=self._sender,
                pair_proof=diag.paired_for_pid)
            self.broker = veto.WriterBroker(
                self.owner, path=WRITER_SOCKET, group_id=self._writer_ids()[1],
                writer_main=self._writer_main, process_start=self._process_start, writer_ids=self._writer_ids(),
                handoff=self.handoff.take_writer_end, launcher_proof=self._launcher_proof)
        except BaseException:
            self.close()
            raise

    # ----------------------------------------------------------- environment
    def _installation(self):
        """The installation the coordinator journal binds, from the pinned main anchor."""
        verifier = self.profile.release_verifier
        pin, _ = verifier._open_read(ANCHOR_PIN, 65)
        raw, _ = verifier._open_read(ANCHOR, 16384)
        if hashlib.sha256(raw).hexdigest().encode('ascii') + b'\n' != pin:
            _fail('anchor')
        try:
            value = json.loads(raw.decode('ascii'))
        except (ValueError, UnicodeError):
            _fail('anchor')
        installation = value.get('installationId') if isinstance(value, dict) else None
        if not (isinstance(installation, str) and IDENT.fullmatch(installation)):
            _fail('anchor')
        return installation

    def _config_hash(self):
        """The configHash the Node channel derives from the pinned owner SES config (digest of its canonical form).

        Both files are policy 11 measured sources (lot S4b-4b-1). They are read again now, through the same
        protected reader (root-owned, single-link regular file, not group/other writable, no symlink), and
        accepted only byte-identical to the bytes the entry captured and to the manifest digests: the value
        parsed here IS the measured content, so a file changed after measurement is refused, not used."""
        verifier = self.profile.release_verifier
        try:
            pin, _ = verifier._open_read(OWNER_SES_CONFIG_PIN, 65)
            raw, _ = verifier._open_read(OWNER_SES_CONFIG, 16384)
            sources, captured = verifier.manifest['sources'], verifier.captured
        except Exception:  # noqa: BLE001 - a missing or unreadable pin refuses the hello
            _fail('config')
        if (type(pin) is not bytes or type(raw) is not bytes or type(sources) is not dict or type(captured) is not dict
                or captured.get(OWNER_SES_CONFIG_PIN) != pin or captured.get(OWNER_SES_CONFIG) != raw
                or sources.get(OWNER_SES_CONFIG_PIN) != hashlib.sha256(pin).hexdigest()
                or sources.get(OWNER_SES_CONFIG) != hashlib.sha256(raw).hexdigest()
                or hashlib.sha256(raw).hexdigest().encode('ascii') + b'\n' != pin):
            _fail('config')
        try:
            value = json.loads(raw.decode('utf-8'), object_pairs_hook=_unique)
        except (ValueError, UnicodeError):
            _fail('config')
        if not (type(value) is dict and set(value) == OWNER_SES_CONFIG_KEYS
                and value['protocol'] == OWNER_SES_CONFIG_PROTOCOL and type(value['diagnostics']) is dict
                and type(value['senderRoleArn']) is str):
            _fail('config')
        return _digest(value)

    def _generation_ok(self):
        return (not self.stop.is_set() and self.pin.check() is True and self.bootstrap.identity() == self.before
                and not self.closed)

    def _sender(self):
        """The sender pinned by the FD34 broker: {pid, uid, gid, start}."""
        record = self.pair.record
        if self.pair.established is not True or not isinstance(record, dict):
            _fail('sender')
        owner = record['owner']
        return {'pid': owner[0], 'start': owner[1], 'uid': owner[4], 'gid': owner[5]}

    def _sender_ok(self):
        sender = self._sender()
        return (self.handoff.state == 'ready'
                and self.profile.owner_ses_verifier.verify_sender_process(sender['pid']) is True)

    def _writer_ids(self):
        entry = pwd.getpwnam(WRITER_ACCOUNT)
        return entry.pw_uid, grp.getgrnam(WRITER_ACCOUNT).gr_gid

    def _process_start(self, pid):
        with open('%s/%d/stat' % (self._proc_root, pid), 'rb') as stream:
            raw = stream.read(8192).decode('ascii')
        return int(raw[raw.rindex(')') + 2:].split()[19])

    def _writer_processes(self, uid):
        found = []
        for name in os.listdir(self._proc_root):
            if not name.isdecimal():
                continue
            try:
                with open('%s/%s/status' % (self._proc_root, name), 'rb') as stream:
                    lines = stream.read(65536).decode('ascii').splitlines()
            except (FileNotFoundError, ProcessLookupError):
                continue
            ids = [line.split()[1:] for line in lines if line.startswith('Uid:')]
            if len(ids) != 1:
                _fail('proc')
            if str(uid) in ids[0]:
                found.append(int(name))
        return found

    def _writer_contained(self, _armed=None):
        """Evidence that no writer can run: the unit is inactive and no process holds the writer uid."""
        props = self.profile._properties(WRITER_UNIT)
        uid = self._writer_ids()[0]
        if props.get('ActiveState') not in ('inactive', 'failed') or props.get('MainPID') != '0':
            return None
        if self._writer_processes(uid):
            return None
        return {'unit': WRITER_UNIT, 'activeState': props['ActiveState'], 'mainPid': 0, 'writerProcesses': 0}

    def _writer_inactive(self):
        return bool(self._writer_contained())

    def _writer_main(self):
        """(MainPID, start) of the writer unit, only under the InvocationID pinned at dispatch."""
        if self._writer is None:
            return None
        props = self.profile._properties(WRITER_UNIT)
        if props.get('InvocationID') != self._writer[2] or props.get('MainPID') != str(self._writer[0]):
            return None
        return self._writer[0], self._writer[1]

    def _launcher_proof(self, pid):
        return self.writer_verifier.verify_writer_process(pid, launcher=True) is True

    def _writer_proof(self, pid):
        sender = self._sender()
        return (self._writer is not None and pid == self._writer[0]
                and self.writer_verifier.verify_writer_process(pid) is True
                and self.writer_verifier.verify_writer_peer(pid, sender['pid']) is True)

    def _coverage(self):
        succession = getattr(self.profile, 'succession_manifest', None) is not None
        return 'complete' if succession and self.pin.check() is True else 'unknown'

    def _pending(self):
        # S7 supplies notice ingestion. Until then an unknown notice state is pending: vetoed.
        if self._pending_source is None:
            return True
        return self._pending_source() is not False

    def _start(self, attempt):
        """`VetoOwner.dispatch` callback: stage custody, start the unit, pin MainPID, start and InvocationID."""
        self.broker.stage(attempt)
        self.bootstrap.start_owner_ses_writer()
        props = self.profile._properties(WRITER_UNIT)
        main, invocation = props.get('MainPID', ''), props.get('InvocationID', '')
        if not (main.isdecimal() and int(main) > 1 and INVOCATION.fullmatch(invocation)):
            _fail('writer-start')
        pid = int(main)
        self._writer = (pid, self._process_start(pid), invocation)
        return pid

    # ------------------------------------------------------------- profile
    def writer_expected(self):
        """A writer process may exist only between dispatch and the outcome of this generation's one attempt."""
        return self.state in ('dispatched', 'relayed') and self._writer is not None

    def writer_owner(self):
        return self._writer

    def launcher_phase(self):
        return self.writer_expected() and not self.broker.acquired

    @property
    def in_attempt(self):
        return self.state in ('armed', 'dispatched', 'relayed')

    # ------------------------------------------------------------ lifecycle
    def reconcile(self):
        """Before READY: resolve every unresolved record by the crash rules, or refuse READY."""
        try:
            return self.owner.reconcile()
        except Exception as error:  # noqa: BLE001 - an unresolvable ledger refuses READY
            raise SessionUnavailable('owner SES writer session unavailable: reconcile') from error

    def poll(self, *, converged=False):
        if self.closed:
            _fail('closed')
        try:
            self.handoff.poll()
            if self.broker.poll() == 'violation' or self.broker.revoked:
                _fail('writer-broker')
            self._relay_step()
        except BaseException:
            self.owner.revoke('session')
            self.handoff.revoke('session')
            raise
        return self.state

    def _relay_step(self):
        if self._fd34 is None:
            if self.pair.established is not True:
                return
            self._fd34 = self.pair.pair[0]
        if self.state == 'hello':
            line = self._relay_recv()
            if line is not None:
                hello = parse_hello(line)
                # Latched first: unless the sender's config is the approved one, nothing is armed in this generation.
                self.state = 'spent'
                if hello['configHash'] != self._config_hash():
                    _fail('config-hash')
                self._hello = hello
                self.state = 'idle'
        elif self.state == 'idle':
            item = self._job_source() if self._job_source is not None else None
            if item is not None:
                self._begin(item)
        elif self.state == 'dispatched':
            if self._clock() >= self.attempt.deadline:
                self._expire()
            elif self.broker.acquired:
                self._relay_request()
        elif self.state == 'relayed':
            self._pump()

    def _relay_recv(self):
        """One newline-terminated frame from the sender's FD34, without blocking."""
        try:
            data = self._fd34.recv(HELLO_LIMIT + 1)
        except BlockingIOError:
            return None
        if not data:
            _fail('fd34-eof')
        self._buffer += data
        if len(self._buffer) > HELLO_LIMIT:
            _fail('fd34-frame')
        if b'\n' not in self._buffer:
            return None
        line, self._buffer = self._buffer, b''
        if line.count(b'\n') != 1 or not line.endswith(b'\n'):
            _fail('fd34-frame')
        return line

    def _send_frame(self, value, limit):
        wire = _encode(value) + b'\n'
        if len(wire) > limit:
            _fail('fd34-frame')
        until = self._clock() + SEND_BUDGET
        view = memoryview(wire)
        while view:
            if self._clock() >= until:
                _fail('fd34-send')
            try:
                sent = self._fd34.send(view)
            except BlockingIOError:
                select.select([], [self._fd34], [], 0.01)
                continue
            if sent <= 0:
                _fail('fd34-send')
            view = view[sent:]

    def _refuse_on_fd34(self):
        """The correlated refusal the Node sender expects; the generation stays spent."""
        self._send_frame({**self._hello, 'refused': True}, HELLO_LIMIT)

    def _begin(self, item):
        # The latch comes first: whatever happens below, this generation never arms again.
        self.state = 'armed'
        try:
            item = check_item(item)
            reservation = {'installationId': self.owner.installation, 'generationId': item['generationId'],
                           'epochId': item['epochId'], 'attemptId': item['attemptId'], 'jobId': item['job']['id'],
                           'head': item['head']}
            self.attempt = self.owner.arm(reservation)
        except BaseException:
            self.state = 'spent'
            self._refuse_on_fd34()
            return
        self._item = item
        try:
            self.broker.dispatch(self.attempt, self._start)
        except BaseException:
            # The veto owner wrote the outcome (refused or uncertain); never re-armed.
            self.state = 'spent'
            self.outcome = self.attempt.outcome
            self._refuse_on_fd34()
            raise
        self.state = 'dispatched'

    def _relay_request(self):
        item = self._item
        request = {**self._hello, 'requestId': secrets.token_hex(32), 'attemptId': item['attemptId'],
                   'job': item['job']}
        self.state = 'relayed'
        self._send_frame({**request, 'requestHash': _digest(request)}, REQUEST_LIMIT)
        self._item = None

    def _pump(self):
        attempt = self.attempt
        while not attempt.eof and self._clock() < attempt.deadline:
            if self.owner.pump(attempt, 0.0) == 'timeout':
                break
        if attempt.eof:
            self._exited(attempt)
        elif self._clock() >= attempt.deadline:
            self._expire()

    def _exited(self, attempt):
        """EOF on fd 36 comes when the writer closes its descriptors, before systemd reaps it: until the unit is
        inactive under the pinned InvocationID its exit is unproven. Ask again (at most every EXIT_POLL, without
        blocking: the bootstrap keeps the watchdog between polls) until proven or until the attempt section ends;
        then the outcome is written with what is proven, None (fail closed) after the deadline."""
        now = self._clock()
        if self._exit_query is not None and now < self._exit_query + EXIT_POLL and now < attempt.deadline:
            return
        self._exit_query = now
        status = self.bootstrap.owner_ses_writer_exit(self._writer[2])
        if status is not None or self._clock() >= attempt.deadline:
            self._finish(status)

    def _finish(self, exit_status):
        self.state = 'spent'
        self.outcome = self.owner.finish(self.attempt, exit_status)

    def _expire(self):
        self.owner.revoke('attempt-section')
        self._finish(None)
        _fail('attempt-section')

    def close(self):
        if self.closed:
            return
        self.closed = True
        try:
            if self.owner is not None and self.state in ('dispatched', 'relayed') and self.attempt is not None:
                # A byte may have left: the forced outcome is uncertain, never retried.
                self.owner.revoke('closed')
                try:
                    self._finish(None)
                except Exception:  # noqa: BLE001 - reconciliation settles it at the next start
                    pass
        finally:
            for part in (self.broker, self.handoff, self.ledger, self.arbitration):
                if part is not None:
                    part.close()
            self._fd34 = None
