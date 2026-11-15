#!/usr/bin/env python3
"""Read only public DLQ mediator configuration from the fixed host path.

Root ownership and pinned descriptors protect against unprivileged path swaps;
they do not prove administrative origin, freshness, anti-rollback or fencing.
The private client key and independently supplied trust pins are not read here.
"""
import base64
import json
import os
import stat
import sys

COMPONENTS = ('etc', 'posta', 'mediator-dlq')
FILES = {'bundle': ('binding.json', 16384), 'endpoint': ('endpoint.json', 4096),
         'serverCa': ('server-ca.pem', 65536), 'certificate': ('client.crt', 16384)}
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK


def _identity(info):
    return (info.st_dev, info.st_ino, info.st_uid, info.st_mode, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def _directory(info, owner):
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or info.st_mode & 0o022:
        raise RuntimeError('protected mediator source unavailable')


def read_protected(root_fd, components, *, owner):
    """Dirfd seam; public entry always uses /, fixed components, owner 0."""
    if not components or any(not isinstance(x, str) or not x or x in ('.', '..') or '/' in x or '\x00' in x for x in components):
        raise RuntimeError('protected mediator source unavailable')
    directories = [os.dup(root_fd)]
    entries = []
    try:
        _directory(os.fstat(directories[0]), owner)
        for name in components:
            parent = directories[-1]
            child = os.open(name, DIRECTORY_FLAGS, dir_fd=parent)
            directories.append(child)
            info = os.fstat(child); _directory(info, owner)
            entries.append((parent, name, _identity(info)))
        values = {}
        file_entries = []
        for field, (name, limit) in FILES.items():
            fd = os.open(name, FILE_FLAGS, dir_fd=directories[-1])
            try:
                before = os.fstat(fd)
                if not stat.S_ISREG(before.st_mode) or before.st_uid != owner or before.st_mode & 0o022 or before.st_nlink != 1 or not 0 < before.st_size <= limit:
                    raise RuntimeError('protected mediator source unavailable')
                chunks, total = [], 0
                while True:
                    chunk = os.read(fd, min(4096, limit + 1 - total))
                    if not chunk: break
                    total += len(chunk)
                    if total > limit: raise RuntimeError('protected mediator source unavailable')
                    chunks.append(chunk)
                if total != before.st_size or _identity(os.fstat(fd)) != _identity(before):
                    raise RuntimeError('protected mediator source unavailable')
                current = os.stat(name, dir_fd=directories[-1], follow_symlinks=False)
                if _identity(current) != _identity(before): raise RuntimeError('protected mediator source unavailable')
                file_entries.append((name, _identity(before)))
                values[field] = base64.b64encode(b''.join(chunks)).decode('ascii')
            finally: os.close(fd)
        for name, expected in file_entries:
            current = os.stat(name, dir_fd=directories[-1], follow_symlinks=False)
            if _identity(current) != expected: raise RuntimeError('protected mediator source unavailable')
        for parent, name, expected in entries:
            current = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if _identity(current) != expected: raise RuntimeError('protected mediator source unavailable')
        return values
    finally:
        for fd in reversed(directories): os.close(fd)


def main():
    if sys.platform != 'linux' or len(sys.argv) != 1: raise RuntimeError('protected mediator source unavailable')
    root = os.open('/', DIRECTORY_FLAGS)
    try: result = read_protected(root, COMPONENTS, owner=0)
    finally: os.close(root)
    sys.stdout.write(json.dumps(result, sort_keys=True, separators=(',', ':')) + '\n')


if __name__ == '__main__':
    try: main()
    except Exception:
        sys.stderr.write('protected mediator source unavailable\n')
        sys.exit(1)
