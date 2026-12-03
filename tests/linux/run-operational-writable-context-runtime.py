#!/usr/bin/python3
"""Run the real bundled writable context under the launcher's Node policy."""

import fcntl
import base64
import hashlib
import json
import os
from pathlib import Path
import signal
import socket
import stat
import sys
import time


UID = 1000
GID = 1000
SPOOL_DIRECTORY = "/var/lib/posta-intake-coordinator"
SPOOL_PATH = f"{SPOOL_DIRECTORY}/spool.sqlite"
CREDENTIAL_DIRECTORY = "/run/credentials/posta-intake-coordinator.service"


def run_as_service(node, module, environment):
    pid = os.fork()
    if pid == 0:
        try:
            os.setgroups([])
            os.setgid(GID)
            os.setuid(UID)
            os.execve(node, (node, module), environment)
        except BaseException:
            os._exit(70)
    _child, status = os.waitpid(pid, 0)
    if status != 0:
        raise RuntimeError("writable context runtime fixture unavailable")


def main():
    if sys.platform != "linux" or os.geteuid() != 0 or len(sys.argv) not in (6, 7):
        raise RuntimeError("writable context runtime fixture unavailable")
    node, setup_module, context_bundle, loader, bootstrap = map(str, sys.argv[1:6])
    loader_url = "data:text/javascript;base64," + base64.b64encode(
        Path(loader).read_bytes()
    ).decode("ascii")
    mode = sys.argv[6] if len(sys.argv) == 7 else "runtime"
    probe_mode = mode == "probe"
    negative_anchor = mode == "negative-anchor"
    if mode not in ("runtime", "probe", "negative-anchor"):
        raise RuntimeError("writable context runtime fixture unavailable")
    for directory in (SPOOL_DIRECTORY, CREDENTIAL_DIRECTORY):
        if os.path.lexists(directory):
            raise RuntimeError("runtime fixture requires a fresh container")
        Path(directory).mkdir(parents=True, exist_ok=False, mode=0o700)
        os.chown(directory, UID, GID)
        os.chmod(directory, 0o700)
    run_as_service(
        node,
        setup_module,
        {"NODE_ENV": "test", "POSTA_TEST_SLICE": "1"},
    )
    anchor_path = f"{CREDENTIAL_DIRECTORY}/posta-intake-spool-anchor"
    if negative_anchor:
        anchor = json.loads(Path(anchor_path).read_text(encoding="ascii"))
        anchor["integrityKeySha256"] = "0" * 64
        Path(anchor_path).write_text(
            json.dumps(anchor, separators=(",", ":")) + "\n", encoding="ascii"
        )
        os.chown(anchor_path, UID, GID)
        os.chmod(anchor_path, 0o400)
    before = os.stat(SPOOL_PATH, follow_symlinks=False)
    before_digest = hashlib.sha256(Path(SPOOL_PATH).read_bytes()).digest()
    if not stat.S_ISREG(before.st_mode) or before.st_uid != UID or stat.S_IMODE(before.st_mode) != 0o600:
        raise RuntimeError("writable context runtime fixture unavailable")
    spool = os.open(SPOOL_PATH, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
    bundle_fd = os.open(context_bundle, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    loader_fd = os.open(loader, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    bootstrap_fd = os.open(bootstrap, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    coordinator, peer = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
    flags = fcntl.fcntl(coordinator.fileno(), fcntl.F_GETFL)
    fcntl.fcntl(coordinator.fileno(), fcntl.F_SETFL, flags | os.O_NONBLOCK)
    read_fd, write_fd = os.pipe2(os.O_CLOEXEC)
    error_read_fd, error_write_fd = os.pipe2(os.O_CLOEXEC)
    pid = os.fork()
    if pid == 0:
        try:
            peer.close()
            os.close(read_fd)
            os.close(error_read_fd)
            spool_source = spool
            channel_source = coordinator.detach()
            os.dup2(spool_source, 3, inheritable=True)
            os.dup2(bundle_fd, 20, inheritable=True)
            os.dup2(loader_fd, 21, inheritable=True)
            os.dup2(bootstrap_fd, 22, inheritable=True)
            os.dup2(channel_source, 23, inheritable=True)
            os.set_inheritable(3, True)
            os.set_inheritable(20, True)
            os.set_inheritable(21, True)
            os.set_inheritable(22, True)
            os.set_inheritable(23, True)
            os.dup2(write_fd, 1, inheritable=True)
            os.dup2(error_write_fd, 2, inheritable=True)
            if channel_source != 23:
                os.close(channel_source)
            if spool_source != 3:
                os.close(spool_source)
            for source, target in ((bundle_fd, 20), (loader_fd, 21), (bootstrap_fd, 22)):
                if source != target:
                    os.close(source)
            os.close(write_fd)
            os.close(error_write_fd)
            os.setgroups([])
            os.setgid(GID)
            os.setuid(UID)
            os.execve(
                node,
                (
                    node,
                    "--no-addons",
                    "--permission",
                    "--allow-worker",
                    "--allow-fs-read=/proc/self/fd/3",
                    f"--allow-fs-read={SPOOL_DIRECTORY}",
                    f"--allow-fs-read={CREDENTIAL_DIRECTORY}",
                    "--allow-fs-read=/proc/self/fdinfo/23",
                    "--allow-fs-read=/proc/self/fd/20",
                    "--allow-fs-read=/proc/self/fd/21",
                    "--allow-fs-read=/proc/self/fd/22",
                    "--allow-fs-write=/proc/self/fd/3",
                    f"--allow-fs-write={SPOOL_PATH}-wal",
                    f"--allow-fs-write={SPOOL_PATH}-shm",
                    f"--experimental-loader={loader_url}",
                    "--import=posta:intake-bootstrap",
                    "--input-type=module",
                    "--eval=import 'posta:intake-entry';",
                ),
                {
                    "CREDENTIALS_DIRECTORY": CREDENTIAL_DIRECTORY,
                    "INVOCATION_ID": "a" * 32,
                    "NODE_ENV": "production",
                    "NODE_NO_WARNINGS": "1",
                    "POSTA_AUTHORITY_V2_CHANNEL": "1",
                    "POSTA_INTAKE_ROLE": "coordinator",
                    "POSTA_INTAKE_SPOOL_FD": "3",
                    "SYSTEMD_EXEC_PID": str(os.getpid()),
                },
            )
        except BaseException:
            os._exit(70)
    coordinator.close()
    os.close(spool)
    os.close(bundle_fd)
    os.close(loader_fd)
    os.close(bootstrap_fd)
    os.close(write_fd)
    os.close(error_write_fd)
    ready_deadline = time.monotonic() + 1
    while time.monotonic() < ready_deadline:
        child, status = os.waitpid(pid, os.WNOHANG)
        if child:
            output = os.read(read_fd, 65536)
            errors = os.read(error_read_fd, 65536)
            if (
                probe_mode
                and status == 0
                and output == b"POSTA_WRITABLE_CONTEXT_RUNTIME_OK\n"
                and not errors
            ):
                peer.close()
                os.close(read_fd)
                os.close(error_read_fd)
                return
            if (
                negative_anchor
                and status != 0
                and not output
                and not errors
                and before_digest
                == hashlib.sha256(Path(SPOOL_PATH).read_bytes()).digest()
            ):
                peer.close()
                os.close(read_fd)
                os.close(error_read_fd)
                return
            detail = (output + errors)[-4096:].decode("utf-8", "replace")
            raise RuntimeError(
                f"writable context exited early status={status} bytes={len(output)} detail={detail}"
            )
        time.sleep(0.05)
    if negative_anchor:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
        raise RuntimeError("corrupt anchor did not fail before active state")
    os.kill(pid, signal.SIGTERM)
    wait_deadline = time.monotonic() + 5
    status = None
    while time.monotonic() < wait_deadline:
        child, current = os.waitpid(pid, os.WNOHANG)
        if child:
            status = current
            break
        time.sleep(0.05)
    if status is None:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
        raise RuntimeError("writable context runtime fixture unavailable")
    peer.close()
    output = b""
    while len(output) <= 65536:
        chunk = os.read(read_fd, 65537 - len(output))
        if not chunk:
            break
        output += chunk
    os.close(read_fd)
    errors = b""
    while len(errors) <= 65536:
        chunk = os.read(error_read_fd, 65537 - len(errors))
        if not chunk:
            break
        errors += chunk
    os.close(error_read_fd)
    after = os.stat(SPOOL_PATH, follow_symlinks=False)
    if status != 0 or output or errors or (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino):
        raise RuntimeError("writable context runtime fixture unavailable")


if __name__ == "__main__":
    try:
        main()
    except BaseException as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
