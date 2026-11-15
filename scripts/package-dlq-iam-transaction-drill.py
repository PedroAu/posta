#!/usr/bin/env python3
"""Prepare a local, reproducible package for the IAM drill; never calls AWS.

The resulting SHA-256 binds the archive for an operator to compare after
transfer. It is not an approval, a signature, or authorization to execute it.
"""
import hashlib
import io
import json
import os
import stat
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FILES = (
    'scripts/iam-drill-assumer.py',
    'infra/aws/candidates/dlq-mediator-execution-role.json',
    'scripts/aws-dlq-iam-transaction-drill.py',
    'scripts/prepare-dlq-iam-transaction-drill.py',
)
MAX_FILE_BYTES = 100_000


def _read_checked(path):
    flags = os.O_RDONLY | getattr(os, 'O_CLOEXEC', 0) | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    fd = os.open(path, flags)
    try:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_size < 1 or before.st_size > MAX_FILE_BYTES:
            raise ValueError('drill source unavailable')
        chunks, total = [], 0
        while True:
            chunk = os.read(fd, min(65536, MAX_FILE_BYTES + 1 - total))
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_FILE_BYTES:
                raise ValueError('drill source unavailable')
            chunks.append(chunk)
        after = os.fstat(fd)
        fields = ('st_dev', 'st_ino', 'st_mode', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        if any(getattr(before, name) != getattr(after, name) for name in fields) or total != before.st_size:
            raise ValueError('drill source unavailable')
        return b''.join(chunks)
    finally:
        os.close(fd)


def build_package(root=ROOT):
    contents = {name: _read_checked(root / name) for name in FILES}
    manifest = {'format': 1, 'files': {name: hashlib.sha256(contents[name]).hexdigest() for name in FILES}}
    checksums = ''.join(f"{manifest['files'][name]}  {name}\n" for name in FILES).encode('ascii')
    members = {**contents, 'manifest.json': (json.dumps(manifest, sort_keys=True, separators=(',', ':')) + '\n').encode(),
               'SHA256SUMS': checksums}
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', compression=zipfile.ZIP_STORED) as archive:
        for name in sorted(members):
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100600 << 16
            info.compress_type = zipfile.ZIP_STORED
            archive.writestr(info, members[name])
    return buffer.getvalue(), manifest


def main():
    if sys.argv[1:] != ['--prepare-local-package']:
        raise SystemExit('requires --prepare-local-package')
    package, manifest = build_package()
    fd, name = tempfile.mkstemp(prefix='posta-dlq-iam-drill-', suffix='.zip')
    try:
        with os.fdopen(fd, 'wb') as output:
            output.write(package)
            output.flush()
            os.fsync(output.fileno())
    except BaseException:
        os.unlink(name)
        raise
    print(json.dumps({'path': name, 'sha256': hashlib.sha256(package).hexdigest(), 'manifest': manifest}, sort_keys=True))


if __name__ == '__main__':
    main()
