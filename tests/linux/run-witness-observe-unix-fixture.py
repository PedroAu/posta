#!/usr/bin/python3
"""Linux process proof for the distinct authenticated witness FD24 path."""

import base64
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import struct
import sys
import time


COORDINATOR_UID = 21001
COORDINATOR_GID = 22001
OBSERVER_UID = 21002
OBSERVER_GID = 22002
ATTACKER_UID = 21003
CORE_TARGET = "/opt/posta/libexec/posta-witness-observe-unix.py"
PEER_TARGET = "/opt/posta/libexec/posta-witness-observe-peer.py"
MAX_OUTPUT = 16_384


def unavailable():
    return RuntimeError("witness observe unix linux fixture unavailable")


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def request(sequence, kind="main"):
    return {
        "protocol": CORE.FRAME_PROTOCOL,
        "id": str(sequence),
        "op": "observe",
        "kind": kind,
        "challenge": base64.urlsafe_b64encode(bytes([sequence]) * 32).decode().rstrip("="),
        "operationId": "a" * 64,
        "minimumWitnessVersion": "0",
        "expectedRootVersion": "7",
        "expectedBindingDigest": "b" * 64,
    }


def response(selected):
    return {
        "protocol": CORE.FRAME_PROTOCOL,
        "id": selected["id"],
        "op": "observe",
        "kind": selected["kind"],
        "signedObservation": {
            "observation": {"fixture": True, "id": selected["id"]},
            "signature": base64.urlsafe_b64encode(b"s" * 64).decode().rstrip("="),
            "production": False,
            "clean": False,
            "admission": False,
            "ack": False,
            "deletePermitted": False,
            "send": False,
        },
    }


def wait(pid, seconds=10):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        child, status = os.waitpid(pid, os.WNOHANG)
        if child:
            return status
        time.sleep(0.01)
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    raise unavailable()


def read_pipe(descriptor):
    value = bytearray()
    while len(value) <= MAX_OUTPUT:
        chunk = os.read(descriptor, MAX_OUTPUT + 1 - len(value))
        if not chunk:
            break
        value.extend(chunk)
    os.close(descriptor)
    if len(value) > MAX_OUTPUT:
        raise unavailable()
    return bytes(value)


def read_frame(stream):
    value = bytearray()
    while not value.endswith(b"\n") and len(value) <= CORE.MAX_FRAME:
        chunk = stream.recv(CORE.MAX_FRAME + 1 - len(value))
        if not chunk:
            raise unavailable()
        value.extend(chunk)
    if len(value) > CORE.MAX_FRAME or value.count(b"\n") != 1:
        raise unavailable()
    return bytes(value)


def drop(uid, gid, supplementary=()):
    os.setgroups(list(supplementary))
    os.setgid(gid)
    os.setuid(uid)


def install_sources(core_source, peer_source):
    target = Path("/opt/posta/libexec")
    target.mkdir(parents=True, exist_ok=False, mode=0o755)
    for source, destination in ((core_source, CORE_TARGET), (peer_source, PEER_TARGET)):
        shutil.copyfile(source, destination)
        os.chown(destination, 0, 0)
        os.chmod(destination, 0o555)


