"""Linux-only process interleavings for Story 0.2.1. No provider or network."""
from contextlib import ExitStack, closing
import fcntl
import json
import os
from pathlib import Path
import select
import signal
import socket
import sqlite3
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


def coordinator(sender_fd, supervisor_fd):
    sender, supervisor = channel(sender_fd), channel(supervisor_fd)
    with GLOBAL.open('rb') as fence:
        fcntl.flock(fence, fcntl.LOCK_EX | fcntl.LOCK_NB)
        reply('global')
        challenge = sender.recv(256)
        assert challenge
        supervisor.sendall(challenge)
        answer = supervisor.recv(256)
        assert answer.startswith(challenge)
        sender.sendall(answer)
        outcome = sender.recv(256)
        if not outcome:
            reply('unknown')
            assert input() == 'drained'
            return
        assert outcome in (challenge + b'written', challenge + b'refused')
        reply(outcome[len(challenge):].decode())
        assert input() == 'drained'
        assert sender.recv(1) == b''


def sender(gate, control_fd, output_fd):
    gate = int(gate)
    control, output = channel(control_fd), channel(output_fd)
    assert fcntl.fcntl(gate, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY
    job = input().encode()
    reply('received')
    assert input() == 'resume'
    lock(gate, fcntl.F_RDLCK)
    challenge = job + uuid4().bytes
    control.sendall(challenge)
    answer = control.recv(256)
    outcome = b'refused'
    if answer == challenge + b'clear':
        # Only a scheduling barrier. Never release/reacquire or delegate the write.
        reply('observed')
        assert input() == 'resume'
        assert output.sendmsg([job], [], socket.MSG_DONTWAIT | socket.MSG_NOSIGNAL) == len(job)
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
    for command in sys.stdin:
        command = command.strip()
        if command == 'observe':
            challenge = control.recv(256)
            assert challenge[:-16] == attempt.encode()
            writer_blocked_by(gate, int(pid))
            assert not select.select([pidfd], [], [], 0)[0]
            clear = state(db) == expected and not POISON.exists()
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


def run(case, generation, attempt):
    assert case in ('before', 'after', 'queued', 'stopped', 'leaked')
    assert LOCK.size == 32 and struct.calcsize('P') == 8
    GLOBAL.touch(exist_ok=False)
    GATE.touch(exist_ok=False)
    payload = attempt.encode()
    with ExitStack() as stack:
        def launch(role, *args, fds=()):
            child = stack.enter_context(subprocess.Popen(
                [sys.executable, '-I', '-B', __file__, role, *map(str, args), *map(str, fds)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, pass_fds=fds))
            stack.callback(kill, child)
            return child

        def pair():
            left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
            left.settimeout(5)
            return stack.enter_context(left), stack.enter_context(right)

        sink, output = pair()
        sink.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        if case == 'leaked':
            # Deliberately violate sole custody. No live sender fd remains in
            # the observer after launch, but the kernel queue retains one.
            held, rights = pair()
            assert socket.send_fds(rights, [b'copy'], [output.fileno()]) == 4
        user, relay = pair()
        authority, link = pair()
        with GATE.open('rb') as read_only:
            writer = launch('sender', fds=(read_only.fileno(), user.fileno(), output.fileno()))
        output.close()
        user.close()
        root = launch('coordinator', fds=(relay.fileno(), link.fileno()))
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
            msg, ancillary, flags, _ = sink.recvmsg(128, socket.CMSG_SPACE(CRED.size))
            assert msg == payload and not flags
            credentials = CRED.pack(pid, os.getuid(), os.getgid())
            assert ancillary == [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, credentials)]

        def paused():
            global_busy()
            writer_blocked_by(gate.fileno(), writer.pid)
            command(owner, 'contend', 'busy')
            assert state(db) == (generation, attempt, 'armed', 0)

        command(writer, attempt, 'received')
        global_busy()
        if case == 'before':
            command(owner, 'notice', 'notice')
            assert state(db) == (generation, attempt, 'armed', 1)
        command(writer, 'resume')
        command(owner, 'observe', 'veto' if case == 'before' else 'clear')
        if case != 'before':
            expect(writer, 'observed')
            paused()
            assert not select.select([sink], [], [], 0)[0]

        if case in ('stopped', 'leaked'):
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
            assert sink.recv(128) == b''
        else:
            if case != 'before':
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
                expect(root, 'refused' if case == 'before' else 'written')
                global_busy()
            if case != 'before':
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
            assert sink.recv(128) == b''
            owner.stdin.close()
            assert owner.wait(5) == 0
        print(json.dumps([*state(db), POISON.exists()]))


if __name__ == '__main__':
    {'coordinator': coordinator, 'sender': sender, 'supervisor': supervisor,
     'run': run}[sys.argv[1]](*sys.argv[2:])
