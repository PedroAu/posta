#!/usr/bin/python3
"""Disposable systemd fixture for the ADR-014 data-owner boundary."""

from __future__ import annotations

import errno
import os
import stat
import sys


DATA_DIRECTORY = "/opt/posta/data"
SPOOL_DIRECTORY = "/var/lib/posta-coordinator"
FILES = (
    f"{DATA_DIRECTORY}/posta.db",
    f"{DATA_DIRECTORY}/posta.db-wal",
    f"{DATA_DIRECTORY}/posta.db-shm",
    f"{SPOOL_DIRECTORY}/spool.db",
    f"{SPOOL_DIRECTORY}/spool.db-wal",
    f"{SPOOL_DIRECTORY}/spool.db-shm",
)
DIRECTORIES = (DATA_DIRECTORY, SPOOL_DIRECTORY)
DENIED_ERRNOS = {errno.EACCES, errno.EPERM, errno.ENOENT, errno.EROFS}


def _require_regular(path: str) -> None:
    descriptor = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        metadata = os.fstat(descriptor)
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1:
            raise RuntimeError(f"unsafe fixture file: {path}")
    finally:
        os.close(descriptor)


def _require_directory_write(path: str) -> None:
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        name = f".boundary-probe-{os.getpid()}"
        created = os.open(
            name,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
            0o600,
            dir_fd=descriptor,
        )
        os.close(created)
        os.unlink(name, dir_fd=descriptor)
    finally:
        os.close(descriptor)


def _expect_denied(operation: str, callback) -> None:
    try:
        result = callback()
    except OSError as error:
        if error.errno in DENIED_ERRNOS:
            return
        raise RuntimeError(f"unexpected errno for {operation}: {error.errno}") from error
    else:
        if isinstance(result, int):
            os.close(result)
        raise RuntimeError(f"unauthorized operation succeeded: {operation}")


def _require_denied(role: str) -> None:
    for path in DIRECTORIES:
        _expect_denied(
            f"{role}:open-directory:{path}",
            lambda path=path: os.open(
                path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            ),
        )
        probe = f"{path}/.unauthorized-{role}"
        _expect_denied(
            f"{role}:create:{probe}",
            lambda probe=probe: os.open(
                probe,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                0o600,
            ),
        )
    for path in FILES:
        _expect_denied(
            f"{role}:read:{path}",
            lambda path=path: os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC),
        )
        _expect_denied(
            f"{role}:write:{path}",
            lambda path=path: os.open(path, os.O_WRONLY | os.O_NOFOLLOW | os.O_CLOEXEC),
        )
        _expect_denied(
            f"{role}:replace:{path}",
            lambda path=path: os.replace(path, f"{path}.unauthorized-{role}"),
        )


def main() -> int:
    if len(sys.argv) != 2 or sys.argv[1] not in {
        "coordinator",
        "receiver",
        "worker",
    }:
        raise SystemExit("usage: verify-role-data-boundary.py coordinator|receiver|worker")
    role = sys.argv[1]
    if role == "coordinator":
        for path in FILES:
            _require_regular(path)
        for path in DIRECTORIES:
            _require_directory_write(path)
    else:
        _require_denied(role)
    os.execv("/usr/bin/sleep", ["/usr/bin/sleep", "infinity"])
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
