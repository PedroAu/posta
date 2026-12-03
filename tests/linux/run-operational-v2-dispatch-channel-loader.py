#!/usr/bin/python3
"""Exercise the coordinator's exact Node --eval invocation with a real FD23."""

import fcntl
import os
import socket
import sys


MARKER = b"POSTA_AUTHORITY_V2_CHANNEL_LOADER_OK\n"


def main():
    if sys.platform != "linux" or os.geteuid() == 0 or len(sys.argv) != 3:
        raise RuntimeError("channel loader fixture unavailable")
    node, bundle = sys.argv[1:]
    coordinator, peer = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
    flags = fcntl.fcntl(coordinator.fileno(), fcntl.F_GETFL)
    fcntl.fcntl(coordinator.fileno(), fcntl.F_SETFL, flags | os.O_NONBLOCK)
    read_fd, write_fd = os.pipe2(os.O_CLOEXEC)
    pid = os.fork()
    if pid == 0:
        try:
            peer.close()
            os.close(read_fd)
            os.dup2(coordinator.fileno(), 23, inheritable=True)
            os.dup2(write_fd, 1, inheritable=True)
            os.dup2(write_fd, 2, inheritable=True)
            coordinator.close()
            os.close(write_fd)
            os.execve(
                node,
                (
                    node,
                    "--no-addons",
                    "--permission",
                    "--allow-fs-read=/proc/self/fdinfo/23",
                    f"--allow-fs-read={bundle}",
                    "--input-type=module",
                    f"--eval=import {bundle!r};",
                ),
                {
                    "NODE_ENV": "production",
                    "POSTA_INTAKE_ROLE": "coordinator",
                    "POSTA_AUTHORITY_V2_CHANNEL": "1",
                },
            )
        except BaseException:
            os._exit(70)
    coordinator.close()
    os.close(write_fd)
    output = b""
    while len(output) <= 4096:
        chunk = os.read(read_fd, 4097 - len(output))
        if not chunk:
            break
        output += chunk
    os.close(read_fd)
    peer.close()
    _child, status = os.waitpid(pid, 0)
    if status != 0 or output != MARKER:
        raise RuntimeError("channel loader fixture unavailable")


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        raise SystemExit(1)
