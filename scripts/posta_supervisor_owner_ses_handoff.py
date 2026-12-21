"""Policy 11 lot S4b-3a: supervisor side of the fd 35 handoff (broker V2, lab only).

Wired by the real policy 11 (lot S4b-4a): posta_supervisor_owner_ses_session
builds one receiver per generation. It only receives the writer end of the
handoff pair from the sender and keeps it until the writer broker takes it
(`take_writer_end()`).

Protocol POSTA_SUPERVISOR_OWNER_SES_PAIR_V2, one connection per generation, one
SOCK_SEQPACKET datagram per message, canonical JSON (sorted keys, no spaces):

    sender -> supervisor  handoff  {fd, nodeInode, op, protocol, role, writerInode}
                                   plus exactly one SCM_RIGHTS descriptor
    sender -> supervisor  closed   {op, protocol, role}   (sent after the sender
                                   closed its own copy of the writer end)
    supervisor -> sender  ready    {op, protocol, role, session}

Checks, all against the sender pinned by the caller (`sender()` returns pid,
uid, gid and start time): the connection and BOTH the received end must carry
the sender's SO_PEERCRED (a socketpair names its creator on both ends, so an
end the sender did not create is refused), the pid start time must be unchanged
(a recycled pid is refused), the Node end must be the only descriptor of its
inode in the sender and sit at fd 35, the writer end must be listed in the
sender's network namespace and must exist nowhere in the sender after `closed`,
and the kernel must confirm that the Node end and the writer end are the two
live ends of ONE socketpair (`pair_proof(node, writer, pid, start)`, in
production posta_unix_diag.paired_for_pid from the sender's netns; this needs
CAP_SYS_ADMIN and the setns syscall in the supervisor unit).
Any violation, a duplicate, an out-of-order message, a second connection or the
deadline revokes the handoff: the held end is shut down and closed, `ready` is
never sent, and the receiver stays revoked.

Custody: the supervisor holds the writer end from `handoff` until the writer
broker takes it. This module never calls recv/recvmsg on that end (a structural
lint test, tests/owner_ses_read_guard.py, catches accidental reads; it is not a
sandbox): only the control connection is read.
"""
import array
import json
import os
import secrets
import socket
import stat
import struct
import time

PROTOCOL = 'POSTA_SUPERVISOR_OWNER_SES_PAIR_V2'
DIRECTORY = '/run/posta-supervisor'
SOCKET = DIRECTORY + '/owner-ses-handoff.sock'
GROUP = 'posta-owner-ses-channel'
HANDOFF_FD = 35
LIMIT = 4096
ROLE = 'sender'
DEADLINE = 20.0
PEERCRED = struct.Struct('3i')
try:
    CLOEXEC = socket.MSG_CMSG_CLOEXEC
except AttributeError:  # not Linux: host tests only
    CLOEXEC = 0


class HandoffRefused(RuntimeError):
    pass


def _fail(reason='handoff'):
    raise HandoffRefused(reason)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii')


def _pairs(items):
    value = {}
    for name, item in items:
        if name in value:
            _fail('frame')
        value[name] = item
    return value


def parse(raw):
    if type(raw) is not bytes or not 0 < len(raw) <= LIMIT:
        _fail('frame')
    try:
        value = json.loads(raw.decode('ascii'), object_pairs_hook=_pairs, parse_constant=lambda _: _fail('frame'))
    except (ValueError, UnicodeError):
        _fail('frame')
    if type(value) is not dict or canonical(value) != raw:
        _fail('frame')
    return value


def handoff_frame(node_inode, writer_inode):
    return canonical({'fd': HANDOFF_FD, 'nodeInode': node_inode, 'op': 'handoff', 'protocol': PROTOCOL,
                      'role': ROLE, 'writerInode': writer_inode})


def closed_frame():
    return canonical({'op': 'closed', 'protocol': PROTOCOL, 'role': ROLE})


