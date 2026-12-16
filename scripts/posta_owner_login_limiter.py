"""Persistent HTTP login budget for a private supervisor channel."""

from contextlib import closing
import os
from pathlib import Path
import re
import select
import socket
import sqlite3
import stat
import time


_PROTOCOL = b'POSTA_LOGIN_LIMIT_V1'
_REQUEST = re.compile(_PROTOCOL + rb' ([0-9a-f]{32}) ([0-9a-f]{64})\n')
_REQUEST_BYTES = len(_PROTOCOL) + 1 + 32 + 1 + 64 + 1
_WINDOW_MS = 900_000
_MAX_HITS = 31
_IO_SECONDS = 2.0
_BUSY_SECONDS = 1.0
_APPLICATION_ID = 0x504C4C31
_UNAVAILABLE = 'owner login limiter unavailable'


def _clock_ms():
    now = time.time_ns() // 1_000_000
    if not 0 < now <= (1 << 53) - 1 - _WINDOW_MS:
        raise RuntimeError(_UNAVAILABLE)
    return now


def _private_path(path):
    path = Path(path).absolute()
    directory = path.parent.lstat()
    if (not stat.S_ISDIR(directory.st_mode) or directory.st_uid != os.geteuid()
            or stat.S_IMODE(directory.st_mode) != 0o700):
        raise RuntimeError(_UNAVAILABLE)
    return path


def _connect(path, *, existing=True):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
            or stat.S_IMODE(info.st_mode) != 0o600 or (existing and info.st_size == 0)):
        raise RuntimeError(_UNAVAILABLE)
    database = sqlite3.connect(path.as_uri() + '?mode=rw', uri=True, timeout=_BUSY_SECONDS,
                               isolation_level=None)
    try:
        if database.execute('PRAGMA journal_mode').fetchone() != ('delete',):
            raise RuntimeError(_UNAVAILABLE)
        if existing and (
            database.execute('PRAGMA application_id').fetchone() != (_APPLICATION_ID,)
            or database.execute('PRAGMA user_version').fetchone() != (1,)
        ):
            raise RuntimeError(_UNAVAILABLE)
        database.execute('PRAGMA synchronous=EXTRA')
        database.execute('PRAGMA trusted_schema=OFF')
        return database
    except BaseException:
        database.close()
        raise


def provision(path):
    """Create the limiter once in an existing owner-only directory."""
    try:
        path = _private_path(path)
        descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        try:
            os.fchmod(descriptor, 0o600)
        finally:
            os.close(descriptor)
        with closing(_connect(path, existing=False)) as database:
            database.execute('BEGIN IMMEDIATE')
            database.execute(f'PRAGMA application_id={_APPLICATION_ID}')
            database.execute('PRAGMA user_version=1')
            database.execute('''CREATE TABLE clock (
                singleton INTEGER PRIMARY KEY CHECK (singleton=1),
                high_water_ms INTEGER NOT NULL CHECK (high_water_ms>0)
            )''')
            database.execute('INSERT INTO clock VALUES (1, ?)', (_clock_ms(),))
            database.execute('''CREATE TABLE attempts (
                digest BLOB PRIMARY KEY CHECK (length(digest)=32),
                hits INTEGER NOT NULL CHECK (hits BETWEEN 1 AND 31),
                reset_ms INTEGER NOT NULL CHECK (reset_ms>0)
            ) WITHOUT ROWID''')
            database.execute('CREATE INDEX attempts_expiry ON attempts (reset_ms)')
            database.commit()
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    except (OSError, sqlite3.Error, ValueError):
        raise RuntimeError(_UNAVAILABLE) from None


def _increment(path, digest):
    with closing(_connect(_private_path(path))) as database:
        database.execute('BEGIN IMMEDIATE')
        now = _clock_ms()
        clock = database.execute('SELECT high_water_ms FROM clock WHERE singleton=1').fetchone()
        if clock is None or type(clock[0]) is not int or clock[0] > now:
            raise RuntimeError(_UNAVAILABLE)
        database.execute('DELETE FROM attempts WHERE reset_ms<=?', (now,))
        database.execute('''INSERT INTO attempts VALUES (?, 1, ?)
            ON CONFLICT(digest) DO UPDATE SET hits=min(hits+1, ?)''',
                         (digest, now + _WINDOW_MS, _MAX_HITS))
        count, reset = database.execute('SELECT hits, reset_ms FROM attempts WHERE digest=?',
                                        (digest,)).fetchone()
        if (type(count) is not int or not 1 <= count <= _MAX_HITS or type(reset) is not int
                or not now < reset <= now + _WINDOW_MS):
            raise RuntimeError(_UNAVAILABLE)
        database.execute('UPDATE clock SET high_water_ms=? WHERE singleton=1', (now,))
        database.commit()
        return count, reset


def _deadline(channel, deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise RuntimeError(_UNAVAILABLE)
    channel.settimeout(remaining)


def _read_request(channel, deadline):
    frame = b''
    while len(frame) < _REQUEST_BYTES and b'\n' not in frame:
        _deadline(channel, deadline)
        part = channel.recv(_REQUEST_BYTES + 1 - len(frame))
        if not part:
            raise RuntimeError(_UNAVAILABLE)
        frame += part
    request = _REQUEST.fullmatch(frame)
    if request is None or (select.select([channel], [], [], 0)[0] and channel.recv(1, socket.MSG_PEEK)):
        raise RuntimeError(_UNAVAILABLE)
    nonce, digest_hex = request.groups()
    return nonce, bytes.fromhex(digest_hex.decode('ascii'))


def serve_once(channel, path):
    """Report admission only after a committed reply. The caller owns the socket."""
    timeout = channel.gettimeout()
    try:
        if channel.family != socket.AF_UNIX or channel.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_STREAM:
            raise RuntimeError(_UNAVAILABLE)
        deadline = time.monotonic() + _IO_SECONDS
        nonce, digest = _read_request(channel, deadline)
        count, reset = _increment(path, digest)
        _deadline(channel, deadline)
        channel.sendall(b' '.join((_PROTOCOL, nonce, str(count).encode('ascii'), str(reset).encode('ascii'))) + b'\n')
        return count < _MAX_HITS
    except (OSError, sqlite3.Error, ValueError):
        raise RuntimeError(_UNAVAILABLE) from None
    finally:
        channel.settimeout(timeout)
