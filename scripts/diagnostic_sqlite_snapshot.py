"""Local P1 diagnostic primitive; no CLI, deployment or migration capability.

The caller must pin and control the source path and supply reviewed budgets. A
pathname pre/post check detects observed replacement; it is not an ABA fence.
"""
import hashlib
import json
import math
import os
import secrets
import sqlite3
import stat
import time
from pathlib import Path


# Stable primary result codes from the SQLite C API. CPython 3.9 does not
# export sqlite3.SQLITE_BUSY/SQLITE_LOCKED, including during successful backup.
SQLITE_BUSY_CODE = 5
SQLITE_LOCKED_CODE = 6


class DiagnosticUnavailable(RuntimeError):
    pass


def _regular(fd):
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
        raise DiagnosticUnavailable('diagnostic unavailable')
    return st.st_dev, st.st_ino


def _path_fd(path):
    path = Path(path)
    if not path.is_absolute() or any(part in ('.', '..') for part in path.parts):
        raise DiagnosticUnavailable('diagnostic unavailable')
    root = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in path.parts[1:-1]:
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root)
            os.close(root)
            root = nxt
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=root)
        return root, fd
    except BaseException:
        os.close(root)
        raise



def _directory_fd(path):
    path = Path(path)
    if not path.is_absolute() or any(part in ('.', '..') for part in path.parts):
        raise DiagnosticUnavailable('diagnostic unavailable')
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in path.parts[1:]:
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = nxt
        return fd
    except BaseException:
        os.close(fd)
        raise

