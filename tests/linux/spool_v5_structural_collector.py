"""Read-only Linux /proc inventory for the unselected V5 laboratory.

This module does not decide FD roles, authenticate a release, or authorize
mode(runtime). A caller must supply source paths from its fixed fixture.
"""

import hashlib
import os
from pathlib import Path
import re
import stat
import sys
from types import MappingProxyType


class IncompleteInventory(RuntimeError):
    pass


ROLES = frozenset(('coordinator', 'authority', 'witness', 'spoolAuthority', 'spoolWitness'))
_TFD = re.compile(r'^tfd:\s+([0-9]+)\s+events:\s+[0-9a-f]+\s+data:\s+[0-9a-f]+\s+pos:[0-9]+\s+ino:([0-9a-f]+)\s+sdev:([0-9a-f]+)$')
_HEX = re.compile(r'^(?:0|[1-9a-f][0-9a-f]{0,7})$')


def decode_sdev(token, abi):
    """Explicit Linux internal 12:20 profile; never infer ABI from a target FD."""
    if abi != 'linux-internal-12-20-glibc' or type(token) is not str or _HEX.fullmatch(token) is None:
        raise IncompleteInventory('epoll ABI unavailable')
    value = int(token, 16)
    major, minor = value >> 20, value & 0xfffff
    device = os.makedev(major, minor)
    expected = (minor & 0xff) | (major << 8) | ((minor & 0xfff00) << 12)
    if (type(device) is not int or device != expected or
            os.major(device) != major or os.minor(device) != minor):
        raise IncompleteInventory('epoll ABI mismatch')
    return device


def _read(path):
    return Path(path).read_bytes()


def _freeze(value):
    if type(value) is dict:
        return MappingProxyType({key: _freeze(item) for key, item in value.items()})
    if type(value) is list:
        return tuple(_freeze(item) for item in value)
    return value


def _identity(pid):
    base = Path('/proc') / str(pid)
    raw = _read(base / 'stat').decode('ascii')
    close = raw.rfind(')')
    if close < 1 or close + 2 >= len(raw) or raw[close + 1] != ' ':
        raise IncompleteInventory('stat incomplete')
    fields = raw[close + 2:].split()
    if len(fields) < 20 or int(raw[:raw.index(' ')]) != pid:
        raise IncompleteInventory('stat incomplete')
    status = _read(base / 'status').decode('ascii')
    ids = {}
    for name in ('Uid', 'Gid'):
        matches = re.findall(r'^' + name + r':\s+([0-9]+)\s+([0-9]+)\s+([0-9]+)\s+([0-9]+)\s*$', status, re.M)
        if len(matches) != 1:
            raise IncompleteInventory('status incomplete')
        ids[name.lower()] = [int(value) for value in matches[0]]
    cgroup = _read(base / 'cgroup').decode('ascii').splitlines()
    if not cgroup or any(not line or ':' not in line for line in cgroup):
        raise IncompleteInventory('cgroup incomplete')
    argv_raw = _read(base / 'cmdline')
    if not argv_raw or not argv_raw.endswith(b'\0') or b'\0\0' in argv_raw:
        raise IncompleteInventory('argv incomplete')
    argv = [part.decode('utf-8', 'strict') for part in argv_raw[:-1].split(b'\0')]
    if not argv or any(not arg for arg in argv):
        raise IncompleteInventory('argv incomplete')
    exe = os.readlink(base / 'exe')
    if not exe.startswith('/') or exe.endswith(' (deleted)'):
        raise IncompleteInventory('exe incomplete')
    return {'pid': pid, 'startTick': int(fields[19]), 'ppid': int(fields[1]),
            'uid': ids['uid'], 'gid': ids['gid'], 'cgroup': cgroup,
            'exe': exe, 'argv': argv}


