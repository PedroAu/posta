#!/usr/bin/python3
"""Writer launcher of the policy 11 owner SES TLS writer (lot S4b-3a, lab only, inert).

Not wired: no unit selects it in a policy and no release contains it yet. It is
the ExecStart of the writer unit candidate. The supervisor, not systemd, owns
the four descriptors the writer needs, so this process:

1. starts with only 0, 1 and 2 (anything else refuses);
2. connects to the supervisor writer broker socket (root owned SOCK_SEQPACKET);
3. receives exactly [writer end of fd 35, control end of fd 36, attempt fd 38]
   in ONE SCM_RIGHTS datagram, then the `ready` datagram that the broker sends
   only after it closed its own copies of all three;
4. installs them at 35, 36 and 38, opens fd 37 (the arbitration inode)
   O_RDONLY itself, so the supervisor never has to open that inode a second time,
   and closes every other descriptor;
5. execs exactly `/usr/bin/python3 -I -B /opt/posta/libexec/posta_owner_ses_tls_writer.py`.

It never spawns, forks or loads other code: one execve at the end. Paths are
constants; `run()` takes them as keyword defaults only so a lab harness can
point them at a fixture tree (the unit always calls `run()` with none).
"""
import array
import errno
import fcntl
import os
import socket
import stat
import sys

BROKER = '/run/posta-supervisor/owner-ses-writer.sock'
ARBITRATION = '/run/posta-owner-ses-arbitration/sender.lock'
PYTHON = '/usr/bin/python3'
WRITER = '/opt/posta/libexec/posta_owner_ses_tls_writer.py'
PROTOCOL = 'POSTA_OWNER_SES_WRITER_BROKER_V1'
REQUEST = b'{"op":"acquire","protocol":"' + PROTOCOL.encode() + b'","role":"writer"}'
DESCRIPTORS = b'{"fds":[35,36,38],"op":"descriptors","protocol":"' + PROTOCOL.encode() + b'"}'
READY = b'{"op":"ready","protocol":"' + PROTOCOL.encode() + b'"}'
HANDOFF_FD, CONTROL_FD, ARBITRATION_FD, ATTEMPT_FD = 35, 36, 37, 38
FINAL_FDS = (0, 1, 2, HANDOFF_FD, CONTROL_FD, ARBITRATION_FD, ATTEMPT_FD)
TIMEOUT = 5.0
LIMIT = 512
HIGHEST = 1 << 20


def _unavailable():
    return RuntimeError('owner SES writer launcher unavailable')


def _fd_table():
    """Open descriptor numbers, without the one that lists them."""
    own = '/proc/%d/fd' % os.getpid()
    names = os.listdir('/proc/self/fd')
    if not all(name.isdecimal() for name in names):
        raise _unavailable()
    table = []
    for name in names:
        try:
            if os.readlink('/proc/self/fd/' + name) == own:
                continue
        except OSError as error:
            if error.errno != errno.ENOENT:
                raise
            continue
        table.append(int(name))
    return sorted(table)


def _seqpacket(fd):
    info = os.fstat(fd)
    if not stat.S_ISSOCK(info.st_mode):
        raise _unavailable()
    with socket.socket(fileno=os.dup(fd)) as probe:
        if probe.family != socket.AF_UNIX or probe.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_SEQPACKET:
            raise _unavailable()


def _receive(channel):
    """One datagram, its descriptors (close-on-exec) and nothing else."""
    body, ancillary, flags, _ = channel.recvmsg(LIMIT + 1, socket.CMSG_SPACE(3 * 4), socket.MSG_CMSG_CLOEXEC)
    descriptors = array.array('i')
    for level, kind, data in ancillary:
        if level != socket.SOL_SOCKET or kind != socket.SCM_RIGHTS or len(data) % descriptors.itemsize:
            raise _unavailable()
        descriptors.frombytes(data)
    if flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC) or not body:
        for descriptor in descriptors:
            os.close(descriptor)
        raise _unavailable()
    return body, list(descriptors)


def _acquire(broker, supervisor_uid):
    edge = os.lstat(broker)
    if not stat.S_ISSOCK(edge.st_mode) or edge.st_uid != supervisor_uid:
        raise _unavailable()
    channel = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET | socket.SOCK_CLOEXEC)
    received = []
    try:
        channel.settimeout(TIMEOUT)
        channel.connect(broker)
        creds = channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
        if int.from_bytes(creds[4:8], sys.byteorder, signed=True) != supervisor_uid:
            raise _unavailable()
        if channel.send(REQUEST) != len(REQUEST):
            raise _unavailable()
        body, received = _receive(channel)
        if body != DESCRIPTORS or len(received) != 3:
            raise _unavailable()
        ready, extra = _receive(channel)
        if ready != READY or extra:
            for descriptor in extra:
                os.close(descriptor)
            raise _unavailable()
        return received
    except BaseException:
        for descriptor in received:
            os.close(descriptor)
        raise
    finally:
        channel.close()


def run(*, broker=BROKER, arbitration=ARBITRATION, python=PYTHON, writer=WRITER, supervisor_uid=0):
    if (sys.platform != 'linux' or len(sys.argv) != 1 or os.geteuid() <= 0
            or os.getresuid() != (os.geteuid(),) * 3 or os.getresgid() != (os.getegid(),) * 3
            or os.getegid() <= 0 or os.environ.get('NODE_ENV') != 'production'
            or os.environ.get('POSTA_INTAKE_ROLE') != 'owner-ses-writer'):
        raise _unavailable()
    if _fd_table() != [0, 1, 2]:
        raise _unavailable()
    received = _acquire(broker, supervisor_uid)
    arbitration_fd = -1
    try:
        handoff, control, attempt = received
        if any(descriptor in FINAL_FDS or descriptor <= 2 for descriptor in received):
            raise _unavailable()
        _seqpacket(handoff)
        _seqpacket(control)
        info = os.fstat(attempt)
        if not stat.S_ISREG(info.st_mode) or fcntl.fcntl(attempt, fcntl.F_GETFL) & os.O_ACCMODE != os.O_RDONLY:
            raise _unavailable()
        arbitration_fd = os.open(arbitration, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
        if not stat.S_ISREG(os.fstat(arbitration_fd).st_mode):
            raise _unavailable()
        if arbitration_fd in FINAL_FDS:
            # Cannot happen with an empty table; refuse rather than juggle.
            raise _unavailable()
        for source, target in ((handoff, HANDOFF_FD), (control, CONTROL_FD), (arbitration_fd, ARBITRATION_FD),
                               (attempt, ATTEMPT_FD)):
            os.dup2(source, target, inheritable=True)
            os.set_inheritable(target, True)
        os.closerange(3, HANDOFF_FD)
        os.closerange(ATTEMPT_FD + 1, HIGHEST)
        if _fd_table() != list(FINAL_FDS):
            raise _unavailable()
        os.execve(python, (python, '-I', '-B', writer), dict(os.environ))
    except BaseException:
        for descriptor in (*received, arbitration_fd):
            if descriptor > 2 and descriptor not in FINAL_FDS:
                try:
                    os.close(descriptor)
                except OSError as error:
                    if error.errno != errno.EBADF:
                        raise
        raise


if __name__ == '__main__':
    try:
        run()
    except BaseException:
        sys.stderr.write('{"ownerSesWriterLauncher":"unavailable"}\n')
        sys.exit(1)
