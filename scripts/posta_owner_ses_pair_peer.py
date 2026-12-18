#!/usr/bin/python3
"""Sender-side helper that installs the supervisor-created FD34 (policy 11, E1).

Loaded by the supervised owner SES launcher from bytes pinned by its own
credential digest. The endpoint, unit, descriptor number and identities are
fixed constants; nothing is taken from HTTP, argv or the environment beyond
systemd's INVOCATION_ID. This helper never reads or writes the data socket.
"""
import array
import errno
import fcntl
import grp
import json
import os
import re
import secrets
import select
import socket
import stat
import struct
import time

PROTOCOL = 'POSTA_SUPERVISOR_OWNER_SES_PAIR_V1'
DIRECTORY = '/run/posta-supervisor'
NAME = 'owner-ses-pair.sock'
GROUP = 'posta-owner-ses-channel'
CHANNEL_FD = 34
LIMIT = 4096
ROLE = 'sender'


def _fail():
    raise RuntimeError('owner SES descriptor unavailable')


def _supervisor_identity():
    """Supervisor identity from files only; this process must never spawn.

    The supervisor requires exactly {MainPID} in the calling unit's cgroup, so a
    systemctl child here is a role-inspection race (corrida-inspecao-cgroup-
    20261218.md). The invocation link is read before and after, and the exact
    cgroup, its invocation xattr and the process start time bind the identity.
    """
    unit = 'posta-coordinator-supervisor.service'
    group = '/system.slice/' + unit

    def invocation():
        value = os.readlink('/run/systemd/units/invocation:' + unit)
        if re.fullmatch('[a-f0-9]{32}', value) is None:
            _fail()
        return value

    before = invocation()
    directory = '/sys/fs/cgroup' + group
    with open(directory + '/cgroup.procs', encoding='ascii') as stream:
        members = stream.read().split()
    if not members or any(re.fullmatch('[1-9][0-9]*', item) is None for item in members):
        _fail()
    if os.getxattr(directory, 'user.invocation_id').decode('ascii') != before:
        _fail()
    mains = []
    for item in members:
        # The supervisor reaps its own short-lived children while this runs. A
        # member that vanished or moved between reads cannot be the main process,
        # so skip it; the main process stays bound by SO_PEERCRED and the final
        # start-time recheck.
        try:
            with open(f'/proc/{item}/stat', encoding='ascii') as stream:
                fields = stream.read().rsplit(')', 1)[1].split()
            with open(f'/proc/{item}/cgroup', encoding='ascii') as stream:
                memberships = stream.read().splitlines()
        except (FileNotFoundError, ProcessLookupError):
            continue
        if len(fields) < 20:
            _fail()
        if memberships.count('0::' + group) != 1:
            if fields[1] == '1':
                _fail()
            continue
        if fields[1] == '1':
            mains.append((int(item), fields[19]))
    if len(mains) != 1 or invocation() != before:
        _fail()
    return mains[0][0], before, mains[0][1], group


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode('ascii') + b'\n'


def _pairs(items):
    value = {}
    for name, item in items:
        if name in value:
            _fail()
        value[name] = item
    return value


def _receive(channel, expected_descriptors, deadline):
    raw = b''
    descriptors = []
    try:
        while b'\n' not in raw:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                _fail()
            channel.settimeout(remaining)
            body, ancillary, flags, _ = channel.recvmsg(LIMIT + 1 - len(raw), socket.CMSG_SPACE(16), socket.MSG_CMSG_CLOEXEC)
            for level, kind, value in ancillary:
                if level != socket.SOL_SOCKET or kind != socket.SCM_RIGHTS or len(value) % array.array('i').itemsize:
                    _fail()
                received = array.array('i')
                received.frombytes(value)
                descriptors.extend(received)
            if flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC) or not body or len(descriptors) > expected_descriptors:
                _fail()
            raw += body
            if len(raw) > LIMIT:
                _fail()
        value = json.loads(raw.decode('ascii'), object_pairs_hook=_pairs, parse_constant=lambda _: _fail())
        if type(value) is not dict or _canonical(value) != raw or len(descriptors) != expected_descriptors:
            _fail()
        return value, descriptors
    except BaseException:
        for descriptor in descriptors:
            os.close(descriptor)
        raise


