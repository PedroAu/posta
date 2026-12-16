"""Linux-only process interleavings for Story 0.2.1. No provider or network."""
from contextlib import ExitStack, closing
import fcntl
import runpy
import json
import os
from pathlib import Path
import select
import signal
import socket
import sqlite3
import stat
import struct
import subprocess
import sys
from uuid import uuid4

# Linux LP64 struct flock. Lock byte zero, using process locks, not OFD locks.
LOCK = struct.Struct('@hhqqi4x')
CRED = struct.Struct('@iii')
GATE = Path('sender.lock')
GLOBAL = Path('posta-maintenance.lock')
POISON = Path('unavailable')
DB = Path('notice.sqlite')
REFUSALS = ('wrong-generation', 'wrong-attempt', 'repeated', 'new-nonce', 'old-response')
REPEATS = ('repeated', 'new-nonce')
INTERRUPTIONS = ('replaced', 'disconnected')


def lock(fd, kind):
    fcntl.fcntl(fd, fcntl.F_SETLK, LOCK.pack(kind, os.SEEK_SET, 0, 1, 0))


def writer_blocked_by(fd, pid):
    query = LOCK.pack(fcntl.F_WRLCK, os.SEEK_SET, 0, 1, 0)
    held = LOCK.unpack(fcntl.fcntl(fd, fcntl.F_GETLK, query))
    assert held == (fcntl.F_RDLCK, os.SEEK_SET, 0, 1, pid), held
    try:
        lock(fd, fcntl.F_WRLCK)
    except BlockingIOError:
        return
    raise AssertionError('writer entered the sender section')


def state(db):
    [row] = db.execute('SELECT generation,attempt,phase,pending FROM veto')
    return row


def reply(message):
    print(message, flush=True)


def channel(fd):
    sock = socket.socket(fileno=int(fd))
    assert sock.family == socket.AF_UNIX and sock.type == socket.SOCK_SEQPACKET
    sock.settimeout(5)
    return sock


def clean_end(peer):
    # SOCK_SEQPACKET also returns zero bytes for an empty datagram. PASSCRED
    # distinguishes it from EOF, including when a later packet is queued.
    assert peer.getsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED)
    data, ancillary, flags, _ = peer.recvmsg(1, socket.CMSG_SPACE(CRED.size))
    return not (data or ancillary or flags)


def check_drain():
    left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    with left, right:
        left.settimeout(2)
        left.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        assert right.send(b'') == 0
        assert right.send(b'later') == 5
        right.close()
        assert not clean_end(left)
        assert left.recv(16) == b'later'
        assert clean_end(left)


def coordinator(case, sender_fd, supervisor_fd):
    sender, supervisor = channel(sender_fd), channel(supervisor_fd)
    with GLOBAL.open('rb') as fence:
        fcntl.flock(fence, fcntl.LOCK_EX | fcntl.LOCK_NB)
        reply('global')
        challenge = sender.recv(256)
        assert len(challenge) == 88  # two UUID strings and a 16-byte challenge
        forwarded = challenge
        if case == 'wrong-generation':
            forwarded = str(uuid4()).encode() + challenge[36:]
        elif case == 'wrong-attempt':
            forwarded = challenge[:36] + str(uuid4()).encode() + challenge[72:]
        supervisor.sendall(forwarded)
        answer = supervisor.recv(256)
        if case in REPEATS:
            # Drop the original clear before the sender receives it. Ask again
            # on the same session with either the same or a fresh nonce.
            assert answer == challenge + b'clear'
            forwarded = challenge if case == 'repeated' else challenge[:-16] + uuid4().bytes
            supervisor.sendall(forwarded)
            answer = supervisor.recv(256)
        assert answer in (forwarded + b'clear', forwarded + b'veto')
        if case == 'old-response':
            # Fault injected downstream from the supervisor. The sender must
            # reject even a clear bound to the same generation and attempt.
            assert answer == challenge + b'clear'
            answer = challenge[:-16] + uuid4().bytes + b'clear'
        sender.sendall(answer)
        outcome = sender.recv(256)
        if not outcome:
            reply('unknown')
            assert input() == 'drained'
            return
        assert outcome in (challenge + b'written', challenge + b'refused')
        reply(outcome[len(challenge):].decode())
        assert input() == 'drained'
        assert clean_end(sender)


def local_tls(*, server):
    helper = runpy.run_path(str(Path(__file__).with_name('ingress_consent_tls.py')))
    return helper['LocalTLS'](server=server)


def tls_sender(generation, gate, control_fd):
    sender(generation, gate, control_fd, tls=local_tls(server=False))


