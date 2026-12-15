"""Independent Linux observer of a single synthetic AF_UNIX transport."""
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
import time
from contextlib import ExitStack
from uuid import UUID

# Anonymous sockets and, in held cases only, a dedicated read-only lock FD.
SENDER = """
import fcntl, os, signal, sys
mode = sys.argv[1]
if len(sys.argv) >= 3:
    fcntl.flock(int(sys.argv[2]), fcntl.LOCK_EX | fcntl.LOCK_NB)
os.write(0, b'ready')
order = os.read(0, 128)
if order != b'stop':
    assert len(order) == 36
    if sys.argv[3:] == ['close']:
        os.close(int(sys.argv[2]))
    if mode == 'owner-before-byte':
        os.kill(os.getpid(), signal.SIGSTOP)
    assert os.write(1, order) == len(order)
    if mode == 'owner-after-byte':
        os.kill(os.getpid(), signal.SIGSTOP)
    assert os.read(0, 128) == (b'' if mode.startswith('owner-') else b'stop')
"""
CRED = struct.Struct('3i')
SUPERVISOR = Path(__file__).resolve().parents[1] / 'helpers/ingress-consent-transport-supervisor.mjs'


def pair(stack):
    return tuple(stack.enter_context(s) for s in socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET))


def reap(process):
    if process.poll() is None:
        process.kill()
    process.wait()


def locked(directory, writing=False):
    # A different open-file description and SQLite connection in this observer.
    with (directory / 'posta-maintenance.lock').open('rb') as fence:
        try:
            fcntl.flock(fence, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        else:
            raise AssertionError('global exclusion lost')
    if not writing:
        return
    db = sqlite3.connect(directory / 'notice.sqlite', timeout=0)
    try:
        try:
            db.execute('BEGIN IMMEDIATE')
        except sqlite3.OperationalError as error:
            assert error.sqlite_errorcode == sqlite3.SQLITE_BUSY
        else:
            raise AssertionError('notice could commit during transport start')
    finally:
        db.close()


def waiting(sender, sink):
    assert sender.poll() is None
    previous = sink.gettimeout()
    sink.setblocking(False)
    try:
        sink.recv(128)
    except BlockingIOError:
        pass
    else:
        raise AssertionError('unexpected bytes or early EOF')
    finally:
        sink.settimeout(previous)


def receive_packet(sink, attempt, credentials):
    payload, ancillary, flags, _ = sink.recvmsg(128, socket.CMSG_SPACE(CRED.size))
    assert not flags and payload == attempt
    assert ancillary == [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, credentials)]
    return 1


def ledger(directory):
    db = sqlite3.connect((directory / 'notice.sqlite').as_uri() + '?mode=ro', uri=True)
    try:
        [row] = db.execute('SELECT generation, attempt, phase, pending FROM veto')
        return row
    finally:
        db.close()


def check_pidfd():
    assert os.readlink('/proc/self/fd/3') == 'anon_inode:[pidfd]'
    poller = select.poll()
    poller.register(3, select.POLLIN)
    events = poller.poll(0)
    if events:
        [(fd, mask)] = events
        assert fd == 3 and mask & select.POLLIN
    sys.stdout.write('exited' if events else 'live')


def recover(node, directory, pins, phase, expected, pidfd):
    mode = 'recover-held' if 'lifetime' in pins else 'recover'
    fds = () if pidfd is None else (pidfd,)
    if expected == b'blocked':
        locked(directory / 'transport')
    result = subprocess.run([node, str(SUPERVISOR), str(directory), mode, json.dumps(pins), *map(str, fds)],
                            pass_fds=fds, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, timeout=8, check=True)
    assert result.stdout == expected
    registered = expected == b'registered'
    assert ledger(directory) == (pins['generation'], pins['id'], phase, int(registered))
    assert (directory / 'unavailable').is_file() == registered


def owner_loss(owner, sender, sink, node, directory, pins, phase, pidfd, early):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        stopped = os.waitid(os.P_PID, sender.pid, os.WSTOPPED | os.WNOHANG)
        if stopped:
            assert stopped.si_code == os.CLD_STOPPED and stopped.si_status == signal.SIGSTOP
            break
        time.sleep(0.01)
    else:
        raise AssertionError('sender did not reach the requested boundary')
    waiting(sender, sink)
    guarded = 'lifetime' in pins
    locked(directory, writing=phase == 'armed' or guarded)
    if guarded and phase == 'started':
        assert (directory / 'notice.sqlite-journal').stat().st_size > 0
        assert ledger(directory) == (pins['generation'], pins['id'], phase, 0)
    owner.kill()
    assert owner.wait(timeout=5) == -signal.SIGKILL
    prior = (pins['generation'], pins['id'], phase)
    assert ledger(directory) == (*prior, 0)
    expected = b'blocked-live' if early else b'blocked' if guarded else b'registered'
    recover(node, directory, pins, phase, expected, pidfd)
    waiting(sender, sink)
    if guarded:
        # The test launcher is the independent containment authority here.
        sender.kill()
    else:
        sender.send_signal(signal.SIGCONT)


