"""Adversarial timing for the synthetic consent ledger and Unix sender."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import runpy
import socket
import subprocess
import sys
from uuid import uuid4

HERE = Path(__file__).resolve()
PREVIOUS = HERE.with_name('run-ingress-consent-sole-owner.py')
LAB = runpy.run_path(str(PREVIOUS))
SHARED = LAB['SHARED']
PIN = runpy.run_path(str(HERE.with_name('ingress_consent_sender_cut.py')))['pin_sender']
WRITER = LAB['HELPERS'] / 'ingress-consent-cut-writer.mjs'
FAULTS = ('lost-custody', 'wrong-end', 'wrong-cookie', 'wrong-generation')
CASES = ('before', 'after', 'started', 'lost-proof', 'queued', *FAULTS)


def blocked(sender, payload):
    try:
        sender.send(payload)
    except BrokenPipeError:
        return
    raise AssertionError('sender still writable')


def run(node, directory, case):
    assert case in CASES
    original = str(uuid4())
    attempt = original.encode()
    phase = 'started' if case == 'started' else 'armed'
    early = case in ('after', 'queued', 'started')
    fault = case in FAULTS

    with ExitStack() as stack:
        def launch(args, **kwargs):
            child = subprocess.Popen(args, **kwargs)
            stack.callback(SHARED['reap'], child)
            return child

        def pair():
            left, right = SHARED['pair'](stack)
            left.settimeout(10)
            return left, right

        sink, output = pair()
        sink.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        # Independent custody copy plus two leaked endpoints. One more copy
        # stays in the kernel's ancillary queue until after both deaths and veto.
        custody = stack.enter_context(output.dup())
        sender_pin = PIN(custody)
        held, rights = pair()
        assert socket.send_fds(rights, [b'fd'], [output.fileno()]) == 2
        check, monitor = pair()
        guard = launch([sys.executable, '-I', '-B', str(PREVIOUS), 'guard', str(directory)],
                       stdin=sink, stdout=monitor)
        monitor.close()
        probe, control = pair()
        owner = launch([node, str(LAB['OWNER']), str(directory), original], stdin=control, stdout=output)
        control.close()
        root = json.loads(probe.recv(1024))
        assert root['id'] == original and root['dir'] == str(directory)
        pin = dict(file=root['file'], generation=root['generation'], id=original, sender=sender_pin)
        prior = (root['generation'], original, phase)
        probe.sendall(b'continue')
        assert probe.recv(128) == b'before'
        SHARED['locked'](directory, writing=True)
        check.sendall(b'empty')
        assert check.recv(128) == b'open'
        if early:
            probe.sendall(b'continue')
            assert probe.recv(128) == b'after'
            SHARED['locked'](directory, writing=True)
            if case != 'queued':
                check.sendall(json.dumps([owner.pid, original]).encode())
                assert check.recv(128) == b'observed'
            if case == 'started':
                probe.sendall(b'continue')
                assert probe.recv(128) == b'committed'
        LAB['kill'](owner)
        assert SHARED['ledger'](directory) == (*prior, 0)
        # Reproduce the original failure: no destination shutdown. The
        # recuperator loses its pending UPDATE before it can commit.
        check.sendall(b'interrupt')
        assert check.recv(128) == b'uncommitted'
        SHARED['locked'](directory, writing=True)
        assert (directory/'notice.sqlite-journal').stat().st_size > 0
        LAB['kill'](guard)
        assert SHARED['ledger'](directory) == (*prior, 0)

        def register(seal, endpoint, *, crash=False, repeat=False):
            link, worker = pair()
            fds = () if endpoint is None else (endpoint.fileno(),)
            successor = launch([node, str(WRITER), json.dumps(root), json.dumps(seal), *map(str, fds)],
                               stdin=worker, pass_fds=fds)
            worker.close()
            assert link.recv(128) == (b'unknown' if fault and not repeat else b'cut')
            SHARED['locked'](directory, writing=True)
            assert SHARED['ledger'](directory) == (*prior, int(repeat))
            if not fault or repeat:
                blocked(output, attempt)
            if crash:
                LAB['kill'](successor)
                assert SHARED['ledger'](directory) == (*prior, 0)
                blocked(output, attempt)
                return
            link.sendall(b'commit')
            expected = b'recorded-uncertain' if fault or repeat else b'recorded-after-cut'
            assert link.recv(128) == expected
            assert successor.wait(timeout=5) == 0
            assert SHARED['ledger'](directory) == (*prior, 1)

        if case == 'lost-proof':
            register(pin, custody, crash=True)
        supplied = pin
        endpoint = custody
        if case == 'wrong-end':
            endpoint = sink
        elif case == 'wrong-cookie':
            supplied = dict(pin, sender=dict(sender_pin, cookie=PIN(sink)['cookie']))
            assert supplied != pin
        elif case == 'wrong-generation':
            supplied = dict(pin, generation=str(uuid4()))
        elif case == 'lost-custody':
            custody.close()
            endpoint = None
        register(supplied, endpoint)
        raw, fds, flags, _ = socket.recv_fds(held, 8, 1, socket.MSG_CMSG_CLOEXEC)
        assert raw == b'fd' and len(fds) == 1 and not flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC)
        latent = stack.enter_context(socket.socket(fileno=fds[0]))
        assert PIN(latent) == PIN(output) == sender_pin
        if case == 'queued':
            # A byte accepted before shutdown may still arrive at the
            # application after commit. Credentials distinguish its origin.
            SHARED['receive_packet'](sink, attempt, SHARED['CRED'].pack(owner.pid, os.getuid(), os.getgid()))
        if fault:
            # Counterexample. Never report containment on a missing or
            # substituted FD. The intent nonetheless remains a durable veto.
            assert latent.send(attempt) == len(attempt)
            SHARED['receive_packet'](sink, attempt, SHARED['CRED'].pack(os.getpid(), os.getuid(), os.getgid()))
            if case != 'lost-custody':
                # A correct retry can stop remaining writes, but can never
                # certify the first commit after the fact.
                register(pin, custody, repeat=True)
        if case != 'lost-custody':
            blocked(output, attempt)
            blocked(latent, attempt)
            assert sink.recv(128) == b''
        # Neither close nor receiver shutdown is the reason for EPIPE. Both
        # leaked endpoints can still exchange a reverse-direction challenge.
        assert sink.send(b'peer-live') == 9
        output.settimeout(3)
        assert output.recv(128) == b'peer-live'
        assert SHARED['ledger'](directory) == (*prior, 1)
        print(json.dumps(dict(case=case, phase=phase, pending=1, ordered=not fault,
                              earlier=int(early), receivedAfter=int(fault or case == 'queued'),
                              writtenAfter=int(fault), reverseAlive=True)))


if __name__ == '__main__':
    assert sys.platform == 'linux' and os.environ['NODE_ENV'] == 'test' and __debug__
    run(sys.argv[1], Path(sys.argv[2]), sys.argv[3])
