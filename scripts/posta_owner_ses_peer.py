"""Open and authenticate the private owner-test stream before exec."""
import errno
import grp
import os
from pathlib import Path
import pwd
import re
import socket
import stat
import subprocess
import sys
import time


USERS = {'coordinator': 'posta-intake-coordinator', 'owner-ses': 'posta-owner-ses'}
UNITS = frozenset(name + '.service' for name in USERS.values())
TAG = b'posta-owner-ses-peer/v2\0'
DIRECTORY = Path('/run/posta-owner-ses-peer')
SOCKET_PATH = DIRECTORY / 'owner.sock'
GROUP = 'posta-owner-ses-peer'
COORDINATOR_GROUPS = ('posta-domain', 'posta-diagnostics', 'posta-ingress',
                      'posta-sns-certificate-channel')


def _require(ok):
    if not ok:
        raise RuntimeError('owner SES peer unavailable')


def _service_identity(unit, pid, end):
    fields = 'ActiveState,MainPID,InvocationID,ControlGroup,Restart'
    remaining = end - time.monotonic()
    _require(unit in UNITS and pid > 1 and remaining > 0)
    result = subprocess.run(
        ['/usr/bin/systemctl', '--system', 'show', '--all', '--property=' + fields, unit],
        check=True, capture_output=True, text=True, timeout=min(3, remaining),
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'})
    lines = result.stdout.splitlines()
    values = dict(line.split('=', 1) for line in lines)
    _require(len(lines) == len(values) and set(values) == set(fields.split(','))
             and values['ActiveState'] in ('active', 'activating')
             and values['MainPID'] == str(pid) and values['Restart'] == 'no'
             and values['ControlGroup'] == '/system.slice/system-posta.slice/' + unit
             and re.fullmatch('[0-9a-f]{32}', values['InvocationID'])
             and time.monotonic() < end)
    return values['InvocationID']


def authenticate_connected(peer, stream, *, end=None):
    """Consume stream on failure. Return a nonblocking endpoint on success."""
    try:
        if end is None:
            end = time.monotonic() + 20
        role = os.environ.get('POSTA_INTAKE_ROLE')
        _require(role in USERS and stream.family == socket.AF_UNIX
                 and stream.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_STREAM
                 and stream.getsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED) == 1)
        other = 'owner-ses' if role == 'coordinator' else 'coordinator'
        own, remote = (pwd.getpwnam(USERS[r]) for r in (role, other))
        _require(min(own.pw_uid, own.pw_gid, remote.pw_uid, remote.pw_gid) > 0
                 and own.pw_uid != remote.pw_uid and own.pw_gid != remote.pw_gid
                 and os.getresuid() == (own.pw_uid,) * 3 and os.getresgid() == (own.pw_gid,) * 3
                 and remote.pw_gid not in os.getgroups())
        local_unit, remote_unit = USERS[role] + '.service', USERS[other] + '.service'
        invocation = _service_identity(local_unit, os.getpid(), end)
        _require(invocation == os.environ.get('INVOCATION_ID'))
        previous = peer.service_identity
        peer.service_identity = _service_identity
        try:
            pin = peer.pin_authenticated_peer(stream, remote_unit, remote.pw_uid, remote.pw_gid, end, TAG)
            try:
                _require(_service_identity(local_unit, os.getpid(), end) == invocation
                         and pin[3] != invocation)
                peer.check_pinned_peer(pin, end)
            finally:
                os.close(pin[0])
        finally:
            peer.service_identity = previous
        stream.setblocking(False)
        return stream
    except BaseException:
        stream.close()
        raise


def _socket_identity(info):
    return info.st_dev, info.st_ino


def _directory_identity(info, uid, gids):
    _require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o750
             and info.st_uid == uid and info.st_gid in gids)
    return _socket_identity(info)


