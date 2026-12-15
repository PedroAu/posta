"""Pre-exec authentication for an already connected private owner-test stream.

The single-threaded launcher must supply its own hash-pinned posta-intake-peer
module and enable SO_PASSCRED before connect/listen. This does not select a
supervisor profile, provision credentials or enable sending.
"""
import os
import pwd
import re
import socket
import subprocess
import time


USERS = {'coordinator': 'posta-intake-coordinator', 'owner-ses': 'posta-owner-ses'}
UNITS = frozenset(name + '.service' for name in USERS.values())
TAG = b'posta-owner-ses-peer/v2\0'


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


def authenticate_connected(peer, stream):
    """Consume stream on failure. Return a nonblocking endpoint on success."""
    try:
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
