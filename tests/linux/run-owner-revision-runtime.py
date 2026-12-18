#!/usr/bin/python3
"""Pin the synthetic credential digest for the packaged owner runtime test."""

import fcntl
import os
from pathlib import Path
import re
import secrets
import select
import shutil
import socket
import sys
from time import monotonic, sleep


SERVICE_ID = 1001
REPOSITORY = Path('/posta')
CREDENTIALS = Path('/run/credentials')
NODE = '/usr/local/bin/node'
PIN = CREDENTIALS / 'owner-pin.sha256'
PIN_FRAME_SIZE = 65
PIN_TIMEOUT = 90
TEST_TIMEOUT = 180
# One stage per fixture: the pin and the service credentials are single use.
STAGES = ('^packaged owner runtime authenticates', '^packaged owner runtime V5 login',
          '^packaged owner runtime V5 refuses', '^packaged owner runtime V5 reviews')
SESSION_NAMES = ('posta-owner-session-issue-key', 'posta-owner-session-lookup-key')


def require_isolation():
    # Exiting PID 1 also stops any remaining worker processes on the deadline.
    if (sys.platform != 'linux' or len(sys.argv) != 1 or os.getpid() != 1
            or os.getresuid() != (0, 0, 0) or not Path('/.dockerenv').is_file()):
        raise RuntimeError('start the fixture driver as the main process of a disposable Docker container')

    mounts = {}
    for entry in Path('/proc/self/mountinfo').read_text().splitlines():
        file_system, _, format_fields = entry.partition(' - ')
        _, _, device, root, target, options, *_ = file_system.split()
        mounts[target] = (device, root, set(options.split(',')), format_fields.split()[0])

    if 'ro' not in mounts.get('/posta', ('', '', set(), ''))[2]:
        raise RuntimeError('/posta requires a read-only mount')
    devices = []
    for target in ('/run', '/fixture'):
        device, root, options, kind = mounts.get(target, ('', '', set(), ''))
        if root != '/' or kind != 'tmpfs' or 'rw' not in options:
            raise RuntimeError(f'{target} requires a writable tmpfs mount')
        devices.append(device)
    if devices[0] == devices[1]:
        raise RuntimeError('/run and /fixture require separate tmpfs mounts')


def reclaim(path):
    # Only CAP_CHOWN is available: take each entry before removing the tree.
    os.lchown(path, 0, 0)
    if path.is_symlink() or not path.is_dir():
        return
    path.chmod(0o700)
    for child in list(path.iterdir()):
        reclaim(child)


def reset_credentials():
    if CREDENTIALS.exists():
        reclaim(CREDENTIALS)
        shutil.rmtree(CREDENTIALS)


def prepare_credentials():
    CREDENTIALS.mkdir(mode=0o755)
    directory = CREDENTIALS / 'posta-intake-coordinator.service'
    directory.mkdir(mode=0o700)
    os.chown(directory, SERVICE_ID, SERVICE_ID)
    # A decoy owned by root: the service user may read it, yet it is not the
    # service's own credential. Synthetic bytes, never a usable key.
    decoy = CREDENTIALS / 'posta-owner-session-root'
    decoy.mkdir(mode=0o755)
    for name in SESSION_NAMES:
        path = decoy / name
        path.write_bytes(secrets.token_bytes(32))
        path.chmod(0o444)


def start_node(pattern):
    scope, supervisor = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    peer, sender = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    pin_reader, pin_writer = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    worker_sockets = ((scope, 6), (supervisor, 7), (pin_writer, 9), (peer, 34), (sender, 35))
    for channel in (scope, supervisor, peer, sender):
        channel.setblocking(False)

    pid = os.fork()
    if pid == 0:
        try:
            os.setgroups([])
            os.setgid(SERVICE_ID)
            os.setuid(SERVICE_ID)
            pin_reader.close()
            # Copy above the largest target before remapping overlapping FDs.
            descriptors = [(fcntl.fcntl(channel, fcntl.F_DUPFD_CLOEXEC, 36), target)
                           for channel, target in worker_sockets]
            for channel, _ in worker_sockets:
                channel.close()
            for source, target in descriptors:
                os.dup2(source, target, inheritable=True)
                os.close(source)
            os.chdir(REPOSITORY)
            os.execve(NODE, (NODE, '--test-name-pattern=' + pattern,
                             'tests/owner-revision-restart.test.mjs', '--local-fd6', '--packaged-owner'),
                      {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': '/tmp', 'TMPDIR': '/fixture',
                       'NODE_ENV': 'test', 'INVOCATION_ID': '5' * 32})
        except (OSError, ValueError) as error:
            print(f'owner runtime fixture: could not start Node ({error})', file=sys.stderr, flush=True)
            os._exit(70)

    for channel, _ in worker_sockets:
        channel.close()
    return pid, pin_reader


def install_pin(frame):
    if re.fullmatch(rb'[0-9a-f]{64}\n', frame) is None:
        raise RuntimeError('invalid owner credential digest frame')
    descriptor = os.open(PIN, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o444)
    with os.fdopen(descriptor, 'wb') as handle:
        handle.write(frame)
        handle.flush()
        os.fsync(handle.fileno())


def wait_for_test(pid, channel):
    frame = b''
    pinned = False
    start = monotonic()
    while monotonic() < start + TEST_TIMEOUT:
        finished, status = os.waitpid(pid, os.WNOHANG)
        if finished:
            exit_code = os.waitstatus_to_exitcode(status)
            if exit_code == 0 and not pinned:
                raise RuntimeError('owner runtime completed without pinning the credentials')
            return exit_code if exit_code >= 0 else 128 - exit_code
        if not pinned and monotonic() >= start + PIN_TIMEOUT:
            raise RuntimeError('owner credential digest deadline exceeded')
        if pinned or channel.fileno() == -1:
            sleep(0.05)
            continue
        ready, _, _ = select.select([channel], [], [], 0.05)
        if not ready:
            continue
        part = channel.recv(PIN_FRAME_SIZE + 1 - len(frame))
        if not part:
            channel.close()
            continue
        frame += part
        if len(frame) >= PIN_FRAME_SIZE or b'\n' in frame:
            # The worker sends one frame and waits for the reply. Reject extra
            # bytes already queued and close the channel after the sole reply.
            try:
                extra = channel.recv(1, socket.MSG_DONTWAIT)
            except BlockingIOError:
                extra = b''
            if extra:
                raise RuntimeError('invalid owner credential digest frame')
            install_pin(frame)
            channel.sendall(b'ok\n')
            channel.close()
            pinned = True
    raise RuntimeError('owner runtime fixture deadline exceeded')


def main():
    require_isolation()
    os.umask(0o022)
    for pattern in STAGES:
        reset_credentials()
        prepare_credentials()
        pid, channel = start_node(pattern)
        with channel:
            code = wait_for_test(pid, channel)
        if code != 0:
            return code
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, RuntimeError) as error:
        print(f'owner runtime fixture: {error}', file=sys.stderr)
        sys.exit(1)
