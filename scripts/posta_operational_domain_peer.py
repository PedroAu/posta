#!/usr/bin/python3
"""Authenticate the fixed application/coordinator Unix connection before exec.

The caller supplies the already pinned peer module. Both services have distinct
primary identities and share only the supplementary directory group.
"""

import errno
import grp
import os
from pathlib import Path
import pwd
import re
import socket
import stat
import subprocess
import time

DIRECTORY = Path('/run/posta-intake-domain')
SOCKET_PATH = DIRECTORY / 'application.sock'
TAG = b'posta-domain-peer/v1\0'
UNITS = frozenset(('posta-intake-coordinator.service', 'posta-application.service'))


def _service_identity(unit, pid, end):
    if unit not in UNITS:
        raise RuntimeError('domain peer unavailable')
    timeout = end - time.monotonic()
    if timeout <= 0:
        raise TimeoutError()
    result = subprocess.run(
        ['/usr/bin/systemctl', '--system', 'show', '--all',
         '--property=ActiveState,MainPID,InvocationID,ControlGroup,Restart', unit],
        check=True, capture_output=True, text=True, timeout=min(3, timeout),
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'},
    )
    lines = result.stdout.splitlines()
    if any('=' not in line for line in lines):
        raise RuntimeError('domain peer unavailable')
    values = dict(line.split('=', 1) for line in lines)
    if (len(values) != len(lines)
            or set(values) != {'ActiveState', 'MainPID', 'InvocationID', 'ControlGroup', 'Restart'}
            or values['ActiveState'] not in ('active', 'activating')
            or values['MainPID'] != str(pid) or values['Restart'] != 'no'
            or values['ControlGroup'] != '/system.slice/system-posta.slice/' + unit
            or re.fullmatch(r'[a-f0-9]{32}', values['InvocationID']) is None):
        raise RuntimeError('domain peer unavailable')
    return values['InvocationID']


def _identities(role):
    coordinator = pwd.getpwnam('posta-intake-coordinator')
    application = pwd.getpwnam('posta-application')
    domain_gid = grp.getgrnam('posta-domain').gr_gid
    own = coordinator if role == 'coordinator' else application
    allowed_groups = {own.pw_gid, domain_gid}
    if role == 'coordinator':
        try:
            allowed_groups.add(grp.getgrnam('posta-diagnostics').gr_gid)
        except KeyError:
            pass  # Older application-only profiles need no diagnostics group.
        try:
            allowed_groups.add(grp.getgrnam('posta-ingress').gr_gid)
        except KeyError:
            pass  # Ingress is present only in the separately pinned V7 profile.
        try:
            allowed_groups.add(grp.getgrnam('posta-sns-certificate-channel').gr_gid)
        except KeyError:
            pass  # Only the certificate profile uses this group.
    if (coordinator.pw_uid == application.pw_uid or min(coordinator.pw_uid,
            application.pw_uid, coordinator.pw_gid, application.pw_gid, domain_gid) <= 0
            or os.getresuid() != (own.pw_uid,) * 3
            or os.getresgid() != (own.pw_gid,) * 3
            or domain_gid not in os.getgroups()
            or not set(os.getgroups()).issubset(allowed_groups)):
        raise RuntimeError('domain peer unavailable')
    return coordinator, application, domain_gid


def _directory(coordinator, domain_gid):
    info = DIRECTORY.lstat()
    if (not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o750
            or (info.st_uid, info.st_gid) != (coordinator.pw_uid, domain_gid)):
        raise RuntimeError('domain peer unavailable')
    return (info.st_dev, info.st_ino)


def _prepare_directory(coordinator, domain_gid):
    info = DIRECTORY.lstat()
    if (not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o750
            or info.st_uid != coordinator.pw_uid
            or info.st_gid not in (coordinator.pw_gid, domain_gid)):
        raise RuntimeError('domain peer unavailable')
    identity = (info.st_dev, info.st_ino)
    if info.st_gid != domain_gid:
        os.chown(DIRECTORY, -1, domain_gid, follow_symlinks=False)
    if _directory(coordinator, domain_gid) != identity:
        raise RuntimeError('domain peer unavailable')
    return identity


