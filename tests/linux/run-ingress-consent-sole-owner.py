"""Story 0.2.1 AC4–6. No listener, provider, credentials or non-test ledger."""
from contextlib import ExitStack
import fcntl
import json
import os
from pathlib import Path
import runpy
import signal
import socket
import sqlite3
import subprocess
import sys
from uuid import UUID

# Same independent lock, packet and state checks as the original counterexample.
HERE = Path(__file__).resolve()
SHARED = runpy.run_path(str(HERE.with_name('run-ingress-consent-transport.py')))
HELPERS = HERE.parents[1] / 'helpers'
OWNER = HELPERS / 'ingress-consent-transport-owner.mjs'
CHILD = HELPERS / 'ingress-consent-fence-child.mjs'


def recovery(directory):
    """Sole receiver. Discard the uncommitted notice on injected process loss."""
    sink = socket.socket(fileno=0)
    control = socket.socket(fileno=1)
    control.settimeout(10)
    sink.settimeout(10)
    while True:
        event = control.recv(512)
        if event.startswith(b'['):
            pid, attempt = json.loads(event)
            SHARED['receive_packet'](sink, attempt.encode(), SHARED['CRED'].pack(pid, os.getuid(), os.getgid()))
            control.sendall(b'observed')
        elif event == b'empty':
            sink.setblocking(False)
            try:
                sink.recv(128)
            except BlockingIOError:
                control.sendall(b'open')
            else:
                raise AssertionError('unexpected packet or premature EOF')
            finally:
                sink.settimeout(10)
        elif event == b'drain':
            # Require actual end of the channel, not just exit of the owner.
            assert sink.recv(128) == b''
            control.sendall(b'eof')
            return
        else:
            assert event in (b'interrupt', b'seal-interrupt')
            if event == b'seal-interrupt':
                # This affects the socket itself, including the leaked receiver.
                # Only used after owner death and a check of the empty queue.
                sink.shutdown(socket.SHUT_RD)
            with (directory / 'posta-maintenance.lock').open('rb') as fence:
                fcntl.flock(fence, fcntl.LOCK_EX | fcntl.LOCK_NB)
                db = sqlite3.connect(directory / 'notice.sqlite', timeout=0)
                db.execute('BEGIN IMMEDIATE')
                assert db.execute('UPDATE veto SET pending=1 WHERE pending=0').rowcount == 1
                control.sendall(b'uncommitted')
                control.recv(128)
                raise AssertionError('recovery survived crash injection')


def kill(process):
    process.kill()
    assert process.wait(timeout=5) == -signal.SIGKILL


def run(node, directory, mode):
    assert mode in ('notice-first', 'before', 'after', 'committed', 'duplicate',
                    'loss-before', 'loss-after', 'leaked-peer', 'sealed-before', 'sealed-after')
    sealed = mode.startswith('sealed-')
    leaked = sealed or mode == 'leaked-peer'
    lost = mode.startswith('loss-') or leaked
    duplicate = lost or mode == 'duplicate'
    sent = mode in ('after', 'committed', 'loss-after', 'sealed-after')
    phase = 'started' if mode == 'committed' else 'armed'
    # Preparation exits before the channel and ledger even exist.
    isolated = os.getuid() == 0
    drop = dict(user=65534, group=65534, extra_groups=[]) if isolated else {}
    attempt = subprocess.check_output(
        [sys.executable, '-I', '-B', '-S', '-c', 'import uuid; print(uuid.uuid4())'],
        stdin=subprocess.DEVNULL, env={}, cwd='/', timeout=5, **drop).strip()
    assert str(UUID(attempt.decode())).encode() == attempt
    with ExitStack() as stack:
        sink, output = SHARED['pair'](stack)
        sink.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        sink.settimeout(5)
        check, monitor = SHARED['pair'](stack)
        check.settimeout(10)
        guard = subprocess.Popen([sys.executable, '-I', '-B', str(HERE), 'guard', str(directory)],
                                 stdin=sink, stdout=monitor)
        stack.callback(SHARED['reap'], guard)
        monitor.close()
        if not leaked:
            sink.close()
        probe, control = SHARED['pair'](stack)
        probe.settimeout(10)
        owner = subprocess.Popen([node, str(OWNER), str(directory), attempt.decode()],
                                 stdin=control, stdout=output)
        stack.callback(SHARED['reap'], owner)
        control.close()
        if not duplicate:
            output.close()

        def request(event, expected):
            check.sendall(event)
            assert check.recv(128) == expected

        pins = json.loads(probe.recv(1024))
        assert pins['dir'] == str(directory) and pins['id'].encode() == attempt
        prior = (pins['generation'], pins['id'], phase)
        assert SHARED['ledger'](directory) == (*prior[:2], 'armed', 0)
        SHARED['locked'](directory)
        request(b'empty', b'open')
        if mode == 'notice-first':
            subprocess.run([node, str(CHILD), 'busy', 'unsubscribe', json.dumps(pins)], timeout=8, check=True)
            assert SHARED['ledger'](directory) == (*prior, 1)
        probe.sendall(b'continue')
        if mode == 'notice-first':
            assert owner.wait(timeout=5) == 0
        else:
            assert probe.recv(128) == b'before'
            SHARED['locked'](directory, writing=True)
            request(b'empty', b'open')
            if sent:
                probe.sendall(b'continue')
                assert probe.recv(128) == b'after'
                request(json.dumps([owner.pid, pins['id']]).encode(), b'observed')
                SHARED['locked'](directory, writing=True)
                if phase == 'started':
                    probe.sendall(b'continue')
                    assert probe.recv(128) == b'committed'
                    SHARED['locked'](directory)
            kill(owner)
            assert SHARED['ledger'](directory) == (*prior, 0)

        late = False
        if duplicate:
            # The guard refuses to report EOF after the actual owner has exited.
            request(b'empty', b'open')
        if lost:
            request(b'seal-interrupt' if sealed else b'interrupt', b'uncommitted')
            SHARED['locked'](directory, writing=True)
            assert (directory / 'notice.sqlite-journal').stat().st_size > 0
            kill(guard)
            assert SHARED['ledger'](directory) == (*prior, 0)
        else:
            output.close()
            request(b'drain', b'eof')
            assert guard.wait(timeout=5) == 0

        if mode != 'notice-first':
            # A fresh process has no transport FD. It can record a veto only.
            # The harness retains the original pins and the intent to retry it.
            SHARED['recover'](node, directory, pins, phase, b'registered', None)
        if lost:
            # Challenge the *actual* residual output after the durable notice.
            # Losing the receiver is insufficient if a peer copy leaked too.
            try:
                assert output.send(attempt) == len(attempt)
            except BrokenPipeError:
                assert mode != 'leaked-peer'
                if sealed:
                    assert sink.recv(128) == b''
            else:
                assert mode == 'leaked-peer'
                ident = SHARED['CRED'].pack(os.getpid(), os.getuid(), os.getgid())
                SHARED['receive_packet'](sink, attempt, ident)
                late = True
                output.close()
                assert sink.recv(128) == b''
        assert SHARED['ledger'](directory) == (*prior, 1)
        print(json.dumps(dict(mode=mode, packets=int(sent) + int(late), late=late, phase=phase,
                              pending=1, observedEOF=not lost, recoveryKilled=lost)))


if __name__ == '__main__':
    assert sys.platform == 'linux' and os.environ['NODE_ENV'] == 'test' and __debug__
    if sys.argv[1] == 'guard':
        recovery(Path(sys.argv[2]))
    else:
        run(sys.argv[1], Path(sys.argv[2]), sys.argv[3])
