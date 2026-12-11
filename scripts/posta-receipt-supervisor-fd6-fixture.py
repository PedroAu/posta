#!/usr/bin/python3
"""Dedicated Linux fixture FD6 handshake. No domain or scope operations."""

from contextlib import ExitStack
import importlib.util
import os
from pathlib import Path
import secrets
import select
import socket
import stat
import sys


SPEC = importlib.util.spec_from_file_location("receipt_fixture_peer",
    Path(__file__).with_name("posta-receipt-binding-peer-fixture.py"))
BRIDGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BRIDGE)
AUTHORITY = BRIDGE.PROTOCOL
PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_SUPERVISOR_FD6_V1"
PROFILE = {"schemaVersion": "0019", "possibleKind": "campaign-revision",
           "queryOnly": True, "snapshotOnly": True, "scopeAvailable": False}


def startup_profile():
    profile = AUTHORITY.parse_frame(sys.stdin.buffer.readline(AUTHORITY.LIMIT + 1))
    if (set(profile) != {"scope", "instance", "nodePid", "authorityPid",
                         "nodeStart", "authorityStart", "bridgeStart"}
            or not all(AUTHORITY.matches(AUTHORITY.UINT64, profile[field])
                       for field in ("nodeStart", "authorityStart", "bridgeStart"))
            or not AUTHORITY.matches(AUTHORITY.HEX64, profile["instance"])
            or not all(type(profile[field]) is int and profile[field] > 1
                       for field in ("nodePid", "authorityPid"))):
        raise AUTHORITY.unavailable()
    AUTHORITY.scope_key(profile["scope"])
    return profile


def serve(observe_fd, ready_fd):
    AUTHORITY.fixture_required()
    if (min(observe_fd, ready_fd) <= 2 or len({observe_fd, ready_fd, 6}) != 3
            or not stat.S_ISFIFO(os.fstat(0).st_mode) or not stat.S_ISFIFO(os.fstat(ready_fd).st_mode)):
        raise AUTHORITY.unavailable()
    profile = startup_profile()
    bridge_pid = os.getppid()
    with ExitStack() as owned:
        fd6 = owned.enter_context(socket.socket(fileno=6))
        observer = owned.enter_context(socket.socket(fileno=observe_fd))
        if (fd6.family != socket.AF_UNIX or fd6.type != socket.SOCK_STREAM
                or observer.family != socket.AF_UNIX or observer.type != socket.SOCK_SEQPACKET):
            raise AUTHORITY.unavailable()
        for connection in (fd6, observer):
            connection.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            connection.settimeout(2)

        peer_fds = []
        expected = ((profile["nodePid"], profile["nodeStart"]),
                    (profile["authorityPid"], profile["authorityStart"]),
                    (bridge_pid, profile["bridgeStart"]))
        for pid, start in expected:
            identity = os.pidfd_open(pid)
            owned.callback(os.close, identity)
            if BRIDGE.process_start(pid) != start:
                raise AUTHORITY.unavailable()
            peer_fds.append(identity)
        peers = [fd6, *peer_fds]
        node_cred = (profile["nodePid"], os.getuid(), os.getgid())
        authority_cred = (profile["authorityPid"], os.getuid(), os.getgid())
        completed = False
        with os.fdopen(ready_fd, "wb", buffering=0) as ready:
            if select.select(peer_fds, [], [], 0)[0]:
                raise AUTHORITY.unavailable()
            ready.write(b"1")
        while True:
            readable, _, _ = select.select(peers, [], [])
            if readable != [fd6]:
                raise AUTHORITY.unavailable()
            frame = BRIDGE.peer_frame(fd6, node_cred)
            if frame is None:
                return
            if completed:
                raise AUTHORITY.unavailable()
            request = AUTHORITY.parse_frame(frame)
            if (set(request) != {"protocol", "op", "challenge", "sessionId", "scope"}
                    or request["protocol"] != PROTOCOL or request["op"] != "hello"
                    or request["scope"] != profile["scope"]
                    or not AUTHORITY.matches(AUTHORITY.HEX32, request["challenge"])
                    or not AUTHORITY.matches(AUTHORITY.HEX32, request["sessionId"])):
                raise AUTHORITY.unavailable()
            observe = {"protocol": AUTHORITY.PROTOCOL, "op": "observeBinding",
                       "scope": profile["scope"], "challenge": secrets.token_hex(16)}
            outgoing = AUTHORITY.canonical(observe)
            if observer.send(outgoing) != len(outgoing):
                raise AUTHORITY.unavailable()
            result = AUTHORITY.credentialled_packet(observer, authority_cred)
            if (set(result) != {*observe, "transport", "state", "winner"}
                    or any(result.get(field) != value for field, value in observe.items())
                    or result["transport"] != "RESPONSE_RECEIVED" or result["state"] != "ELECTED"):
                raise AUTHORITY.unavailable()
            AUTHORITY.valid_binding(result["winner"])
            if select.select(peer_fds, [], [], 0)[0]:
                raise AUTHORITY.unavailable()
            response = AUTHORITY.canonical({
                **request, "instance": profile["instance"],
                "profile": PROFILE, "winner": result["winner"],
            })
            if len(response) > AUTHORITY.LIMIT:
                raise AUTHORITY.unavailable()
            fd6.sendall(response)
            completed = True


if __name__ == "__main__":
    try:
        serve(int(sys.argv[1]), int(sys.argv[2]))
    except (IndexError, OSError, ValueError, RuntimeError, RecursionError):
        sys.exit(1)
