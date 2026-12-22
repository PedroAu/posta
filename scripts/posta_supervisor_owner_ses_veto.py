"""Policy 11 lot S4b-1: the supervisor veto owner of the owner SES writer (lab only).

Wired by the real policy 11 (lot S4b-4a): posta_supervisor_owner_ses_session
builds the owner, its ledger, its arbitration descriptor and the writer broker
once per generation, runs `reconcile()` before READY, and is the only caller of
`arm()` (the supervisor relays the FD34 job, decision of 2026-12-20). This
module starts no process and runs no systemctl: starting the writer is a
callback of the caller (`dispatch(..., start)`).

Invariants (design: lot S4b, sections 2.1 to 2.5)
- ArbitrationOwner holds the ONLY descriptor of the arbitration inode in this
  process, opened once, O_RDWR. POSIX locks belong to the process and closing
  ANY descriptor of the inode drops all of them, so this module never opens
  the path a second time (no hashing, no read_protected, no inherited copy).
  `F_WRLCK` is taken only in short non-blocking sections (never F_SETLKW: the
  supervisor watchdog is 3 s). The writer holds `F_RDLCK` on its own read-only
  descriptor from the final read to its report; `F_GETLK` names its pid.
- AttemptLedger: append-only canonical JSON files created with
  O_CREAT|O_EXCL|O_NOFOLLOW and fsynced together with the directory. A record
  is never rewritten, renamed or deleted. A partial or unreadable record counts
  as present with unknown content.
- One job claim binds a job to ONE attemptId for ever: a second claim, even
  under another attemptId, fails with EEXIST and the job is refused for ever,
  even after a provably refused attempt (confirmed by the owner, 2026-12-20).
- Records in order: claim, armed, dispatched, authorized, started, outcome.
  `authorized` is durable BEFORE the HMAC authorizing answer leaves on fd 36.
- Crash rule: no `authorized` record AND the writer proven contained => the
  attempt is refused; every other case after `dispatched` is uncertain. An
  uncertain attempt is never retried, with any attemptId.
- `reconcile()` runs before the owner arms or serves anything (READY in S4b-4),
  only appends records and never re-arms or resends.

Lot S4b-3a adds WriterBroker (design 2.3 step 2): the one-shot custody of the
writer's fds 35, 36 and 38 (see its docstring). It binds one SOCK_SEQPACKET path,
never opens a path itself and starts no process; the caller's `start` callback
stages custody with `stage()` and starts the unit.

The wire is the one of tls_writer.HmacChallengeVeto (E2 challenge/answer/report
plus POSTA_OWNER_SES_WRITER_RESULT_V1), all compared in constant time.
"""
import array
import contextlib
import errno
import fcntl
import hashlib
import hmac
import json
import os
import re
import secrets
import socket
import stat
import struct
import sys
import threading
import time

PROTOCOL = 'POSTA_OWNER_SES_FIRST_WRITE_V1'
ATTEMPT_PROTOCOL = 'POSTA_OWNER_SES_WRITER_ATTEMPT_V1'
RESULT_PROTOCOL = 'POSTA_OWNER_SES_WRITER_RESULT_V1'
IDENTITY = ('installationId', 'generationId', 'epochId', 'attemptId', 'jobId')
CHALLENGE_KEYS = ('protocol', *IDENTITY, 'pid', 'nonce', 'requestSha256', 'recordSha256', 'head')
REPORT_KEYS = (*CHALLENGE_KEYS, 'result', 'sent', 'mac')
RESULT_KEYS = ('protocol', *IDENTITY, 'pid', 'nonce', 'requestSha256', 'recordSha256', 'outcome',
               'messageId', 'status', 'reason', 'mac')
REPORT_RESULTS = frozenset({'written', 'partial', 'failed', 'refused'})
REASONS = frozenset({'status', 'unparsed', 'transport', 'timeout', 'partial', 'failed'})
COVERAGE = frozenset({'complete', 'partial', 'unknown'})
HEX64 = frozenset('0123456789abcdef')
ID = re.compile(r'[A-Za-z0-9._:-]{1,128}')
MESSAGE_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,255}')
# Linux LP64 struct flock (the writer's own layout). Byte zero, process locks.
LOCK = struct.Struct('@hhqqi4x')
# One attempt section: writer budget (<= 3 s) + response budget (<= 30 s) + 5 s.
ATTEMPT_SECTION = 38.0
NOTICE_BUDGET = 3.0
NOTICE_GRACE = 1.0
STAGES = ('armed', 'dispatched', 'authorized', 'started')
_ATTEMPT_NAME = re.compile(r'attempt-([0-9a-f]{64})\.(armed|dispatched|authorized|started|outcome|reconciled)')
_JOB_NAME = re.compile(r'job-([0-9a-f]{64})\.(claim|reconciled)')
_NOTICE_NAME = re.compile(r'notice-([0-9a-f]{64})\.veto')
PIN_NAME = 'owner.installation'
F_ADD_SEALS = getattr(fcntl, 'F_ADD_SEALS', 1033)
SEALS = 0x1 | 0x2 | 0x4 | 0x8  # SEAL, SHRINK, GROW, WRITE
# Lot S4b-3a: the writer broker (fds 35, 36, 38 custody, design 2.3 step 2).
BROKER_PROTOCOL = 'POSTA_OWNER_SES_WRITER_BROKER_V1'
BROKER_SOCKET = '/run/posta-supervisor/owner-ses-writer.sock'
BROKER_FDS = (35, 36, 38)
BROKER_LIMIT = 512
BROKER_RECV_BUDGET = 1.0
PEERCRED = struct.Struct('3i')


class VetoUnavailable(RuntimeError):
    pass


class Refused(VetoUnavailable):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class LedgerUnavailable(VetoUnavailable):
    pass


class RecordExists(LedgerUnavailable):
    pass


class Unresolvable(VetoUnavailable):
    pass


def canonical(value):
    return json.dumps(value, separators=(',', ':'), ensure_ascii=True).encode('ascii')


def sign(key, value):
    return hmac.new(key, canonical(value), hashlib.sha256).hexdigest()


def _hex64(value):
    return isinstance(value, str) and len(value) == 64 and set(value) <= HEX64


def _id(value):
    return isinstance(value, str) and ID.fullmatch(value) is not None


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate key')
        result[key] = value
    return result