def prepare_runtime():
    Path("/run/credentials").mkdir(mode=0o755, exist_ok=True)
    os.chown("/run/credentials", 0, 0)
    os.chmod("/run/credentials", 0o755)
    config = {
        "protocol": CORE.PROTOCOL,
        "installationId": "fixture-installation",
        "generationId": "fixture-generation",
        "epochId": "fixture-epoch",
        "coordinatorUid": COORDINATOR_UID,
        "coordinatorGid": COORDINATOR_GID,
        "observerUid": OBSERVER_UID,
        "observerGid": OBSERVER_GID,
        "socketPath": CORE.SOCKET_PATH,
    }
    for directory, uid, gid, path in (
        (
            "/run/credentials/posta-intake-coordinator.service",
            COORDINATOR_UID,
            COORDINATOR_GID,
            CORE.COORDINATOR_CONFIG_PATH,
        ),
        (
            "/run/credentials/posta-witness-observe.service",
            OBSERVER_UID,
            OBSERVER_GID,
            CORE.OBSERVER_CONFIG_PATH,
        ),
    ):
        Path(directory).mkdir(mode=0o700, exist_ok=False)
        os.chown(directory, uid, gid)
        os.chmod(directory, 0o700)
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
        try:
            raw = CORE.canonical(config)
            os.write(descriptor, raw)
            os.fchmod(descriptor, 0o400)
            os.fchown(descriptor, uid, gid)
        finally:
            os.close(descriptor)
    socket_directory = Path(CORE.SOCKET_PATH).parent
    socket_directory.mkdir(mode=0o755, exist_ok=False)
    os.chown(socket_directory, 0, 0)
    os.chmod(socket_directory, 0o755)
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
    listener.bind(CORE.SOCKET_PATH)
    os.chown(CORE.SOCKET_PATH, COORDINATOR_UID, OBSERVER_GID)
    os.chmod(CORE.SOCKET_PATH, 0o660)
    listener.listen(8)
    return config, listener


def observer_service(listener, connections, expected_rejections=0):
    pid = os.fork()
    if pid == 0:
        stage = "start"
        try:
            stage = "drop"
            drop(OBSERVER_UID, OBSERVER_GID)
            stage = "read-config"
            cfg = CORE.read_config(CORE.OBSERVER_CONFIG_PATH, "observer")
            stage = "construct"
            service = CORE.WitnessObserveUnixService(cfg, response)
            rejected = 0
            for _ in range(connections):
                stage = "accept"
                connection, _address = listener.accept()
                try:
                    stage = "serve"
                    service.serve_connection(connection)
                except BaseException:
                    rejected += 1
                    if expected_rejections == 0:
                        os.write(2, b"OBSERVER_ERROR:serve-rejected\n")
                finally:
                    connection.close()
            os._exit(0 if rejected == expected_rejections else 71)
        except BaseException:
            try:
                os.write(2, f"OBSERVER_ERROR:{stage}\n".encode("ascii"))
            except BaseException:
                pass
            os._exit(70)
    return pid


def coordinator_positive(listener):
    output_reader, output_writer = os.pipe2(os.O_CLOEXEC)
    pid = os.fork()
    if pid == 0:
        stage = "start"
        try:
            stage = "close-listener"
            listener.close()
            stage = "drop"
            drop(COORDINATOR_UID, COORDINATOR_GID)
            stage = "socketpair"
            coordinator, peer = socket.socketpair(
                socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC
            )
            peer_pid = os.fork()
            if peer_pid == 0:
                try:
                    coordinator.close()
                    os.dup2(peer.fileno(), 24, inheritable=True)
                    peer.close()
                    os.execve(
                        sys.executable,
                        (sys.executable, "-I", "-B", PEER_TARGET),
                        {
                            "NODE_ENV": "production",
                            "POSTA_PROCESS_ROLE": PEER.CHANNEL_ROLE,
                        },
                    )
                except BaseException:
                    os._exit(70)
            peer.close()
            replies = []
            for sequence, kind in ((1, "main"), (2, "dlq")):
                stage = f"request-{sequence}"
                coordinator.sendall(CORE.canonical(request(sequence, kind)))
                replies.append(CORE.strict_json(read_frame(coordinator).removesuffix(b"\n")))
            stage = "wait-peer"
            coordinator.close()
            _child, peer_status = os.waitpid(peer_pid, 0)
            marker = json.dumps(
                {
                    "ids": [item["id"] for item in replies],
                    "peerStatus": peer_status,
                },
                separators=(",", ":"),
            ).encode()
            os.write(output_writer, marker)
            os._exit(0)
        except BaseException:
            try:
                os.write(output_writer, f"ERROR:{stage}".encode("ascii"))
            except BaseException:
                pass
            os._exit(70)
    os.close(output_writer)
    return pid, output_reader