def sender(generation, gate, control_fd, output_fd=None, *, fault=None, tls=None):
    gate = int(gate)
    control = channel(control_fd)
    assert fcntl.fcntl(gate, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY
    if output_fd is None:
        custody = runpy.run_path(str(Path(__file__).with_name('ingress_consent_custody.py')))
        try:
            output = custody['open_output'](gate, control, fail_seal=fault == 'failed-seal')
        except RuntimeError as error:
            if fault == 'socket-stderr' and str(error) == 'control pipes':
                os._exit(71)
            if fault == 'failed-seal' and str(error) == 'simulated second filter failure':
                os._exit(72)
            raise
        reply('contained')
    else:
        output = channel(output_fd)
    if tls:
        tls.handshake(output)
    job = input().encode()
    first_packet = tls.prepare(bytes.fromhex(input())) if tls else job
    reply('received')
    assert input() == 'resume'
    lock(gate, fcntl.F_RDLCK)
    challenge = generation.encode() + job + uuid4().bytes
    control.sendall(challenge)
    answer = control.recv(256)
    outcome = b'refused'
    if answer == challenge + b'clear':
        # Only a scheduling barrier. Never release/reacquire or delegate the write.
        reply('observed')
        assert input() == 'resume'
        # Only catches faults visible at this instant. No open/close of the
        # gate inode here: closing a second fd could release the process lock.
        if select.select([control], [], [], 0)[0]:
            # EOF or unsolicited data after a clear. Abort without a result.
            output.close()
            reply('aborted')
            return
        if os.path.samestat(os.fstat(gate), GATE.lstat()):
            flags = socket.MSG_DONTWAIT | socket.MSG_NOSIGNAL
            # The contained Unix profile bans ancillary messages on every fd.
            sent = output.send(first_packet, flags) if output_fd is None else output.sendmsg([first_packet], [], flags)
            assert sent == len(first_packet)
            reply('written')
            assert input() == 'resume'
            outcome = b'written'
    control.sendall(challenge + outcome)
    lock(gate, fcntl.F_UNLCK)
    reply('released')
    assert input() == 'close'


def mark_unknown():
    for path in (POISON, Path('.')):
        fd = os.open(path, os.O_WRONLY | os.O_CREAT if path == POISON else os.O_RDONLY, 0o600)
        os.fsync(fd)
        os.close(fd)


def supervisor(pid, generation, attempt, peer=None):
    gate = os.open(GATE, os.O_RDWR)
    db = sqlite3.connect(DB, timeout=0)
    db.execute('PRAGMA synchronous=FULL')
    expected = (generation, attempt, 'armed', 0)
    if peer is None:
        # Recovery may not certify an order while the old writer is stopped.
        writer_blocked_by(gate, int(pid))
        assert state(db) == expected
        mark_unknown()
        reply('unknown')
        assert input() == 'stop'
        return

    pidfd = os.pidfd_open(int(pid))
    control = channel(peer)
    lock(gate, fcntl.F_WRLCK)
    with db:
        assert state(db) == (generation, None, 'idle', 0)
        db.execute("UPDATE veto SET phase='armed',attempt=?", (attempt,))
    lock(gate, fcntl.F_UNLCK)
    reply('armed')
    observed = False
    for command in sys.stdin:
        command = command.strip()
        if command == 'observe':
            challenge = control.recv(256)
            bound = len(challenge) == 88 and challenge[:-16] == (generation + attempt).encode()
            writer_blocked_by(gate, int(pid))
            assert not select.select([pidfd], [], [], 0)[0]
            # One observation per armed attempt in this live supervisor. On
            # restart the durable armed state already forbids a new session.
            clear = bound and not observed and state(db) == expected and not POISON.exists()
            observed = True
            control.sendall(challenge + (b'clear' if clear else b'veto'))
            reply('clear' if clear else 'veto')
        elif command == 'contend':
            writer_blocked_by(gate, int(pid))
            assert state(db) == expected
            reply('busy')
        else:
            assert command in ('notice', 'started')
            lock(gate, fcntl.F_WRLCK)
            with db:
                if command == 'notice':
                    assert state(db) == expected
                    db.execute('UPDATE veto SET pending=1')
                else:
                    assert state(db) == (*expected[:3], 1)
                    db.execute("UPDATE veto SET phase='started'")
            lock(gate, fcntl.F_UNLCK)
            reply(command)


def expect(child, message):
    assert select.select([child.stdout], [], [], 6)[0], message
    actual = child.stdout.readline().strip()
    if not actual and child.stderr is not None:
        raise AssertionError((message, child.stderr.read()[-1200:]))
    assert actual == message, (actual, message)


def command(child, message, expected=None):
    print(message, file=child.stdin, flush=True)
    if expected:
        expect(child, expected)


def kill(child):
    if child.poll() is None:
        child.kill()
        assert child.wait(3) == -signal.SIGKILL


def global_busy():
    with GLOBAL.open('rb') as fence:
        try:
            fcntl.flock(fence, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        raise AssertionError('global released before drain')


def failed_setup(fault, generation, gate, control_fd):
    sender(generation, gate, control_fd, fault=fault)


def run(case, generation, attempt):
    failure = case in ('socket-stderr', 'failed-seal')
    tls = local_tls(server=True) if case.startswith('tls-') else None
    request = sys.stdin.buffer.read(8193) if tls else None
    if tls:
        assert 0 < len(request) <= 8192
        case = case.removeprefix('tls-')
    contained = failure or tls is not None or case.startswith('contained-')
    if contained:
        case = case.removeprefix('contained-')
        assert failure or case in ('before', 'after', 'stopped', 'queued', 'disconnected')
    assert failure or case in ('before', 'after', 'queued', 'stopped', 'leaked', *REFUSALS, *INTERRUPTIONS)
    refused = case == 'before' or case in REFUSALS
    assert LOCK.size == 32 and struct.calcsize('P') == 8
    GLOBAL.touch(exist_ok=False)
    GATE.touch(exist_ok=False)
    payload = attempt.encode()
    with ExitStack() as stack:
        def launch(role, *args, fds=(), stderr=None):
            child = stack.enter_context(subprocess.Popen(
                [sys.executable, '-I', '-B', __file__, role, *map(str, args), *map(str, fds)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, text=True, pass_fds=fds))
            stack.callback(kill, child)
            return child

        def pair():
            left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
            left.settimeout(5)
            return stack.enter_context(left), stack.enter_context(right)

        user, relay = pair()
        relay.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        authority, link = pair()
        with GATE.open('rb') as read_only:
            initial = (read_only.fileno(), user.fileno())
            if contained:
                # Private, temporary working directory. No outbound endpoint
                # ever exists in this controller, even before the sender runs.
                assert stat.S_IMODE(os.stat('.').st_mode) == 0o700
                with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as listener:
                    listener.settimeout(5)
                    listener.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
                    listener.bind('observer.sock')
                    listener.listen(1)
                    if failure:
                        bad, capture = pair()
                        capture.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
                        writer = launch('failed-setup', case, generation, fds=initial,
                                        stderr=bad if case == 'socket-stderr' else subprocess.PIPE)
                        bad.close()
                        user.close()
                        assert writer.wait(5) == (71 if case == 'socket-stderr' else 72)
                        assert writer.stdout.read() == '' and clean_end(relay)
                        assert clean_end(capture)
                        if case == 'failed-seal':
                            with listener.accept()[0] as peer:
                                peer.settimeout(2)
                                assert clean_end(peer)
                        assert not select.select([listener], [], [], 0)[0]
                        # Test controller persists the veto. No session armed.
                        mark_unknown()
                        with closing(sqlite3.connect('file:notice.sqlite?mode=ro', uri=True)) as db:
                            print(json.dumps([*state(db), POISON.exists()]))
                        return
                    writer = launch('tls-sender' if tls else 'sender', generation, fds=initial, stderr=subprocess.PIPE)
                    expect(writer, 'contained')
                    sink = stack.enter_context(listener.accept()[0])
                    assert sink.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CRED.size) == CRED.pack(
                        writer.pid, os.getuid(), os.getgid())
                    sink.settimeout(5)
                os.unlink('observer.sock')
                if tls:
                    tls.handshake(sink)
            else:
                sink, output = pair()
                if case == 'leaked':
                    # Deliberately violate sole custody by queuing one copy.
                    held, rights = pair()
                    assert socket.send_fds(rights, [b'copy'], [output.fileno()]) == 4
                writer = launch('sender', generation, fds=(*initial, output.fileno()))
                output.close()
        sink.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        user.close()
        root = launch('coordinator', case, fds=(relay.fileno(), link.fileno()))
        relay.close()
        link.close()
        expect(root, 'global')
        pins = writer.pid, generation, attempt
        owner = launch('supervisor', *pins, fds=(authority.fileno(),))
        authority.close()
        expect(owner, 'armed')
        db = stack.enter_context(closing(sqlite3.connect('file:notice.sqlite?mode=ro', uri=True)))
        gate = stack.enter_context(GATE.open('r+b'))

        def packet(pid):
            msg, ancillary, flags, _ = sink.recvmsg(16384, socket.CMSG_SPACE(CRED.size))
            assert not flags
            if tls:
                tls.verify(msg, request, attempt)
            else:
                assert msg == payload
            credentials = CRED.pack(pid, os.getuid(), os.getgid())
            assert ancillary == [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, credentials)]

        def paused():
            global_busy()
            writer_blocked_by(gate.fileno(), writer.pid)
            command(owner, 'contend', 'busy')
            assert state(db) == (generation, attempt, 'armed', 0)

        command(writer, attempt + ('\n' + request.hex() if tls else ''), 'received')
        assert not select.select([sink], [], [], 0)[0]
        global_busy()
        if case == 'before':
            command(owner, 'notice', 'notice')
            assert state(db) == (generation, attempt, 'armed', 1)
        command(writer, 'resume')
        if case in REPEATS:
            command(owner, 'observe', 'clear')
        supervisor_denies = refused and case != 'old-response'
        command(owner, 'observe', 'veto' if supervisor_denies else 'clear')
        if not refused:
            expect(writer, 'observed')
            paused()
            assert not select.select([sink], [], [], 0)[0]

        if case in INTERRUPTIONS:
            if case == 'replaced':
                replacement = Path('replacement.lock')
                replacement.touch(exist_ok=False)
                replacement.replace(GATE)
                # The path now names an independently lockable inode, while
                # the old descriptor remains held by the designated sender.
                with GATE.open('r+b') as fresh:
                    lock(fresh.fileno(), fcntl.F_WRLCK)
                    writer_blocked_by(gate.fileno(), writer.pid)
                    command(writer, 'resume', 'released')
                    expect(root, 'refused')
                    global_busy()
                    command(writer, 'close')
                assert writer.wait(5) == 0
                command(root, 'drained')
                assert root.wait(5) == 0
            else:
                kill(root)
                writer_blocked_by(gate.fileno(), writer.pid)
                command(writer, 'resume', 'aborted')
                assert writer.wait(5) == 0
            assert clean_end(sink)
            owner.stdin.close()
            assert owner.wait(5) == 0
        elif case in ('stopped', 'leaked'):
            os.kill(writer.pid, signal.SIGSTOP)
            assert os.WIFSTOPPED(os.waitpid(writer.pid, os.WUNTRACED)[1])
            kill(owner)
            recovery = launch('supervisor', *pins)
            expect(recovery, 'unknown')
            global_busy()
            kill(recovery)
            kill(root)
            with GLOBAL.open('rb') as free:
                fcntl.flock(free, fcntl.LOCK_EX | fcntl.LOCK_NB)
                writer_blocked_by(gate.fileno(), writer.pid)
                assert POISON.exists()
                kill(writer)
                lock(gate.fileno(), fcntl.F_WRLCK)
                lock(gate.fileno(), fcntl.F_UNLCK)
            if case == 'leaked':
                assert not select.select([sink], [], [], 0)[0]
                data, [fd], flags, _ = socket.recv_fds(held, 8, 1)
                assert data == b'copy' and not flags
                with channel(fd) as copy:
                    assert copy.send(payload) == len(payload)
                    packet(os.getpid())
            assert clean_end(sink)
        else:
            if not refused:
                command(writer, 'resume', 'written')
                paused()
                if case == 'after':
                    packet(writer.pid)
            if case == 'queued':
                # ACK lost before the coordinator sees the result.
                kill(writer)
                expect(root, 'unknown')
                global_busy()
            else:
                if case == 'after':
                    command(writer, 'resume')
                expect(writer, 'released')
                expect(root, 'refused' if refused else 'written')
                global_busy()
            if not refused:
                command(owner, 'notice', 'notice')
                assert state(db) == (generation, attempt, 'armed', 1)
                if case == 'queued':
                    packet(writer.pid)
                    global_busy()
                    command(root, 'drained')
                    assert root.wait(5) == 0
                else:
                    command(owner, 'started', 'started')
            if case != 'queued':
                global_busy()
                command(writer, 'close')
                assert writer.wait(5) == 0
                global_busy()
                command(root, 'drained')
                assert root.wait(5) == 0
            assert clean_end(sink)
            owner.stdin.close()
            assert owner.wait(5) == 0
        print(json.dumps([*state(db), POISON.exists()]))


if __name__ == '__main__':
    {'check-drain': check_drain, 'tls-sender': tls_sender, 'failed-setup': failed_setup, 'coordinator': coordinator, 'sender': sender, 'supervisor': supervisor,
     'run': run}[sys.argv[1]](*sys.argv[2:])