def strict_frame(wire):
    """A control datagram parsed only when it is exactly the canonical form."""
    try:
        value = json.loads(wire.decode('ascii'), object_pairs_hook=_unique,
                           parse_constant=lambda _name: (_ for _ in ()).throw(ValueError('constant')))
    except (UnicodeError, ValueError, AttributeError):
        return None
    if not isinstance(value, dict) or canonical(value) != wire:
        return None
    return value


def _digest(*parts):
    return hashlib.sha256(b'\0'.join(part.encode('ascii') for part in parts)).hexdigest()


def job_hash(installation, job):
    return _digest('job', installation, job)


def attempt_hash(installation, attempt):
    return _digest('attempt', installation, attempt)


def notice_hash(kind, source):
    return _digest('notice', kind, source)


# ----------------------------------------------------------------- arbitration
class ArbitrationOwner:
    """The supervisor's single descriptor of the arbitration inode.

    With group_id (production, lot S4b-4b-2) the inode is root:group_id 0640: the writer's launcher, which
    runs as that group, opens it read-only for fd 37, and no other local account can open it to hold a
    read lock (that would only deny service, never cause a send). Without group_id it is 0644."""

    def __init__(self, path, boot_id, group_id=None):
        if not (isinstance(path, str) and os.path.isabs(path) and '\0' not in path
                and isinstance(boot_id, str) and 0 < len(boot_id) <= 64
                and (group_id is None or (type(group_id) is int and group_id >= 0))):
            raise Refused('arbitration')
        mode = 0o644 if group_id is None else 0o640
        flags = os.O_RDWR | os.O_CLOEXEC | os.O_NOFOLLOW
        try:
            try:
                fd = os.open(path, flags)
            except FileNotFoundError:
                fd = os.open(path, flags | os.O_CREAT | os.O_EXCL, 0o600)
                # The supervisor unit runs with UMask=0077; the mode is set explicitly, not by the umask.
                try:
                    os.fchmod(fd, mode)
                    if group_id is not None:
                        os.fchown(fd, -1, group_id)
                except BaseException:
                    os.close(fd)
                    raise
        except OSError:
            raise Refused('arbitration') from None
        try:
            info = os.fstat(fd)
            # Exactly the expected mode (and group): never writable by others, readable by the launcher only.
            if not (stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_size == 0
                    and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == mode
                    and (group_id is None or info.st_gid == group_id)
                    and os.path.samestat(info, os.lstat(path))):
                raise Refused('arbitration')
        except BaseException:
            os.close(fd)  # The only descriptor, no lock held yet.
            raise
        self.fd, self.path, self.boot_id = fd, path, boot_id
        self.pin = (info.st_dev, info.st_ino)
        self.held = False
        # POSIX locks belong to the process: threads would silently share one. The
        # mutex makes a section exclusive among threads (held from acquire to release).
        self._mutex = threading.Lock()

    def acquire_write(self, attempts=20, pause=0.005):
        """F_WRLCK on byte 0, never blocking. Bounded retries, then False."""
        for index in range(max(1, attempts)):
            if self._mutex.acquire(blocking=False):
                try:
                    fcntl.lockf(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, 0, os.SEEK_SET)
                except OSError as error:
                    self._mutex.release()
                    if error.errno not in (errno.EAGAIN, errno.EACCES):
                        raise
                except BaseException:
                    self._mutex.release()
                    raise
                else:
                    self.held = True
                    return True
            if index + 1 < attempts:
                time.sleep(pause)
        return False

    def release(self):
        if self.held:
            try:
                fcntl.lockf(self.fd, fcntl.LOCK_UN, 1, 0, os.SEEK_SET)
            finally:
                self.held = False
                self._mutex.release()

    @contextlib.contextmanager
    def section(self, attempts=20, pause=0.005):
        if not self.acquire_write(attempts, pause):
            raise Refused('arbitration-busy')
        try:
            yield
        finally:
            self.release()

    def reader(self):
        """The F_RDLCK holder of byte 0 as (type, pid), or None when free.

        F_GETLK never reports this process's own locks, so call it outside a
        section. Linux only: the layout is the writer's."""
        if sys.platform != 'linux':
            raise VetoUnavailable('arbitration holder unavailable on this platform')
        held = LOCK.unpack(fcntl.fcntl(self.fd, fcntl.F_GETLK, LOCK.pack(fcntl.F_WRLCK, os.SEEK_SET, 0, 1, 0)))
        if held[0] == fcntl.F_UNLCK:
            return None
        return held[0], held[4]

    def intact(self):
        # lstat opens nothing: never open this inode a second time.
        info, entry = os.fstat(self.fd), os.lstat(self.path)
        return (info.st_dev, info.st_ino) == self.pin == (entry.st_dev, entry.st_ino)

    def facts(self):
        return {'bootId': self.boot_id, 'dev': self.pin[0], 'ino': self.pin[1]}

    def close(self):
        # Process shutdown only: this drops every lock.
        if self.fd is not None:
            os.close(self.fd)
            self.fd, self.held = None, False
            with contextlib.suppress(RuntimeError):
                self._mutex.release()


# --------------------------------------------------------------------- ledger
class Scan:
    def __init__(self):
        self.claims, self.job_reconciled, self.notices, self.unexpected = {}, {}, {}, []
        self.pin = None  # (present, record|None) of the durable installation pin
        self.attempts = {}  # hash -> {kind: (present, record|None)}