def rejected_client(listener, mode):
    pid = os.fork()
    if pid == 0:
        try:
            listener.close()
            if mode == "wrong-uid":
                drop(ATTACKER_UID, COORDINATOR_GID, (OBSERVER_GID,))
            else:
                drop(COORDINATOR_UID, COORDINATOR_GID)
            stream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            stream.settimeout(2)
            stream.connect(CORE.SOCKET_PATH)
            if mode == "wrong-uid":
                try:
                    data = stream.recv(1)
                except ConnectionResetError:
                    data = b""
            else:
                tag = stream.recv(len(CORE.PEER_TAG))
                if tag != CORE.PEER_TAG:
                    raise unavailable()
                if mode == "rights":
                    read_fd, write_fd = os.pipe()
                    try:
                        stream.sendmsg(
                            [CORE.canonical(request(1))],
                            [(socket.SOL_SOCKET, socket.SCM_RIGHTS, struct.pack("i", read_fd))],
                        )
                    finally:
                        os.close(read_fd)
                        os.close(write_fd)
                else:
                    stream.sendall(
                        b'{"protocol":"POSTA_AUTHORITY_V2_DISPATCH_FRAME_V1","method":"observe","body":"{}"}\n'
                    )
                stream.shutdown(socket.SHUT_WR)
                try:
                    data = stream.recv(1)
                except ConnectionResetError:
                    data = b""
            stream.close()
            os._exit(0 if not data else 71)
        except BaseException:
            os._exit(70)
    return pid


def fake_wrong_tag_service(listener):
    pid = os.fork()
    if pid == 0:
        try:
            drop(OBSERVER_UID, OBSERVER_GID)
            stream, _address = listener.accept()
            stream.sendall(b"wrong-witness-tag\0")
            stream.close()
            os._exit(0)
        except BaseException:
            os._exit(70)
    return pid


def wrong_tag_client(listener, config):
    pid = os.fork()
    if pid == 0:
        try:
            listener.close()
            drop(COORDINATOR_UID, COORDINATOR_GID)
            cfg = CORE.read_config(CORE.COORDINATOR_CONFIG_PATH, "coordinator")
            try:
                PEER.exchange_frame(cfg, CORE.canonical(request(1)), core=CORE)
            except RuntimeError:
                os._exit(0)
            os._exit(71)
        except BaseException:
            os._exit(70)
    return pid


def main():
    if sys.platform != "linux" or os.geteuid() != 0 or len(sys.argv) != 3:
        raise unavailable()
    core_source, peer_source = map(str, sys.argv[1:])
    install_sources(core_source, peer_source)
    global CORE, PEER
    CORE = load("posta_witness_observe_unix_linux", CORE_TARGET)
    PEER = load("posta_witness_observe_peer_linux", PEER_TARGET)
    config, listener = prepare_runtime()

    service_pid = observer_service(listener, 2)
    coordinator_pid, output_reader = coordinator_positive(listener)
    coordinator_status = wait(coordinator_pid)
    marker_bytes = read_pipe(output_reader)
    if marker_bytes.startswith(b"ERROR:"):
        raise RuntimeError(marker_bytes.decode("ascii"))
    marker = json.loads(marker_bytes)
    service_status = wait(service_pid)
    if (
        coordinator_status != 0
        or service_status != 0
        or marker != {"ids": ["1", "2"], "peerStatus": 0}
    ):
        raise unavailable()

    for mode in ("wrong-uid", "rights", "cross-fd23"):
        service_pid = observer_service(listener, 1, expected_rejections=1)
        client_pid = rejected_client(listener, mode)
        if wait(client_pid) != 0 or wait(service_pid) != 0:
            raise unavailable()

    fake_pid = fake_wrong_tag_service(listener)
    client_pid = wrong_tag_client(listener, config)
    if wait(client_pid) != 0 or wait(fake_pid) != 0:
        raise unavailable()

    listener.close()
    print(json.dumps({
        "crossFd23Rejected": True,
        "fd24Frames": 2,
        "fdPassingRejected": True,
        "peerTagRejected": True,
        "protocol": "POSTA_WITNESS_OBSERVE_UNIX_LINUX_FIXTURE_V1",
        "uidsDistinct": True,
        "wrongUidRejected": True,
    }, sort_keys=True, separators=(",", ":")))


CORE = None
PEER = None
if __name__ == "__main__":
    try:
        main()
    except BaseException:
        raise SystemExit(1)
