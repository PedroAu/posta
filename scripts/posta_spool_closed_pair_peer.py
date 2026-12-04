#!/usr/bin/python3
"""Unselected launcher-side decoder for supervisor-owned closed spool pairs.

The release launcher must authenticate the bootstrap and its process identity
before calling this decoder. The decoder alone is not a release or authority.
"""
import array
import errno
import fcntl
import grp
import json
import os
import secrets
import select
import socket
import stat
import struct
import time

PROTOCOL = 'POSTA_SPOOL_CLOSED_PAIR_V1'
LIMIT = 4096
CREDENTIAL = struct.Struct('3i')


def _fail():
    raise RuntimeError('closed spool pair offer unavailable')


def _pairs(items):
    value = {}
    for key, item in items:
        if key in value:
            _fail()
        value[key] = item
    return value


def receive_offer(channel, *, request_id, supervisor):
    """Receive exactly one frame and four CLOEXEC rights; close on any error."""
    descriptors = []
    try:
        raw, ancillary, flags, _ = channel.recvmsg(
            LIMIT + 1, socket.CMSG_SPACE(CREDENTIAL.size) + socket.CMSG_SPACE(64 * array.array('i').itemsize),
            socket.MSG_CMSG_CLOEXEC)
        # First collect every installed right, including on malformed messages,
        # so all of them are closed even if an earlier ancillary item is bad.
        for level, kind, payload in ancillary:
            if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
                rights = array.array('i')
                rights.frombytes(payload[:len(payload) - len(payload) % rights.itemsize])
                descriptors.extend(rights)
        rights_count = credentials_count = 0
        credential = None
        for level, kind, payload in ancillary:
            if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
                rights_count += 1
                if len(payload) % array.array('i').itemsize:
                    _fail()
            elif level == socket.SOL_SOCKET and kind == socket.SCM_CREDENTIALS and len(payload) == CREDENTIAL.size:
                credentials_count += 1
                credential = CREDENTIAL.unpack(payload)
            else:
                _fail()
        if (flags & (socket.MSG_CTRUNC | socket.MSG_TRUNC) or len(raw) > LIMIT or
                rights_count != 1 or credentials_count != 1 or len(descriptors) != 4 or credential != supervisor):
            _fail()
        value = json.loads(raw.decode('ascii'), object_pairs_hook=_pairs, parse_constant=lambda _: _fail())
        expected = {'protocol': PROTOCOL, 'op': 'offer', 'requestId': request_id}
        canonical = json.dumps(expected, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii') + b'\n'
        if value != expected or raw != canonical:
            _fail()
        identities = []
        for fd in descriptors:
            info = os.fstat(fd)
            if (not stat.S_ISSOCK(info.st_mode) or not fcntl.fcntl(fd, fcntl.F_GETFD) & fcntl.FD_CLOEXEC or
                    not fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_NONBLOCK):
                _fail()
            stream = socket.socket(fileno=fd)
            try:
                if (stream.family != socket.AF_UNIX or stream.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_STREAM or
                        CREDENTIAL.unpack(stream.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIAL.size)) != supervisor):
                    _fail()
            finally:
                stream.detach()
            identities.append((info.st_dev, info.st_ino))
        if len(set(identities)) != 4:
            _fail()
        return descriptors
    except BaseException:
        for fd in descriptors:
            os.close(fd)
        raise


