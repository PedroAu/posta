#!/usr/bin/env python3
"""Linux-only evidence for local closed-peer framing; no grant or authority."""

import json
import os
import select
import socket
import struct


UCRED = struct.Struct('3i')
ANC_SPACE = socket.CMSG_SPACE(UCRED.size)


def require(ok, label):
    if not ok:
        raise AssertionError(label)


def frame(op):
    body = (json.dumps({'nonce': '0123456789abcdef0123456789abcdef', 'op': op,
                        'protocol': 'POSTA_SPOOL_CLOSED_PEER_V1',
                        'role': 'spoolAuthority'},
                       sort_keys=True, separators=(',', ':'), ensure_ascii=True) + '\n').encode('ascii')
    return struct.pack('!H', len(body)) + body


def recv(sock, count, expected_pid):
    data, anc, flags, _ = sock.recvmsg(count, ANC_SPACE)
    require(data and not flags & socket.MSG_CTRUNC, 'missing data or truncated ancillary')
    require(len(anc) == 1 and anc[0][:2] == (socket.SOL_SOCKET, socket.SCM_CREDENTIALS),
            'missing or extra credential')
    require(UCRED.unpack(anc[0][2]) == (expected_pid, os.getuid(), os.getgid()),
            'wrong kernel credential')
    return data


def child_send(sock, payloads, explicit=True):
    try:
        for payload in payloads:
            if explicit:
                cred = UCRED.pack(os.getpid(), os.getuid(), os.getgid())
                sock.sendmsg([payload], [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, cred)])
            else:
                sock.sendall(payload)
    finally:
        sock.close()


def run_sender(payloads, reader, explicit=True):
    parent, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    parent.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
    child.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
    peer_before_fork = UCRED.unpack(parent.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED,
                                                       UCRED.size))[0]
    pid = os.fork()
    if pid == 0:
        parent.close()
        try:
            child_send(child, payloads, explicit=explicit)
            os._exit(0)
        except BaseException:
            os._exit(1)
    child.close()
    parent.settimeout(2)
    try:
        result = reader(parent, pid, peer_before_fork)
    finally:
        parent.close()
        _, status = os.waitpid(pid, 0)
        require(os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0, 'child failed')
    return result


def partial(sock, pid, peer_before_fork):
    require(peer_before_fork == os.getpid(), 'SO_PEERCRED before fork should be parent')
    full = frame('observed')
    head = recv(sock, 3, pid)
    tail = recv(sock, len(full) - len(head), pid)
    require(head + tail == full, 'partial frame mismatch')
    return True


def default_credential(sock, pid, peer_before_fork):
    require(recv(sock, 256, pid) == frame('observed'), 'default credential mismatch')
    return True


def immediate_duplicate(sock, pid, peer_before_fork):
    expected = frame('observed')
    got = recv(sock, len(expected) + 1, pid)
    require(got.startswith(expected) and len(got) > len(expected), 'extra queued byte not seen')
    return True


def late_duplicate():
    parent, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    parent.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
    child.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
    gate_r, gate_w = os.pipe()
    pid = os.fork()
    if pid == 0:
        parent.close()
        os.close(gate_w)
        try:
            cred = UCRED.pack(os.getpid(), os.getuid(), os.getgid())
            first = frame('observed')
            child.sendmsg([first], [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, cred)])
            os.read(gate_r, 1)
            child.sendmsg([first], [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, cred)])
            os._exit(0)
        except BaseException:
            os._exit(1)
    child.close()
    os.close(gate_r)
    parent.settimeout(2)
    try:
        expected = frame('observed')
        require(recv(parent, len(expected) + 1, pid) == expected, 'first frame mismatch')
        parent.setblocking(False)
        try:
            parent.recvmsg(1, ANC_SPACE)
            raise AssertionError('unexpected immediate duplicate')
        except BlockingIOError:
            pass  # EAGAIN proves only no data at this instant.
        os.write(gate_w, b'1')
        ready, _, _ = select.select([parent], [], [], 2)
        require(ready and recv(parent, 1, pid), 'late duplicate not detected')
    finally:
        parent.close()
        os.close(gate_w)
        _, status = os.waitpid(pid, 0)
        require(os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0, 'late child failed')
    return True


def main():
    results = {
        'explicitCredentialOnBothPartialReads': run_sender([frame('observed')], partial),
        'defaultCredentialWithoutExplicitCmsg': run_sender([frame('observed')], default_credential,
                                                           explicit=False),
        'duplicateAlreadyQueued': run_sender([frame('observed') * 2], immediate_duplicate),
        'duplicateAfterInitialEagain': late_duplicate(),
    }
    print(json.dumps(results, sort_keys=True))


if __name__ == '__main__':
    main()
