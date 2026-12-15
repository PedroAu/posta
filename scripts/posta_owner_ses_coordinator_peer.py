"""Candidate coordinator endpoint for the isolated owner SES launcher.

The caller supplies its verified launcher primitives and the already opened
systemd credential directory. This module does not select a runtime profile
or install a descriptor into the caller's exec allowlist.
"""
from contextlib import ExitStack
import hashlib
import os
import re
import socket
import stat
import types


CREDENTIALS = '/run/credentials/posta-intake-coordinator.service'
LIBEXEC = '/opt/posta/libexec/'
PEER_FILES = (('posta-intake-peer.py', 'posta-intake-peer-sha256'),
              ('posta_owner_ses_peer.py', 'posta-owner-ses-peer-sha256'))
PRIVATE_CREDENTIAL = 'posta-owner-ses-credentials'


def _require(condition):
    if not condition:
        raise RuntimeError('owner SES coordinator endpoint unavailable')


def _require_private_credential_absent(directory_fd):
    try:
        os.stat(PRIVATE_CREDENTIAL, dir_fd=directory_fd, follow_symlinks=False)
    except FileNotFoundError:
        return
    _require(False)


def open_owner_ses_channel(base, directory_fd):
    """Return an authenticated, nonblocking and non-inheritable Unix FD."""
    uid, gid = os.geteuid(), os.getegid()
    _require(uid > 0 and gid > 0 and os.getresuid() == (uid,) * 3 and os.getresgid() == (gid,) * 3
             and os.environ.get('POSTA_INTAKE_ROLE') == 'coordinator'
             and os.environ.get('CREDENTIALS_DIRECTORY') == CREDENTIALS)
    directory_pin = base._directory(directory_fd, (uid,), (0o500, 0o700))
    _require(directory_pin[3] in (0, gid))
    with ExitStack() as resources:
        pinned = []

        def record(fd, owners, mode, limit, path, parent=None):
            resources.callback(os.close, fd)
            content, identity = base._read_file(fd, owners, mode, limit)
            _require(identity[3] in ((0,) if parent is None else (0, gid)))
            pinned.append((fd, path, parent, identity))
            return content

        def credential(name, limit):
            fd = base._open_at(directory_fd, name, base.FILE_FLAGS)
            return record(fd, (uid,), 0o400, limit, name, directory_fd)

        def revalidate():
            _require(base._identity(os.fstat(directory_fd)) == directory_pin
                     and base._identity(os.lstat(CREDENTIALS)) == directory_pin)
            _require_private_credential_absent(directory_fd)
            for descriptor, path, parent, expected in pinned:
                _require(base._identity(os.fstat(descriptor)) == expected
                         and base._identity(os.stat(path, dir_fd=parent, follow_symlinks=False)) == expected)

        def check_digest(data, name):
            expected = credential(name, 65)
            _require(re.fullmatch(rb'[a-f0-9]{64}\n', expected)
                     and hashlib.sha256(data).hexdigest().encode('ascii') + b'\n' == expected)

        revalidate()
        check_digest(credential('posta-owner-ses-config', 16384), 'posta-owner-ses-config-sha256')
        sources = []
        for filename, pin_name in PEER_FILES:
            path = LIBEXEC + filename
            fd = base._open_absolute_file(path, (0,), 0o444, 1024 * 1024)
            data = record(fd, (0,), 0o444, 1024 * 1024, path)
            check_digest(data, pin_name)
            sources.append((filename, path, data))
        revalidate()
        modules = []
        for filename, path, data in sources:
            module = types.ModuleType(filename.removesuffix('.py').replace('-', '_'))
            module.__file__ = path
            exec(compile(data, path, 'exec'), module.__dict__)
            modules.append(module)
        peer, transport = modules
        with transport.open_authenticated_stream(peer) as stream:
            revalidate()
            _require(stream.family == socket.AF_UNIX
                     and stream.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_STREAM
                     and not os.get_blocking(stream.fileno()) and not os.get_inheritable(stream.fileno())
                     and stat.S_ISSOCK(os.fstat(stream.fileno()).st_mode))
            return stream.detach()
