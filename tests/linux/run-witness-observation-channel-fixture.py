#!/usr/bin/python3
"""Exercise the restricted Node witness client over real inherited FD24."""

import fcntl
import json
import os
import signal
import socket
import subprocess
import sys
import time


COORDINATOR_UID = 1000
RELAY_UID = 1001
MAX_OUTPUT = 65_536
MARKER_PROTOCOL = "POSTA_WITNESS_OBSERVE_CHANNEL_LINUX_FIXTURE_V1"


def unavailable():
    return RuntimeError("witness observation channel fixture unavailable")


def read_bounded(descriptor, limit=MAX_OUTPUT):
    value = bytearray()
    while len(value) <= limit:
        chunk = os.read(descriptor, limit + 1 - len(value))
        if not chunk:
            break
        value.extend(chunk)
    if len(value) > limit:
        raise unavailable()
    return bytes(value)


def node_command(node, bundle, permissions=()):
    return (
        node,
        "--no-addons",
        *permissions,
        "--input-type=module",
        f"--eval=import {json.dumps(bundle)};",
    )


def spawn(node, bundle, uid, descriptors, environment, permissions=()):
    pid = os.fork()
    if pid == 0:
        try:
            for source, target in descriptors:
                os.dup2(source, target, inheritable=True)
                os.set_inheritable(target, True)
            os.setgroups([])
            os.setgid(uid)
            os.setuid(uid)
            child_environment = dict(environment)
            child_environment["SYSTEMD_EXEC_PID"] = str(os.getpid())
            os.execve(
                node,
                node_command(node, bundle, permissions),
                child_environment,
            )
        except BaseException:
            os._exit(70)
    return pid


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


def relay(node, bundle, channel, material_writer, output_writer):
    return spawn(
        node,
        bundle,
        RELAY_UID,
        ((material_writer, 20), (channel.fileno(), 24), (output_writer, 1), (output_writer, 2)),
        {
            "AWS_LAMBDA_FUNCTION_NAME": "posta-witness-channel-linux-fixture",
            "NODE_ENV": "production",
            "POSTA_PROCESS_ROLE": "witness-observation-channel-fixture",
        },
    )


def material_from_relay(node, relay_bundle, channel):
    material_reader, material_writer = os.pipe2(os.O_CLOEXEC)
    relay_reader, relay_writer = os.pipe2(os.O_CLOEXEC)
    pid = relay(node, relay_bundle, channel, material_writer, relay_writer)
    os.close(material_writer)
    os.close(relay_writer)
    material = read_bounded(material_reader)
    os.close(material_reader)
    if not material:
        error = read_bounded(relay_reader)
        os.close(relay_reader)
        wait(pid)
        raise unavailable() from RuntimeError(str(len(error)))
    return pid, relay_reader, material


def positive(node, client_bundle, relay_bundle):
    coordinator, observer = socket.socketpair(
        socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC
    )
    flags = fcntl.fcntl(coordinator.fileno(), fcntl.F_GETFL)
    fcntl.fcntl(coordinator.fileno(), fcntl.F_SETFL, flags | os.O_NONBLOCK)
    relay_pid, relay_output, material = material_from_relay(
        node, relay_bundle, observer
    )
    observer.close()
    material_fd = os.memfd_create("posta-witness-material", os.MFD_CLOEXEC)
    os.write(material_fd, material)
    os.lseek(material_fd, 0, os.SEEK_SET)
    material = b""
    sentinel, sentinel_peer = socket.socketpair(
        socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC
    )
    output_reader, output_writer = os.pipe2(os.O_CLOEXEC)
    coordinator_pid = spawn(
        node,
        client_bundle,
        COORDINATOR_UID,
        (
            (material_fd, 20),
            (sentinel.fileno(), 23),
            (coordinator.fileno(), 24),
            (output_writer, 1),
            (output_writer, 2),
        ),
        {
            "INVOCATION_ID": "a" * 32,
            "NODE_ENV": "production",
            "POSTA_INTAKE_ROLE": "coordinator",
            "POSTA_WITNESS_OBSERVE_FD": "24",
        },
        (
            "--permission",
            "--allow-fs-read=/proc/self/fd/20",
            "--allow-fs-read=/proc/self/fdinfo/24",
            f"--allow-fs-read={client_bundle}",
        ),
    )
    os.close(material_fd)
    output_writer = os.fdopen(output_writer, "wb", closefd=True)
    output_writer.close()
    coordinator.close()
    sentinel.close()
    coordinator_status = wait(coordinator_pid)
    output = read_bounded(output_reader)
    os.close(output_reader)
    sentinel_peer.settimeout(1)
    sentinel_bytes = sentinel_peer.recv(1)
    sentinel_peer.close()
    relay_status = wait(relay_pid)
    relay_bytes = read_bounded(relay_output)
    os.close(relay_output)
    try:
        marker = json.loads(output)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise unavailable() from error
    if (
        coordinator_status != 0
        or relay_status != 0
        or relay_bytes
        or sentinel_bytes
        or set(marker)
        != {
            "protocol",
            "observationsVerified",
            "production",
            "clean",
            "admission",
            "ack",
            "deletePermitted",
            "send",
            "productionReady",
        }
        or marker["protocol"] != MARKER_PROTOCOL
        or marker["observationsVerified"] != 2
        or any(
            marker[field] is not False
            for field in (
                "production",
                "clean",
                "admission",
                "ack",
                "deletePermitted",
                "send",
                "productionReady",
            )
        )
    ):
        raise unavailable()
    return {"fd23Bytes": 0, "observationsVerified": 2}


def crossed_protocol(node, relay_bundle):
    caller, observer = socket.socketpair(
        socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC
    )
    relay_pid, relay_output, material = material_from_relay(
        node, relay_bundle, observer
    )
    observer.close()
    material = b""
    caller.sendall(
        b'{"protocol":"POSTA_AUTHORITY_V2_DISPATCH_FRAME_V1","method":"observe","body":"{}"}\n'
    )
    caller.shutdown(socket.SHUT_WR)
    caller.settimeout(2)
    response = caller.recv(1)
    caller.close()
    relay_status = wait(relay_pid)
    relay_bytes = read_bounded(relay_output)
    os.close(relay_output)
    if response or relay_status == 0 or len(relay_bytes) > MAX_OUTPUT:
        raise unavailable()
    return {"brokerFrameRejected": True}


def main():
    if sys.platform != "linux" or os.geteuid() != 0 or len(sys.argv) != 4:
        raise unavailable()
    node, client_bundle, relay_bundle = map(str, sys.argv[1:])
    version = subprocess.run(
        (node, "--version"),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
        timeout=5,
        env={"PATH": "/usr/bin:/bin"},
    )
    if version.returncode != 0 or version.stdout != b"v22.23.5\n" or version.stderr:
        raise unavailable()
    result = {
        "protocol": MARKER_PROTOCOL,
        "node": "22.23.5",
        **positive(node, client_bundle, relay_bundle),
        **crossed_protocol(node, relay_bundle),
        "networkUsed": False,
    }
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        raise SystemExit(1)
