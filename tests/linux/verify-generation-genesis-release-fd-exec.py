#!/usr/bin/python3
"""Linux-only proof that Node and one ESM bundle execute through fixed FDs."""

import fcntl
import os
from pathlib import Path
import sys
import tempfile


FD_NODE = 19
FD_BUNDLE = 20
BUNDLE = b'if (process.env.POSTA_RELEASE_FD_E2E !== "1" || process.argv.length !== 2) process.exitCode = 1;\n'


def main():
    if sys.platform != "linux" or len(sys.argv) != 2:
        raise RuntimeError("release fd exec unavailable")
    node = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.NamedTemporaryFile(prefix="posta-release-fd-", suffix=".mjs") as stream:
        stream.write(BUNDLE)
        stream.flush()
        os.fsync(stream.fileno())
        node_fd = os.open(node, os.O_RDONLY | os.O_CLOEXEC)
        bundle_fd = os.open(stream.name, os.O_RDONLY | os.O_CLOEXEC)
        duplicates = []
        try:
            duplicates = [
                fcntl.fcntl(node_fd, fcntl.F_DUPFD_CLOEXEC, 64),
                fcntl.fcntl(bundle_fd, fcntl.F_DUPFD_CLOEXEC, 64),
            ]
            os.dup2(duplicates[0], FD_NODE, inheritable=True)
            os.dup2(duplicates[1], FD_BUNDLE, inheritable=True)
        finally:
            os.close(node_fd)
            os.close(bundle_fd)
            for descriptor in duplicates:
                os.close(descriptor)
        for name in os.listdir("/proc/self/fd"):
            descriptor = int(name)
            if descriptor > FD_BUNDLE:
                try:
                    os.close(descriptor)
                except OSError:
                    pass
        node_path = f"/proc/self/fd/{FD_NODE}"
        bundle_path = f"/proc/self/fd/{FD_BUNDLE}"
        os.execve(
            node_path,
            (node_path, bundle_path),
            {"POSTA_RELEASE_FD_E2E": "1"},
        )


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        raise SystemExit(1)