def receive_accepted(channel, *, request_id, supervisor, deadline=None):
    """Terminal transport confirmation, never a runtime mode or grant."""
    raw, ancillary, flags, _ = channel.recvmsg(
        LIMIT + 1, socket.CMSG_SPACE(CREDENTIAL.size) + socket.CMSG_SPACE(64 * array.array('i').itemsize),
        socket.MSG_CMSG_CLOEXEC)
    rights = []
    try:
        for level, kind, payload in ancillary:
            if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
                received = array.array('i')
                received.frombytes(payload[:len(payload) - len(payload) % received.itemsize])
                rights.extend(received)
        if (not raw or len(raw) > LIMIT or flags & (socket.MSG_CTRUNC | socket.MSG_TRUNC) or
                len(ancillary) != 1 or ancillary[0][:2] != (socket.SOL_SOCKET, socket.SCM_CREDENTIALS) or
                len(ancillary[0][2]) != CREDENTIAL.size or CREDENTIAL.unpack(ancillary[0][2]) != supervisor):
            _fail()
        value = json.loads(raw.decode('ascii'), object_pairs_hook=_pairs, parse_constant=lambda _: _fail())
        expected = {'protocol': PROTOCOL, 'op': 'accepted', 'requestId': request_id}
        if value != expected or raw != json.dumps(expected, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii') + b'\n':
            _fail()
        # Require the broker's terminal close before returning to fork. This
        # detects delayed duplicate bytes rather than treating EAGAIN as EOF.
        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                _fail()
            channel.settimeout(remaining)
        if channel.recv(1):
            _fail()
    finally:
        for fd in rights:
            os.close(fd)


def acquire_spool_closed_pair(base):
    """Authenticate the fixed supervisor bootstrap and return four CLOEXEC FDs.

    Caller owns all returned descriptors and must perform the launcher mapping
    and pinned structural verification before exec. No grant is implied.
    """
    directory = pidfd = -1
    channel = None
    received = []
    promoted = []
    try:
        for slot in (29, 30, 31):
            try:
                os.fstat(slot)
            except OSError as error:
                if error.errno != errno.EBADF:
                    raise
            else:
                _fail()
        directory = base._open_absolute_directory('/run/posta-supervisor', (0,), (0o755,))
        name = 'spool-closed-pair.sock'
        edge = os.stat(name, dir_fd=directory, follow_symlinks=False)
        group = grp.getgrnam('posta-intake-coordinator').gr_gid
        if (not stat.S_ISSOCK(edge.st_mode) or
                (edge.st_uid, edge.st_gid, stat.S_IMODE(edge.st_mode)) != (0, group, 0o660)):
            _fail()
        supervisor = base._scope_supervisor_identity()
        pidfd = os.pidfd_open(supervisor[0], 0)
        channel = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
        channel.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        deadline = time.monotonic() + 20
        channel.settimeout(20)
        channel.connect('/run/posta-supervisor/' + name)
        peer = CREDENTIAL.unpack(channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIAL.size))
        if peer != (supervisor[0], 0, 0):
            _fail()
        request_id = secrets.token_hex(16)
        def message(op):
            return json.dumps({'protocol': PROTOCOL, 'op': op, 'requestId': request_id},
                              sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii') + b'\n'
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            _fail()
        channel.settimeout(remaining)
        channel.sendall(message('acquire'))
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            _fail()
        channel.settimeout(remaining)
        received = receive_offer(channel, request_id=request_id, supervisor=peer)
        identities = [(os.fstat(fd).st_dev, os.fstat(fd).st_ino) for fd in received]
        for fd in received:
            promoted.append(fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 64))
        for fd in received:
            os.close(fd)
        received = []
        if ([(os.fstat(fd).st_dev, os.fstat(fd).st_ino) for fd in promoted] != identities or
                base._scope_supervisor_identity() != supervisor or
                base._identity(edge) != base._identity(os.stat(name, dir_fd=directory, follow_symlinks=False))):
            _fail()
        poller = select.poll()
        poller.register(pidfd, select.POLLIN | select.POLLERR | select.POLLHUP)
        if poller.poll(0) or select.select([channel], [], [channel], 0)[0:3:2] != ([], []):
            _fail()
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            _fail()
        channel.settimeout(remaining)
        channel.sendall(message('ack'))
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            _fail()
        channel.settimeout(remaining)
        receive_accepted(channel, request_id=request_id, supervisor=peer, deadline=deadline)
        if time.monotonic() >= deadline or base._scope_supervisor_identity() != supervisor or poller.poll(0):
            _fail()
        result, promoted = tuple(promoted), []
        return result
    finally:
        for fd in received + promoted:
            os.close(fd)
        if channel is not None:
            channel.close()
        if pidfd >= 0:
            os.close(pidfd)
        if directory >= 0:
            os.close(directory)
