#!/usr/bin/python3
"""Start the policy 11 owner SES v11 sender: FD34 plus the fd 35 writer handoff (S4b-3a).

Lab only and INERT/UNWIRED: no unit, policy or release selects it yet. The
inert launcher (posta-owner-ses-supervised-openat.py) stays byte-identical.
This one is the inert flow with these differences:

- the SES credential is no longer refused (the v11 Node entry reads it); the
  sandbox probe still refuses any AF_INET/AF_INET6 socket, so the unit must
  keep PrivateNetwork=yes with AF_UNIX only;
- after the supervisor-created FD34 is installed, this process creates the
  handoff pair in its own network namespace (the very process that then execs
  Node, so SO_PEERCRED names it), installs the Node end at fd 35, sends the
  WRITER end to the supervisor handoff receiver (broker V2), closes its own
  copy and waits for `ready`. The writer end never survives in the sender;
- closed descriptor set {0,1,2,19-22,34,35};
- the Node argv also reads the files the handoff port and the no-network
  check need under --permission.
"""

import errno
import fcntl
import hashlib
import os
from pathlib import Path
import re
import socket
import stat
import sys
import types

UNIT = 'posta-owner-ses.service'
CREDENTIALS = '/run/credentials/' + UNIT
RELEASES = '/opt/posta/releases/operational-owner-ses'
LAUNCHER = '/opt/posta/libexec/posta-owner-ses-v11-supervised-openat.py'
UNIT_PATH = '/etc/systemd/system/' + UNIT
BASE = '/opt/posta/libexec/posta-intake-coordinator-openat.py'
PAIR = '/opt/posta/libexec/posta_owner_ses_pair_peer.py'
HANDOFF_PAIR = '/opt/posta/libexec/posta_owner_ses_handoff_pair.py'
CHANNEL_FD = 34
HANDOFF_FD = 35
# The files Node reads under --permission (design 2.6 step 6).
PERMISSION_READS = ('/proc/self/fdinfo/34', '/proc/self/fdinfo/35', '/proc/net/unix', '/proc/self/net',
                    '/sys/class/net')
FD_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


def _unavailable():
    return RuntimeError('owner SES release unavailable')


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
    names = ('service.d', 'posta-.service.d', 'posta-owner-.service.d', 'posta-owner-ses.service.d')
    return tuple(f'{root}/{name}' for root in roots for name in names) + tuple(
        f'{root}/{unit}' for root in roots if root != '/etc/systemd/system'
    )