def acquire_sender_descriptor(base, release_sha256):
    """Return 34 once the supervisor confirmed it; the caller must have reserved nothing at 34."""
    if not isinstance(release_sha256, str) or re.fullmatch('[a-f0-9]{64}', release_sha256) is None:
        _fail()
    try:
        os.fstat(CHANNEL_FD)
    except OSError as error:
        if error.errno != errno.EBADF:
            raise
    else:
        _fail()  # Never silently overwrite an existing descriptor.
    # Reserve before opening the directory/control socket: either could
    # otherwise consume FD34 and be silently overwritten by the received FD.
    os.dup2(0, CHANNEL_FD, inheritable=False)
    directory = -1
    channel = None
    pidfd = -1
    received = -1
    try:
        directory = base._open_absolute_directory(DIRECTORY, (0,), (0o755,))
        edge = os.stat(NAME, dir_fd=directory, follow_symlinks=False)
        if (not stat.S_ISSOCK(edge.st_mode) or
                (edge.st_uid, edge.st_gid, stat.S_IMODE(edge.st_mode)) != (0, grp.getgrnam(GROUP).gr_gid, 0o660)):
            _fail()
        supervisor = _supervisor_identity()
        pidfd = os.pidfd_open(supervisor[0], 0)
        channel = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
        channel.settimeout(20)
        channel.connect(DIRECTORY + '/' + NAME)
        peer = struct.unpack('3i', channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
        if peer != (supervisor[0], 0, 0):
            _fail()
        request_id = secrets.token_hex(16)
        channel.sendall(_canonical(dict(protocol=PROTOCOL, op='acquire', requestId=request_id, role=ROLE)))
        deadline = time.monotonic() + 20
        response, descriptors = _receive(channel, 1, deadline)
        received = descriptors[0]
        fields = {'protocol', 'op', 'role', 'requestId', 'session', 'localGeneration', 'bootId',
                  'supervisorInvocationId', 'peerInvocationId', 'peerArtifactSha256', 'fd'}
        with open('/proc/sys/kernel/random/boot_id', encoding='ascii') as stream:
            boot = stream.read().strip()
        if (set(response) != fields or response['protocol'] != PROTOCOL or response['op'] != 'descriptor' or
                response['role'] != ROLE or response['requestId'] != request_id or
                not isinstance(response['session'], str) or re.fullmatch('[a-f0-9]{64}', response['session']) is None or
                not isinstance(response['localGeneration'], str) or
                re.fullmatch('[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}', response['localGeneration']) is None or
                response['bootId'] != boot or response['supervisorInvocationId'] != supervisor[1] or
                response['peerInvocationId'] != os.environ.get('INVOCATION_ID') or
                response['peerArtifactSha256'] != release_sha256 or
                type(response['fd']) is not int or response['fd'] != CHANNEL_FD):
            _fail()
        info = os.fstat(received)
        if not stat.S_ISSOCK(info.st_mode) or not fcntl.fcntl(received, fcntl.F_GETFL) & os.O_NONBLOCK:
            _fail()
        stream = socket.socket(fileno=received)
        try:
            if stream.family != socket.AF_UNIX or stream.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_STREAM:
                _fail()
            # The pair's credentials name its creator: the supervisor process.
            creator = struct.unpack('3i', stream.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
            if creator != (supervisor[0], 0, 0):
                _fail()
        finally:
            stream.detach()
        if received != CHANNEL_FD:
            os.dup2(received, CHANNEL_FD, inheritable=False)
            os.close(received)
        received = -1
        channel.sendall(_canonical(dict(protocol=PROTOCOL, op='installed', requestId=request_id,
                                        session=response['session'], fd=CHANNEL_FD)))
        ready, _ = _receive(channel, 0, deadline)
        if (ready != dict(response, op='ready') or _supervisor_identity() != supervisor or
                base._identity(edge) != base._identity(os.stat(NAME, dir_fd=directory, follow_symlinks=False))):
            _fail()
        actual = os.fstat(CHANNEL_FD)
        if (actual.st_dev, actual.st_ino) != (info.st_dev, info.st_ino):
            _fail()
        poller = select.poll()
        poller.register(pidfd, select.POLLIN | select.POLLERR | select.POLLHUP)
        if poller.poll(0):
            _fail()
        return CHANNEL_FD
    except BaseException:
        os.close(CHANNEL_FD)
        raise
    finally:
        if received >= 0:
            os.close(received)
        if channel is not None:
            channel.close()
        if pidfd >= 0:
            os.close(pidfd)
        if directory >= 0:
            os.close(directory)
