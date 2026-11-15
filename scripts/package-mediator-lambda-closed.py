#!/usr/bin/env python3
"""Build the closed mediator Lambda artifact deterministically, without upload."""
import base64
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import zipfile

SOURCE = Path(__file__).resolve().parents[1] / 'server/intake/mediator-lambda-bootstrap.mjs'


def read_source():
    descriptor = os.open(SOURCE, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size < 1 or before.st_size > 16384:
            raise RuntimeError('closed mediator package unavailable')
        data = bytearray()
        while len(data) <= 16384:
            chunk = os.read(descriptor, min(4096, 16385 - len(data)))
            if not chunk: break
            data.extend(chunk)
        after = os.fstat(descriptor)
        fields = ('st_dev', 'st_ino', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        if len(data) != before.st_size or len(data) > 16384 or any(getattr(before, key) != getattr(after, key) for key in fields):
            raise RuntimeError('closed mediator package unavailable')
        return bytes(data)
    finally:
        os.close(descriptor)


def package(destination):
    output = Path(destination)
    if not output.is_absolute() or output.suffix != '.zip' or not output.parent.is_dir() or output.exists() or output.is_symlink():
        raise RuntimeError('closed mediator package unavailable')
    source = read_source()
    descriptor = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(descriptor, 'w+b', closefd=False) as stream:
            info = zipfile.ZipInfo('index.mjs', date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = (stat.S_IFREG | 0o444) << 16
            with zipfile.ZipFile(stream, mode='w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
                archive.writestr(info, source)
            stream.flush()
            os.fsync(stream.fileno())
        data = output.read_bytes()
        digest = hashlib.sha256(data).digest()
        return {'bytes': len(data), 'sha256': digest.hex(), 'codeSha256': base64.b64encode(digest).decode('ascii')}
    except BaseException:
        try: output.unlink()
        except OSError: pass
        raise
    finally:
        os.close(descriptor)


def main(argv):
    if len(argv) != 1:
        raise RuntimeError('expected one absolute destination .zip')
    print(json.dumps(package(argv[0]), sort_keys=True))


if __name__ == '__main__':
    try: main(sys.argv[1:])
    except (OSError, RuntimeError, ValueError, zipfile.BadZipFile):
        print('closed mediator package unavailable', file=sys.stderr)
        sys.exit(1)
