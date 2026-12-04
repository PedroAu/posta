"""Unselected V5 pre-fork launcher population; no runtime or grant verdict.

The selected supervisor may call this only with a separately authenticated
unit/fragment/InvocationID and UID/GID from its release. No observed value is
learned as policy. The V2 release verifier still authenticates launcher bytes.
"""

import os
from pathlib import Path
import re
import subprocess
import sys


UNIT = 'posta-intake-coordinator.service'
CONTROL_GROUP = '/system.slice/system-posta.slice/' + UNIT
_INVOCATION = re.compile(r'[0-9a-f]{32}\Z')
_PROPERTIES = ('MainPID', 'ControlPID', 'ControlGroup', 'InvocationID',
               'ActiveState', 'Restart', 'LoadState', 'FragmentPath')


def _fail():
    raise RuntimeError('closed spool launcher population unavailable')


def _read(path):
    return Path(path).read_bytes().decode('ascii', 'strict')


def _properties():
    result = subprocess.run(['/usr/bin/systemctl', '--system', 'show', '--all',
                             '--property=' + ','.join(_PROPERTIES), UNIT],
                            capture_output=True, timeout=10, check=False,
                            env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'})
    if result.returncode != 0 or result.stderr:
        _fail()
    values = {}
    for line in result.stdout.decode('ascii', 'strict').splitlines():
        key, sep, value = line.partition('=')
        if sep != '=' or key not in _PROPERTIES or key in values:
            _fail()
        values[key] = value
    if set(values) != set(_PROPERTIES):
        _fail()
    return values


def _process(pid):
    base = Path('/proc') / str(pid)
    raw = _read(base / 'stat')
    close = raw.rfind(')')
    if close < 1 or raw[close + 1:close + 2] != ' ' or raw[:raw.index(' ')] != str(pid):
        _fail()
    fields = raw[close + 2:].split()
    if len(fields) < 20 or not fields[1].isdecimal() or not fields[19].isdecimal():
        _fail()
    status = _read(base / 'status')
    ids = {}
    for name in ('Uid', 'Gid'):
        matches = re.findall(r'^' + name + r':\s+([0-9]+)\s+([0-9]+)\s+([0-9]+)\s+([0-9]+)\s*$',
                             status, re.M)
        if len(matches) != 1:
            _fail()
        ids[name] = tuple(int(item) for item in matches[0])
    cgroup = _read(base / 'cgroup').splitlines()
    if cgroup != ['0::' + CONTROL_GROUP]:
        _fail()
    return (int(fields[19]), int(fields[1]), ids['Uid'], ids['Gid'], tuple(cgroup))


def _members():
    raw = _read('/sys/fs/cgroup' + CONTROL_GROUP + '/cgroup.procs')
    lines = raw.splitlines()
    if not lines or any(not line.isdecimal() or int(line) <= 1 for line in lines):
        _fail()
    members = tuple(sorted(int(line) for line in lines))
    if len(members) != len(set(members)):
        _fail()
    return members


class ClosedSpoolLauncherPopulation:
    """Return a singleton only while the pinned Python launcher is alone."""

    def __init__(self, *, fragment_path, invocation_id, uid, gid):
        if (type(fragment_path) is not str or not fragment_path.startswith('/') or
                '..' in fragment_path.split('/') or
                type(invocation_id) is not str or _INVOCATION.fullmatch(invocation_id) is None or
                type(uid) is not int or uid <= 0 or type(gid) is not int or gid <= 0):
            _fail()
        self.fragment_path = fragment_path
        self.invocation_id = invocation_id
        self.uid = uid
        self.gid = gid

    def launcher_process_population(self, peer_pid):
        if sys.platform != 'linux' or os.geteuid() != 0 or type(peer_pid) is not int or peer_pid <= 1:
            _fail()
        try:
            before_props = _properties()
            if (before_props['MainPID'] != str(peer_pid) or before_props['ControlPID'] != '0' or
                    before_props['ControlGroup'] != CONTROL_GROUP or
                    before_props['InvocationID'] != self.invocation_id or
                    before_props['FragmentPath'] != self.fragment_path or
                    before_props['ActiveState'] not in ('active', 'activating') or
                    before_props['Restart'] != 'no' or before_props['LoadState'] != 'loaded'):
                _fail()
            before_process = _process(peer_pid)
            before_members = _members()
            if (before_process[0] <= 0 or before_process[1] != 1 or
                    before_process[2] != (self.uid,) * 4 or
                    before_process[3] != (self.gid,) * 4 or
                    before_members != (peer_pid,)):
                _fail()
            if (_properties() != before_props or _process(peer_pid) != before_process or
                    _members() != before_members):
                _fail()
            return before_members
        except (OSError, ValueError, UnicodeError, IndexError, subprocess.TimeoutExpired):
            _fail()
