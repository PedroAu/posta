#!/usr/bin/env python3
"""Provision the closed supervisor integrity manifest on its fixed host path.

This CLI only measures already-installed root-owned files. It does not start a
service, clear reconciliation state, grant admission, acknowledge ingress or
enable sending. Replacing a manifest is an administrative maintenance action.
"""
import hashlib
import json
import os
import re
import stat
import sys
import uuid


OUTPUT = '/opt/posta-supervisor/lib/posta-supervisor-integrity.json'
SOURCES = (
    '/opt/posta-supervisor/lib/posta-supervisor-allowlisted.py',
    '/opt/posta-supervisor/lib/posta-supervisor-bootstrap.py',
    '/opt/posta-supervisor/lib/posta_generation_ledger.py',
)
PYTHON = '/usr/bin/python3'
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
_LIMIT = 16 * 1024 * 1024


def _protected(info, *, directory, owner=0):
    kind = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
    if not kind or info.st_uid != owner or info.st_mode & 0o022 or (not directory and info.st_nlink != 1):
        raise RuntimeError('integrity manifest unavailable')


def _open_protected(path, *, owner=0):
    if not isinstance(path, str) or not path.startswith('/') or os.path.normpath(path) != path:
        raise RuntimeError('integrity manifest unavailable')
    parts = path[1:].split('/')
    if not parts or any(not re.fullmatch(r'[A-Za-z0-9._-]+', part) for part in parts):
        raise RuntimeError('integrity manifest unavailable')
    fd = os.open('/', _DIR_FLAGS)
    try:
        _protected(os.fstat(fd), directory=True, owner=owner)
        for part in parts[:-1]:
            child = os.open(part, _DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
            _protected(os.fstat(fd), directory=True, owner=owner)
        source = os.open(parts[-1], _FILE_FLAGS, dir_fd=fd)
        try:
            _protected(os.fstat(source), directory=False, owner=owner)
            return source
        except BaseException:
            os.close(source)
            raise
    finally:
        os.close(fd)


def _digest(path, *, owner=0):
    fd = _open_protected(path, owner=owner)
    try:
        before = os.fstat(fd)
        if before.st_size < 1 or before.st_size > _LIMIT:
            raise RuntimeError('integrity manifest unavailable')
        value, total = hashlib.sha256(), 0
        while total <= _LIMIT:
            chunk = os.read(fd, min(65536, _LIMIT + 1 - total))
            if not chunk:
                break
            value.update(chunk)
            total += len(chunk)
        after = os.fstat(fd)
        fields = ('st_dev', 'st_ino', 'st_uid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        if (total != before.st_size or total > _LIMIT or
                any(getattr(before, name) != getattr(after, name) for name in fields)):
            raise RuntimeError('integrity manifest unavailable')
        return value.hexdigest()
    finally:
        os.close(fd)


def build_manifest(*, python_path=PYTHON, sources=SOURCES, owner=0):
    interpreter = os.path.realpath(python_path)
    if not interpreter.startswith('/') or interpreter == python_path and os.path.islink(python_path):
        raise RuntimeError('integrity manifest unavailable')
    if tuple(sources) != SOURCES:
        raise RuntimeError('integrity manifest unavailable')
    return {
        'version': 1,
        'interpreter': {'path': interpreter, 'sha256': _digest(interpreter, owner=owner)},
        'sources': {path: _digest(path, owner=owner) for path in SOURCES},
    }


def write_manifest(payload, output=OUTPUT, *, owner=0):
    if os.path.normpath(output) != output or not output.startswith('/'):
        raise RuntimeError('integrity manifest unavailable')
    directory, name = os.path.split(output)
    if directory != os.path.dirname(SOURCES[0]) or not re.fullmatch(r'[A-Za-z0-9._-]+', name):
        raise RuntimeError('integrity manifest unavailable')
    # Opening a fixed source validates every ancestor of the output directory.
    source_fd = _open_protected(SOURCES[0], owner=owner)
    os.close(source_fd)
    dir_fd = os.open(directory, _DIR_FLAGS)
    _protected(os.fstat(dir_fd), directory=True, owner=owner)
    temp = '.' + name + '.' + uuid.uuid4().hex + '.tmp'
    fd = -1
    try:
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600, dir_fd=dir_fd)
        data = (json.dumps(payload, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
        offset = 0
        while offset < len(data):
            written = os.write(fd, data[offset:])
            if written <= 0:
                raise OSError('short manifest write')
            offset += written
        os.fsync(fd)
        os.close(fd)
        fd = -1
        os.rename(temp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        os.fsync(dir_fd)
    except BaseException:
        if fd >= 0:
            os.close(fd)
        try:
            os.unlink(temp, dir_fd=dir_fd)
        except FileNotFoundError:
            pass
        raise
    finally:
        os.close(dir_fd)
    return payload


def main():
    if sys.platform != 'linux' or os.geteuid() != 0 or len(sys.argv) != 1:
        raise RuntimeError('integrity manifest unavailable')
    write_manifest(build_manifest())
    print(json.dumps({'written': OUTPUT, 'admission': False, 'ack': False, 'send': False}, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        sys.stderr.write('integrity manifest unavailable admission=false ack=false send=false\n')
        sys.exit(1)
