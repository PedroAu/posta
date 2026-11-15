#!/usr/bin/env python3
"""Synthetic systemd-only composition of the closed bootstrap and child.

Never installed by the candidate production unit. It opens only a synthetic
Node fixture and a synthetic scratch directory; it has no AWS credentials or
permission to issue READY, HTTP ACK, queue deletion or email. This experiment
is not a production entrypoint, continuous fence or recovery mechanism.
"""
import json
import os
from pathlib import Path
import pwd
import grp
import select
import signal
import socket
import stat
import sys
import time
import uuid


def require(value):
    if not value: raise RuntimeError('experimental supervisor unavailable')


def load_fixed(name):
    require(name in ('posta-supervisor-bootstrap.py', 'posta_experimental_generation.py'))
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open('/', flags)
    try:
        for part in ('opt', 'posta-supervisor', 'lib'):
            nxt = os.open(part, flags, dir_fd=fd); os.close(fd); fd = nxt
            current = os.fstat(fd)
            require(stat.S_ISDIR(current.st_mode) and current.st_uid == 0 and current.st_mode & 0o022 == 0)
        source = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
        try:
            info = os.fstat(source)
            require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1 and info.st_mode & 0o022 == 0 and info.st_size <= 131072)
            data = bytearray()
            while len(data) <= 131072:
                chunk = os.read(source, 131073 - len(data))
                if not chunk: break
                data.extend(chunk)
            after = os.fstat(source)
            fields = ('st_dev', 'st_ino', 'st_uid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
            require(len(data) <= 131072 and all(getattr(info, f) == getattr(after, f) for f in fields))
            module = {'__name__': 'posta_synthetic_' + name.replace('-', '_').replace('.', '_'), '__file__': '/opt/posta-supervisor/lib/' + name}
            exec(compile(bytes(data), module['__file__'], 'exec'), module)
            return module
        finally: os.close(source)
    finally: os.close(fd)


def cleanup(bootstrap, before, pin, process, parent, child, group, created):
    """Attempt every retirement even if an earlier close fails; never claim clean."""
    errors = []
    def attempt(fn):
        try: fn()
        except BaseException as exc: errors.append(exc)
    if process is not None: attempt(process._abort)
    if parent is not None: attempt(parent.close)
    if child is not None: attempt(child.close)
    if pin is not None: attempt(pin.close)
    attempt(lambda: bootstrap['_retire_slice_if_present'](before))
    if created:
        attempt(lambda: bootstrap['_retire_child_group'](before))
        attempt(group.rmdir)
    else:
        attempt(lambda: bootstrap['_retire_residual_child'](before))
    if errors: raise RuntimeError('experimental supervisor cleanup uncertain') from errors[0]


def read_supervisor_identity(bootstrap, stop_requested):
    # A signal can arrive while systemctl is querying an active unit. Retry
    # only after stop was actually requested, and recheck the full identity.
    try: return bootstrap['identity']()
    except RuntimeError:
        if not stop_requested(): raise
        return bootstrap['identity'](stopping=True)


def read_frame(sock):
    """Read one bounded synthetic line without buffering following messages."""
    data = bytearray()
    while len(data) < 4096:
        byte = sock.recv(1)
        if not byte: raise RuntimeError('experimental supervisor unavailable')
        data.extend(byte)
        if byte == b'\n':
            def unique(pairs):
                result = {}
                for key, value in pairs:
                    if key in result: raise RuntimeError('experimental supervisor unavailable')
                    result[key] = value
                return result
            return json.loads(bytes(data), object_pairs_hook=unique)
    raise RuntimeError('experimental supervisor unavailable')


def require_stopped_frame(sock):
    value = read_frame(sock)
    require(type(value) is dict and set(value) == {'event', 'stopped', 'admission', 'ack'}
            and value['event'] == 'fixture-stopped' and value['stopped'] is True
            and value['admission'] is False and value['ack'] is False)


def main():
    require(sys.platform == 'linux' and os.geteuid() == 0 and len(sys.argv) == 1 and os.environ.get('NODE_ENV') == 'test')
    bootstrap = load_fixed('posta-supervisor-bootstrap.py')
    generation_module = load_fixed('posta_experimental_generation.py')
    before = bootstrap['identity']()
    generation = str(uuid.uuid4())
    stop = False
    def request_stop(_signum, _frame):
        nonlocal stop
        stop = True
        if process is not None:
            # The gate reads this state after the supervisor releases its lock.
            # Failure closes the experiment; it cannot authorize work.
            process.cancel_release()
    pin = None; process = None; created = False; recorded = False
    signal.signal(signal.SIGUSR1, request_stop)
    signal.signal(signal.SIGTERM, request_stop)
    parent = child = None
    phase = 'startup'
    group = bootstrap['CHILD_GROUP']
    try:
        result = bootstrap['prepare'](generation)
        recorded = result == {'recorded': True, 'admission': False, 'ack': False}
        require(recorded and bootstrap['identity']() == before)
        pin = bootstrap['_pin_generation'](generation, before)
        require(pin.check() is True and not bootstrap['_retire_slice_if_present'](before) and not stop)
        group.mkdir(mode=0o700); created = True
        uid = pwd.getpwnam('nobody').pw_uid; gid = grp.getgrnam('nogroup').gr_gid
        scratch = Path('/run/posta-supervisor-lab/scratch')
        info = scratch.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == uid and info.st_gid == gid and stat.S_IMODE(info.st_mode) == 0o700)
        parent, child = socket.socketpair()
        process = generation_module['SyntheticGeneration'](unit=bootstrap['UNIT'], generation=generation, group=group,
            marker='/var/lib/posta-supervisor/generation.dirty', uid=uid, gid=gid,
            node='/opt/posta-supervisor/lab/node', entry=Path('/opt/posta-supervisor/lab/tests/helpers/supervised-coordinator-child.mjs'),
            gate='/opt/posta-supervisor/lib/posta_generation_child_gate.py', scratch=scratch, channel=child)
        child.close(); child = None
        if os.environ.get('POSTA_TEST_HOLD_GATE') == '1':
            print('synthetic-child-held admission=false ack=false', flush=True)
            while not stop:
                require(pin.check() is True and read_supervisor_identity(bootstrap, lambda: stop) == before)
                require(process.check(stopping=lambda: stop) == {'observed': True, 'admission': False, 'ack': False})
                time.sleep(.05)
            print('synthetic-gate-cancelled admission=false ack=false', flush=True)
            return
        require(pin.check() is True and read_supervisor_identity(bootstrap, lambda: stop) == before)
        def after_send_fixture():
            if os.environ.get('POSTA_TEST_HOLD_AFTER_SEND') == '1':
                print('synthetic-release-held admission=false ack=false', flush=True)
                while not stop: time.sleep(.05)
        process.release(lambda: stop, after_send=after_send_fixture)
        parent.settimeout(10)
        require(read_frame(parent) == {'event': 'fixture-poll'})
        print('synthetic-child-observed admission=false ack=false', flush=True)
        phase = 'monitor'
        while not stop:
            require(pin.check() is True and read_supervisor_identity(bootstrap, lambda: stop) == before and not bootstrap['_retire_slice_if_present'](before))
            if stop: break
            try: observed = process.check(stopping=lambda: stop)
            except generation_module['ChildExited']:
                if stop: break
                raise
            require(observed == {'observed': True, 'admission': False, 'ack': False})
            time.sleep(.1)
        phase = 'stop'
        require(pin.check() is True)
        require(process.stop(stopping=True) == {'stopped': True, 'admission': False, 'ack': False})
        phase = 'completion'
        require_stopped_frame(parent)
        print('synthetic-child-stopped admission=false ack=false', flush=True)
    except BaseException:
        status = 'not-created'
        if process is not None and process.proc is not None:
            result = process.proc.poll()
            status = 'running' if result is None else 'zero' if result == 0 else 'nonzero'
        # Synthetic, fixed categories only: no payload, errors or identifiers.
        print('synthetic-failure phase=' + phase + ' child=' + status, file=sys.stderr, flush=True)
        if recorded and not bootstrap['_note_reconciliation'](generation, before, 'startup_failure' if phase == 'startup' else 'child_failure'):
            print('reconciliation detail unavailable; generation remains closed', file=sys.stderr, flush=True)
        raise
    finally:
        try: cleanup(bootstrap, before, pin, process, parent, child, group, created)
        except BaseException:
            if recorded and not bootstrap['_note_reconciliation'](generation, before, 'supervisor_failure'):
                print('reconciliation detail unavailable; generation remains closed', file=sys.stderr, flush=True)
            raise



if __name__ == '__main__':
    try: main()
    except BaseException:
        print('experimental supervisor unavailable admission=false ack=false', file=sys.stderr, flush=True)
    # Intentionally never signal systemd readiness or production success.
    sys.exit(1)
