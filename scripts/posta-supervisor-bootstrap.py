#!/usr/bin/env python3
"""Closed candidate bootstrap for one systemd identity, not an admission gate.

It marks the fixed installation dirty and terminates unexpected members of its
own child cgroup. It does not start a coordinator, mount or open a database,
clear that record or grant ACK.
The host, service definition, executable and administrators remain trusted.
"""
import importlib.util
import importlib.machinery
import json
import os
import re
import subprocess
import stat
import sys
import time
import uuid
from pathlib import Path

UNIT = 'posta-coordinator-supervisor.service'
GROUP = '/system.slice/' + UNIT
CHILD_GROUP = Path('/sys/fs/cgroup' + GROUP + '/posta-generation')
GENERATION_SLICE = Path('/sys/fs/cgroup/system.slice/system-posta.slice')
# Stable administrator-managed source path. It deliberately does not traverse
# the application's mutable `current` symlink.
_LEDGER_PARTS = ('opt', 'posta-supervisor', 'lib', 'posta_generation_ledger.py')
_OWNER = 0
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


def _check_protected(info, *, directory):
    expected = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
    if not expected or info.st_uid != _OWNER or info.st_mode & 0o022 or (not directory and info.st_nlink != 1):
        raise RuntimeError('supervisor unavailable')


