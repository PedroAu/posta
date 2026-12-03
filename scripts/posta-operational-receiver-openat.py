#!/usr/bin/python3
"""Start the pinned ingress receiver with systemd FD3 and supervised FD32."""

import fcntl
import errno
import hashlib
import os
from pathlib import Path
import re
import socket
import stat
import sys
import types

UNIT = 'posta-receiver.service'
CREDENTIALS = '/run/credentials/' + UNIT
RELEASES = '/opt/posta/releases/operational-receiver'
LAUNCHER = '/opt/posta/libexec/posta-operational-receiver-openat.py'
UNIT_PATH = '/etc/systemd/system/' + UNIT
BASE = '/opt/posta/libexec/posta-intake-coordinator-openat.py'
INGRESS = '/opt/posta/libexec/posta_ingress_pair_peer.py'
LISTENER = '/run/posta-public-intake/http.sock'
SOCKET_UNIT = '/etc/systemd/system/posta-receiver.socket'
FD_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


def _unavailable():
    return RuntimeError('receiver release unavailable')


def _identity(info):
    return (info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode,
            info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def _protected_file(path, expected_mode):
    path = Path(path)
    directory = os.open('/', DIR_FLAGS)
    try:
        for part in path.parent.parts[1:]:
            child = os.open(part, DIR_FLAGS, dir_fd=directory)
            os.close(directory)
            directory = child
            info = os.fstat(directory)
            if info.st_uid != 0 or stat.S_IMODE(info.st_mode) & 0o022:
                raise _unavailable()
        descriptor = os.open(path.name, FD_FLAGS, dir_fd=directory)
        info = os.fstat(descriptor)
        edge = os.stat(path.name, dir_fd=directory, follow_symlinks=False)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) != expected_mode
                or not 0 < info.st_size <= 1024 * 1024 or _identity(info) != _identity(edge)):
            os.close(descriptor)
            raise _unavailable()
        return descriptor, _identity(info)
    finally:
        os.close(directory)


def _credential_digest(directory_fd, name):
    descriptor = os.open(name, FD_FLAGS, dir_fd=directory_fd)
    try:
        before = os.fstat(descriptor)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != os.geteuid()
                or before.st_nlink != 1 or stat.S_IMODE(before.st_mode) != 0o400
                or before.st_size not in (64, 65)):
            raise _unavailable()
        value = os.read(descriptor, 66)
        if (_identity(before) != _identity(os.fstat(descriptor))
                or _identity(before) != _identity(os.stat(name, dir_fd=directory_fd, follow_symlinks=False))
                or re.fullmatch(rb'[a-f0-9]{64}\n?', value) is None):
            raise _unavailable()
        return value.strip().decode('ascii')
    finally:
        os.close(descriptor)


def _load_pinned(path, mode, expected, module_name):
    descriptor, identity = _protected_file(path, mode)
    try:
        raw = b''
        while len(raw) < identity[6]:
            part = os.read(descriptor, identity[6] - len(raw))
            if not part:
                raise _unavailable()
            raw += part
        if (hashlib.sha256(raw).hexdigest() != expected
                or _identity(os.fstat(descriptor)) != identity
                or _identity(os.lstat(path)) != identity):
            raise _unavailable()
        module = types.ModuleType(module_name)
        module.__file__ = path
        exec(compile(raw, path, 'exec'), module.__dict__)
        return module, identity
    finally:
        os.close(descriptor)


def _overrides(unit):
    roots = ('/etc/systemd/system', '/run/systemd/system', '/usr/local/lib/systemd/system',
             '/usr/lib/systemd/system', '/lib/systemd/system', '/etc/systemd/system.control',
             '/run/systemd/system.control', '/etc/systemd/system.attached',
             '/run/systemd/system.attached', '/run/systemd/generator.early',
             '/run/systemd/generator', '/run/systemd/generator.late', '/run/systemd/transient')
    suffix = unit.rsplit('.', 1)[-1]
    names = (suffix + '.d', 'posta-.' + suffix + '.d', unit + '.d')
    return tuple(f'{root}/{name}' for root in roots for name in names) + tuple(
        f'{root}/{unit}' for root in roots if root != '/etc/systemd/system'
    )


def _reserve_ingress_slot():
    try:
        os.fstat(32)
    except OSError as error:
        if error.errno != errno.EBADF:
            raise
    else:
        raise _unavailable()
    os.dup2(0, 32, inheritable=False)


