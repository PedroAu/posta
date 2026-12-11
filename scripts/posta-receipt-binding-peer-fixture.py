#!/usr/bin/python3
"""Fixture-only credentialled bridge from a Node child stdio socket to CAS."""

from contextlib import ExitStack
import importlib.util
import os
from pathlib import Path
import secrets
import select
import socket
import stat
import subprocess
import sys


SOURCE = Path(__file__).with_name("posta-receipt-binding-authority-fixture.py")
SPEC = importlib.util.spec_from_file_location("receipt_binding_authority_fixture", SOURCE)
PROTOCOL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PROTOCOL)
READY_PROTOCOL = "POSTA_RECEIPT_BINDING_PEER_FIXTURE_V1"
SENTINEL = 3
FD6 = 6
ACTIVATION_DIRECTORY = 7
OPERATION_BOOTSTRAP = 8
SUPERVISOR = Path(__file__).with_name("posta-receipt-supervisor-fd6-fixture.py")


def process_start(pid):
    raw = Path(f"/proc/{pid}/stat").read_text(encoding="ascii")
    fields = raw[raw.rfind(")") + 2:].split()
    if len(fields) < 20 or fields[0] not in "RSDTtIW" or not fields[19].isdigit():
        raise PROTOCOL.unavailable()
    return fields[19]


def peer_frame(connection, peer):
    frame = bytearray()
    while not frame.endswith(b"\n") and len(frame) <= PROTOCOL.LIMIT:
        chunk, ancillary, flags, _ = connection.recvmsg(
            PROTOCOL.LIMIT + 1 - len(frame), socket.CMSG_SPACE(PROTOCOL.CREDENTIAL.size),
            socket.MSG_CMSG_CLOEXEC,
        )
        PROTOCOL.close_rights(ancillary)
        if not chunk:
            if frame:
                raise PROTOCOL.unavailable()
            return None
        if flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC) or ancillary != [
                (socket.SOL_SOCKET, socket.SCM_CREDENTIALS, PROTOCOL.CREDENTIAL.pack(*peer))]:
            raise PROTOCOL.unavailable()
        frame.extend(chunk)
    if len(frame) > PROTOCOL.LIMIT or frame.count(b"\n") != 1:
        raise PROTOCOL.unavailable()
    PROTOCOL.parse_frame(bytes(frame))
    return bytes(frame)


def stop(process):
    if process.poll() is None:
        process.terminate()
    try:
        process.wait(timeout=3)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=3)


