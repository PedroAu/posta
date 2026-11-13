#!/bin/bash
# Specific, reviewable SSM proposal. No services or operational DB are opened.
# A versioned S3 object is copied into a private temporary directory, checked,
# and removed on normal exit. SIGKILL or host failure can leave temporary data.
set -eu
umask 077
task_dir=$(mktemp -d /tmp/posta-backup-check.XXXXXXXX)
trap 'rm -rf -- "$task_dir"' EXIT
if ! aws s3api get-object --region us-east-2 \
  --bucket posta-host-storagebucket-utonebke37ib \
  --key backups/posta-20261108T060158Z.sqlite \
  --if-match '"a8674965712230b25130b11b4c579090"' \
  --checksum-mode ENABLED "$task_dir/download.sqlite" > "$task_dir/object.json" 2>/dev/null; then
  printf '%s\n' 'S3 read unavailable; no verification performed.' >&2
  exit 1
fi
if ! python3 - "$task_dir/object.json" <<'POSTA_METADATA_PY'
import json, sys
with open(sys.argv[1], encoding='utf8') as item:
    metadata = json.load(item)
if metadata.get('VersionId') != 'Qh75f1S5tEAXKbx8lSpmhE1LShrpMKow' or metadata.get('ChecksumCRC64NVME') != 'gugugDridM8=' or metadata.get('ChecksumType') not in (None, 'FULL_OBJECT'):
    raise SystemExit(1)
POSTA_METADATA_PY
then
  printf '%s\n' 'S3 object version or checksum differs; no database opened.' >&2
  exit 1
fi
python3 - "$task_dir/download.sqlite" 'gugugDridM8=' <<'POSTA_VERIFY_PY'
#!/usr/bin/env python3
"""Check a downloaded full-object S3 backup in a private disposable directory.

The caller supplies the CRC64NVME observed independently in S3. This script
does not contact AWS, print database rows, change the source, or authorize a
restore to production. Use only a standalone S3 object, never a live database.
"""
import argparse
import base64
import hashlib
import json
import os
import sqlite3
import stat
import tempfile
from pathlib import Path

MASK = (1 << 64) - 1
POLY_REFLECTED = 0x9A6C9329AC4BC9B5
MAX_BYTES = 1024 * 1024 * 1024


def crc_table():
    table = []
    for byte in range(256):
        crc = byte
        for _ in range(8):
            crc = (crc >> 1) ^ (POLY_REFLECTED if crc & 1 else 0)
        table.append(crc)
    return table


TABLE = crc_table()


def copy_checked(source, destination, expected_crc):
    decoded = base64.b64decode(expected_crc, validate=True)
    if len(decoded) != 8 or base64.b64encode(decoded).decode('ascii') != expected_crc:
        raise ValueError('invalid checksum')
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(source, flags)
    try:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_size < 1 or before.st_size > MAX_BYTES:
            raise ValueError('invalid source')
        crc = MASK
        digest = hashlib.sha256()
        size = 0
        with os.fdopen(os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as output:
            while True:
                chunk = os.read(fd, 1024 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > MAX_BYTES:
                    raise ValueError('source too large')
                output.write(chunk)
                digest.update(chunk)
                for byte in chunk:
                    crc = TABLE[(crc ^ byte) & 0xff] ^ (crc >> 8)
            output.flush()
            os.fsync(output.fileno())
        after = os.fstat(fd)
        if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns) or size != before.st_size:
            raise ValueError('source changed')
        if (crc ^ MASK).to_bytes(8, 'big') != decoded:
            raise ValueError('checksum mismatch')
        return digest.hexdigest(), size
    finally:
        os.close(fd)


def inspect_copy(path):
    source = sqlite3.connect(Path(path).as_uri() + '?mode=ro&immutable=1', uri=True)
    destination = sqlite3.connect(':memory:')
    try:
        source.execute('PRAGMA trusted_schema=OFF')
        source.execute('PRAGMA query_only=ON')
        source.backup(destination)
        destination.execute('PRAGMA trusted_schema=OFF')
        destination.execute('PRAGMA query_only=ON')
        if destination.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
            raise ValueError('integrity check failed')
        if destination.execute('PRAGMA foreign_key_check').fetchone() is not None:
            raise ValueError('foreign key check failed')
    finally:
        destination.close()
        source.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('downloaded_file')
    parser.add_argument('expected_crc64nvme')
    args = parser.parse_args()
    try:
        source = Path(args.downloaded_file).absolute()
        if any(Path(str(source) + suffix).exists() for suffix in ('-wal', '-shm', '-journal')):
            raise ValueError('source has sidecars')
        with tempfile.TemporaryDirectory(prefix='posta-isolated-restore-') as directory:
            copy = str(Path(directory) / 'snapshot.sqlite')
            sha256, size = copy_checked(source, copy, args.expected_crc64nvme)
            inspect_copy(copy)
        print(json.dumps({'checksum_matches': True, 'sqlite_integrity': 'ok', 'foreign_key_violations': 0, 'bytes': size, 'sha256': sha256, 'production_restore_authorized': False}))
    except (OSError, ValueError, sqlite3.Error):
        print(json.dumps({'checksum_matches': None, 'sqlite_integrity': 'unknown', 'production_restore_authorized': False}))
        raise SystemExit(1)


if __name__ == '__main__':
    main()

POSTA_VERIFY_PY