class AttemptLedger:
    def __init__(self, path, trace=None):
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
        try:
            self.fd = os.open(path, flags)
        except OSError:
            raise LedgerUnavailable('attempt ledger unavailable') from None
        info = os.fstat(self.fd)
        if info.st_uid != os.geteuid() or info.st_mode & 0o077:
            os.close(self.fd)
            raise LedgerUnavailable('attempt ledger unavailable')
        self.trace = trace or (lambda *_args: None)
        self._owned = False

    def lock_owner(self):
        """The owner-instance lock: flock (an open-file-description lock, not a
        POSIX lock, so it never touches the arbitration inode) on this ledger
        directory descriptor, for the life of the descriptor. A second owner on
        the same ledger is refused instead of reconciling a live attempt. flock
        twice on one open file description succeeds, so this object remembers
        that it is owned."""
        if self._owned:
            raise Refused('owner-instance')
        try:
            fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise Refused('owner-instance') from None
        self._owned = True

    def pin_installation(self, installation):
        """Pin the installation durably: the first owner exclusive-creates the pin,
        every later owner must name the same installation. Needs lock_owner first
        (no concurrent creator). An unreadable pin refuses."""
        present, record = self.read(PIN_NAME)
        if not present:
            try:
                self.write(PIN_NAME, 'installation', {'installationId': installation}, traced=False)
            except RecordExists:
                present, record = self.read(PIN_NAME)
            else:
                return
        if not (isinstance(record, dict) and record.get('installationId') == installation):
            raise Refused('installation')

    def close(self):
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None

    def exists(self, name):
        try:
            os.stat(name, dir_fd=self.fd, follow_symlinks=False)
        except FileNotFoundError:
            return False
        return True

    def write(self, name, kind, record, traced=True):
        """Exclusive create + fsync of the file and the directory. Never undone."""
        data = canonical({'v': 1, 'kind': kind, **record}) + b'\n'
        try:
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600,
                         dir_fd=self.fd)
        except FileExistsError:
            raise RecordExists(name) from None
        except OSError:
            raise LedgerUnavailable('attempt ledger requires reconciliation') from None
        try:
            try:
                if traced:
                    self.trace('created', name)
                half = len(data) // 2
                for chunk, event in ((data[:half], 'half'), (data[half:], 'written')):
                    offset = 0
                    while offset < len(chunk):
                        count = os.write(fd, chunk[offset:])
                        if count <= 0:
                            raise OSError(errno.EIO, 'short ledger write')
                        offset += count
                    if traced:
                        self.trace(event, name)
                os.fsync(fd)
            finally:
                os.close(fd)
            os.fsync(self.fd)
        except OSError:
            # Never remove a partial or uncertain record.
            raise LedgerUnavailable('attempt ledger requires reconciliation') from None
        if traced:
            self.trace('durable', name)

    def read(self, name):
        """(present, record or None). Present with None means unknown content."""
        kind = name.rsplit('.', 1)[1]
        try:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=self.fd)
        except FileNotFoundError:
            return False, None
        except OSError:
            return True, None
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_size > 65536:
                return True, None
            data = os.read(fd, info.st_size + 1)
        except OSError:
            return True, None
        finally:
            os.close(fd)
        if len(data) != info.st_size or not data.endswith(b'\n'):
            return True, None
        value = strict_frame(data[:-1])
        if value is None or value.get('v') != 1 or value.get('kind') != kind:
            return True, None
        return True, value

    def names(self):
        directory = os.open('.', os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=self.fd)
        try:
            return sorted(os.listdir(directory))
        finally:
            os.close(directory)

    def scan(self):
        found = Scan()
        for name in self.names():
            attempt, job, notice = (_ATTEMPT_NAME.fullmatch(name), _JOB_NAME.fullmatch(name),
                                    _NOTICE_NAME.fullmatch(name))
            if attempt:
                found.attempts.setdefault(attempt.group(1), {})[attempt.group(2)] = self.read(name)
            elif job and job.group(2) == 'claim':
                found.claims[job.group(1)] = self.read(name)
            elif job:
                found.job_reconciled[job.group(1)] = self.read(name)
            elif notice:
                found.notices[notice.group(1)] = self.read(name)
            elif name == PIN_NAME:
                found.pin = self.read(name)
            else:
                found.unexpected.append(name)
        return found


def _attempt_name(digest, kind):
    return 'attempt-%s.%s' % (digest, kind)


def _resolved(records):
    return any(records.get(kind, (False, None))[1] is not None for kind in ('outcome', 'reconciled'))


def _claimed_attempt(claim):
    """The attempt hash a readable claim binds, or None for an unreadable one."""
    if isinstance(claim, dict) and _id(claim.get('installationId')) and _id(claim.get('attemptId')):
        return attempt_hash(claim['installationId'], claim['attemptId'])
    return None


# ------------------------------------------------------------------ veto owner
class Attempt:
    """In-memory state of one attempt. Derived facts live in the ledger."""

    def __init__(self, identity, head, key, digest):
        self.identity, self.head, self.key, self.digest = identity, head, key, digest
        self.control = self.writer_end = None  # supervisor end, writer end (until dispatch)
        self.material_fd = None
        self.writer_pid = self.deadline = None
        self.phase = 'armed'
        self.challenge = self.report = self.result = None
        self.authorized = self.eof = False
        self.violations, self.forced = [], None
        self.outcome = None

    def close_writer_side(self):
        if self.writer_end is not None:
            self.writer_end.close()
            self.writer_end = None
        if self.material_fd is not None:
            os.close(self.material_fd)
            self.material_fd = None

    def close(self):
        self.close_writer_side()
        if self.control is not None:
            self.control.close()
            self.control = None


def _memfd_material(content):
    """A sealed memfd reopened O_RDONLY: no writable handle survives."""
    fd = os.memfd_create('posta-owner-ses-attempt', os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    try:
        if os.write(fd, content) != len(content):
            raise OSError(errno.EIO, 'short write')
        fcntl.fcntl(fd, F_ADD_SEALS, SEALS)
        return os.open('/proc/self/fd/%d' % fd, os.O_RDONLY | os.O_CLOEXEC)
    finally:
        os.close(fd)


def _seqpacket_pair():
    return socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)