class LinuxProc:
    """The live /proc view of another process. Reads only; never touches a socket."""

    def start(self, pid):
        with open(f'/proc/{pid}/stat', encoding='ascii') as stream:
            raw = stream.read()
        fields = raw[raw.rfind(')') + 2:].split()
        if len(fields) < 20 or not fields[19].isdigit():
            _fail('proc')
        return int(fields[19])

    def fd_inode(self, pid, fd):
        info = os.stat(f'/proc/{pid}/fd/{fd}')
        return info.st_ino if stat.S_ISSOCK(info.st_mode) else None

    def fds_for(self, pid, inode):
        found = []
        directory = f'/proc/{pid}/fd'
        for name in os.listdir(directory):
            if not name.isdecimal():
                _fail('proc')
            try:
                info = os.stat(directory + '/' + name)
            except FileNotFoundError:
                continue
            if stat.S_ISSOCK(info.st_mode) and info.st_ino == inode:
                found.append(int(name))
        return sorted(found)

    def nonblocking(self, pid, fd):
        with open(f'/proc/{pid}/fdinfo/{fd}', encoding='ascii') as stream:
            flags = [line.split(':', 1)[1].strip() for line in stream if line.startswith('flags:')]
        return len(flags) == 1 and bool(int(flags[0], 8) & os.O_NONBLOCK)

    def peercred(self, sock):
        return PEERCRED.unpack(sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, PEERCRED.size))

    def seqpacket(self, sock):
        return (sock.family == socket.AF_UNIX
                and sock.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_SEQPACKET)

    def listed(self, pid):
        with open(f'/proc/{pid}/net/unix', encoding='ascii') as stream:
            lines = stream.read().split('\n')
        if not lines or not lines[0].startswith('Num '):
            _fail('proc')
        found = set()
        for line in lines[1:]:
            fields = line.split()
            if len(fields) >= 7 and fields[4] == '0005' and fields[5] == '03' and fields[6].isdigit():
                found.add(int(fields[6]))
        return found


