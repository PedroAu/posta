"""Unselected V5 pre-fork launcher population; no runtime or grant verdict.

The selected supervisor may call this only with a separately authenticated
unit/fragment/InvocationID and UID/GID from its release. No observed value is
learned as policy. The V2 release verifier still authenticates launcher bytes.
"""

import os
from pathlib import Path
import grp
import pwd
import re
import subprocess
import sys


UNIT = 'posta-intake-coordinator.service'
CONTROL_GROUP = '/system.slice/system-posta.slice/' + UNIT
FRAGMENT = '/etc/systemd/system/' + UNIT
ACCOUNT = 'posta-intake-coordinator'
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


class AuthenticatedStartingOwner:
    """V5-only startup seal from the selected V2 profile/release contracts.

    The seal is intentionally incomplete for V5 runtime. It is constructed
    only after the selected role policy, effective unit and Python launcher
    have all been checked; the dynamic InvocationID is then retained and
    rechecked, never used as a self-supplied policy value.
    """

    __slots__ = ('_profile', '_verifier', '_peer', '_props', '_selection', '_owner')

    def __setattr__(self, _name, _value):
        raise AttributeError('authenticated starting owner is immutable')

    @staticmethod
    def _selection_pin(verifier):
        selected = verifier._selection
        if (type(selected) is not dict or type(selected.get('value')) is not dict or
                type(selected['value'].get('manifestSha256')) is not str or
                re.fullmatch('[0-9a-f]{64}', selected['value']['manifestSha256']) is None or
                type(selected['value'].get('unitSha256')) is not str or
                re.fullmatch('[0-9a-f]{64}', selected['value']['unitSha256']) is None or
                type(selected.get('unitIdentity')) is not tuple or
                not selected['unitIdentity'] or
                any(type(item) is not int for item in selected['unitIdentity'])):
            _fail()
        return (selected['value']['manifestSha256'], selected['value']['unitSha256'],
                tuple(selected['unitIdentity']))

    @staticmethod
    def _props_pin(props):
        if type(props) is not dict or any(type(key) is not str or type(value) is not str
                                           for key, value in props.items()):
            _fail()
        return tuple(sorted(props.items()))

    def __init__(self, *, profile, peer):
        if (type(peer) is not tuple or len(peer) != 3 or
                any(type(value) is not int or value <= 1 for value in peer) or
                getattr(profile, 'release_verifier', None) is None):
            _fail()
        verifier = profile.release_verifier
        try:
            if (verifier.launcher.FIXED_UNIT != FRAGMENT or
                    profile.role_unit_identity[UNIT] != (ACCOUNT, ACCOUNT)):
                _fail()
            uid = pwd.getpwnam(ACCOUNT).pw_uid
            gid = grp.getgrnam(ACCOUNT).gr_gid
            if (uid, gid) != peer[1:]:
                _fail()
            verifier._refresh_release()
            selection = self._selection_pin(verifier)
            props = profile._properties(UNIT)
            if (props.get('FragmentPath') != FRAGMENT or
                    props.get('MainPID') != str(peer[0]) or
                    props.get('ControlGroup') != CONTROL_GROUP or
                    _INVOCATION.fullmatch(props.get('InvocationID', '')) is None):
                _fail()
            start = verifier._proc_stat(peer[0])[1]
            policy = profile.load_policy()
            if (profile.role_identity(UNIT, cgroup_processes=frozenset((peer[0],)),
                                      allow_starting=True, policy=policy) is not None or
                    profile._properties(UNIT) != props or
                    verifier._proc_stat(peer[0])[1] != start or
                    self._selection_pin(verifier) != selection):
                _fail()
            producer = ClosedSpoolLauncherPopulation(
                fragment_path=FRAGMENT, invocation_id=props['InvocationID'], uid=uid, gid=gid)
            if (producer.launcher_process_population(peer[0]) != (peer[0],) or
                    verifier.verify_starting_process(peer[0], processes=(peer[0],)) is not True or
                    profile._properties(UNIT) != props or
                    verifier._proc_stat(peer[0])[1] != start or
                    self._selection_pin(verifier) != selection):
                _fail()
            object.__setattr__(self, '_profile', profile)
            object.__setattr__(self, '_verifier', verifier)
            object.__setattr__(self, '_peer', peer)
            object.__setattr__(self, '_props', self._props_pin(props))
            object.__setattr__(self, '_selection', selection)
            object.__setattr__(self, '_owner', (peer[0], start, props['InvocationID'],
                                               CONTROL_GROUP, uid, gid, selection[0], FRAGMENT))
            if self.launcher_process_population(peer[0]) != (peer[0],):
                _fail()
        except (AttributeError, KeyError, LookupError, OSError, RuntimeError,
                subprocess.SubprocessError, TypeError, ValueError):
            _fail()

    @property
    def authenticated_starting_owner(self):
        self.launcher_process_population(self._peer[0])
        return self._owner

    def launcher_process_population(self, peer_pid):
        if type(peer_pid) is not int or peer_pid != self._peer[0]:
            _fail()
        try:
            if self._profile.release_verifier is not self._verifier:
                _fail()
            self._verifier._refresh_release()
            if (self._selection_pin(self._verifier) != self._selection or
                    self._props_pin(self._profile._properties(UNIT)) != self._props or
                    self._verifier._proc_status_ids(peer_pid) != self._peer[1:]):
                _fail()
            producer = ClosedSpoolLauncherPopulation(
                fragment_path=FRAGMENT, invocation_id=self._owner[2],
                uid=self._owner[4], gid=self._owner[5])
            population = producer.launcher_process_population(peer_pid)
            policy = self._profile.load_policy()
            if (self._profile.role_identity(UNIT, cgroup_processes=frozenset(population),
                                            allow_starting=True, policy=policy) is not None or
                    self._verifier.verify_starting_process(peer_pid, processes=population) is not True):
                _fail()
            if (self._selection_pin(self._verifier) != self._selection or
                    self._props_pin(self._profile._properties(UNIT)) != self._props or
                    self._verifier._proc_stat(peer_pid)[1] != self._owner[1] or
                    producer.launcher_process_population(peer_pid) != population):
                _fail()
            return population
        except (AttributeError, KeyError, LookupError, OSError, RuntimeError,
                subprocess.SubprocessError, TypeError, ValueError):
            _fail()
