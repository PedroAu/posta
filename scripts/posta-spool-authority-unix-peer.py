#!/usr/bin/python3
"""Non-selectable closed peer prototype; no backend, authority or grant.

The supervisor-created socket identifies its root creator; process provenance,
launcher bootstrap and session monitoring remain separate required gates.
"""
import ctypes
import json
import os
import re
import select
import signal
import socket
import struct
import sys
import time

ROLE = 'spoolAuthority'
ENV_ROLE = 'intake-coordinator-spool-authority-channel'
FD = 29
CREDENTIAL = struct.Struct('3i')
LIMIT = 256


def fail():
    raise RuntimeError('closed spool peer unavailable')


def pairs(values):
    out = {}
    for key, value in values:
        if key in out:
            fail()
        out[key] = value
    return out


def encode(value):
    body = (json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True,
                       allow_nan=False) + '\n').encode('ascii')
    if not 0 < len(body) <= LIMIT - 2:
        fail()
    return struct.pack('!H', len(body)) + body


def _chunk(channel, count, deadline, expected):
    while True:
        left = deadline - time.monotonic()
        if left <= 0:
            fail()
        if not select.select([channel], [], [], left)[0]:
            fail()
        try:
            data, ancillary, flags, _ = channel.recvmsg(count, socket.CMSG_SPACE(CREDENTIAL.size))
        except InterruptedError:
            continue
        if not data or flags & (socket.MSG_CTRUNC | socket.MSG_TRUNC):
            fail()
        if (len(ancillary) != 1 or ancillary[0][:2] != (socket.SOL_SOCKET, socket.SCM_CREDENTIALS)
                or len(ancillary[0][2]) != CREDENTIAL.size or CREDENTIAL.unpack(ancillary[0][2]) != expected):
            fail()
        return data


def receive(channel, expected, deadline):
    buffer = bytearray()
    while len(buffer) < 2:
        buffer.extend(_chunk(channel, 3 - len(buffer), deadline, expected))
    length = struct.unpack('!H', buffer[:2])[0]
    if not 1 <= length <= LIMIT - 2:
        fail()
    total = 2 + length
    if len(buffer) > total:
        fail()
    while len(buffer) < total:
        buffer.extend(_chunk(channel, total - len(buffer) + 1, deadline, expected))
        if len(buffer) > total:
            fail()
    try:
        extra, _, _, _ = channel.recvmsg(1, socket.CMSG_SPACE(CREDENTIAL.size), socket.MSG_DONTWAIT)
    except BlockingIOError:
        extra = None
    if extra is not None:
        fail()
    raw = bytes(buffer[2:])
    try:
        data = json.loads(raw.decode('ascii'), object_pairs_hook=pairs, parse_constant=lambda _: fail())
    except (ValueError, UnicodeError, RecursionError):
        fail()
    if (type(data) is not dict or set(data) != {'protocol', 'op', 'role', 'nonce'} or
            data['protocol'] != 'POSTA_SPOOL_CLOSED_PEER_V1' or data['op'] != 'probe' or
            data['role'] != ROLE or type(data['nonce']) is not str or
            re.fullmatch('[0-9a-f]{32}', data['nonce']) is None or encode(data) != bytes(buffer)):
        fail()
    return data


def main():
    if (sys.platform != 'linux' or len(sys.argv) != 1 or os.getuid() <= 0 or
            os.getuid() != os.geteuid() or os.getgid() != os.getegid() or
            os.environ.get('NODE_ENV') != 'production' or os.environ.get('POSTA_PROCESS_ROLE') != ENV_ROLE or
            os.environ.get('AWS_LAMBDA_FUNCTION_NAME') is not None or
            os.environ.get('POSTA_TEST_SLICE') is not None):
        fail()
    parent = os.getppid()
    if parent <= 1 or ctypes.CDLL(None, use_errno=True).prctl(1, signal.SIGHUP, 0, 0, 0) != 0 or os.getppid() != parent:
        fail()
    channel = socket.socket(fileno=FD)
    # SO_PEERCRED identifies the socketpair creator (the supervisor), not
    # the later unprivileged Node parent. Bootstrap must independently pin it.
    expected = CREDENTIAL.unpack(channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIAL.size))
    if expected[0] <= 1 or expected[1:] != (0, 0):
        fail()
    channel.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
    channel.setblocking(False)
    seen = set()
    while os.getppid() == parent:
        ready = select.select([channel], [], [], 1)[0]
        if not ready:
            continue
        deadline = time.monotonic() + 15
        request = receive(channel, expected, deadline)
        if request['nonce'] in seen or len(seen) >= 65536:
            fail()
        seen.add(request['nonce'])
        response = dict(request, op='observed')
        frame = encode(response)
        credentials = CREDENTIAL.pack(os.getpid(), os.getuid(), os.getgid())
        while True:
            left = deadline - time.monotonic()
            if left <= 0 or not select.select([], [channel], [], left)[1]:
                fail()
            try:
                written = channel.sendmsg([frame], [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, credentials)])
                break
            except (BlockingIOError, InterruptedError):
                continue
        if written != len(frame):
            fail()
    fail()


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        sys.exit(1)