class HandoffReceiver:
    """One generation's receiver of the writer end. Fail closed, never retried."""

    def __init__(self, *, path=SOCKET, group_id=None, sender, pair_proof, proc=None, clock=time.monotonic,
                 deadline=DEADLINE, trace=None, listener=None):
        """`listener`: an already listening socket (host tests only); then no
        path is bound, chowned or unlinked. `pair_proof` is required: there
        is no permissive default."""
        if not (callable(sender) and callable(pair_proof) and isinstance(path, str) and os.path.isabs(path)
                and '\0' not in path):
            _fail('arguments')
        self._sender, self._proc, self._clock = sender, proc or LinuxProc(), clock
        self._pair_proof = pair_proof
        self._trace = trace or (lambda *_args: None)
        self.path = path
        self.session = secrets.token_hex(32)
        self.deadline = clock() + deadline
        self.state = 'listening'  # listening, connected, handed, ready, taken, revoked
        self.reason = None
        self.channel = None
        self._writer = None
        self._claim = None
        self._pin = None
        self._connections = 0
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

    # ------------------------------------------------------------ lifecycle
    def revoke(self, reason):
        """Close everything held. The writer end is shut down so the sender's
        Node end observes EOF even if a copy of the pair survives elsewhere."""
        if self.state != 'revoked':
            self.state, self.reason = 'revoked', reason
        self._drop_writer()
        if self.channel is not None:
            self.channel.close()
            self.channel = None
        self._trace('revoked', reason)

    def _drop_writer(self):
        writer, self._writer = self._writer, None
        if writer is not None:
            try:
                writer.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            writer.close()

    def close(self):
        if self.state not in ('revoked', 'taken'):
            self.revoke('closed')
        if self.channel is not None:
            self.channel.close()
            self.channel = None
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

    def take_writer_end(self):
        """Ownership of the writer end moves to the caller. Once, only when ready."""
        if self.state != 'ready' or self._writer is None:
            raise HandoffRefused('not-ready')
        writer, self._writer = self._writer, None
        self.state = 'taken'
        return writer

    # ----------------------------------------------------------------- poll
    def poll(self):
        """Serve at most one step without blocking. Raises HandoffRefused and
        stays revoked on any violation; the caller fails the generation."""
        try:
            if self.state == 'revoked':
                raise HandoffRefused(self.reason or 'revoked')
            if self.state in ('ready', 'taken'):
                self._check_alive()
                self._accept()
                return self.state
            if self._clock() >= self.deadline:
                _fail('deadline')
            self._accept()
            if self.channel is not None:
                self._step()
            return self.state
        except HandoffRefused as error:
            self.revoke(str(error))
            raise
        except Exception as error:  # noqa: BLE001 - any failure revokes, like WriterBroker.poll
            self.revoke('error')
            raise HandoffRefused('error') from error

    def _identity_of_sender(self):
        sender = self._sender()
        if not (isinstance(sender, dict) and sorted(sender) == ['gid', 'pid', 'start', 'uid']
                and all(type(sender[name]) is int for name in sender) and sender['pid'] > 1):
            _fail('sender')
        return sender

    def _check_alive(self):
        # After ready the sender must still be the same process.
        sender = self._identity_of_sender()
        if self._proc.start(sender['pid']) != sender['start']:
            _fail('sender-start')

    def _accept(self):
        if self.listener is None:
            return
        try:
            channel, _ = self.listener.accept()
        except BlockingIOError:
            return
        self._connections += 1
        if self._connections > 1 or self.channel is not None or self.state != 'listening':
            channel.close()
            _fail('second-connection')
        channel.setblocking(False)
        self.channel = channel
        sender = self._identity_of_sender()
        if (self._proc.peercred(channel) != (sender['pid'], sender['uid'], sender['gid'])
                or self._proc.start(sender['pid']) != sender['start']):
            _fail('connection-peer')
        self._pin = sender
        self.state = 'connected'
        self._trace('connected')

    def _recv(self):
        try:
            body, ancillary, flags, _ = self.channel.recvmsg(LIMIT + 1, socket.CMSG_SPACE(4 * 4), CLOEXEC)
        except BlockingIOError:
            return None, []
        descriptors = []
        try:
            # Collect every SCM_RIGHTS descriptor first (all are closed on any refusal), then validate.
            foreign = False
            for level, kind, data in ancillary:
                if level != socket.SOL_SOCKET or kind != socket.SCM_RIGHTS or len(data) % 4:
                    foreign = True
                    continue
                received = array.array('i')
                received.frombytes(data)
                descriptors.extend(received)
            if foreign:
                _fail('ancillary')
            if flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC):
                _fail('truncated')
            if not body:
                _fail('eof')
        except BaseException:
            for descriptor in descriptors:
                try:
                    os.close(descriptor)
                except OSError:
                    pass
            raise
        return body, descriptors

    def _step(self):
        body, descriptors = self._recv()
        if body is None:
            return
        try:
            frame = parse(body)
            if frame.get('op') == 'handoff':
                self._on_handoff(frame, descriptors)
            else:
                if descriptors:
                    _fail('unexpected-descriptor')
                if frame.get('op') == 'closed':
                    self._on_closed(frame)
                else:
                    _fail('op')
        finally:
            # Whatever was not adopted is closed here, never kept.
            for descriptor in descriptors:
                try:
                    os.close(descriptor)
                except OSError:
                    pass

    def _on_handoff(self, frame, descriptors):
        if self.state != 'connected' or self._writer is not None:
            _fail('duplicate-handoff' if self._writer is not None else 'order')
        if (set(frame) != {'fd', 'nodeInode', 'op', 'protocol', 'role', 'writerInode'}
                or frame['protocol'] != PROTOCOL or frame['role'] != ROLE or frame['fd'] != HANDOFF_FD
                or type(frame['nodeInode']) is not int or type(frame['writerInode']) is not int
                or frame['nodeInode'] <= 0 or frame['writerInode'] <= 0
                or frame['nodeInode'] == frame['writerInode'] or len(descriptors) != 1):
            _fail('handoff-shape')
        descriptor = descriptors.pop()
        try:
            writer = socket.socket(fileno=descriptor)  # Adopt first: nothing before it can leak the number.
        except BaseException as error:
            os.close(descriptor)
            if isinstance(error, OSError):
                _fail('writer-end')
            raise
        self._writer = writer  # Custody starts: closed by revoke() on any later failure.
        info = os.fstat(writer.fileno())
        if not stat.S_ISSOCK(info.st_mode) or info.st_ino != frame['writerInode']:
            _fail('writer-end')
        sender = self._pin
        if (not self._proc.seqpacket(writer)
                or self._proc.peercred(writer) != (sender['pid'], sender['uid'], sender['gid'])):
            _fail('wrong-creator')
        if self._proc.start(sender['pid']) != sender['start']:
            _fail('sender-start')
        self._claim = (frame['nodeInode'], frame['writerInode'])
        self.state = 'handed'
        self._trace('handed')

    def _on_closed(self, frame):
        if (self.state != 'handed' or frame != {'op': 'closed', 'protocol': PROTOCOL, 'role': ROLE}):
            _fail('order')
        node, writer = self._claim
        sender = self._pin
        pid = sender['pid']
        proc = self._proc
        if (proc.fd_inode(pid, HANDOFF_FD) != node or not proc.nonblocking(pid, HANDOFF_FD)
                or proc.fds_for(pid, node) != [HANDOFF_FD] or proc.fds_for(pid, writer) != []
                or not {node, writer} <= proc.listed(pid)
                or proc.start(pid) != sender['start']):
            _fail('custody')
        # The kernel's own answer: each end's peer is the other one (sock_diag, sender netns, pidfd-pinned).
        try:
            proven = self._pair_proof(node, writer, pid, sender['start'])
        except Exception:  # noqa: BLE001 - UnixDiagError or any failure is no proof
            proven = False
        if proven is not True:
            _fail('pair-proof')
        wire = canonical({'op': 'ready', 'protocol': PROTOCOL, 'role': ROLE, 'session': self.session})
        if self.channel.send(wire) != len(wire):
            _fail('ready-not-sent')
        self.state = 'ready'
        self._trace('ready')
        # The one connection is finished; the listener stays bound and is never accepted again.
        self.channel.close()
        self.channel = None