def diagnostic_snapshot(source, staging, *, max_seconds, max_bytes, min_free_bytes):
    """Make and inspect a diagnostic snapshot; input budgets are not defaults.

    The caller owns the private, empty staging directory. No source filenames,
    schema names, row content or error details are returned. Partial files are
    retained on failure for controlled administrative handling.
    """
    if (not isinstance(max_seconds, (int, float)) or isinstance(max_seconds, bool) or not math.isfinite(max_seconds) or max_seconds <= 0 or
        not isinstance(max_bytes, int) or isinstance(max_bytes, bool) or max_bytes <= 0 or
        not isinstance(min_free_bytes, int) or isinstance(min_free_bytes, bool) or min_free_bytes < 0):
        raise DiagnosticUnavailable('diagnostic unavailable')
    deadline = time.monotonic() + max_seconds
    source = Path(source)
    staging = Path(staging)
    parent = source_fd = directory = target_fd = run_fd = None
    src = dst = None
    target_name = 'source.partial'
    marker_published = False
    try:
        parent, source_fd = _path_fd(source)
        source_id = _regular(source_fd)
        directory = _directory_fd(staging)
        dststat = os.fstat(directory)
        sidecar_pins = {}
        sidecars_appeared_during_read = set()
        sidecars_removed_after_read = set()
        for suffix in ('-wal', '-shm'):
            try:
                st = os.stat(source.name + suffix, dir_fd=parent, follow_symlinks=False)
                if not stat.S_ISREG(st.st_mode):
                    raise DiagnosticUnavailable('diagnostic unavailable')
                sidecar_pins[suffix] = (st.st_dev, st.st_ino)
            except FileNotFoundError:
                sidecar_pins[suffix] = None
        if stat.S_IMODE(dststat.st_mode) != 0o700 or dststat.st_uid != os.geteuid():
            raise DiagnosticUnavailable('diagnostic unavailable')
        def check():
            if time.monotonic() >= deadline or _regular(source_fd) != source_id:
                raise DiagnosticUnavailable('diagnostic unavailable')
            new_parent, new_fd = _path_fd(source)
            try:
                if _regular(new_fd) != source_id or (os.fstat(new_parent).st_dev, os.fstat(new_parent).st_ino) != (os.fstat(parent).st_dev, os.fstat(parent).st_ino):
                    raise DiagnosticUnavailable('diagnostic unavailable')
            finally:
                os.close(new_fd)
                os.close(new_parent)
            current = os.stat(source.name, dir_fd=parent, follow_symlinks=False)
            if not stat.S_ISREG(current.st_mode) or (current.st_dev, current.st_ino) != source_id:
                raise DiagnosticUnavailable('diagnostic unavailable')
            if target_fd is not None:
                target_info = os.fstat(target_fd)
                named_target = os.stat(target_name, dir_fd=directory, follow_symlinks=False)
                if (not stat.S_ISREG(named_target.st_mode) or target_info.st_size > max_bytes or
                    (target_info.st_dev, target_info.st_ino) != (named_target.st_dev, named_target.st_ino)):
                    raise DiagnosticUnavailable('diagnostic unavailable')
            stage_current = _directory_fd(staging)
            try:
                stage_state = os.fstat(stage_current)
                if (stage_state.st_dev, stage_state.st_ino) != (dststat.st_dev, dststat.st_ino):
                    raise DiagnosticUnavailable('diagnostic unavailable')
            finally:
                os.close(stage_current)
            for suffix in ('-wal', '-shm'):
                try:
                    sidecar = os.stat(source.name + suffix, dir_fd=parent, follow_symlinks=False)
                    if not stat.S_ISREG(sidecar.st_mode):
                        raise DiagnosticUnavailable('diagnostic unavailable')
                    sidecar_id = (sidecar.st_dev, sidecar.st_ino)
                    if suffix in sidecars_removed_after_read:
                        raise DiagnosticUnavailable('diagnostic unavailable')
                    if sidecar_pins[suffix] is None:
                        # A read-only WAL connection may create missing sidecars in a
                        # writable source directory. Pin the first observed inode;
                        # this observation does not identify which process created it.
                        if src is None:
                            raise DiagnosticUnavailable('diagnostic unavailable')
                        sidecar_pins[suffix] = sidecar_id
                        sidecars_appeared_during_read.add(suffix)
                    elif sidecar_id != sidecar_pins[suffix]:
                        raise DiagnosticUnavailable('diagnostic unavailable')
                except FileNotFoundError:
                    if sidecar_pins[suffix] is not None:
                        # Sidecars absent at entry may disappear when the last reader
                        # closes. Existing pinned sidecars must not disappear.
                        if src is not None or suffix not in sidecars_appeared_during_read:
                            raise DiagnosticUnavailable('diagnostic unavailable')
                        sidecars_removed_after_read.add(suffix)
            if run_fd is not None:
                run_stat = os.fstat(run_fd)
                named_run = os.stat('run.json', dir_fd=directory, follow_symlinks=False)
                if (not stat.S_ISREG(named_run.st_mode) or run_stat.st_nlink != 1 or
                    (run_stat.st_dev, run_stat.st_ino) != (named_run.st_dev, named_run.st_ino) or
                    os.pread(run_fd, len(run_bytes) + 1, 0) != run_bytes):
                    raise DiagnosticUnavailable('diagnostic unavailable')
            fs = os.fstatvfs(directory)
            if fs.f_bavail * fs.f_frsize < min_free_bytes:
                raise DiagnosticUnavailable('diagnostic unavailable')
        check()
        # A retry must never reuse a directory or an old completion marker.
        if os.listdir(directory):
            raise DiagnosticUnavailable('diagnostic unavailable')
        run_id = secrets.token_hex(32)
        run_bytes = json.dumps({'protocol': 'POSTA_P1_DIAGNOSTIC_RUN_V1', 'runId': run_id},
                               sort_keys=True, separators=(',', ':')).encode('ascii')
        run_fd = os.open('run.json', os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        if os.write(run_fd, run_bytes) != len(run_bytes):
            raise DiagnosticUnavailable('diagnostic unavailable')
        os.fchmod(run_fd, 0o444)
        os.fsync(run_fd)
        os.fsync(directory)
        if set(os.listdir(directory)) != {'run.json'}:
            raise DiagnosticUnavailable('diagnostic unavailable')
        check()
        target_fd = os.open('source.partial', os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        uri = source.as_uri() + '?mode=ro'
        src = sqlite3.connect(uri, uri=True, timeout=0)
        src.execute('PRAGMA query_only=ON')
        src.execute('PRAGMA trusted_schema=OFF')
        page_size = src.execute('PRAGMA page_size').fetchone()[0]
        if src.execute('PRAGMA page_count').fetchone()[0] * page_size > max_bytes:
            raise DiagnosticUnavailable('diagnostic unavailable')
        dst = sqlite3.connect(str(staging / 'source.partial'), timeout=0)
        def progress(status, remaining, total):
            check()
            if status in (SQLITE_BUSY_CODE, SQLITE_LOCKED_CODE):
                raise DiagnosticUnavailable('diagnostic unavailable')
            if total * page_size > max_bytes:
                raise DiagnosticUnavailable('diagnostic unavailable')
        src.backup(dst, pages=128, progress=progress, sleep=0)
        check()
        src.close()
        src = None
        dst.set_progress_handler(lambda: int(time.monotonic() >= deadline), 1000)
        if dst.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
            raise DiagnosticUnavailable('diagnostic unavailable')
        fk_count = sum(1 for _ in dst.execute('PRAGMA foreign_key_check'))
        if fk_count:
            raise DiagnosticUnavailable('diagnostic unavailable')
        dst.execute('PRAGMA journal_mode=DELETE')
        dst.close()
        dst = None
        check()
        os.fsync(target_fd)
        os.fchmod(target_fd, 0o444)
        os.fsync(target_fd)
        # Classification reads the sealed independent copy only.
        sealed_id = _regular(target_fd)
        digest = hashlib.sha256()
        os.lseek(target_fd, 0, os.SEEK_SET)
        while True:
            if time.monotonic() >= deadline:
                raise DiagnosticUnavailable('diagnostic unavailable')
            chunk = os.read(target_fd, 65536)
            if not chunk:
                break
            digest.update(chunk)
        sealed = sqlite3.connect((staging / 'source.partial').as_uri() + '?mode=ro&immutable=1', uri=True)
        try:
            sealed.execute('PRAGMA trusted_schema=OFF')
            sealed.set_progress_handler(lambda: int(time.monotonic() >= deadline), 1000)
            rows = sealed.execute('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name').fetchall()
            catalog = hashlib.sha256()
            for row in rows:
                for value in row:
                    data = b'' if value is None else str(value).encode('utf-8')
                    catalog.update((b'N' if value is None else b'T') + len(data).to_bytes(8, 'big') + data)
            names = {row[1] for row in rows if row[0] == 'table'}
            classification = 'legacy_schema_unmapped' if not names.intersection({'posta_freshness_head','posta_freshness_log','posta_main_v2_tree_roots'}) else 'UNKNOWN_REQUIRES_VERIFICATION'
            user_version = sealed.execute('PRAGMA user_version').fetchone()[0]
            application_id = sealed.execute('PRAGMA application_id').fetchone()[0]
        finally:
            sealed.close()
        check()
        named = os.stat('source.partial', dir_fd=directory, follow_symlinks=False)
        if _regular(target_fd) != sealed_id or (named.st_dev, named.st_ino) != sealed_id:
            raise DiagnosticUnavailable('diagnostic unavailable')
        verify = hashlib.sha256()
        os.lseek(target_fd, 0, os.SEEK_SET)
        while True:
            if time.monotonic() >= deadline:
                raise DiagnosticUnavailable('diagnostic unavailable')
            chunk = os.read(target_fd, 65536)
            if not chunk:
                break
            verify.update(chunk)
        if verify.digest() != digest.digest():
            raise DiagnosticUnavailable('diagnostic unavailable')
        # Final name is only exposed after inspection of the sealed partial.
        check()
        if set(os.listdir(directory)) != {'run.json', 'source.partial'}:
            raise DiagnosticUnavailable('diagnostic unavailable')
        os.link('source.partial', 'source.sqlite', src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
        os.unlink('source.partial', dir_fd=directory)
        target_name = 'source.sqlite'
        os.fsync(directory)
        check()
        marker = json.dumps({'protocol': 'POSTA_P1_DIAGNOSTIC_COMPLETE_V1',
                             'snapshotSha256': digest.hexdigest(),
                             'runId': run_id, 'runSha256': hashlib.sha256(run_bytes).hexdigest(),
                             'snapshotBytes': os.fstat(target_fd).st_size,
                             'migrationSourceEligible': False}, sort_keys=True, separators=(',', ':')).encode('ascii')
        marker_fd = os.open('complete.partial', os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        try:
            if os.write(marker_fd, marker) != len(marker):
                raise DiagnosticUnavailable('diagnostic unavailable')
            os.fsync(marker_fd)
            os.fchmod(marker_fd, 0o444)
            os.fsync(marker_fd)
        finally:
            os.close(marker_fd)
        check()
        if set(os.listdir(directory)) != {'run.json', 'source.sqlite', 'complete.partial'}:
            raise DiagnosticUnavailable('diagnostic unavailable')
        os.link('complete.partial', 'complete.json', src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
        marker_published = True
        os.unlink('complete.partial', dir_fd=directory)
        os.fsync(directory)
        check()
        if set(os.listdir(directory)) != {'run.json', 'source.sqlite', 'complete.json'}:
            raise DiagnosticUnavailable('diagnostic unavailable')
        return {'runId': run_id, 'runSha256': hashlib.sha256(run_bytes).hexdigest(), 'classification': classification, 'catalogSha256': catalog.hexdigest(),
                'snapshotSha256': digest.hexdigest(), 'snapshotBytes': os.fstat(target_fd).st_size,
                'integrity': 'PASS', 'foreignKeys': 'PASS', 'userVersion': user_version,
                'applicationId': application_id, 'head': None, 'freshnessUnknown': True,
                'migrationSourceEligible': False}
    except Exception:
        if marker_published and directory is not None:
            try:
                os.unlink('complete.json', dir_fd=directory)
                os.fsync(directory)
            except OSError:
                pass
        raise DiagnosticUnavailable('diagnostic unavailable') from None
    finally:
        if dst is not None: dst.close()
        if src is not None: src.close()
        for fd in (target_fd, run_fd, directory, source_fd, parent):
            if fd is not None: os.close(fd)
