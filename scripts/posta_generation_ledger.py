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
        try: os.stat(_RECONCILIATION, dir_fd=dir_fd, follow_symlinks=False)
        except FileNotFoundError: pass
        else: raise LedgerUnavailable("generation ledger requires reconciliation")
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
        try: os.stat(_RECONCILIATION, dir_fd=dir_fd, follow_symlinks=False)
        except FileNotFoundError: pass
        else: raise LedgerUnavailable("generation ledger requires reconciliation")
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


def _pin_at(dir_fd, generation, invocation, boot, *, owner=0, check_directory=lambda: None):
    """Pin the exact local record; this does not establish freshness/authority."""
    generation, boot = _uuid(generation), _uuid(boot)
    if not isinstance(invocation, str) or not re.fullmatch(r'[0-9a-f]{32}', invocation):
        raise LedgerUnavailable('generation ledger unavailable')
    expected = (json.dumps({'v': 1, 'generation': generation, 'invocation': invocation, 'boot': boot},
                           sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
    directory = os.dup(dir_fd)
    fd = -1
    try:
        fd = os.open(_RECORD, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory)
        initial = os.fstat(fd)
        fields = ('st_dev', 'st_ino', 'st_uid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        class Pin:
            closed = False
            def check(self):
                if self.closed: raise LedgerUnavailable('generation ledger unavailable')
                try:
                    check_directory()
                    before = os.fstat(fd)
                    path = os.stat(_RECORD, dir_fd=directory, follow_symlinks=False)
                    if (not stat.S_ISREG(before.st_mode) or before.st_uid != owner or stat.S_IMODE(before.st_mode) != 0o600 or before.st_nlink != 1 or
                        not stat.S_ISREG(path.st_mode) or (path.st_dev, path.st_ino) != (initial.st_dev, initial.st_ino) or
                        any(getattr(initial, name) != getattr(before, name) for name in fields) or
                        os.pread(fd, len(expected) + 1, 0) != expected):
                        raise LedgerUnavailable('generation ledger unavailable')
                    after = os.fstat(fd)
                    path_after = os.stat(_RECORD, dir_fd=directory, follow_symlinks=False)
                    if (not stat.S_ISREG(path_after.st_mode) or
                            (path_after.st_dev, path_after.st_ino) != (initial.st_dev, initial.st_ino)):
                        raise LedgerUnavailable('generation ledger unavailable')
                    if any(getattr(initial, name) != getattr(after, name) for name in fields):
                        raise LedgerUnavailable('generation ledger unavailable')
                    check_directory()
                except OSError as exc:
                    raise LedgerUnavailable('generation ledger unavailable') from exc
                return True
            def close(self):
                if not self.closed:
                    self.closed = True
                    os.close(fd)
                    os.close(directory)
        pin = Pin()
        pin.check()
        return pin
    except BaseException:
        if fd >= 0: os.close(fd)
        os.close(directory)
        raise


def pin_generation(generation, invocation, boot):
    """Pin only the fixed state directory on Linux; no production admission."""
    directory = _open_state_dir()
    try:
        identity = os.fstat(directory)
        def check_directory():
            current = _open_state_dir()
            try:
                actual = os.fstat(current)
                if (actual.st_dev, actual.st_ino) != (identity.st_dev, identity.st_ino):
                    raise LedgerUnavailable('generation ledger unavailable')
            finally: os.close(current)
        return _pin_at(directory, generation, invocation, boot, check_directory=check_directory)
    finally:
        os.close(directory)


_RECONCILIATION = 'reconciliation.required'
_REASONS = frozenset(('supervisor_failure', 'startup_failure', 'child_failure'))


def _reconciliation_at(dir_fd, generation, invocation, boot, reason, *, owner=0):
    """Write one immutable local failure observation; never clear dirty."""
    if type(reason) is not str or reason not in _REASONS: raise LedgerUnavailable('generation ledger unavailable')
    pin = _pin_at(dir_fd, generation, invocation, boot, owner=owner)
    try:
        pin.check()
        data = (json.dumps({'v': 1, 'generation': generation, 'invocation': invocation,
                            'boot': boot, 'reason': reason}, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
        fd = os.open(_RECONCILIATION, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600, dir_fd=dir_fd)
        try:
            offset = 0
            while offset < len(data):
                written = os.write(fd, data[offset:])
                if written <= 0: raise OSError('short reconciliation write')
                offset += written
            os.fsync(fd)
        finally: os.close(fd)
        os.fsync(dir_fd)
        pin.check()
        return {'recorded': True, 'reconciliationRequired': True, 'admission': False, 'ack': False}
    except OSError as exc:
        raise LedgerUnavailable('reconciliation record unavailable') from exc
    finally: pin.close()


def record_reconciliation(generation, invocation, boot, reason):
    pin = pin_generation(generation, invocation, boot)
    try:
        directory = _open_state_dir()
        try:
            result = _reconciliation_at(directory, generation, invocation, boot, reason)
            pin.check()
            return result
        finally: os.close(directory)
    finally: pin.close()


def _inspect_at(dir_fd, *, owner=0):
    """Describe local facts; absence never establishes independent authority."""
    try:
        fd = os.open(_RECORD, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=dir_fd)
    except FileNotFoundError:
        return {'state': 'unanchored', 'reconciliationRequired': True, 'admission': False, 'ack': False}
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1:
            raise LedgerUnavailable('generation ledger unavailable')
        raw = os.read(fd, 4097)
        if len(raw) > 4096: raise LedgerUnavailable('generation ledger unavailable')
        try: record = json.loads(raw)
        except (ValueError, UnicodeError) as exc: raise LedgerUnavailable('generation ledger unavailable') from exc
    finally: os.close(fd)
    if type(record) is not dict or set(record) != {'v', 'generation', 'invocation', 'boot'} or type(record['v']) is not int or record['v'] != 1:
        raise LedgerUnavailable('generation ledger unavailable')
    pin = _pin_at(dir_fd, record['generation'], record['invocation'], record['boot'], owner=owner)
    try:
        pin.check()
        try: fd = os.open(_RECONCILIATION, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=dir_fd)
        except FileNotFoundError:
            return {'state': 'dirty', 'reconciliationRequired': True, 'reason': None, 'admission': False, 'ack': False}
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode): raise LedgerUnavailable('reconciliation record unavailable')
            raw = os.read(fd, 4097); after = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or len(raw) > 4096 or
                any(getattr(info, key) != getattr(after, key) for key in ('st_dev','st_ino','st_uid','st_mode','st_nlink','st_size','st_mtime_ns','st_ctime_ns'))):
                raise LedgerUnavailable('reconciliation record unavailable')
            try: value = json.loads(raw)
            except (ValueError, UnicodeError) as exc: raise LedgerUnavailable('reconciliation record unavailable') from exc
            if type(value) is not dict or set(value) != {'v', 'generation', 'invocation', 'boot', 'reason'} or type(value.get('reason')) is not str or value.get('reason') not in _REASONS:
                raise LedgerUnavailable('reconciliation record unavailable')
            expected = {**record, 'reason': value['reason']}
            canonical = (json.dumps(expected, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
            if raw != canonical: raise LedgerUnavailable('reconciliation record unavailable')
            path = os.stat(_RECONCILIATION, dir_fd=dir_fd, follow_symlinks=False)
            if (path.st_dev, path.st_ino) != (info.st_dev, info.st_ino) or not stat.S_ISREG(path.st_mode):
                raise LedgerUnavailable('reconciliation record unavailable')
        finally: os.close(fd)
        pin.check()
        return {'state': 'dirty', 'reconciliationRequired': True, 'reason': value['reason'], 'admission': False, 'ack': False}
    finally: pin.close()


def inspect_reconciliation():
    directory = _open_state_dir()
    try:
        original = os.fstat(directory)
        result = _inspect_at(directory)
        current = _open_state_dir()
        try:
            actual = os.fstat(current)
            if (actual.st_dev, actual.st_ino) != (original.st_dev, original.st_ino):
                raise LedgerUnavailable('generation ledger unavailable')
        finally: os.close(current)
        return result
    finally: os.close(directory)


if __name__ == '__main__':
    try:
        if len(sys.argv) != 2 or sys.argv[1] != '--inspect': raise LedgerUnavailable('generation ledger unavailable')
        print(json.dumps(inspect_reconciliation(), sort_keys=True))
    except (LedgerUnavailable, OSError, ValueError):
        print(json.dumps({'state': 'unknown', 'reconciliationRequired': True, 'admission': False, 'ack': False}), file=sys.stderr)
        sys.exit(1)