def _source(path, argv):
    if type(path) is not str or not path.startswith('/') or path not in argv:
        raise IncompleteInventory('source not bound to argv')
    before = os.lstat(path)
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > 16 * 1024 * 1024:
        raise IncompleteInventory('source unavailable')
    raw = _read(path)
    after = os.lstat(path)
    fields = ('st_dev', 'st_ino', 'st_mode', 'st_uid', 'st_gid', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
    if any(getattr(before, field) != getattr(after, field) for field in fields):
        raise IncompleteInventory('source changed')
    return {'path': path, 'sha256': hashlib.sha256(raw).hexdigest(),
            'device': before.st_dev, 'inode': before.st_ino}


def _kind(info, target):
    if target == 'anon_inode:[eventpoll]':
        return 'anon:eventpoll'
    if target == 'anon_inode:[eventfd]':
        return 'anon:eventfd'
    if target.startswith('anon_inode:'):
        raise IncompleteInventory('anonymous FD kind undecided')
    if stat.S_ISSOCK(info.st_mode):
        return 'socket'
    if stat.S_ISFIFO(info.st_mode):
        return 'pipe'
    if stat.S_ISREG(info.st_mode):
        return 'regular'
    if stat.S_ISDIR(info.st_mode):
        return 'directory'
    if stat.S_ISCHR(info.st_mode):
        return 'character'
    if stat.S_ISBLK(info.st_mode):
        return 'block'
    raise IncompleteInventory('fd kind undecided')


def _descriptors(pid, abi):
    directory = Path('/proc') / str(pid) / 'fd'
    names = os.listdir(directory)
    if not names or any(not name.isdecimal() for name in names):
        raise IncompleteInventory('fd directory incomplete')
    numbers = sorted(int(name) for name in names)
    if len(numbers) != len(set(numbers)):
        raise IncompleteInventory('fd alias')
    result = []
    for fd in numbers:
        path = directory / str(fd)
        target = os.readlink(path)
        info = os.stat(path)
        raw = _read(Path('/proc') / str(pid) / 'fdinfo' / str(fd)).decode('ascii')
        kind = _kind(info, target)
        flags = re.findall(r'^flags:\s+([0-7]+)\s*$', raw, re.M)
        if len(flags) != 1:
            raise IncompleteInventory('fdinfo flags incomplete')
        watches = []
        watch_fds = set()
        base_fields = set()
        for line in raw.splitlines():
            if line.startswith(('pos:', 'flags:', 'mnt_id:', 'ino:')):
                if kind == 'anon:eventpoll':
                    key, separator, value = line.partition(':')
                    if not separator or key in base_fields or re.fullmatch(r'\s+[0-9]+', value) is None:
                        raise IncompleteInventory('eventpoll fdinfo base incomplete')
                    base_fields.add(key)
                continue
            if not line.startswith('tfd:'):
                if kind == 'anon:eventpoll' or line.lstrip().startswith('tfd'):
                    raise IncompleteInventory('eventpoll fdinfo line unknown')
                continue
            if kind != 'anon:eventpoll':
                raise IncompleteInventory('watch on non-epoll FD')
            match = _TFD.fullmatch(line)
            if match is None:
                raise IncompleteInventory('epoll watch identity incomplete')
            watch_fd = int(match[1])
            if watch_fd in watch_fds:
                raise IncompleteInventory('epoll watches duplicate')
            watch_fds.add(watch_fd)
            watches.append({'fd': watch_fd, 'inode': int(match[2], 16),
                            'device': decode_sdev(match[3], abi), 'rawSdev': match[3]})
        if kind == 'anon:eventpoll' and not {'pos', 'flags', 'mnt_id'}.issubset(base_fields):
            raise IncompleteInventory('eventpoll fdinfo base missing')
        watches.sort(key=lambda watch: watch['fd'])
        result.append({'fd': fd, 'targetDiagnostic': target, 'kind': kind,
                       'device': info.st_dev, 'inode': info.st_ino, 'mode': info.st_mode,
                       'flagsOctal': format(int(flags[0], 8), 'o'),
                       'rawFlagsDiagnostic': flags[0], 'epollWatches': watches})
    if sorted(int(name) for name in os.listdir(directory)) != numbers:
        raise IncompleteInventory('fd set changed')
    return result


def capture_process(pid, source_path, phase, abi='linux-internal-12-20-glibc'):
    if sys.platform != 'linux' or type(pid) is not int or pid <= 1 or not isinstance(phase, str) or not phase:
        raise IncompleteInventory('invalid capture')
    try:
        before = _identity(pid)
        source = _source(source_path, before['argv'])
        fds = _descriptors(pid, abi)
        after = _identity(pid)
    except (OSError, ValueError, UnicodeError, IndexError) as exc:
        raise IncompleteInventory('proc capture incomplete') from exc
    if before != after:
        raise IncompleteInventory('process identity changed')
    return _freeze({'phase': phase, 'identity': before, 'source': source, 'fds': fds})


def capture_five_processes(role_sources, phase, abi='linux-internal-12-20-glibc'):
    """Capture five explicit roles; this is not a cgroup membership verdict."""
    if type(role_sources) is not dict or set(role_sources) != ROLES:
        raise IncompleteInventory('five roles required')
    pids = [value[0] for value in role_sources.values() if type(value) is tuple and len(value) == 2]
    if len(pids) != 5 or len(set(pids)) != 5:
        raise IncompleteInventory('five distinct pids required')
    result = {role: capture_process(*role_sources[role], phase, abi) for role in sorted(ROLES)}
    for role, value in result.items():
        if value['identity']['pid'] != role_sources[role][0]:
            raise IncompleteInventory('pid changed')
    return _freeze(result)


def _cgroup_members(lines):
    unified = [line[3:] for line in lines if line.startswith('0::')]
    if len(unified) != 1 or not unified[0].startswith('/') or '..' in unified[0].split('/'):
        raise IncompleteInventory('unified cgroup unavailable')
    path = Path('/sys/fs/cgroup') / unified[0].lstrip('/') / 'cgroup.procs'
    raw = _read(path).decode('ascii').splitlines()
    if not raw or any(not value.isdecimal() or int(value) <= 0 for value in raw):
        raise IncompleteInventory('cgroup membership incomplete')
    members = sorted(int(value) for value in raw)
    if len(members) != len(set(members)):
        raise IncompleteInventory('cgroup membership duplicate')
    return members


def capture_phase(role_sources, supervisor, phase, abi='linux-internal-12-20-glibc'):
    """Snapshot all six processes; no phase is a release/policy verdict."""
    if type(supervisor) is not tuple or len(supervisor) != 2:
        raise IncompleteInventory('supervisor source required')
    processes = capture_five_processes(role_sources, phase, abi)
    if supervisor[0] in {row['identity']['pid'] for row in processes.values()}:
        raise IncompleteInventory('supervisor aliased')
    owner = capture_process(*supervisor, phase, abi)
    cgroup = next(iter(processes.values()))['identity']['cgroup']
    if any(row['identity']['cgroup'] != cgroup for row in processes.values()):
        raise IncompleteInventory('process cgroups differ')
    # A second pass detects process and FD changes during the aggregate capture.
    try:
        members = _cgroup_members(cgroup)
        if not {row['identity']['pid'] for row in processes.values()}.issubset(set(members)):
            raise IncompleteInventory('role missing from cgroup')
        for row in (*processes.values(), owner):
            pid = row['identity']['pid']
            if _freeze(_identity(pid)) != row['identity'] or _freeze(_descriptors(pid, abi)) != row['fds']:
                raise IncompleteInventory('aggregate inventory changed')
        if _cgroup_members(cgroup) != members:
            raise IncompleteInventory('cgroup population changed')
    except (OSError, ValueError, UnicodeError, IndexError) as exc:
        raise IncompleteInventory('aggregate proc capture incomplete') from exc
    return _freeze({'phase': phase, 'supervisor': owner, 'processes': processes,
                    'cgroupMembers': members})