def launch(scope, supervisor_pin, operation_enabled):
    PROTOCOL.fixture_required()
    PROTOCOL.scope_key(scope)
    parent = os.getppid()
    if parent <= 1 or not stat.S_ISSOCK(os.fstat(SENTINEL).st_mode):
        raise PROTOCOL.unavailable()
    operation_profile = PROTOCOL.read_operation_bootstrap(OPERATION_BOOTSTRAP, scope, parent) if operation_enabled else None
    with ExitStack() as owned:
        parent_pidfd = os.pidfd_open(parent)
        owned.callback(os.close, parent_pidfd)
        incoming = owned.enter_context(socket.socket(fileno=0))
        if incoming.family != socket.AF_UNIX or incoming.type != socket.SOCK_STREAM:
            raise PROTOCOL.unavailable()
        incoming.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        incoming.settimeout(2)
        node_peer = (parent, os.getuid(), os.getgid())

        elect_service, elect_peer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        observe_service, observe_peer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        for connection in (elect_service, elect_peer, observe_service, observe_peer):
            owned.enter_context(connection)
        elect_peer.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        elect_peer.settimeout(2)

        if supervisor_pin is None:
            observer = owned.enter_context(subprocess.Popen(
                [sys.executable, "-I", "-B", "-c", "import sys; sys.stdin.buffer.read()"],
                pass_fds=(observe_peer.fileno(),), stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
            ))
        else:
            if not stat.S_ISDIR(os.fstat(ACTIVATION_DIRECTORY).st_mode):
                raise PROTOCOL.unavailable()
            supervisor_read, supervisor_write = os.pipe()
            supervisor_ready = owned.enter_context(os.fdopen(supervisor_read, "rb", buffering=0))
            supervisor_sender = owned.enter_context(os.fdopen(supervisor_write, "wb", buffering=0))
            with socket.socket(fileno=FD6) as fd6:
                if fd6.family != socket.AF_UNIX or fd6.type != socket.SOCK_STREAM:
                    raise PROTOCOL.unavailable()
                fd6.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
                observer = owned.enter_context(subprocess.Popen(
                    [sys.executable, "-I", "-B", str(SUPERVISOR), str(observe_peer.fileno()), str(supervisor_sender.fileno())],
                    pass_fds=(observe_peer.fileno(), FD6, ACTIVATION_DIRECTORY, supervisor_sender.fileno()),
                    stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                ))
            os.close(ACTIVATION_DIRECTORY)
            supervisor_sender.close()
        owned.callback(stop, observer)
        observe_peer.close()

        read_fd, write_fd = os.pipe()
        ready = owned.enter_context(os.fdopen(read_fd, "rb", buffering=0))
        sender = owned.enter_context(os.fdopen(write_fd, "wb", buffering=0))
        operation_args = []
        service_fds = (elect_service.fileno(), observe_service.fileno(), sender.fileno(), SENTINEL)
        if operation_profile is not None:
            service_fds += (OPERATION_BOOTSTRAP,)
            operation_args = ["--operation-bootstrap-fd", str(OPERATION_BOOTSTRAP),
                              "--operation-bootstrap-sha256", PROTOCOL.operation_bootstrap_digest(operation_profile)]
        service = owned.enter_context(subprocess.Popen(
            [sys.executable, "-I", "-B", str(SOURCE), "--elect-fd", str(elect_service.fileno()),
             "--observe-fd", str(observe_service.fileno()), "--ready-fd", str(sender.fileno()),
             "--elect-pid", str(os.getpid()), "--observe-pid", str(observer.pid),
             *[item for field in PROTOCOL.SCOPE_FIELDS for item in (f"--{field}", scope[field])],
             *operation_args],
            pass_fds=service_fds,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        ))
        owned.callback(stop, service)
        if operation_profile is not None:
            os.close(OPERATION_BOOTSTRAP)
        # The service alone keeps the writing end for the rest of its life.
        os.close(SENTINEL)
        elect_service.close()
        observe_service.close()
        sender.close()
        service_pidfd = os.pidfd_open(service.pid)
        owned.callback(os.close, service_pidfd)
        if not select.select([ready], [], [], 3)[0] or ready.read(1) != b"1":
            raise PROTOCOL.unavailable()
        instance = operation_profile["instance"] if operation_profile is not None else secrets.token_hex(32)
        if supervisor_pin is not None:
            observer.stdin.write(PROTOCOL.canonical({
                "scope": scope, "instance": instance, "nodePid": parent, "authorityPid": service.pid,
                "nodeStart": process_start(parent), "authorityStart": process_start(service.pid),
                "bridgeStart": process_start(os.getpid()), "pin": supervisor_pin,
            }))
            observer.stdin.close()
            if not select.select([supervisor_ready], [], [], 3)[0] or supervisor_ready.read(1) != b"1":
                raise PROTOCOL.unavailable()
        peer_ready = {
            "protocol": READY_PROTOCOL, "instance": instance,
            "authorityPid": service.pid, "supervisorPid": observer.pid, "scope": scope,
            "supervisorEnabled": supervisor_pin is not None,
        }
        if operation_profile is not None:
            peer_ready["operationEnabled"] = True
        sys.stdout.buffer.write(PROTOCOL.canonical(peer_ready))
        sys.stdout.buffer.flush()

        while True:
            readable, _, _ = select.select([incoming, parent_pidfd, service_pidfd], [], [])
            if parent_pidfd in readable or service_pidfd in readable:
                raise PROTOCOL.unavailable()
            frame = peer_frame(incoming, node_peer)
            if frame is None:
                return
            if elect_peer.send(frame) != len(frame):
                raise PROTOCOL.unavailable()
            reply = PROTOCOL.credentialled_packet(elect_peer, (service.pid, os.getuid(), os.getgid()))
            request = PROTOCOL.parse_frame(frame)
            if (select.select([parent_pidfd, service_pidfd], [], [], 0)[0]
                    or any(reply.get(field) != request.get(field)
                           for field in ("protocol", "op", "challenge", "scope"))
                    or reply.get("transport") != "RESPONSE_RECEIVED"):
                raise PROTOCOL.unavailable()
            sys.stdout.buffer.write(PROTOCOL.canonical(reply))
            sys.stdout.buffer.flush()


def main():
    try:
        if len(sys.argv) not in (2, 3):
            raise PROTOCOL.unavailable()
        scope = PROTOCOL.parse_frame(sys.argv[1].encode("ascii"))
        operation_enabled = len(sys.argv) == 3 and sys.argv[2] == "--operation-bootstrap"
        pin = PROTOCOL.parse_frame(sys.argv[2].encode("ascii")) if len(sys.argv) == 3 and not operation_enabled else None
        launch(scope, pin, operation_enabled)
    except (IndexError, OSError, ValueError, RuntimeError, RecursionError):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