def _run():
    if (sys.platform != 'linux' or len(sys.argv) != 1 or os.geteuid() <= 0
            or os.getresuid() != (os.geteuid(),) * 3
            or os.getresgid() != (os.getegid(),) * 3
            or os.environ.get('CREDENTIALS_DIRECTORY') != CREDENTIALS
            or re.fullmatch(r'[a-f0-9]{32}', os.environ.get('INVOCATION_ID', '')) is None
            or os.environ.get('LISTEN_PID') != str(os.getpid())
            or os.environ.get('LISTEN_FDS') != '1'
            or os.environ.get('LISTEN_FDNAMES') != 'public-intake'):
        raise _unavailable()
    listener = socket.socket(fileno=os.dup(3))
    try:
        if (listener.family != socket.AF_UNIX or listener.type != socket.SOCK_STREAM
                or listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) != 1
                or listener.getsockname() != LISTENER):
            raise _unavailable()
        listener_edge = os.lstat(LISTENER)
        if (not stat.S_ISSOCK(listener_edge.st_mode)
                or (listener_edge.st_uid, listener_edge.st_gid) != (os.geteuid(), os.getegid())
                or stat.S_IMODE(listener_edge.st_mode) != 0o600):
            raise _unavailable()
    finally:
        listener.close()
    credential_fd = os.open(CREDENTIALS, DIR_FLAGS)
    info = os.fstat(credential_fd)
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid()
            or info.st_gid not in (0, os.getegid()) or stat.S_IMODE(info.st_mode) not in (0o500, 0o700)):
        raise _unavailable()
    descriptors = [credential_fd]
    contract = None
    ingress_fd = None
    try:
        base, base_identity = _load_pinned(BASE, 0o555,
            _credential_digest(credential_fd, 'posta-coordinator-launcher-sha256'), 'receiver_release_base')
        ingress, ingress_identity = _load_pinned(INGRESS, 0o444,
            _credential_digest(credential_fd, 'posta-ingress-pair-peer-sha256'), 'receiver_ingress_peer')
        base.SELECTION = 'posta-receiver-release-selection'
        base.RELEASE_PROTOCOL = 'POSTA_RECEIVER_RELEASE_V1'
        base.FIXTURE_RELEASE_PROTOCOL = 'POSTA_RECEIVER_RELEASE_FIXTURE_V1'
        base.SELECTION_PROTOCOL = 'POSTA_RECEIVER_RELEASE_SELECTION_V1'
        base.FIXTURE_SELECTION_PROTOCOL = 'POSTA_RECEIVER_RELEASE_SELECTION_FIXTURE_V1'
        release_fd = base._open_absolute_directory(RELEASES, (0,), (0o555,))
        launcher_fd = base._open_absolute_file(LAUNCHER, (0,), 0o555, 1024 * 1024)
        unit_fd = base._open_absolute_file(UNIT_PATH, (0,), 0o644, 1024 * 1024)
        socket_unit_fd = base._open_absolute_file(SOCKET_UNIT, (0,), 0o644, 1024 * 1024)
        python_fd = os.open('/proc/self/exe', os.O_RDONLY | os.O_CLOEXEC)
        descriptors.extend((release_fd, launcher_fd, unit_fd, socket_unit_fd, python_fd))
        socket_unit_bytes, socket_unit_identity = base._read_file(socket_unit_fd, (0,), 0o644, 1024 * 1024)
        if hashlib.sha256(socket_unit_bytes).hexdigest() != _credential_digest(credential_fd, 'posta-receiver-socket-sha256'):
            raise _unavailable()
        base.assert_no_unit_overrides(_overrides('posta-receiver.socket'), 0)
        contract = base.prepare_release_contract(
            credential_fd, release_fd, launcher_fd, python_fd, unit_fd,
            releases_root=RELEASES, launcher_path=LAUNCHER, python_path='/proc/self/exe',
            unit_path=UNIT_PATH, override_paths=_overrides(UNIT),
        )
        # Keep FD32 unavailable to release-file opens until the helper reserves
        # it for the supervisor-supplied socket. No other thread runs here.
        os.close(32)
        ingress_fd = ingress.acquire_ingress_descriptor(base, 'receiver', contract['release_name'][7:])
        base.revalidate_release_contract(contract, credential_fd, release_fd)
        if any(_identity(os.lstat(path)) != expected for path, expected in
               ((BASE, base_identity), (INGRESS, ingress_identity))):
            raise _unavailable()
        if _identity(os.lstat(LISTENER)) != _identity(listener_edge):
            raise _unavailable()
        if (base._identity(os.fstat(socket_unit_fd)) != socket_unit_identity
                or base._identity(os.lstat(SOCKET_UNIT)) != socket_unit_identity):
            raise _unavailable()
        base.assert_no_unit_overrides(_overrides('posta-receiver.socket'), 0)
        sources = (contract['artifact_fds']['bin/node'],
                   contract['artifact_fds']['app/intake-coordinator-context.mjs'],
                   contract['artifact_fds']['app/intake-loader.mjs'],
                   contract['artifact_fds']['app/intake-bootstrap.mjs'])
        loader_url = base._loader_data_url(contract)
        copies = [fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 64) for fd in sources]
        for source, target in zip(copies, (19, 20, 21, 22)):
            os.dup2(source, target, inheritable=True)
        os.set_inheritable(3, True)
        os.set_inheritable(ingress_fd, True)
        environment = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'NODE_ENV': 'production',
                       'POSTA_INTAKE_ROLE': 'receiver', 'SYSTEMD_EXEC_PID': str(os.getpid()),
                       'INVOCATION_ID': os.environ['INVOCATION_ID'], 'LISTEN_PID': str(os.getpid()),
                       'LISTEN_FDS': '1', 'LISTEN_FDNAMES': 'public-intake'}
        base._close_unlisted_fds(frozenset((0, 1, 2, 3, 19, 20, 21, 22, 32)))
        node = '/proc/self/fd/19'
        os.execve(node, (node, '--no-addons', '--permission', '--allow-worker',
                         '--allow-fs-read=/proc/self/fd/20', '--allow-fs-read=/proc/self/fd/22',
                         '--experimental-loader=' + loader_url, '--import=posta:intake-bootstrap',
                         '--input-type=module', "--eval=import 'posta:intake-entry';"), environment)
    finally:
        if ingress_fd is not None:
            try:
                os.close(ingress_fd)
            except OSError:
                pass
        if contract is not None:
            base.close_release_contract(contract)
        for descriptor in descriptors:
            try:
                os.close(descriptor)
            except OSError:
                pass


def main():
    _reserve_ingress_slot()
    try:
        _run()
    finally:
        try:
            os.close(32)
        except OSError:
            pass


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        sys.exit(1)
