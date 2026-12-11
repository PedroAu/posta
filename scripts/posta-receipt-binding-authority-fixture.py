#!/usr/bin/python3
"""Single-process synthetic CAS for the receipt-fixture binding. Linux only."""

import argparse
from contextlib import ExitStack
import json
import os
import re
import select
import selectors
import socket
import stat
import struct
import sys


PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_BINDING_ELECTION_V1"
LIMIT = 4096
MAX_CHALLENGES = 65536
CREDENTIAL = struct.Struct("3i")
FD_SIZE = struct.calcsize("i")
SCOPE_FIELDS = ("installationId", "storeId", "generationId", "epochId")
DIGEST_FIELDS = ("bindingSha256", "e2MaterialsSha256", "handoverSha256")
BINDING_FIELDS = (*DIGEST_FIELDS, "mainDev", "mainIno")
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")
HEX32 = re.compile(r"[a-f0-9]{32}")
HEX64 = re.compile(r"[a-f0-9]{64}")
UINT64 = re.compile(r"0|[1-9][0-9]{0,19}")


def unavailable():
    return RuntimeError("receipt binding authority fixture unavailable")


def fixture_required():
    if (sys.platform != "linux" or os.environ.get("NODE_ENV") != "test"
            or os.environ.get("POSTA_TEST_SLICE") != "1"
            or "AWS_LAMBDA_FUNCTION_NAME" in os.environ
            or os.getuid() != os.geteuid() or os.getgid() != os.getegid()):
        raise unavailable()


def pairs(items):
    result = {}
    for name, value in items:
        if name in result:
            raise unavailable()
        result[name] = value
    return result


def reject_constant(_value):
    raise unavailable()


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def parse_frame(frame):
    value = json.loads(frame.decode("ascii"), object_pairs_hook=pairs, parse_constant=reject_constant)
    if not isinstance(value, dict) or canonical(value) != frame:
        raise unavailable()
    return value


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def scope_key(scope):
    if (not isinstance(scope, dict) or set(scope) != set(SCOPE_FIELDS)
            or scope["storeId"] != "main"
            or not all(matches(ID, scope[field]) for field in SCOPE_FIELDS)):
        raise unavailable()
    return tuple(scope[field] for field in SCOPE_FIELDS)


def valid_binding(binding):
    if (not isinstance(binding, dict) or set(binding) != set(BINDING_FIELDS)
            or not all(matches(HEX64, binding[field]) for field in DIGEST_FIELDS)
            or not all(matches(UINT64, binding[field]) and int(binding[field]) < 2**64
                       for field in ("mainDev", "mainIno"))
            or binding["mainIno"] == "0"):
        raise unavailable()


def close_rights(ancillary):
    for level, kind, value in ancillary:
        if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
            count = len(value) // FD_SIZE
            for descriptor in struct.unpack(f"{count}i", value[:count * FD_SIZE]):
                os.close(descriptor)


def credentialled_packet(connection, expected_peer):
    frame, ancillary, flags, _ = connection.recvmsg(
        LIMIT + 1, socket.CMSG_SPACE(CREDENTIAL.size), socket.MSG_CMSG_CLOEXEC
    )
    close_rights(ancillary)
    if (not frame or len(frame) > LIMIT or flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC)
            or len(ancillary) != 1):
        raise unavailable()
    level, kind, value = ancillary[0]
    if (level != socket.SOL_SOCKET or kind != socket.SCM_CREDENTIALS
            or len(value) != CREDENTIAL.size or CREDENTIAL.unpack(value) != expected_peer):
        raise unavailable()
    return parse_frame(frame)


def private_endpoint(fd, owned):
    connection = owned.enter_context(socket.socket(fileno=fd))
    if (connection.family != socket.AF_UNIX
            or connection.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_SEQPACKET
            or connection.getsockname() or connection.getpeername()):
        raise unavailable()
    connection.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
    connection.settimeout(2)
    return connection