def _open_ledger_from(root_fd):
    """Internal directory-fd seam; public bootstrap always starts at /."""
    fd = os.dup(root_fd)
    try:
        _check_protected(os.fstat(fd), directory=True)
        for part in _LEDGER_PARTS[:-1]:
            child = os.open(part, _DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
            _check_protected(os.fstat(fd), directory=True)
        source = os.open(_LEDGER_PARTS[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
        try:
            _check_protected(os.fstat(source), directory=False)
            return source
        except BaseException:
            os.close(source)
            raise
    finally:
        os.close(fd)


def _open_ledger():
    """Root-owned path checks are not an independent code-signing pin."""
    fd = os.open('/', _DIR_FLAGS)
    try:
        return _open_ledger_from(fd)
    finally:
        os.close(fd)


def _load_ledger():
    fd = _open_ledger()
    try:
        before = os.fstat(fd)
        # Import through the already-open file description. Reopening the
        # original pathname after checking it would reintroduce a swap race.
        loader = importlib.machinery.SourceFileLoader('posta_generation_ledger', f'/proc/self/fd/{fd}')
        spec = importlib.util.spec_from_loader(loader.name, loader)
        if spec is None:
            raise RuntimeError('supervisor unavailable')
        ledger = importlib.util.module_from_spec(spec)
        # Compile from the pinned descriptor, then verify the source metadata
        # before running any module code. Privileged/root mutation and the
        # bootstrap/interpreter remain outside this check's trust boundary.
        code = loader.get_code(loader.name)
        if code is None:
            raise RuntimeError('supervisor unavailable')
        after = os.fstat(fd)
        fields = ('st_dev', 'st_ino', 'st_uid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        if any(getattr(before, name) != getattr(after, name) for name in fields):
            raise RuntimeError('supervisor unavailable')
        exec(code, ledger.__dict__)  # fixed root-protected source, not user input
        return ledger
    finally:
        os.close(fd)


def identity(*, stopping=False):
    if sys.platform != 'linux' or os.geteuid() != 0:
        raise RuntimeError('supervisor unavailable')
    value = subprocess.run(['/usr/bin/systemctl', '--system', 'show', '--all',
        '--property=MainPID,ControlGroup,InvocationID,ActiveState,Delegate,Restart', UNIT],
        check=True, capture_output=True, text=True, timeout=10,
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}).stdout
    lines = value.splitlines()
    if any('=' not in line for line in lines):
        raise RuntimeError('supervisor unavailable')
    props = dict(line.split('=', 1) for line in lines)
    if len(props) != len(lines) or set(props) != {'MainPID', 'ControlGroup', 'InvocationID', 'ActiveState', 'Delegate', 'Restart'}:
        raise RuntimeError('supervisor unavailable')
    invocation = props['InvocationID']
    if (props['MainPID'] != str(os.getpid()) or props['ControlGroup'] != GROUP or
            props['ActiveState'] not in (('active', 'activating', 'deactivating') if stopping else ('active', 'activating')) or props['Delegate'] != 'yes' or
            props['Restart'] != 'no' or not re.fullmatch(r'[0-9a-f]{32}', invocation) or
            os.environ.get('INVOCATION_ID') != invocation):
        raise RuntimeError('supervisor unavailable')
    memberships = Path('/proc/self/cgroup').read_text(encoding='ascii').splitlines()
    if memberships.count('0::' + GROUP) != 1:
        raise RuntimeError('supervisor unavailable')
    boot = Path('/proc/sys/kernel/random/boot_id').read_text(encoding='ascii').strip()
    if str(uuid.UUID(boot)) != boot:
        raise RuntimeError('supervisor unavailable')
    return (boot, invocation, props['MainPID'], props['ControlGroup'])


def prepare():
    before = identity()
    ledger = _load_ledger()
    if identity() != before:
        raise RuntimeError('supervisor unavailable')
    result = ledger.record_generation(str(uuid.uuid4()), before[1])
    # A changed identity after the write remains dirty and requires recovery.
    if identity() != before or result != {'recorded': True, 'admission': False, 'ack': False}:
        raise RuntimeError('supervisor unavailable')
    return {'recorded': True, 'admission': False, 'ack': False}


def _retire_group(group, expected_identity, *, timeout=10, missing_ok=False):
    """Terminate members of a fixed internal group, without clearing state.

    A successful observation covers this cgroup only. It does not establish
    that another cgroup, credentials or provider calls are fenced.
    """
    if identity(stopping=True) != expected_identity:
        raise RuntimeError('supervisor unavailable')
    if group not in (CHILD_GROUP, GENERATION_SLICE):
        raise RuntimeError('supervisor unavailable')
    try:
        group_fd = os.open(group, _DIR_FLAGS)
    except FileNotFoundError:
        if missing_ok:
            return False
        raise
    try:
        def assert_group_identity():
            opened = os.fstat(group_fd)
            current = os.stat(group, follow_symlinks=False)
            if (not stat.S_ISDIR(opened.st_mode) or not stat.S_ISDIR(current.st_mode) or
                    (opened.st_dev, opened.st_ino) != (current.st_dev, current.st_ino)):
                raise RuntimeError('supervisor unavailable')

        def populated():
            assert_group_identity()
            fd = os.open('cgroup.events', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=group_fd)
            try:
                data = os.read(fd, 4097)
            finally:
                os.close(fd)
            if len(data) > 4096:
                raise RuntimeError('supervisor unavailable')
            lines = [line.split() for line in data.decode('ascii').splitlines()]
            if any(len(line) != 2 for line in lines) or len({line[0] for line in lines}) != len(lines):
                raise RuntimeError('supervisor unavailable')
            value = dict(lines).get('populated')
            if value not in ('0', '1'):
                raise RuntimeError('supervisor unavailable')
            assert_group_identity()
            return value == '1'

        if not populated():
            if identity(stopping=True) != expected_identity:
                raise RuntimeError('supervisor unavailable')
            return False
        if identity(stopping=True) != expected_identity:
            raise RuntimeError('supervisor unavailable')
        assert_group_identity()
        fd = os.open('cgroup.kill', os.O_WRONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=group_fd)
        try:
            if os.write(fd, b'1') != 1:
                raise RuntimeError('supervisor unavailable')
        finally:
            os.close(fd)
        deadline = time.monotonic() + timeout
        while populated():
            if identity(stopping=True) != expected_identity or time.monotonic() >= deadline:
                raise RuntimeError('supervisor unavailable')
            time.sleep(.05)
        if identity(stopping=True) != expected_identity:
            raise RuntimeError('supervisor unavailable')
        return True
    finally:
        os.close(group_fd)


def _retire_child_group(expected_identity, *, timeout=10):
    return _retire_group(CHILD_GROUP, expected_identity, timeout=timeout)


def _retire_generation_slice(expected_identity, *, timeout=10, missing_ok=False):
    # This fixed slice is a separate systemd hierarchy, not a child of the
    # supervisor. Retirement alone does not prevent it from being restarted.
    return _retire_group(GENERATION_SLICE, expected_identity, timeout=timeout, missing_ok=missing_ok)


def _retire_slice_if_present(expected_identity):
    # Only absence on opening the slice itself is tolerated. A disappearance
    # during inspection or retirement is uncertain and remains a failure.
    return _retire_generation_slice(expected_identity, missing_ok=True)


def supervise_closed(stop, *, interval=1):
    """Keep an empty delegated child until an explicit stop or observed failure.

    This is a closed lifecycle candidate: there is no API for starting a
    generation, accepting ingress, mounting files or clearing the ledger.
    A dirty ledger always survives normal exit and process death. Root and the
    system manager remain trusted; this is not an anti-restore or host fence.
    """
    if not callable(getattr(stop, 'wait', None)) or interval <= 0 or interval > 10:
        raise RuntimeError('supervisor unavailable')
    before = identity()
    result = prepare()
    if identity() != before or result != {'recorded': True, 'admission': False, 'ack': False}:
        raise RuntimeError('supervisor unavailable')
    if stop.is_set():
        raise RuntimeError('supervisor unavailable')
    CHILD_GROUP.mkdir(mode=0o700)
    try:
        while True:
            if identity(stopping=stop.is_set()) != before:
                raise RuntimeError('supervisor unavailable')
            if _retire_slice_if_present(before):
                raise RuntimeError('supervisor unavailable')
            values = dict(line.split() for line in (CHILD_GROUP / 'cgroup.events').read_text(encoding='ascii').splitlines())
            if values.get('populated') != '0':
                raise RuntimeError('supervisor unavailable')
            if stop.wait(interval):
                break
        if identity(stopping=True) != before:
            raise RuntimeError('supervisor unavailable')
    finally:
        # Unexpected members are terminated before removing the group, but
        # their presence still requires recovery and cannot return success.
        try:
            slice_killed = _retire_slice_if_present(before)
        finally:
            killed = _retire_child_group(before)
            CHILD_GROUP.rmdir()
        if killed or slice_killed:
            raise RuntimeError('supervisor unavailable')
    return {'stopped': True, 'admission': False, 'ack': False}


if __name__ == '__main__':
    try:
        if len(sys.argv) != 1:
            raise RuntimeError('supervisor unavailable')
        import signal
        class StopSignal:
            requested = False
            def set(self, *_args): self.requested = True
            def is_set(self): return self.requested
            def wait(self, seconds):
                if not self.requested: time.sleep(seconds)
                return self.requested
        stop = StopSignal()
        signal.signal(signal.SIGTERM, stop.set)
        signal.signal(signal.SIGINT, stop.set)
        print(json.dumps(supervise_closed(stop), sort_keys=True))
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError):
        # Failure may occur after the dirty record reached disk; do not infer
        # absence from the missing confirmation.
        print(json.dumps({'recorded': None, 'admission': False, 'ack': False}), file=sys.stderr)
    # This closed candidate does not signal readiness or allow work.
    sys.exit(1)
