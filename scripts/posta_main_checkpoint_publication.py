"""Durable, preparation-only filesystem publication for ADR-019 migration.

This module never selects the operational main/anchor, changes a release or
claims live authority. The administrative materializer must verify containment,
SQLite/journals, signed handover and reconstruction before publish_materials.
All names are fixed; a prepared directory is single-generation and immutable.
"""
import fcntl
import hashlib
import json
import os
import stat
import sqlite3
import sys
import uuid

DIRECTORY = '/var/lib/posta-main-checkpoint-migration'
MATERIALS = ('source-manifest.json', 'rebuild-evidence.json',
             'finalization-evidence.json', 'link.json', 'seal.json', 'anchor.json')
FILES = ('source.sqlite', 'target.sqlite') + MATERIALS
SELECTION = 'prepared-selection.json'
_NOFOLLOW = os.O_NOFOLLOW | os.O_CLOEXEC


def _fail():
    raise RuntimeError('checkpoint preparation publication unavailable')


def _canonical(value):
    return (json.dumps(value, separators=(',', ':'), ensure_ascii=True) + '\n').encode()


def _identity(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
            info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def _hash_fd(fd):
    digest = hashlib.sha256()
    offset = 0
    while True:
        block = os.pread(fd, 1024 * 1024, offset)
        if not block:
            return digest.hexdigest()
        offset += len(block)
        digest.update(block)


class PreparedPublication:
    """Own the root directory lock; callers retain physical containment.

    directory_fd is already opened through a trusted nofollow path. Production
    callers must use open_fixed_publication. Alternate fds support isolated
    filesystem tests without installing or changing operational material.
    """
    def __init__(self, directory_fd, owner=0, group=0):
        self.directory = os.dup(directory_fd)
        self.owner, self.group = owner, group
        self.lock = -1
        try:
            info = os.fstat(self.directory)
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or info.st_mode & 0o022:
                _fail()
            self.directory_identity = (info.st_dev, info.st_ino, info.st_uid, info.st_mode)
            self.lock = os.open('.publisher.lock', os.O_RDWR | os.O_CREAT | _NOFOLLOW, 0o600, dir_fd=self.directory)
            info = os.fstat(self.lock)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600:
                _fail()
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            os.fsync(self.lock)
            os.fsync(self.directory)
        except BaseException:
            self.close()
            raise

    def close(self):
        if self.lock >= 0:
            os.close(self.lock)
            self.lock = -1
        if self.directory >= 0:
            os.close(self.directory)
            self.directory = -1

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def _check(self):
        info = os.fstat(self.directory)
        if (info.st_dev, info.st_ino, info.st_uid, info.st_mode) != self.directory_identity:
            _fail()
        lock = os.fstat(self.lock)
        edge = os.stat('.publisher.lock', dir_fd=self.directory, follow_symlinks=False)
        if _identity(lock) != _identity(edge) or lock.st_nlink != 1:
            _fail()

    def inspect(self, name, mode=0o444):
        if name not in FILES + (SELECTION,):
            _fail()
        self._check()
        fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | _NOFOLLOW, dir_fd=self.directory)
        try:
            before = os.fstat(fd)
            if not stat.S_ISREG(before.st_mode) or before.st_uid != self.owner or before.st_gid != self.group or before.st_nlink != 1 or stat.S_IMODE(before.st_mode) != mode or before.st_size <= 0:
                _fail()
            digest = _hash_fd(fd)
            after = os.fstat(fd)
            edge = os.stat(name, dir_fd=self.directory, follow_symlinks=False)
            if _identity(before) != _identity(after) or _identity(after) != _identity(edge):
                _fail()
            self._check()
            return {'sha256': digest, 'size': str(after.st_size),
                    'dev': str(after.st_dev), 'ino': str(after.st_ino)}
        finally:
            os.close(fd)

    def _write(self, name, raw):
        """Atomic under the directory lock; never replace a published name."""
        if name not in MATERIALS + (SELECTION,) or not isinstance(raw, bytes) or not 1 < len(raw) <= 1048576:
            _fail()
        self._check()
        expected = hashlib.sha256(raw).hexdigest()
        try:
            previous = self.inspect(name)
        except FileNotFoundError:
            previous = None
        if previous is not None:
            if previous['sha256'] != expected or previous['size'] != str(len(raw)):
                _fail()
            return previous
        temporary = '.prepare-' + uuid.uuid4().hex
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | _NOFOLLOW, 0o600, dir_fd=self.directory)
        try:
            offset = 0
            while offset < len(raw):
                count = os.write(fd, raw[offset:])
                if count <= 0:
                    _fail()
                offset += count
            os.fchown(fd, self.owner, self.group)
            os.fchmod(fd, 0o444)
            os.fsync(fd)
            self._check()
            # All permitted publishers hold this same lock. No replace if an
            # existing name appeared while validating root-owned inputs.
            try:
                os.stat(name, dir_fd=self.directory, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                _fail()
            os.rename(temporary, name, src_dir_fd=self.directory, dst_dir_fd=self.directory)
            os.fsync(self.directory)
        finally:
            os.close(fd)
            try:
                os.unlink(temporary, dir_fd=self.directory)
            except FileNotFoundError:
                pass
        return self.inspect(name)

    def backup_contained_source(self, source_fd, assert_contained):
        """SQLite backup includes committed WAL pages before sealing a new inode.

        The administrative CLI supplies its internal, pinned containment check.
        This copy still requires V1 journal/HMAC validation by the materializer;
        integrity_check is not a substitute for authenticated main state.
        """
        if sys.platform != 'linux' or os.geteuid() != 0 or self.owner != 0:
            _fail()
        before = os.fstat(source_fd)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or (fcntl.fcntl(source_fd, fcntl.F_GETFL) & os.O_ACCMODE) != os.O_RDONLY:
            _fail()
        def check(*_):
            self._check()
            if assert_contained() is not True or _identity(os.fstat(source_fd)) != _identity(before):
                _fail()
        check()
        temporary = '.backup-' + uuid.uuid4().hex
        fd = os.open(temporary, os.O_RDWR | os.O_CREAT | os.O_EXCL | _NOFOLLOW, 0o600, dir_fd=self.directory)
        source = target = None
        try:
            # Only internally constructed descriptor paths reach SQLite.
            source = sqlite3.connect('file:/proc/self/fd/' + str(source_fd) + '?mode=ro', uri=True)
            source.execute('PRAGMA query_only=ON')
            source.execute('PRAGMA trusted_schema=OFF')
            target = sqlite3.connect('/proc/self/fd/' + str(self.directory) + '/' + temporary)
            source.backup(target, pages=128, progress=check)
            check()
            if target.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
                _fail()
            target.execute('PRAGMA journal_mode=DELETE')
            target.close(); target = None
            source.close(); source = None
            check()
            info = os.fstat(fd)
            edge = os.stat(temporary, dir_fd=self.directory, follow_symlinks=False)
            if _identity(info) != _identity(edge) or info.st_nlink != 1 or info.st_size < 512:
                _fail()
            digest = _hash_fd(fd)
            try:
                existing = self.inspect('source.sqlite')
            except FileNotFoundError:
                existing = None
            if existing is not None:
                if existing['sha256'] != digest or existing['size'] != str(info.st_size) or (existing['dev'], existing['ino']) == (str(before.st_dev), str(before.st_ino)):
                    _fail()
                return existing
            os.fchown(fd, self.owner, self.group)
            os.fchmod(fd, 0o444)
            os.fsync(fd)
            check()
            os.rename(temporary, 'source.sqlite', src_dir_fd=self.directory, dst_dir_fd=self.directory)
            os.fsync(self.directory)
            return self.inspect('source.sqlite')
        finally:
            if target is not None: target.close()
            if source is not None: source.close()
            os.close(fd)
            try: os.unlink(temporary, dir_fd=self.directory)
            except FileNotFoundError: pass

    def copy_sealed_source(self, source_fd):
        """Copy a caller-validated sealed SQLite file; no WAL merging guessed.

        The caller must make a consistent SQLite backup/checkpoint first and
        validate its journal. This primitive preserves bytes on a NEW inode.
        Existing copies are compared byte-for-byte by digest and never reset.
        """
        self._check()
        before = os.fstat(source_fd)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_mode & 0o222 or before.st_size < 512 or os.pread(source_fd, 16, 0) != b'SQLite format 3\x00':
            _fail()
        expected = _hash_fd(source_fd)
        try:
            existing = self.inspect('source.sqlite')
        except FileNotFoundError:
            existing = None
        if existing is not None:
            if existing['sha256'] != expected or existing['size'] != str(before.st_size) or (existing['dev'], existing['ino']) == (str(before.st_dev), str(before.st_ino)):
                _fail()
            if _identity(before) != _identity(os.fstat(source_fd)):
                _fail()
            return existing
        temporary = '.prepare-' + uuid.uuid4().hex
        fd = os.open(temporary, os.O_RDWR | os.O_CREAT | os.O_EXCL | _NOFOLLOW, 0o600, dir_fd=self.directory)
        try:
            offset = 0
            while offset < before.st_size:
                block = os.pread(source_fd, min(1024 * 1024, before.st_size - offset), offset)
                if not block:
                    _fail()
                done = 0
                while done < len(block):
                    n = os.write(fd, block[done:])
                    if n <= 0:
                        _fail()
                    done += n
                offset += len(block)
            if _identity(before) != _identity(os.fstat(source_fd)) or _hash_fd(fd) != expected:
                _fail()
            os.fchown(fd, self.owner, self.group)
            os.fchmod(fd, 0o444)
            os.fsync(fd)
            self._check()
            os.rename(temporary, 'source.sqlite', src_dir_fd=self.directory, dst_dir_fd=self.directory)
            os.fsync(self.directory)
        finally:
            os.close(fd)
            try:
                os.unlink(temporary, dir_fd=self.directory)
            except FileNotFoundError:
                pass
        return self.inspect('source.sqlite')

    def publish_materials(self, materials):
        """Persist already validated bytes, then select PREPARATION only.

        This is deliberately not a cryptographic verifier. The separate Node
        materializer performs the canonical/MAC/handover/rebuild validation.
        Neither this selection nor historical response bytes admit work.
        """
        if type(materials) is not dict or tuple(materials) != MATERIALS:
            _fail()
        source, target = self.inspect('source.sqlite'), self.inspect('target.sqlite')
        if (source['dev'], source['ino']) == (target['dev'], target['ino']):
            _fail()
        for name in MATERIALS:
            self._write(name, materials[name])
        records = {name: self.inspect(name) for name in FILES}
        if records['source.sqlite'] != source or records['target.sqlite'] != target:
            _fail()
        selection = {'protocol': 'POSTA_MAIN_CHECKPOINT_PREPARED_SELECTION_V1',
                     'files': records, 'authorityCurrent': False,
                     'admission': False, 'send': False}
        self._write(SELECTION, _canonical(selection))
        # A response lost after this write is resolved by the same deterministic
        # bytes; a changed file, inode or target generation refuses the retry.
        if {name: self.inspect(name) for name in FILES} != records:
            _fail()
        return selection


def open_fixed_publication(group):
    if os.geteuid() != 0 or type(group) is not int or group <= 0:
        _fail()
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY | _NOFOLLOW)
    try:
        for component in DIRECTORY.split('/')[1:]:
            child = os.open(component, os.O_RDONLY | os.O_DIRECTORY | _NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
            info = os.fstat(fd)
            if info.st_uid != 0 or info.st_mode & 0o022:
                _fail()
        info = os.fstat(fd)
        if info.st_gid != group or stat.S_IMODE(info.st_mode) != 0o550:
            _fail()
        return PreparedPublication(fd, group=group)
    finally:
        os.close(fd)
