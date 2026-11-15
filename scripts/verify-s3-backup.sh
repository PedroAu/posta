#!/bin/bash
# Verify one readback before pruning. This does not prove S3 version identity,
# backup freshness, source fencing, or long-term retention.
set -euo pipefail
umask 077
exec python3 - "$@" <<'POSTA_VERIFY_PY'
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile

fields = ('st_dev', 'st_ino', 'st_uid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC

def verify(source, uri, region):
    if not uri.startswith('s3://') or not region:
        raise ValueError('unavailable')
    local_fd = os.open(source, flags)
    try:
        before = os.fstat(local_fd)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            raise ValueError('unavailable')
        with tempfile.TemporaryDirectory(prefix='posta-backup-verify.') as directory:
            target = Path(directory) / 'backup.sqlite'
            subprocess.run(['aws', 's3', 'cp', uri, str(target), '--region', region, '--only-show-errors'],
                           check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            remote_fd = os.open(target, flags)
            try:
                remote = os.fstat(remote_fd)
                if not stat.S_ISREG(remote.st_mode) or remote.st_nlink != 1 or remote.st_size != before.st_size:
                    raise ValueError('unavailable')
                while True:
                    first, second = os.read(local_fd, 1024 * 1024), os.read(remote_fd, 1024 * 1024)
                    if first != second: raise ValueError('unavailable')
                    if not first: break
                after, current = os.fstat(local_fd), os.lstat(source)
                if any(getattr(before, name) != getattr(after, name) or getattr(before, name) != getattr(current, name) for name in fields):
                    raise ValueError('unavailable')
                if any(getattr(remote, name) != getattr(os.fstat(remote_fd), name) for name in fields):
                    raise ValueError('unavailable')
            finally: os.close(remote_fd)
    finally: os.close(local_fd)

try:
    if len(sys.argv) != 4: raise ValueError('unavailable')
    verify(*sys.argv[1:])
except (OSError, ValueError, subprocess.SubprocessError):
    sys.exit('Backup verification unavailable.')
POSTA_VERIFY_PY