class VetoOwner:
    """The supervisor side of arbitration, armed record and HMAC challenge.

    Every environment fact is injected, so the owner is testable on its own and
    wired in S4b-4: `generation_ok()`, `sender_ok()`, `writer_inactive()`
    (arming preconditions), `writer_proof(pid)` (verify_writer_process +
    verify_writer_peer), `writer_contained(armed_record_or_None)` (evidence dict
    or a falsy value), `coverage()` ('complete' only while the generation's
    succession pin holds), `pending()` (an unrecorded notice exists). All are
    required: there is no permissive default."""

    def __init__(self, *, installation, arbitration, ledger, supervisor, generation_ok, sender_ok, writer_inactive,
                 writer_proof, writer_contained, coverage, pending, material=None, channel=None, trace=None,
                 clock=time.monotonic):
        _require(_id(installation))
        _require(isinstance(arbitration, ArbitrationOwner) or hasattr(arbitration, 'section'))
        _require(isinstance(supervisor, dict) and sorted(supervisor) == ['bootId', 'generation', 'invocation']
                 and all(_id(value) for value in supervisor.values()))
        ledger.lock_owner()  # One owner per ledger for the life of this object.
        ledger.pin_installation(installation)  # Durable: the hashes bind the installation.
        self.installation = installation  # Pinned: the job and attempt hashes bind it.
        self.arbitration, self.ledger, self.supervisor = arbitration, ledger, dict(supervisor)
        self._generation_ok, self._sender_ok, self._writer_inactive = generation_ok, sender_ok, writer_inactive
        self._writer_proof, self._writer_contained = writer_proof, writer_contained
        self._coverage, self._pending = coverage, pending
        self._material = material or _memfd_material
        self._channel = channel or _seqpacket_pair
        self._trace = trace or (lambda *_args: None)
        self._clock = clock
        self._nonces = set()
        self._pending_notices = set()
        self._active = None
        self.reconciled = self.revoked = self.spent = False

    # --------------------------------------------------- writer broker support
    def dispatched_attempt(self):
        """The attempt a writer may acquire descriptors for: DISPATCHED, live, not revoked."""
        attempt = self._active
        if attempt is None or attempt.phase != 'dispatched' or self.revoked or self.spent:
            return None
        return attempt

    def revoke(self, reason):
        """Fail the generation closed: no more arming, and an attempt in flight
        can only end `uncertain` (`forced`) because a byte may have left."""
        self.revoked = True
        if self._active is not None and self._active.forced is None:
            self._active.forced = reason

    # ------------------------------------------------------------ reconcile
    def reconcile(self):
        """Resolve every unresolved record by appending. Runs before anything else.

        Raises Unresolvable when a record cannot be resolved by the crash
        rules (the caller then refuses READY)."""
        if self._active is not None:
            raise Unresolvable('an attempt is in flight')
        with self.arbitration.section():
            return self._reconcile()

    def _reconcile(self):
        scan = self.ledger.scan()
        if scan.unexpected:
            raise Unresolvable('unexpected ledger entry')
        resolutions = []
        armed_jobs = {job_hash(armed['installationId'], armed['jobId'])
                      for records in scan.attempts.values()
                      for armed in [records.get('armed', (False, None))[1]]
                      if isinstance(armed, dict) and _id(armed.get('installationId')) and _id(armed.get('jobId'))}
        known_attempts = set()
        for job, (present, claim) in sorted(scan.claims.items()):
            if _claimed_attempt(claim) is not None:
                known_attempts.add(_claimed_attempt(claim))
                continue
            if _resolved({'reconciled': scan.job_reconciled.get(job, (False, None))}):
                continue
            if scan.job_reconciled.get(job, (False, None))[0]:
                raise Unresolvable('job reconciliation record unreadable')
            if job in armed_jobs:  # An armed record exists: never-armed would be a guess.
                verdict = ('uncertain', 'claim-unreadable-armed')
            else:
                verdict = ('refused', 'never-armed')
            self.ledger.write('job-%s.reconciled' % job, 'reconciled',
                              {'jobHash': job, 'outcome': verdict[0], 'reason': verdict[1],
                               'evidence': {'claim': 'unreadable'}})
            resolutions.append((job, *verdict))
        for digest in sorted({*scan.attempts, *known_attempts}):
            records = scan.attempts.get(digest, {})
            if _resolved(records):
                continue
            if records.get('reconciled', (False, None))[0]:
                raise Unresolvable('attempt reconciliation record unreadable')
            outcome, reason, evidence = self._decide(records)
            kind = 'reconciled' if records.get('outcome', (False, None))[0] else 'outcome'
            self.ledger.write(_attempt_name(digest, kind), kind,
                              {'attemptHash': digest, 'outcome': outcome, 'reason': reason, 'evidence': evidence,
                               'by': 'reconcile'})
            resolutions.append((digest, outcome, reason))
        self.reconciled = True
        return resolutions

    def _decide(self, records):
        stage = None
        for name in STAGES:
            if records.get(name, (False, None))[0]:
                stage = name
        if stage is None:
            return 'refused', 'never-armed', {'stage': 'claim'}
        if stage == 'armed':
            return 'refused', 'never-dispatched', {'stage': stage}
        if stage == 'dispatched':
            evidence = self._contained(records.get('armed', (False, None))[1])
            if evidence:
                return 'refused', 'never-authorized', {'stage': stage, 'containment': evidence}
            return 'uncertain', 'containment-unproven', {'stage': stage}
        if stage == 'authorized':
            return 'uncertain', 'authorized-no-report', {'stage': stage}
        return 'uncertain', 'started-no-result', {'stage': stage}

    def _contained(self, armed):
        try:
            evidence = self._writer_contained(armed)
        except Exception:  # noqa: BLE001 - containment unproven is the safe answer
            return None
        if not (isinstance(evidence, dict) and evidence):
            return None
        try:
            canonical(evidence)
        except (TypeError, ValueError):
            return {'evidence': 'invalid'}
        return evidence

    # ------------------------------------------------------------------ arm
    def arm(self, reservation):
        """Claim the job and write the armed record. Returns an Attempt in ARMED."""
        if not self.reconciled:
            raise Refused('not-reconciled')
        if self.spent:
            raise Refused('generation-spent')
        if self.revoked:
            raise Refused('revoked')
        if self._active is not None:
            raise Refused('busy')
        if not (isinstance(reservation, dict) and sorted(reservation) == sorted((*IDENTITY, 'head'))
                and all(_id(reservation[name]) for name in IDENTITY) and _hex64(reservation['head'])):
            raise Refused('reservation')
        identity = {name: reservation[name] for name in IDENTITY}
        if identity['installationId'] != self.installation:
            raise Refused('installation')
        key = secrets.token_bytes(32)
        digest = attempt_hash(identity['installationId'], identity['attemptId'])
        job = job_hash(identity['installationId'], identity['jobId'])
        with self.arbitration.section():
            self._preconditions(identity, digest, job)
            facts = self.arbitration.facts()
            try:
                self.ledger.write('job-%s.claim' % job, 'claim',
                                  {'installationId': identity['installationId'], 'jobId': identity['jobId'],
                                   'attemptId': identity['attemptId']})
            except RecordExists:
                raise Refused('job-claimed') from None
            try:
                self.ledger.write(_attempt_name(digest, 'armed'), 'armed',
                                  {**identity, 'head': reservation['head'], 'supervisor': self.supervisor,
                                   'arbitration': facts, 'keySha256': hashlib.sha256(key).hexdigest()})
            except VetoUnavailable:
                self.revoked = True  # The claim stands; reconciliation settles it.
                raise
        attempt = Attempt(identity, reservation['head'], key, digest)
        self._active = attempt
        self._trace('armed', attempt)
        try:
            attempt.control, attempt.writer_end = self._channel()
            attempt.material_fd = self._material(canonical({'protocol': ATTEMPT_PROTOCOL, 'key': key.hex(),
                                                            'head': reservation['head']}))
        except BaseException:
            attempt.close()
            self._settle(attempt, 'refused', 'never-dispatched', {'stage': 'armed'})
            raise Refused('attempt-material') from None
        return attempt

    def _preconditions(self, identity, digest, job):
        scan = self.ledger.scan()
        if scan.unexpected:
            raise Refused('unexpected-entry')
        if any(not _resolved(records) for records in scan.attempts.values()):
            raise Refused('unresolved-attempt')
        for records in (*scan.attempts.values(), *({'reconciled': value} for value in scan.job_reconciled.values())):
            for kind in ('outcome', 'reconciled'):
                present, record = records.get(kind, (False, None))
                # Only a provably refused attempt leaves the ledger free: any other
                # outcome, known or not, counts as a send.
                if present and not (isinstance(record, dict) and record.get('outcome') == 'refused'):
                    raise Refused('ledger-has-send')
        for claimed, (_present, claim) in scan.claims.items():
            if _claimed_attempt(claim) is not None:
                # A readable claim whose attempt left no record is an orphan.
                orphan = _claimed_attempt(claim) not in scan.attempts
            else:
                orphan = not _resolved({'reconciled': scan.job_reconciled.get(claimed, (False, None))})
            if orphan:
                raise Refused('unresolved-attempt')
        if scan.notices or self._pending_notices:
            raise Refused('notice-veto')
        if self.ledger.exists('job-%s.claim' % job):
            raise Refused('job-claimed')
        if digest in scan.attempts:
            raise Refused('attempt-claimed')
        if not self.arbitration.intact():
            raise Refused('arbitration')
        for records in scan.attempts.values():
            armed = records.get('armed', (False, None))[1]
            other = armed.get('arbitration') if isinstance(armed, dict) else None
            if (isinstance(other, dict) and other.get('bootId') == self.arbitration.boot_id
                    and (other.get('dev'), other.get('ino')) != self.arbitration.pin):
                raise Refused('arbitration')
        if not _checked(self._generation_ok):
            raise Refused('generation-pin')
        if not _checked(self._sender_ok):
            raise Refused('sender-pin')
        if not _checked(self._writer_inactive):
            raise Refused('writer-active')

    # -------------------------------------------------------------- dispatch
    def dispatch(self, attempt, start, section=ATTEMPT_SECTION):
        """Write `dispatched`, then call `start(attempt)` (which must return the
        writer pid and consume attempt.writer_end / attempt.material_fd). The
        owner's own copies are closed afterwards."""
        _require(attempt is self._active and attempt.phase == 'armed')
        if self._resolved_on_disk(attempt.digest):
            self._abandon(attempt)
            raise Refused('already-resolved')
        try:
            self.ledger.write(_attempt_name(attempt.digest, 'dispatched'), 'dispatched', dict(attempt.identity))
        except Exception:
            # Nothing started and the record may exist: reconciliation settles it.
            self._abandon(attempt)
            raise
        attempt.phase = 'dispatched'
        self._trace('dispatched-record', attempt)
        try:
            pid = start(attempt)
            _require(type(pid) is int and pid > 1)
        except BaseException:
            attempt.close()
            self._settle(attempt, *self._failed_start(attempt))
            raise
        finally:
            attempt.close_writer_side()
        attempt.writer_pid, attempt.deadline = pid, self._clock() + section
        self._trace('dispatched', attempt)

    def _resolved_on_disk(self, digest):
        return any(self.ledger.exists(_attempt_name(digest, kind)) for kind in ('outcome', 'reconciled'))

    def _abandon(self, attempt):
        """Drop an attempt that can no longer be served. Writes nothing; no more arming."""
        attempt.key = None
        attempt.close()
        self._active, self.spent, self.revoked = None, True, True

    def _failed_start(self, attempt):
        armed = {**attempt.identity, 'head': attempt.head}
        evidence = self._contained(armed)
        if evidence:
            return 'refused', 'never-authorized', {'stage': 'dispatched', 'containment': evidence}
        return 'uncertain', 'containment-unproven', {'stage': 'dispatched'}

    # ----------------------------------------------------------------- pump
    def pump(self, attempt, timeout=0.0):
        """Handle at most one datagram from the writer. Returns the event."""
        _require(attempt is self._active and attempt.control is not None)
        if attempt.eof:
            return 'eof'
        attempt.control.settimeout(timeout)
        try:
            wire = attempt.control.recv(65536)
        except socket.timeout:
            return 'timeout'
        except BlockingIOError:
            return 'timeout'
        except ConnectionError:
            wire = b''
        if not wire:
            attempt.eof = True
            return 'eof'
        if len(wire) >= 65536:
            attempt.violations.append('oversize')
            return 'violation'
        value = strict_frame(wire)
        keys = tuple(value) if value is not None else ()
        if keys == CHALLENGE_KEYS:
            return self._on_challenge(attempt, value)
        if keys == REPORT_KEYS:
            return self._on_report(attempt, value)
        if keys == RESULT_KEYS:
            return self._on_result(attempt, value)
        attempt.violations.append('frame')
        return 'violation'

    def _observation(self, attempt):
        notices = bool(self.ledger.scan().notices) or bool(self._pending_notices) or self.revoked
        veto = notices or attempt.forced is not None
        try:
            pending = bool(self._pending()) or bool(self._pending_notices)
        except Exception:  # noqa: BLE001 - unknown means pending
            pending = True
        try:
            coverage = self._coverage()
        except Exception:  # noqa: BLE001
            coverage = 'unknown'
        return (coverage if coverage in COVERAGE else 'unknown'), pending, veto

    def _on_challenge(self, attempt, challenge):
        if (challenge['protocol'] != PROTOCOL or attempt.phase != 'dispatched'
                or not all(isinstance(challenge[name], str) for name in (*IDENTITY, 'nonce', 'requestSha256',
                                                                         'recordSha256', 'head'))
                or type(challenge['pid']) is not int):
            attempt.violations.append('challenge')
            return 'violation'
        attempt.phase = 'challenged'
        sound = (all(challenge[name] == attempt.identity[name] for name in IDENTITY)
                 and challenge['head'] == attempt.head and challenge['pid'] == attempt.writer_pid
                 and _hex64(challenge['nonce']) and _hex64(challenge['requestSha256'])
                 and _hex64(challenge['recordSha256']) and challenge['nonce'] not in self._nonces
                 and not self.revoked and self._clock() < attempt.deadline
                 and not self._resolved_on_disk(attempt.digest))
        self._nonces.add(challenge['nonce'])
        attempt.challenge = dict(challenge)
        if sound:
            try:
                holder = self.arbitration.reader()
                sound = holder == (fcntl.F_RDLCK, attempt.writer_pid) and _checked(
                    lambda: self._writer_proof(attempt.writer_pid))
            except (OSError, VetoUnavailable):
                sound = False
        coverage, pending, veto = self._observation(attempt)
        clear = sound and coverage == 'complete' and not pending and not veto
        if clear:
            # Write ahead: a byte may leave only after this record is durable.
            try:
                self.ledger.write(_attempt_name(attempt.digest, 'authorized'), 'authorized',
                                  {**attempt.identity, 'writerPid': attempt.writer_pid, 'nonce': challenge['nonce'],
                                   'challengeSha256': hashlib.sha256(canonical(challenge)).hexdigest()})
            except VetoUnavailable:
                clear = False
                attempt.authorized = self.ledger.exists(_attempt_name(attempt.digest, 'authorized'))
            else:
                attempt.authorized = True
                self._trace('authorized', attempt)
        answer = {**challenge, 'coverage': coverage, 'pending': pending, 'veto': not clear}
        if clear:
            answer['coverage'], answer['pending'] = 'complete', False
        try:
            attempt.control.settimeout(1.0)
            wire = canonical({**answer, 'mac': sign(attempt.key, answer)})
            attempt.control.send(wire)
        except OSError:
            attempt.violations.append('answer-not-sent')
            return 'answer-failed'
        self._trace('answered' if clear else 'vetoed', attempt)
        return 'answered' if clear else 'vetoed'

    def _signed(self, attempt, value, keys):
        body = {name: value[name] for name in keys[:-1]}
        return hmac.compare_digest(value['mac'].encode('ascii', 'replace') if isinstance(value['mac'], str) else b'',
                                   sign(attempt.key, body).encode('ascii'))

    def _bound(self, attempt, value):
        challenge = attempt.challenge
        return challenge is not None and all(value[name] == challenge[name] for name in (
            *IDENTITY, 'pid', 'nonce', 'requestSha256', 'recordSha256'))

    def _on_report(self, attempt, report):
        if (attempt.report is not None or attempt.phase != 'challenged' or not self._signed(attempt, report, REPORT_KEYS)
                or not all(report[name] == attempt.challenge[name] for name in CHALLENGE_KEYS)
                or report['result'] not in REPORT_RESULTS or type(report['sent']) is not int or report['sent'] < 0):
            attempt.violations.append('report')
            return 'violation'
        if report['result'] == 'refused' and report['sent'] != 0:
            attempt.violations.append('refused-with-sent')
            return 'violation'
        attempt.report, attempt.phase = report, 'reported'
        if report['result'] == 'refused':
            return 'report-refused'
        if not attempt.authorized:
            attempt.violations.append('report-without-authorization')
            return 'violation'
        try:
            self.ledger.write(_attempt_name(attempt.digest, 'started'), 'started',
                              {**attempt.identity, 'nonce': report['nonce'], 'result': report['result'],
                               'sent': report['sent']})
        except VetoUnavailable:
            attempt.violations.append('started-not-durable')
            return 'violation'
        self._trace('started', attempt)
        return 'report'

    def _on_result(self, attempt, frame):
        kind, message, reason, status = frame['outcome'], frame['messageId'], frame['reason'], frame['status']
        if (attempt.result is not None or attempt.report is None or attempt.report['result'] == 'refused'
                or not self._signed(attempt, frame, RESULT_KEYS) or frame['protocol'] != RESULT_PROTOCOL
                or not self._bound(attempt, frame)
                or not ((kind == 'accepted' and isinstance(message, str) and MESSAGE_ID.fullmatch(message)
                         and reason is None)
                        or (kind == 'uncertain' and message is None and reason in REASONS))
                or not (status is None or (type(status) is int and 0 <= status < 1000))):
            attempt.violations.append('result')
            return 'violation'
        attempt.result = frame
        return 'result'

    # ---------------------------------------------------------------- finish
    def run(self, attempt, wait_exit, step=0.2):
        """Pump until EOF or the attempt section expires, then finish."""
        while not attempt.eof and self._clock() < attempt.deadline:
            self.pump(attempt, step)
        return self.finish(attempt, wait_exit())

    def finish(self, attempt, exit_status):
        """Write the one outcome. `exit_status`: the writer exit code, a negative
        signal number, or None when unknown."""
        _require(attempt is self._active)
        outcome = self._outcome(attempt, exit_status)
        return self._settle(attempt, *outcome)

    def _outcome(self, attempt, exit_status):
        authorized = attempt.authorized or self.ledger.exists(_attempt_name(attempt.digest, 'authorized'))
        if attempt.forced is not None:
            return 'uncertain', attempt.forced, {'stage': 'in-flight'}
        if not authorized:
            if 'refused-with-sent' in attempt.violations:
                return 'uncertain', 'protocol-violation', {'stage': 'dispatched', 'violations': ['refused-with-sent']}
            if attempt.report is not None and attempt.report['result'] != 'refused' or attempt.result is not None:
                return 'uncertain', 'unexpected-report', {'stage': 'dispatched'}
            evidence = self._contained({**attempt.identity, 'head': attempt.head})
            if evidence:
                return 'refused', 'never-authorized', {'stage': 'dispatched', 'containment': evidence,
                                                       'exit': exit_status}
            return 'uncertain', 'containment-unproven', {'stage': 'dispatched', 'exit': exit_status}
        evidence = {'stage': 'authorized', 'exit': exit_status}
        report, frame = attempt.report, attempt.result
        if attempt.violations:
            return 'uncertain', 'protocol-violation', {**evidence, 'violations': sorted(set(attempt.violations))}
        if report is None:
            return 'uncertain', 'authorized-no-report', evidence
        if report['result'] == 'refused':
            return 'uncertain', 'authorized-refused', evidence
        if frame is None:
            return 'uncertain', 'started-no-result', {**evidence, 'stage': 'started'}
        evidence = {'stage': 'started', 'exit': exit_status}
        if frame['outcome'] == 'accepted' and exit_status == 0 and report['result'] == 'written':
            return 'accepted', None, {**evidence, 'messageId': frame['messageId'], 'status': frame['status']}
        if frame['outcome'] == 'uncertain' and exit_status == 2:
            return 'uncertain', 'writer-' + frame['reason'], evidence
        return 'uncertain', 'exit-mismatch', evidence

    def _settle(self, attempt, outcome, reason, evidence):
        record = {**attempt.identity, 'outcome': outcome, 'reason': reason, 'evidence': evidence, 'by': 'live'}
        try:
            self.ledger.write(_attempt_name(attempt.digest, 'outcome'), 'outcome', record)
        finally:
            attempt.key = None  # The key is discarded after the outcome.
            attempt.close()
            attempt.outcome = {'outcome': outcome, 'reason': reason}
            self._active, self.spent = None, True
        self._trace('outcome', attempt)
        return attempt.outcome

    # --------------------------------------------------------------- notices
    def record_notice(self, kind, source, budget=NOTICE_BUDGET, grace=NOTICE_GRACE):
        """Durable veto for the owner address. Takes F_WRLCK without blocking and
        retries until `budget + grace`; on expiry writes the veto with
        order=unknown WITHOUT the lock, revokes the generation and leaves any
        in-flight attempt uncertain. Returns 'locked', 'unknown-order' or 'known'."""
        digest = None
        try:
            _require(_id(kind) and _id(source))
            digest = notice_hash(kind, source)
            name = 'notice-%s.veto' % digest
            self._pending_notices.add(digest)
            return self._record_notice(name, kind, source, budget, grace)
        except Exception:
            # The veto could not be made durable: the generation must not go on.
            self.revoked = True
            if self._active is not None and self._active.forced is None:
                self._active.forced = 'notice-unrecorded'
            raise
        finally:
            if digest is not None:
                self._pending_notices.discard(digest)

    def _record_notice(self, name, kind, source, budget, grace):
        deadline = self._clock() + budget + grace
        while True:
            if self.arbitration.acquire_write(attempts=1):
                try:
                    self.ledger.write(name, 'veto', {'noticeKind': kind, 'source': source, 'order': 'locked'})
                except RecordExists:
                    return 'known'
                finally:
                    self.arbitration.release()
                return 'locked'
            if self._clock() >= deadline:
                break
            time.sleep(0.01)
        self.revoked = True
        if self._active is not None and self._active.forced is None:
            self._active.forced = 'notice-unknown-order'
        try:
            self.ledger.write(name, 'veto', {'noticeKind': kind, 'source': source, 'order': 'unknown'})
        except RecordExists:
            return 'known'
        return 'unknown-order'