def run(node, directory, mode):
    assert mode in ('notice-first', 'start-first', 'sender-loss', 'owner-before-byte', 'owner-after-byte',
                    'held-before-byte', 'held-after-byte', 'held-duplicate', 'held-early-close')
    with ExitStack() as stack:
        sink, output = pair(stack)
        probe, audit = pair(stack)
        control, private = pair(stack)
        sink.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        sink.settimeout(10)
        probe.settimeout(15)
        isolated = os.getuid() == 0
        uid, gid = (65534, 65534) if isolated else (os.getuid(), os.getgid())
        drop = dict(user=uid, group=gid, extra_groups=[]) if isolated else {}
        guarded = mode.startswith('held-')
        duplicate = None
        extra = ()
        if guarded:
            lifetime = directory / 'transport' / 'posta-maintenance.lock'
            lifetime.parent.mkdir(mode=0o700)
            lifetime.touch(mode=0o600)
            handle = stack.enter_context(lifetime.open('rb'))
            extra = (handle.fileno(),)
            if mode == 'held-duplicate':
                duplicate = stack.enter_context(os.fdopen(os.dup(handle.fileno()), 'rb'))
        fault = ('owner-after-byte' if mode == 'held-after-byte' else 'owner-before-byte') if guarded else mode
        early = mode == 'held-early-close'
        params = [fault, *map(str, extra)]
        if early:
            params.append('close')
        sender = subprocess.Popen([sys.executable, '-I', '-B', '-S', '-c', SENDER, *params],
                                  stdin=private, stdout=output, cwd='/', env={}, pass_fds=extra, **drop)
        stack.callback(reap, sender)
        pidfd = None
        if guarded:
            handle.close()
            pidfd = os.pidfd_open(sender.pid)
            stack.callback(os.close, pidfd)
        private.close()
        output.close()
        fds = (control.fileno(), audit.fileno())
        owner = subprocess.Popen([node, str(SUPERVISOR), str(directory), mode, *map(str, fds)],
                                 stdin=subprocess.DEVNULL, pass_fds=fds)
        stack.callback(reap, owner)
        control.close()
        audit.close()
        assert len({os.getpid(), sender.pid, owner.pid}) == 3
        credentials = CRED.pack(sender.pid, uid, gid)
        lost = fault.startswith('owner-')
        late = fault == 'owner-before-byte'
        if lost:
            pins = json.loads(probe.recv(512))
            assert ('lifetime' in pins) == guarded
            if guarded:
                entry = lifetime.stat()
                assert pins['lifetime'] == f'{entry.st_dev}:{entry.st_ino}'
        started = mode != 'notice-first'
        packets = 0
        if started:
            attempt = probe.recv(128)
            assert str(UUID(attempt.decode())).encode() == attempt
            locked(directory, writing=True)
            waiting(sender, sink)
            probe.sendall(b'checked')
            if lost:
                assert pins['id'].encode() == attempt
            if not late:
                packets += receive_packet(sink, attempt, credentials)
                locked(directory, writing=True)
                probe.sendall(b'observed')
        if lost:
            if not late:
                assert probe.recv(128) == (b'uncommitted' if guarded else b'committed')
            prior = 'armed' if late else 'started'
            owner_loss(owner, sender, sink, node, directory, pins, prior, pidfd, early)
            if late and not guarded:
                # Counterexample: an order read before the crash can produce
                # its first packet after both a fresh veto and a new notice.
                packets += receive_packet(sink, attempt, credentials)
        else:
            assert probe.recv(128) == b'draining'
            locked(directory)
            waiting(sender, sink)
            if mode == 'sender-loss':
                sender.kill()
            else:
                probe.sendall(b'waiting')
        assert sink.recv(128) == b''
        assert sender.wait(timeout=5) == (-signal.SIGKILL if guarded or mode == 'sender-loss' else 0)
        if guarded:
            if duplicate:
                # Even EOF and exit cannot authorize recovery with a leftover FD.
                recover(node, directory, pins, prior, b'blocked', pidfd)
                duplicate.close()
            recover(node, directory, pins, prior, b'registered', pidfd)
        elif not lost:
            locked(directory)
            probe.sendall(b'exited')
            assert owner.wait(timeout=5) == 0
        _, record, phase, pending = ledger(directory)
        assert (directory / 'unavailable').exists() == lost
        assert record and (not started or record.encode() == attempt)
        evidence = dict(lockReacquiredBeforeDrain=True, latePacket=late) if lost else {}
        if guarded:
            evidence = dict(blockedBeforeDrain=True, duplicateBlocked=duplicate is not None, earlyCloseBlocked=early)
        print(json.dumps(dict(mode=mode, phase=phase, pending=pending, packets=packets,
                              drained=True, senderUidSeparated=isolated, **evidence)))


if __name__ == '__main__':
    if sys.argv[1:] == ['pidfd']:
        check_pidfd()
    else:
        run(sys.argv[1], Path(sys.argv[2]), sys.argv[3])