class BindingAuthority:
    """One CAS store shared by both roles. The observer can never propose a value."""

    def __init__(self, scope):
        self.scope = scope_key(scope)
        self.winner = None
        self.seen = set()

    def reply(self, request, may_elect):
        operation = request.get("op")
        challenge = request.get("challenge")
        expected = {"protocol", "op", "challenge", "scope"}
        if operation == "electBinding" and may_elect:
            expected.add("binding")
        elif operation != "observeBinding":
            raise unavailable()
        if (set(request) != expected or request["protocol"] != PROTOCOL
                or scope_key(request["scope"]) != self.scope or not matches(HEX32, challenge)
                or challenge in self.seen or len(self.seen) >= MAX_CHALLENGES):
            raise unavailable()
        self.seen.add(challenge)

        state = "ELECTED"
        if operation == "electBinding":
            proposed = request["binding"]
            valid_binding(proposed)
            if self.winner is None:
                self.winner = proposed
            elif proposed != self.winner:
                state = "CONFLICT"
        elif self.winner is None:
            state = "ABSENT"

        return {
            "protocol": PROTOCOL, "op": operation, "challenge": challenge, "scope": request["scope"],
            "transport": "RESPONSE_RECEIVED", "state": state, "winner": self.winner,
        }


def serve(elect_fd, observe_fd, ready_fd, elect_pid, observe_pid, scope):
    fixture_required()
    if (min(elect_fd, observe_fd, ready_fd) < 3 or len({elect_fd, observe_fd, ready_fd}) != 3
            or min(elect_pid, observe_pid) <= 1 or elect_pid == observe_pid
            or os.fstat(elect_fd).st_ino == os.fstat(observe_fd).st_ino
            or not stat.S_ISFIFO(os.fstat(ready_fd).st_mode)):
        raise unavailable()
    authority = BindingAuthority(scope)
    with ExitStack() as owned:
        selector = owned.enter_context(selectors.DefaultSelector())
        peer_fds = []
        for fd, pid, may_elect in ((elect_fd, elect_pid, True), (observe_fd, observe_pid, False)):
            connection = private_endpoint(fd, owned)
            pidfd = os.pidfd_open(pid)
            owned.callback(os.close, pidfd)
            peer_fds.append(pidfd)
            selector.register(pidfd, selectors.EVENT_READ)
            peer = (pid, os.getuid(), os.getgid())
            selector.register(connection, selectors.EVENT_READ, (peer, may_elect))

        # Readiness reports setup and liveness at this check. Each request
        # still authenticates its sender and checks both peers again.
        with os.fdopen(ready_fd, "wb", buffering=0) as ready:
            if select.select(peer_fds, [], [], 0)[0]:
                raise unavailable()
            ready.write(b"1")

        while True:
            events = selector.select()
            if any(key.data is None for key, _ in events):
                raise unavailable()
            for key, _ in events:
                peer, may_elect = key.data
                request = credentialled_packet(key.fileobj, peer)
                if select.select(peer_fds, [], [], 0)[0]:
                    raise unavailable()
                reply = canonical(authority.reply(request, may_elect))
                if (select.select(peer_fds, [], [], 0)[0]
                        or len(reply) > LIMIT or key.fileobj.send(reply) != len(reply)):
                    raise unavailable()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--elect-fd", type=int, required=True)
    parser.add_argument("--observe-fd", type=int, required=True)
    parser.add_argument("--ready-fd", type=int, required=True)
    parser.add_argument("--elect-pid", type=int, required=True)
    parser.add_argument("--observe-pid", type=int, required=True)
    for field in SCOPE_FIELDS:
        parser.add_argument(f"--{field}", required=True)
    args = parser.parse_args()
    try:
        serve(args.elect_fd, args.observe_fd, args.ready_fd, args.elect_pid, args.observe_pid,
              {field: getattr(args, field) for field in SCOPE_FIELDS})
    except (OSError, ValueError, RuntimeError, RecursionError):
        return 1
    return 1


if __name__ == "__main__":
    sys.exit(main())
