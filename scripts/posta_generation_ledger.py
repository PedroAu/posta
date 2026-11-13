#!/usr/bin/env python3
"""Candidate local dirty record; never establishes admission or freshness.

The state directory is provisioned separately and is fixed for this single
installation. Missing records, restored filesystems, other privileged actors,
and writes whose fsync fails require independent reconciliation. Nothing in
this module starts a process, clears a record or grants production authority.
"""
import json
import os
import re
import stat
import sys
import uuid

_STATE_COMPONENTS = ("var", "lib", "posta-supervisor")
_RECORD = "generation.dirty"
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


class LedgerUnavailable(RuntimeError):
    pass


def _uuid(value):
    if not isinstance(value, str):
        raise LedgerUnavailable("generation ledger unavailable")
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError):
        raise LedgerUnavailable("generation ledger unavailable") from None
    if str(parsed) != value:
        raise LedgerUnavailable("generation ledger unavailable")
    return value


def _open_state_dir():
    if sys.platform != "linux" or os.geteuid() != 0:
        raise LedgerUnavailable("generation ledger unavailable")
    fd = os.open("/", _DIR_FLAGS)
    try:
        for component in (None, *_STATE_COMPONENTS):
            if component is not None:
                child = os.open(component, _DIR_FLAGS, dir_fd=fd)
                os.close(fd)
                fd = child
            info = os.fstat(fd)
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
                raise LedgerUnavailable("generation ledger unavailable")
        info = os.fstat(fd)
        if stat.S_IMODE(info.st_mode) != 0o700:
            raise LedgerUnavailable("generation ledger unavailable")
        return fd
    except BaseException:
        os.close(fd)
        raise


def _record_at(dir_fd, generation, invocation, boot):
    """Internal dirfd seam for tests. A success is a local record only."""
    generation, boot = _uuid(generation), _uuid(boot)
    if not isinstance(invocation, str) or not re.fullmatch(r"[0-9a-f]{32}", invocation):
        raise LedgerUnavailable("generation ledger unavailable")
    data = (json.dumps({"v": 1, "generation": generation, "invocation": invocation, "boot": boot},
                       sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")
    try:
        fd = os.open(_RECORD, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600, dir_fd=dir_fd)
        try:
            offset = 0
            while offset < len(data):
                written = os.write(fd, data[offset:])
                if written <= 0:
                    raise OSError("short ledger write")
                offset += written
            os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(dir_fd)
    except OSError as exc:
        # Never remove a partial or uncertain record. In particular, a failed
        # fsync cannot be equated with either durable creation or absence.
        raise LedgerUnavailable("generation ledger requires reconciliation") from exc
    return {"recorded": True, "admission": False, "ack": False}


def record_generation(generation, invocation):
    """Record one generation at the fixed path, without granting admission."""
    fd = _open_state_dir()
    try:
        with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as source:
            boot = source.read(128).strip()
        return _record_at(fd, generation, invocation, boot)
    finally:
        os.close(fd)
