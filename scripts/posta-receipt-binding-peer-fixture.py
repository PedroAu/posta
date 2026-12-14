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
ACTIVATION_COMPLETE = 9
CONFIRMATION_SINK = 10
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


def launch(scope, supervisor_pin, operation_enabled, compound=False, review_write=False, approval_write=False,
           review_approval=False, recovery=False, selected_snapshot=False):
    PROTOCOL.fixture_required()
    PROTOCOL.scope_key(scope)
    parent = os.getppid()
    if selected_snapshot and (not compound or review_write or recovery or not isinstance(supervisor_pin, dict) or
                              supervisor_pin.get("leaseProfile") != PROTOCOL.CONFIRMATION_LEASE_PROFILE):
        raise PROTOCOL.unavailable()
    if parent <= 1 or not stat.S_ISSOCK(os.fstat(SENTINEL).st_mode):
        raise PROTOCOL.unavailable()
    if (review_write and not compound) or (approval_write and not review_write):
        raise PROTOCOL.unavailable()
    if compound and (supervisor_pin is None or not operation_enabled
                     or not stat.S_ISSOCK(os.fstat(FD6).st_mode)
                     or not stat.S_ISDIR(os.fstat(ACTIVATION_DIRECTORY).st_mode)
                     or not stat.S_ISSOCK(os.fstat(ACTIVATION_COMPLETE).st_mode)):
        raise PROTOCOL.unavailable()
    if recovery:
        if (not compound or not review_approval or not isinstance(supervisor_pin, dict)
                or supervisor_pin.get("leaseProfile") != PROTOCOL.CONFIRMATION_LEASE_PROFILE):
            raise PROTOCOL.unavailable()
        independent = PROTOCOL.process_identity(parent)[0]
        with socket.fromfd(CONFIRMATION_SINK, socket.AF_UNIX, socket.SOCK_SEQPACKET) as sink:
            if (independent <= 1 or sink.family != socket.AF_UNIX
                    or sink.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_SEQPACKET
                    or sink.getsockname() or sink.getpeername()
                    or PROTOCOL.CREDENTIAL.unpack(sink.getsockopt(
                        socket.SOL_SOCKET, socket.SO_PEERCRED, PROTOCOL.CREDENTIAL.size)) !=
                    (independent, os.getuid(), os.getgid())):
                raise PROTOCOL.unavailable()
    operation_profile = (PROTOCOL.read_operation_bootstrap(OPERATION_BOOTSTRAP, scope, parent,
                                                           review_write and not review_approval, approval_write,
                                                           review_approval)
                         if operation_enabled else None)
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
                supervisor_fds = (observe_peer.fileno(), FD6, ACTIVATION_DIRECTORY, supervisor_sender.fileno())
                signal_args = [str(ACTIVATION_COMPLETE)] if compound else []
                if selected_snapshot:
                    signal_args.append("--selected-snapshot")
                if review_write:
                    signal_args.append("--review-approval" if review_approval else
                                       "--approval-write" if approval_write else "--review-write")
                if compound:
                    supervisor_fds += (ACTIVATION_COMPLETE,)
                observer = owned.enter_context(subprocess.Popen(
                    [sys.executable, "-I", "-B", str(SUPERVISOR), str(observe_peer.fileno()), str(supervisor_sender.fileno()),
                     *signal_args],
                    pass_fds=supervisor_fds,
                    stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                ))
            os.close(ACTIVATION_DIRECTORY)
            if compound:
                os.close(ACTIVATION_COMPLETE)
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
            if compound:
                operation_args.append("--operation-attestation")
            if review_approval:
                operation_args.append("--review-approval")
            elif review_write:
                operation_args.append("--review-write")
            if approval_write:
                operation_args.append("--approval-write")
        if recovery:
            service_fds += (CONFIRMATION_SINK,)
            operation_args += ["--confirmation-sink-fd", str(CONFIRMATION_SINK)]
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
        if recovery:
            os.close(CONFIRMATION_SINK)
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
        review_session = secrets.token_hex(16) if compound else None
        if supervisor_pin is not None:
            startup = {
                "scope": scope, "instance": instance, "nodePid": parent, "authorityPid": service.pid,
                "nodeStart": process_start(parent), "authorityStart": process_start(service.pid),
                "bridgeStart": process_start(os.getpid()), "pin": supervisor_pin,
            }
            if compound:
                startup["compoundBinding"] = operation_profile["binding"]
                startup["compoundPredecessor"] = operation_profile["predecessor"]
                startup["compoundSeed"] = operation_profile["seed"]
                startup["compoundSessionId"] = review_session
                if review_approval:
                    startup["approvalIntent"] = operation_profile["approvalIntent"]
                if operation_profile["profileSha256"] != supervisor_pin.get("profileSha256"):
                    raise PROTOCOL.unavailable()
            observer.stdin.write(PROTOCOL.canonical(startup))
            observer.stdin.close()
            if not select.select([supervisor_ready], [], [], 3)[0] or supervisor_ready.read(1) != b"1":
                raise PROTOCOL.unavailable()
        peer_ready = {
            "protocol": READY_PROTOCOL, "instance": instance,
            "authorityPid": service.pid, "supervisorPid": observer.pid, "scope": scope,
            "supervisorEnabled": supervisor_pin is not None,
        }
        if compound:
            peer_ready["compound"] = {key: operation_profile[key] for key in ("binding", "profileSha256", "predecessor")}
            peer_ready["compoundSeed"] = operation_profile["seed"]
            peer_ready["compoundSessionId"] = review_session
            if review_write:
                peer_ready["compoundApprovalWrite" if approval_write else "compoundReviewWrite"] = True
            if review_approval:
                peer_ready["approvalIntent"] = operation_profile["approvalIntent"]
        elif operation_profile is not None:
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
        args = sys.argv[1:]
        writer_modes = ("--compound-review-write-bootstrap", "--compound-approval-write-bootstrap",
                        "--compound-review-approval-bootstrap", "--compound-review-approval-recovery-bootstrap")
        selected = len(args) == 3 and args[2] == "--selected-snapshot-bootstrap"
        compound = selected or (len(args) == 3 and args[2] in ("--compound-bootstrap", *writer_modes))
        review_write = compound and args[2] in writer_modes
        approval_write = compound and args[2] == "--compound-approval-write-bootstrap"
        review_approval = compound and args[2] in ("--compound-review-approval-bootstrap",
                                                   "--compound-review-approval-recovery-bootstrap")
        recovery = compound and args[2] == "--compound-review-approval-recovery-bootstrap"
        if len(args) not in (1, 2) and not compound:
            raise PROTOCOL.unavailable()
        scope = PROTOCOL.parse_frame(args[0].encode("ascii"))
        operation_enabled = compound or (len(args) == 2 and args[1] == "--operation-bootstrap")
        pin = PROTOCOL.parse_frame(args[1].encode("ascii")) if compound or (len(args) == 2 and not operation_enabled) else None
        launch(scope, pin, operation_enabled, compound, review_write, approval_write, review_approval, recovery, selected)
    except (IndexError, OSError, ValueError, RuntimeError, RecursionError):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