def _pin_socket(info, uid, gids):
    _require(stat.S_ISSOCK(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o660
             and info.st_uid == uid and info.st_gid in gids and info.st_nlink == 1)
    return _socket_identity(info)


def _check_directory(directory_fd, uid, gids):
    identity = _directory_identity(os.fstat(directory_fd), uid, gids)
    _require(_directory_identity(DIRECTORY.lstat(), uid, gids) == identity)
    return identity


def _accept(peer, directory_fd, coord, group, end):
    initial_groups = {coord.pw_gid, group}
    directory_pin = _check_directory(directory_fd, coord.pw_uid, initial_groups)
    os.fchown(directory_fd, -1, group)
    _require(_check_directory(directory_fd, coord.pw_uid, {group}) == directory_pin)
    created = None
    stream = None
    ready = False
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            mask = os.umask(0o117)
            try:
                listener.bind(str(SOCKET_PATH))
            finally:
                os.umask(mask)
            info = os.stat(SOCKET_PATH.name, dir_fd=directory_fd, follow_symlinks=False)
            created = _pin_socket(info, coord.pw_uid, initial_groups)
            os.chown(SOCKET_PATH.name, -1, group, dir_fd=directory_fd, follow_symlinks=False)
            _require(_pin_socket(SOCKET_PATH.lstat(), coord.pw_uid, {group}) == created)
            listener.listen(1)
            listener.settimeout(peer.remaining(end))
            stream, _ = listener.accept()
            stream.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        authenticate_connected(peer, stream, end=end)
        _require(_check_directory(directory_fd, coord.pw_uid, {group}) == directory_pin
                 and _pin_socket(SOCKET_PATH.lstat(), coord.pw_uid, {group}) == created)
        ready = True
        return stream
    finally:
        if not ready and stream is not None:
            stream.close()
        try:
            if created is not None:
                _require(_check_directory(directory_fd, coord.pw_uid, {group}) == directory_pin)
                info = os.stat(SOCKET_PATH.name, dir_fd=directory_fd, follow_symlinks=False)
                _require(_pin_socket(info, coord.pw_uid, initial_groups) == created)
                os.unlink(SOCKET_PATH.name, dir_fd=directory_fd)
        except BaseException:
            if stream is not None:
                stream.close()
            raise


def _connect(peer, coord, group, end):
    stream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        stream.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        while True:
            try:
                directory = DIRECTORY.lstat()
                directory_pin = _directory_identity(directory, coord.pw_uid, {coord.pw_gid, group})
                if directory.st_gid == group:
                    info = SOCKET_PATH.lstat()
                    socket_pin = _pin_socket(info, coord.pw_uid, {coord.pw_gid, group})
                    if info.st_gid == group:
                        stream.settimeout(peer.remaining(end))
                        stream.connect(str(SOCKET_PATH))
                        break
            except OSError as error:
                if error.errno not in (errno.ENOENT, errno.ECONNREFUSED):
                    raise
            time.sleep(min(0.05, peer.remaining(end)))
        # The listener may unlink after our credential exchange. Check the
        # pathname before sending any challenge and the directory again after.
        _require(_directory_identity(DIRECTORY.lstat(), coord.pw_uid, {group}) == directory_pin
                 and _pin_socket(SOCKET_PATH.lstat(), coord.pw_uid, {group}) == socket_pin)
        authenticate_connected(peer, stream, end=end)
        _require(_directory_identity(DIRECTORY.lstat(), coord.pw_uid, {group}) == directory_pin)
        return stream
    except BaseException:
        stream.close()
        raise


def open_authenticated_stream(peer):
    """Return the connected endpoint for the launcher's explicit FD transfer."""
    end = time.monotonic() + 20
    role = os.environ.get('POSTA_INTAKE_ROLE')
    invocation = os.environ.get('INVOCATION_ID', '')
    _require(sys.platform == 'linux' and role in USERS and re.fullmatch('[0-9a-f]{32}', invocation))
    identities = {name: pwd.getpwnam(user) for name, user in USERS.items()}
    coord, sender = identities['coordinator'], identities['owner-ses']
    own = identities[role]
    group = grp.getgrnam(GROUP).gr_gid
    groups = set(os.getgroups())
    allowed = {group, own.pw_gid}
    if role == 'coordinator':
        for name in COORDINATOR_GROUPS:
            try:
                allowed.add(grp.getgrnam(name).gr_gid)
            except KeyError:
                pass
    other = sender if role == 'coordinator' else coord
    _require(min(coord.pw_uid, sender.pw_uid, coord.pw_gid, sender.pw_gid, group) > 0
             and coord.pw_uid != sender.pw_uid and len({coord.pw_gid, sender.pw_gid, group}) == 3
             and os.getresuid() == (own.pw_uid,) * 3 and os.getresgid() == (own.pw_gid,) * 3
             and group in groups and other.pw_gid not in groups and groups <= allowed
             and _service_identity(USERS[role] + '.service', os.getpid(), end) == invocation)
    run = DIRECTORY.parent.lstat()
    _require(stat.S_ISDIR(run.st_mode) and run.st_uid == 0 and not run.st_mode & 0o022)
    if role == 'owner-ses':
        return _connect(peer, coord, group, end)
    directory_fd = os.open(DIRECTORY, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        return _accept(peer, directory_fd, coord, group, end)
    finally:
        os.close(directory_fd)