# ------------------------------------------------------------- writer broker
def _so_peercred(sock):
    return PEERCRED.unpack(sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, PEERCRED.size))


class WriterBroker:
    """Hands the writer its fds 35, 36 and 38 once, then holds none of them.

    The writer unit's launcher connects to a root-owned SOCK_SEQPACKET socket.
    The broker answers only when SO_PEERCRED names the pinned writer MainPID
    (same pid as the attempt's dispatched writer, writer uid/gid, unchanged
    start time), the owner has an attempt in DISPATCHED and no acquisition
    happened before in this generation. It sends [writer end of the handoff
    pair, control end of the veto channel, attempt material] with ONE
    SCM_RIGHTS, closes its own copies of all three, and only then replies
    `ready`. A second connection, a connection in any other state, a wrong peer
    or a malformed request revokes the generation and never sends a descriptor.

    Injected environment facts (all required, no permissive default):
    `writer_main()` -> (pid, start) of the unit's MainPID; `process_start(pid)`;
    `writer_ids` -> (uid, gid); `handoff()` -> the writer end socket the
    handoff receiver gives up (`HandoffReceiver.take_writer_end`).

    Custody is bound to the staged attempt: if the dispatch that staged it
    failed, or the dispatched attempt is no longer the staged one, the three
    descriptors are closed and the generation is revoked. A caller that starts
    the writer through `WriterBroker.dispatch` gets this immediately when the
    dispatch fails; a caller that calls `VetoOwner.dispatch` directly gets it
    at the next `poll`, or at `close()` if nothing polls again.

    S4b-4a: `launcher_proof(pid)` (required; in production
    `verify_writer_process(pid, launcher=True)`) must answer True between the
    second `_pinned` and the `sendmsg`. The systemd InvocationID is pinned by the
    caller's `writer_main()`, which answers only for the InvocationID recorded
    when the unit was started (posta_supervisor_owner_ses_session). The session
    revokes the owner and the receiver together on any failure."""

    def __init__(self, owner, *, path=BROKER_SOCKET, group_id=None, writer_main, process_start, writer_ids,
                 handoff, launcher_proof, trace=None, listener=None, peercred=None):
        """`listener` and `peercred` are host-test seams (an already listening
        socket; a SO_PEERCRED stand-in): the production path binds `path`."""
        _require(isinstance(owner, VetoOwner) and callable(writer_main) and callable(process_start)
                 and callable(handoff) and callable(launcher_proof) and isinstance(path, str) and os.path.isabs(path) and '\0' not in path
                 and isinstance(writer_ids, tuple) and len(writer_ids) == 2
                 and all(type(value) is int and value > 0 for value in writer_ids))
        self.owner, self.path = owner, path
        self._writer_main, self._process_start = writer_main, process_start
        self._writer_ids, self._handoff = writer_ids, handoff
        self._launcher_proof = launcher_proof
        self._trace = trace or (lambda *_args: None)
        self._held = None  # [handoff end socket, control fd, material fd] until transferred
        self._staged = None  # the attempt `_held` was taken for
        self.connections = 0
        self.acquired = False
        self.revoked = False
        self.closed = False
        self._peercred = peercred or _so_peercred
        if listener is not None:
            self._identity, self.listener = None, listener
            return
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET | socket.SOCK_CLOEXEC)
        try:
            # A residual socket from an earlier generation is never removed here.
            listener.bind(path)
            if group_id is not None:
                os.chown(path, 0, group_id)
            os.chmod(path, 0o660)
            info = os.lstat(path)
            self._identity = (info.st_dev, info.st_ino)
            listener.listen(1)
            listener.setblocking(False)
            self.listener = listener
        except BaseException:
            listener.close()
            raise

    # ---------------------------------------------------------------- custody
    @property
    def held(self):
        """Descriptor numbers the supervisor still holds for the writer (none after transfer)."""
        if self._held is None:
            return ()
        return (self._held[0].fileno(), self._held[1], self._held[2])

    def stage(self, attempt):
        """Take custody of the three fds. Call from the `start` callback of
        `VetoOwner.dispatch`, before it closes the owner's own copies."""
        _require(not self.closed and not self.revoked and self._held is None and not self.acquired
                 and attempt is self.owner.dispatched_attempt()
                 and attempt.writer_end is not None and attempt.material_fd is not None)
        end = self._handoff()
        control = material = -1
        try:
            _require(isinstance(end, socket.socket) and end.fileno() >= 0)
            control = os.dup(attempt.writer_end.fileno())
            material = os.dup(attempt.material_fd)
        except BaseException:
            for descriptor in (control, material):
                if descriptor >= 0:
                    os.close(descriptor)
            if isinstance(end, socket.socket):
                end.close()
            raise
        self._held = [end, control, material]
        self._staged = attempt
        self._trace('staged')

    def _release(self):
        held, self._held, self._staged = self._held, None, None
        if held is not None:
            held[0].close()
            os.close(held[1])
            os.close(held[2])

    def _stale(self):
        """Custody is held for an attempt that is no longer the dispatched one."""
        return self._held is not None and self.owner.dispatched_attempt() is not self._staged

    def dispatch(self, attempt, start, section=ATTEMPT_SECTION):
        """`VetoOwner.dispatch`, plus: when it fails after `stage()` took custody, the
        stale descriptors are closed and the generation revoked before the error
        propagates, not at the next `poll`."""
        try:
            return self.owner.dispatch(attempt, start, section)
        except BaseException:
            if self._stale():
                self._violation('stale-attempt')
            raise

    def _violation(self, reason):
        self.revoked = True
        self._release()
        self.owner.revoke('writer-broker-' + reason)
        self._trace('violation', reason)

    # ------------------------------------------------------------------- poll
    def poll(self):
        """Serve at most one connection without blocking. Returns the event."""
        if self.closed or self.listener is None:
            return 'closed'
        if self._stale():
            # The dispatch that staged these descriptors failed or moved on: nothing may be acquired.
            self._violation('stale-attempt')
            return 'violation'
        try:
            peer_channel, _ = self.listener.accept()
        except BlockingIOError:
            return 'idle'
        with peer_channel:
            self.connections += 1
            try:
                return self._serve(peer_channel)
            except Exception:  # noqa: BLE001 - any failure revokes; no descriptor is sent after it
                if not self.revoked:
                    self._violation('error')
                return 'violation'

    def _pinned(self, peer):
        main = self._writer_main()
        attempt = self.owner.dispatched_attempt()
        return (attempt is not None and isinstance(main, tuple) and len(main) == 2
                and peer[0] == main[0] == attempt.writer_pid and (peer[1], peer[2]) == self._writer_ids
                and self._process_start(peer[0]) == main[1])

    def _serve(self, peer_channel):
        if self.connections > 1 or self.acquired:
            self._violation('second-connection')
            return 'violation'
        if self._held is None or self.owner.dispatched_attempt() is None:
            self._violation('not-dispatched')
            return 'violation'
        if self.owner.dispatched_attempt() is not self._staged:
            self._violation('stale-attempt')
            return 'violation'
        peer = self._peercred(peer_channel)
        if not self._pinned(peer):
            self._violation('peer')
            return 'violation'
        peer_channel.settimeout(BROKER_RECV_BUDGET)
        try:
            wire = peer_channel.recv(BROKER_LIMIT + 1)
        except OSError:
            wire = b''
        if wire != canonical({'op': 'acquire', 'protocol': BROKER_PROTOCOL, 'role': 'writer'}):
            self._violation('request')
            return 'violation'
        if not self._pinned(peer):  # Unchanged around the read: a recycled pid is refused.
            self._violation('peer')
            return 'violation'
        if not _checked(lambda: self._launcher_proof(peer[0])):
            self._violation('launcher')
            return 'violation'
        # One acquisition per generation, latched before any descriptor leaves.
        self.acquired = True
        held, self._held = self._held, None
        numbers = [held[0].fileno(), held[1], held[2]]
        try:
            frame = canonical({'fds': list(BROKER_FDS), 'op': 'descriptors', 'protocol': BROKER_PROTOCOL})
            sent = peer_channel.sendmsg([frame], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', numbers))])
            self._trace('sent')
        finally:
            # Zero copies stay here, whether or not the send worked.
            held[0].close()
            os.close(held[1])
            os.close(held[2])
        self._trace('closed')
        if sent != len(frame):
            self._violation('transfer')
            return 'violation'
        self._trace('ready')
        peer_channel.send(canonical({'op': 'ready', 'protocol': BROKER_PROTOCOL}))
        return 'acquired'

    def close(self):
        if self.closed:
            return
        self.closed = True
        self._release()
        if self.listener is not None:
            self.listener.close()
            self.listener = None
            if self._identity is not None:
                try:
                    info = os.lstat(self.path)
                    if (info.st_dev, info.st_ino) == self._identity:
                        os.unlink(self.path)
                except FileNotFoundError:
                    pass


def _require(ok):
    if not ok:
        raise VetoUnavailable('owner SES veto unavailable')


def _checked(check):
    try:
        return check() is True
    except Exception:  # noqa: BLE001 - an unanswerable check is a refusal
        return False
