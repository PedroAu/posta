#!/usr/bin/env python3
"""Fixed systemd entry for the allowlisted Posta generation supervisor.

This candidate supervises process placement only. It never clears the dirty
generation and never grants application admission, queue deletion or sending.
"""
import importlib.machinery
import importlib.util
import hashlib
import json
import os
import re
import signal
import socket
import stat
import sys
import time

SOURCE = '/opt/posta-supervisor/lib/posta-supervisor-bootstrap.py'
ENTRY = '/opt/posta-supervisor/lib/posta-supervisor-allowlisted.py'
LEDGER = '/opt/posta-supervisor/lib/posta_generation_ledger.py'
MANIFEST = '/opt/posta-supervisor/lib/posta-supervisor-integrity.json'
SOURCES = (ENTRY, SOURCE, LEDGER)
FRAGMENTS = (
    '/etc/systemd/system/posta-coordinator-supervisor.service',
    '/etc/systemd/system/posta-mediator-preflight.service',
)
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
_LIMIT = 16 * 1024 * 1024


def _protected(info, *, directory):
    kind = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
    if not kind or info.st_uid != 0 or info.st_mode & 0o022 or (not directory and info.st_nlink != 1):
        raise RuntimeError('supervisor unavailable')


def _open_protected(path):
    if not isinstance(path, str) or not path.startswith('/') or os.path.normpath(path) != path:
        raise RuntimeError('supervisor unavailable')
    parts = path[1:].split('/')
    if not parts or any(not re.fullmatch(r'[A-Za-z0-9._-]+', part) for part in parts):
        raise RuntimeError('supervisor unavailable')
    fd = os.open('/', _DIR_FLAGS)
    try:
        _protected(os.fstat(fd), directory=True)
        for part in parts[:-1]:
            child = os.open(part, _DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
            _protected(os.fstat(fd), directory=True)
        source = os.open(parts[-1], _FILE_FLAGS, dir_fd=fd)
        try:
            _protected(os.fstat(source), directory=False)
            return source
        except BaseException:
            os.close(source)
            raise
    finally:
        os.close(fd)


def _digest(fd):
    before = os.fstat(fd)
    if before.st_size < 1 or before.st_size > _LIMIT:
        raise RuntimeError('supervisor unavailable')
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
        raise RuntimeError('supervisor unavailable')
    return value.hexdigest()


def _strict_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate key')
        result[key] = value
    return result


def _load_manifest():
    fd = _open_protected(MANIFEST)
    try:
        before = os.fstat(fd)
        raw = os.read(fd, 65537)
        after = os.fstat(fd)
        fields = ('st_dev', 'st_ino', 'st_uid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        if (len(raw) > 65536 or len(raw) != before.st_size or
                any(getattr(before, name) != getattr(after, name) for name in fields)):
            raise RuntimeError('supervisor unavailable')
        payload = json.loads(raw.decode('utf-8'), object_pairs_hook=_strict_object)
    except (OSError, UnicodeError, ValueError, TypeError):
        raise RuntimeError('supervisor unavailable') from None
    finally:
        os.close(fd)
    if (not isinstance(payload, dict) or set(payload) != {'version', 'interpreter', 'sources', 'fragments'} or
            payload['version'] != 1 or not isinstance(payload['interpreter'], dict) or
            set(payload['interpreter']) != {'path', 'sha256'} or not isinstance(payload['sources'], dict) or
            set(payload['sources']) != set(SOURCES) or not isinstance(payload['fragments'], dict) or
            set(payload['fragments']) != set(FRAGMENTS)):
        raise RuntimeError('supervisor unavailable')
    items = ((payload['interpreter']['path'], payload['interpreter']['sha256']),
             *payload['sources'].items(), *payload['fragments'].items())
    for path, digest in items:
        if (not isinstance(path, str) or not path.startswith('/') or os.path.normpath(path) != path or
                not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest) or digest == '0' * 64):
            raise RuntimeError('supervisor unavailable')
    return payload


def verify_chain():
    manifest = _load_manifest()
    interpreter = manifest['interpreter']
    interpreter_fd = _open_protected(interpreter['path'])
    running_fd = os.open('/proc/self/exe', os.O_RDONLY | os.O_CLOEXEC)
    try:
        expected, running = os.fstat(interpreter_fd), os.fstat(running_fd)
        if (expected.st_dev, expected.st_ino) != (running.st_dev, running.st_ino):
            raise RuntimeError('supervisor unavailable')
        if _digest(interpreter_fd) != interpreter['sha256']:
            raise RuntimeError('supervisor unavailable')
    finally:
        os.close(running_fd)
        os.close(interpreter_fd)
    for path, expected in (*manifest['sources'].items(), *manifest['fragments'].items()):
        fd = _open_protected(path)
        try:
            if _digest(fd) != expected:
                raise RuntimeError('supervisor unavailable')
        finally:
            os.close(fd)
    return manifest


def load_bootstrap():
    manifest = verify_chain()
    fd = _open_protected(SOURCE)
    try:
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_nlink != 1 or
                before.st_mode & 0o022 or before.st_size < 1 or before.st_size > 262144):
            raise RuntimeError('supervisor unavailable')
        raw = os.read(fd, 262145)
        if len(raw) != before.st_size or hashlib.sha256(raw).hexdigest() != manifest['sources'][SOURCE]:
            raise RuntimeError('supervisor unavailable')
        spec = importlib.util.spec_from_loader('posta_supervisor_bootstrap', loader=None)
        if spec is None: raise RuntimeError('supervisor unavailable')
        module = importlib.util.module_from_spec(spec)
        code = compile(raw, SOURCE, 'exec')
        after = os.fstat(fd)
        fields = ('st_dev', 'st_ino', 'st_uid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        if code is None or any(getattr(before, name) != getattr(after, name) for name in fields):
            raise RuntimeError('supervisor unavailable')
        exec(code, module.__dict__)
        return module
    finally: os.close(fd)


class StopSignal:
    requested = False
    def set(self, *_args): self.requested = True
    def is_set(self): return self.requested
    def wait(self, seconds):
        if not self.requested: time.sleep(seconds)
        return self.requested


def notifier():
    address = os.environ.get('NOTIFY_SOCKET', '')
    if not address.startswith(('/', '@')) or len(address) > 107:
        raise RuntimeError('supervisor unavailable')
    target = '\0' + address[1:] if address.startswith('@') else address
    def notify(message):
        if not isinstance(message, str) or message not in (
                'READY=1\nSTATUS=authority and application admission remain closed', 'WATCHDOG=1'):
            raise RuntimeError('supervisor unavailable')
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as channel:
            channel.connect(target)
            return channel.send(message.encode('ascii')) == len(message)
    return notify


def main():
    if sys.platform != 'linux' or os.geteuid() != 0 or len(sys.argv) != 1:
        raise RuntimeError('supervisor unavailable')
    stop = StopSignal()
    signal.signal(signal.SIGTERM, stop.set)
    signal.signal(signal.SIGINT, stop.set)
    result = load_bootstrap().supervise_allowlisted(stop, notifier())
    if result != {'stopped': True, 'admission': False, 'ack': False, 'send': False}:
        raise RuntimeError('supervisor unavailable')


if __name__ == '__main__':
    try: main()
    except BaseException:
        sys.stderr.write('supervisor unavailable admission=false ack=false send=false\n')
        sys.exit(1)