def _assert_no_ip_sockets():
    """The sender has no network: checked by the process itself before any release byte runs."""
    for family in (socket.AF_INET, socket.AF_INET6):
        try:
            probe = socket.socket(family, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
        except OSError as error:
            if error.errno not in (errno.EAFNOSUPPORT, errno.EPERM, errno.EACCES):
                raise
            continue
        probe.close()
        raise _unavailable()


def _isolate_sender():
    # Same closed set as the peer-to-peer sender launcher; single-threaded.
    allowed = frozenset((0, 1, 2, 19, 20, 21, 22, CHANNEL_FD, HANDOFF_FD))
    for name in os.listdir('/proc/self/fd'):
        if name.isdecimal() and int(name) not in allowed:
            try:
                os.close(int(name))
            except OSError as error:
                if error.errno != errno.EBADF:
                    raise
    for fd in allowed - {0, 1, 2}:
        info = os.fstat(fd)
        if not os.get_inheritable(fd) or not (stat.S_ISSOCK(info.st_mode) if fd in (CHANNEL_FD, HANDOFF_FD)
                                              else stat.S_ISREG(info.st_mode)):
            raise _unavailable()
    if os.get_blocking(CHANNEL_FD) or os.get_blocking(HANDOFF_FD):
        raise _unavailable()


def _reserve_slot():
    for slot in (CHANNEL_FD, HANDOFF_FD):
        try:
            os.fstat(slot)
        except OSError as error:
            if error.errno != errno.EBADF:
                raise
        else:
            raise _unavailable()
        os.dup2(0, slot, inheritable=False)


def _run():
    if (sys.platform != 'linux' or len(sys.argv) != 1 or os.geteuid() <= 0
            or os.getresuid() != (os.geteuid(),) * 3
            or os.getresgid() != (os.getegid(),) * 3
            or os.getegid() <= 0 or os.environ.get('NODE_ENV') != 'production'
            or 'POSTA_TEST_SLICE' in os.environ or 'AWS_LAMBDA_FUNCTION_NAME' in os.environ
            or os.environ.get('POSTA_INTAKE_ROLE') != 'owner-ses'
            or os.environ.get('CREDENTIALS_DIRECTORY') != CREDENTIALS
            or re.fullmatch(r'[a-f0-9]{32}', os.environ.get('INVOCATION_ID', '')) is None):
        raise _unavailable()
    credential_fd = os.open(CREDENTIALS, DIR_FLAGS)
    info = os.fstat(credential_fd)
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid()
            or info.st_gid not in (0, os.getegid()) or stat.S_IMODE(info.st_mode) not in (0o500, 0o700)):
        os.close(credential_fd)
        raise _unavailable()
    descriptors = [credential_fd]
    contract = None
    channel_fd = None
    try:
        _assert_no_ip_sockets()
        base, base_identity = _load_pinned(BASE, 0o555,
            _credential_digest(credential_fd, 'posta-coordinator-launcher-sha256'), 'owner_ses_release_base')
        pair, pair_identity = _load_pinned(PAIR, 0o444,
            _credential_digest(credential_fd, 'posta-owner-ses-pair-peer-sha256'), 'owner_ses_pair_peer')
        handoff, handoff_identity = _load_pinned(HANDOFF_PAIR, 0o444,
            _credential_digest(credential_fd, 'posta-owner-ses-handoff-pair-sha256'), 'owner_ses_handoff_pair')
        base.SELECTION = 'posta-owner-ses-release-selection'
        base.RELEASE_PROTOCOL = 'POSTA_OWNER_SES_RELEASE_V1'
        base.FIXTURE_RELEASE_PROTOCOL = 'POSTA_OWNER_SES_RELEASE_FIXTURE_V1'
        base.SELECTION_PROTOCOL = 'POSTA_OWNER_SES_RELEASE_SELECTION_V1'
        base.FIXTURE_SELECTION_PROTOCOL = 'POSTA_OWNER_SES_RELEASE_SELECTION_FIXTURE_V1'
        release_fd = base._open_absolute_directory(RELEASES, (0,), (0o555,))
        launcher_fd = base._open_absolute_file(LAUNCHER, (0,), 0o555, 1024 * 1024)
        unit_fd = base._open_absolute_file(UNIT_PATH, (0,), 0o644, 1024 * 1024)
        python_fd = os.open('/proc/self/exe', os.O_RDONLY | os.O_CLOEXEC)
        descriptors.extend((release_fd, launcher_fd, unit_fd, python_fd))
        contract = base.prepare_release_contract(
            credential_fd, release_fd, launcher_fd, python_fd, unit_fd,
            releases_root=RELEASES, launcher_path=LAUNCHER, python_path='/proc/self/exe',
            unit_path=UNIT_PATH, override_paths=_overrides(UNIT),
        )
        # Keep FD34 unavailable to release-file opens until the helper reserves
        # it for the supervisor-supplied socket. No other thread runs here.
        os.close(CHANNEL_FD)
        channel_fd = pair.acquire_sender_descriptor(base, contract['release_name'][7:])
        if channel_fd != CHANNEL_FD:
            raise _unavailable()
        base.revalidate_release_contract(contract, credential_fd, release_fd)
        if any(_identity(os.lstat(path)) != expected for path, expected in
               ((BASE, base_identity), (PAIR, pair_identity), (HANDOFF_PAIR, handoff_identity))):
            raise _unavailable()
        # The pair is created in this process and namespace while slot 35 is still
        # reserved, so neither end can land on it; only then is 35 released for the
        # Node end. The writer end leaves for the supervisor and is closed here.
        node, writer = handoff.create_handoff_pair()
        try:
            os.close(HANDOFF_FD)
            handoff.install_node_end(node, HANDOFF_FD)
        except BaseException:
            node.close()
            writer.close()
            raise
        handoff.send_writer_end(writer)
        sources = (contract['artifact_fds']['bin/node'],
                   contract['artifact_fds']['app/intake-coordinator-context.mjs'],
                   contract['artifact_fds']['app/intake-loader.mjs'],
                   contract['artifact_fds']['app/intake-bootstrap.mjs'])
        loader_url = base._loader_data_url(contract)
        copies = [fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 64) for fd in sources]
        # Release the owners before dup2 so an exec failure cannot close a new fd.
        base.close_release_contract(contract)
        contract = None
        while descriptors:
            os.close(descriptors.pop())
        for source, target in zip(copies, (19, 20, 21, 22)):
            os.dup2(source, target, inheritable=True)
        os.set_inheritable(CHANNEL_FD, True)
        os.set_inheritable(HANDOFF_FD, True)
        environment = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'NODE_ENV': 'production',
                       'POSTA_INTAKE_ROLE': 'owner-ses', 'SYSTEMD_EXEC_PID': str(os.getpid()),
                       'INVOCATION_ID': os.environ['INVOCATION_ID'], 'CREDENTIALS_DIRECTORY': CREDENTIALS}
        _isolate_sender()
        node = '/proc/self/fd/19'
        os.execve(node, (node, '--no-addons', '--permission', '--allow-worker',
                         '--allow-fs-read=/proc/self/fd/20', '--allow-fs-read=/proc/self/fd/22',
                         *('--allow-fs-read=' + path for path in PERMISSION_READS),
                         '--allow-fs-read=' + CREDENTIALS, '--experimental-loader=' + loader_url, '--import=posta:intake-bootstrap',
                         '--input-type=module', "--eval=import 'posta:intake-entry';"), environment)
    finally:
        if channel_fd is not None:
            try:
                os.close(channel_fd)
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
    _reserve_slot()
    try:
        _run()
    finally:
        for slot in (CHANNEL_FD, HANDOFF_FD):
            try:
                os.close(slot)
            except OSError:
                pass


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        sys.stderr.write('{"ownerSesLauncher":"unavailable"}\n')
        sys.exit(1)
