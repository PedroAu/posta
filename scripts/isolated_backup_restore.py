"""Restore one pinned backup, exclusively into new files under a private tmpfs directory."""
import hashlib
import json
import os
import re
import sqlite3
import stat
import subprocess
import tempfile
import time
from pathlib import Path


def check(ok):
    if not ok:
        raise ValueError('restore check failed')


def s3(root, action, args, output=None, allow_denied=False):
    env = dict(PATH='/usr/local/bin:/usr/bin:/bin', HOME=str(root), TMPDIR=str(root),
               AWS_CONFIG_FILE='/dev/null', AWS_SHARED_CREDENTIALS_FILE='/dev/null',
               AWS_MAX_ATTEMPTS='1', AWS_PAGER='', AWS_CLI_AUTO_PROMPT='off')
    cmd = ['aws', '--region', 'us-east-2', '--output', 'json', '--cli-connect-timeout', '5',
           '--cli-read-timeout', '25', 's3api', action] + args
    if output:
        cmd.append(str(output))
    response = subprocess.run(cmd, env=env, cwd=root, capture_output=True, timeout=40)
    if allow_denied and response.returncode and b'(403)' in response.stderr:
        return None
    check(response.returncode == 0 and len(response.stdout) < 65536)
    return json.loads(response.stdout)


def validate(meta, pin):
    check(meta.get('VersionId') == pin['version'] and meta.get('ContentLength') == pin['size'])
    check(not meta.get('DeleteMarker') and meta.get('ServerSideEncryption') == 'AES256')
    check(meta.get('ChecksumCRC64NVME') == pin['crc'] and meta.get('ChecksumType') in (None, 'FULL_OBJECT'))
    check(re.fullmatch(r'"[a-fA-F0-9]{32}"', meta.get('ETag', '')))


def catalog(path):
    digest = hashlib.sha256()
    db = sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True)
    try:
        db.execute('PRAGMA trusted_schema=OFF')
        db.execute('PRAGMA query_only=ON')
        count = 0
        for row in db.execute('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name,tbl_name'):
            count += 1
            for value in row:
                raw = b'' if value is None else value.encode('utf-8')
                digest.update(b'N' if value is None else b'T')
                digest.update(len(raw).to_bytes(8, 'big'))
                digest.update(raw)
        return count, digest.hexdigest()
    finally:
        db.close()


def restore(pin, copy_checked, inspect_copy, base='/dev/shm', fetch=s3):
    check(time.time() < pin['expires'])
    check(re.fullmatch(r'backups/posta-[0-9]{8}T[0-9]{6}Z\.sqlite', pin['key']))
    check(pin['version'] not in ('', 'null') and 0 < pin['size'] <= 4194304)
    args = ['--bucket', 'posta-host-storagebucket-utonebke37ib', '--expected-bucket-owner',
            '620444453976', '--key', pin['key'], '--checksum-mode', 'ENABLED']
    with tempfile.TemporaryDirectory(dir=base, prefix='posta-check-') as tmp:
        root = Path(tmp)
        info = root.lstat()
        check(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and info.st_mode & 0o077 == 0)
        free = os.statvfs(tmp)
        check(free.f_bavail * free.f_frsize > pin['size'] * 4)
        downloaded, isolated = root / 'source.sqlite', root / 'restored.sqlite'
        exact = args + ['--version-id', pin['version']]
        meta = fetch(root, 'head-object', exact, allow_denied=True)
        by_version = meta is not None
        if not by_version:
            check(pin.get('allow_conditional') is True)
            # Only the current version may be available to the host role. Require the exact
            # preselected version and CRC on both sides of a single conditional GET.
            meta = fetch(root, 'head-object', args)
        validate(meta, pin)
        check(time.time() < pin['expires'])
        response = fetch(root, 'get-object', (exact if by_version else args) +
                         ['--if-match', meta['ETag']], output=downloaded)
        validate(response, pin)
        check(response['ETag'] == meta['ETag'])
        info = downloaded.lstat()
        check(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size == pin['size'])
        digest, size = copy_checked(str(downloaded), str(isolated), pin['crc'])
        check(size == pin['size'] and isolated.stat().st_size == size)
        check(hashlib.sha256(isolated.read_bytes()).hexdigest() == digest)
        inspect_copy(str(isolated))
        count, schema = catalog(isolated)
        check(count == pin['objects'] and schema == pin['schema'])
    check(not os.path.lexists(tmp))
    return dict(bytes=size, versionMatch=True, requestedVersionId=by_version,
                conditionalGet=True, checksumMatch=True, sha256=digest, restoredCopyMatch=True,
                sqliteIntegrity='ok', foreignKeyViolations=0, catalogObjects=count,
                catalogMatchV0=True, temporaryDirectoryRemoved=True, productionChanged=False,
                migrationSourceEligible=False, sendPermitted=False)
