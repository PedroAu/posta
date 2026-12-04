#!/usr/bin/env python3
"""Linux-only socket semantics probe for the V5 ownership amendment.

This is a fixture, not the supervisor/bootstrap implementation or a grant path.
"""

import array
import json
import os
import select
import socket
import stat
import struct


CRED = struct.Struct('3i')
INT = struct.Struct('i')
PARENT_AND_CREATOR = struct.Struct('2i')


def require(condition, label):
    if not condition:
        raise AssertionError(label)


def credentials(ancillary, expected_pid):
    items = [value for level, kind, value in ancillary
             if (level, kind) == (socket.SOL_SOCKET, socket.SCM_CREDENTIALS)]
    require(len(items) == 1 and len(items[0]) == CRED.size, 'credential count/size')
    require(CRED.unpack(items[0]) == (expected_pid, os.getuid(), os.getgid()), 'wrong credential')


def bootstrap_four_descriptors():
    a29, b29 = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    a30, b30 = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    server, client = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
    client.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
    supervisor_pid = os.getpid()
    pid = os.fork()
    if pid == 0:
        server.close()
        expected = [(os.fstat(original.fileno()).st_dev,
                     os.fstat(original.fileno()).st_ino)
                    for original in (a29, b29, a30, b30)]
        for original in (a29, b29, a30, b30):
            original.close()
        received = []
        try:
            client.settimeout(3)
            data, ancillary, flags, _ = client.recvmsg(
                32, socket.CMSG_SPACE(4 * INT.size) + socket.CMSG_SPACE(CRED.size))
            require(data == b'offer\n' and not flags & socket.MSG_CTRUNC, 'offer/truncation')
            require(len(ancillary) == 2, 'ancillary count')
            credentials(ancillary, supervisor_pid)
            rights = [value for level, kind, value in ancillary
                      if (level, kind) == (socket.SOL_SOCKET, socket.SCM_RIGHTS)]
            require(len(rights) == 1 and len(rights[0]) == 4 * INT.size, 'rights count/size')
            received = list(array.array('i', rights[0]))
            require(len(received) == 4 and len(set(received)) == 4, 'descriptor count')
            require(all(stat.S_ISSOCK(os.fstat(fd).st_mode) for fd in received), 'descriptor type')
            require([(os.fstat(fd).st_dev, os.fstat(fd).st_ino) for fd in received]
                    == expected, 'descriptor order/identity')
            for slot in (1, 3):
                endpoint = socket.socket(fileno=received[slot])
                require(CRED.unpack(endpoint.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED,
                                                         CRED.size)) ==
                        (supervisor_pid, os.getuid(), os.getgid()), 'B peer must be creator')
                endpoint.detach()
            client.sendmsg([b'ack\n'], [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS,
                                           CRED.pack(os.getpid(), os.getuid(), os.getgid()))])
            os._exit(0)
        except BaseException:
            os._exit(1)
        finally:
            for fd in received:
                os.close(fd)
            client.close()
    client.close()
    try:
        rights = array.array('i', [a29.fileno(), b29.fileno(), a30.fileno(), b30.fileno()])
        server.sendmsg([b'offer\n'], [
            (socket.SOL_SOCKET, socket.SCM_RIGHTS, rights),
            (socket.SOL_SOCKET, socket.SCM_CREDENTIALS,
             CRED.pack(supervisor_pid, os.getuid(), os.getgid()))])
        server.settimeout(3)
        data, ancillary, flags, _ = server.recvmsg(32, socket.CMSG_SPACE(CRED.size))
        require(data == b'ack\n' and not flags & socket.MSG_CTRUNC, 'ack/truncation')
        require(len(ancillary) == 1, 'ack ancillary count')
        credentials(ancillary, pid)
    finally:
        server.close()
        for original in (a29, b29, a30, b30):
            original.close()
        _, status = os.waitpid(pid, 0)
        require(os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0, 'launcher failed')
    return True


def idle_before_fd6():
    idle, helper = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    fd6, request = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        idle.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        helper.sendall(b'late')
        request.sendall(b'begin')
        ready, _, _ = select.select([fd6, idle], [], [], 2)
        require(set(ready) == {fd6, idle}, 'simultaneous readiness')
        # A conforming monitor handles idle first and revokes before reading FD6.
        data, ancillary, flags, _ = idle.recvmsg(16, socket.CMSG_SPACE(CRED.size))
        require(data == b'late' and not flags & socket.MSG_CTRUNC, 'late byte')
        credentials(ancillary, os.getpid())
        require(fd6.recv(16, socket.MSG_PEEK) == b'begin', 'FD6 consumed before idle')
    finally:
        for endpoint in (idle, helper, fd6, request):
            endpoint.close()
    return True


def helper_parent_distinct_from_creator_and_eof():
    supervisor, helper_end = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    supervisor.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
    creator_pid = os.getpid()
    launcher_pid = os.fork()
    if launcher_pid == 0:
        helper_pid = os.fork()
        if helper_pid == 0:
            supervisor.close()
            try:
                peer_pid, peer_uid, peer_gid = CRED.unpack(
                    helper_end.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CRED.size))
                require((peer_pid, peer_uid, peer_gid) ==
                        (creator_pid, os.getuid(), os.getgid()), 'helper peer/creator')
                helper_end.sendmsg([PARENT_AND_CREATOR.pack(os.getppid(), peer_pid)],
                                   [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS,
                                     CRED.pack(os.getpid(), os.getuid(), os.getgid()))])
                os._exit(0)
            except BaseException:
                os._exit(1)
        helper_end.close()
        _, child_status = os.waitpid(helper_pid, 0)
        supervisor.close()
        os._exit(0 if os.WIFEXITED(child_status) and os.WEXITSTATUS(child_status) == 0 else 1)
    helper_end.close()
    supervisor.settimeout(3)
    try:
        data, ancillary, flags, _ = supervisor.recvmsg(
            PARENT_AND_CREATOR.size, socket.CMSG_SPACE(CRED.size))
        require(len(data) == PARENT_AND_CREATOR.size and not flags & socket.MSG_CTRUNC,
                'helper response')
        require(PARENT_AND_CREATOR.unpack(data) == (launcher_pid, creator_pid),
                'helper PPID differs from socket creator')
        require(len(ancillary) == 1 and ancillary[0][:2] ==
                (socket.SOL_SOCKET, socket.SCM_CREDENTIALS), 'helper credential type')
        helper_pid, uid, gid = CRED.unpack(ancillary[0][2])
        require(helper_pid not in (launcher_pid, creator_pid) and
                (uid, gid) == (os.getuid(), os.getgid()), 'helper credential identity')
        require(supervisor.recv(1) == b'', 'EOF after last B closure')
    finally:
        supervisor.close()
        _, status = os.waitpid(launcher_pid, 0)
        require(os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0, 'launcher/helper failed')
    return True


if __name__ == '__main__':
    print(json.dumps({'bootstrapFourDescriptorsAndCreatorPeer': bootstrap_four_descriptors(),
                      'helperParentDistinctFromCreatorAndEof':
                      helper_parent_distinct_from_creator_and_eof(),
                      'idleReadinessBeforeFd6': idle_before_fd6()}, sort_keys=True))