def accept_coordinator(peer):
    peer.service_identity = _service_identity
    coordinator, application, domain_gid = _identities('coordinator')
    directory_pin = _prepare_directory(coordinator, domain_gid)
    end = time.monotonic() + 20
    own = peer.service_identity('posta-intake-coordinator.service', os.getpid(), end)
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    stream = None
    created = None
    try:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        mask = os.umask(0o117)
        try:
            listener.bind(str(SOCKET_PATH))
        finally:
            os.umask(mask)
        os.chown(SOCKET_PATH, coordinator.pw_uid, domain_gid, follow_symlinks=False)
        info = SOCKET_PATH.lstat()
        if (not stat.S_ISSOCK(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o660
                or (info.st_uid, info.st_gid) != (coordinator.pw_uid, domain_gid)):
            raise RuntimeError('domain peer unavailable')
        created = (info.st_dev, info.st_ino)
        listener.listen(1)
        listener.settimeout(peer.remaining(end))
        stream, _ = listener.accept()
        stream.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        pin = peer.pin_authenticated_peer(stream, 'posta-application.service',
                                          application.pw_uid, application.pw_gid, end, TAG)
        try:
            if (peer.service_identity('posta-intake-coordinator.service', os.getpid(), end) != own
                    or _directory(coordinator, domain_gid) != directory_pin):
                raise RuntimeError('domain peer unavailable')
            peer.check_pinned_peer(pin, end)
        finally:
            os.close(pin[0])
        stream.setblocking(False)
        return stream
    except BaseException:
        if stream is not None:
            stream.close()
        raise
    finally:
        listener.close()
        if created is not None:
            info = SOCKET_PATH.lstat()
            if (info.st_dev, info.st_ino) != created or _directory(coordinator, domain_gid) != directory_pin:
                if stream is not None:
                    stream.close()
                raise RuntimeError('domain peer unavailable')
            SOCKET_PATH.unlink()


def connect_application(peer):
    peer.service_identity = _service_identity
    coordinator, _application, domain_gid = _identities('application')
    end = time.monotonic() + 20
    own = peer.service_identity('posta-application.service', os.getpid(), end)
    stream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        stream.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        while True:
            try:
                info = DIRECTORY.lstat()
                if (not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o750
                        or info.st_uid != coordinator.pw_uid
                        or info.st_gid not in (coordinator.pw_gid, domain_gid)):
                    raise RuntimeError('domain peer unavailable')
                if info.st_gid != domain_gid:
                    time.sleep(min(0.05, peer.remaining(end)))
                    continue
                directory_pin = _directory(coordinator, domain_gid)
                info = SOCKET_PATH.lstat()
                if (not stat.S_ISSOCK(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o660
                        or info.st_uid != coordinator.pw_uid
                        or info.st_gid not in (coordinator.pw_gid, domain_gid)):
                    raise RuntimeError('domain peer unavailable')
                if info.st_gid != domain_gid:
                    time.sleep(min(0.05, peer.remaining(end)))
                    continue
                stream.settimeout(peer.remaining(end))
                stream.connect(str(SOCKET_PATH))
                break
            except OSError as error:
                if error.errno not in (errno.ENOENT, errno.ECONNREFUSED):
                    raise
                time.sleep(min(0.05, peer.remaining(end)))
        pin = peer.pin_authenticated_peer(stream, 'posta-intake-coordinator.service',
                                          coordinator.pw_uid, coordinator.pw_gid, end, TAG)
        try:
            if (peer.service_identity('posta-application.service', os.getpid(), end) != own
                    or _directory(coordinator, domain_gid) != directory_pin):
                raise RuntimeError('domain peer unavailable')
            peer.check_pinned_peer(pin, end)
        finally:
            os.close(pin[0])
        stream.setblocking(False)
        return stream
    except BaseException:
        stream.close()
        raise
