"""Candidate post-P1 host metadata projection; never opens SQLite or backup.

The reviewed P0 inventory and Docker/systemd query modules are injected by a
future, separately approved bundle. This module has no executable entrypoint.
Only the fixed production paths below are used outside synthetic tests.
"""

import hashlib
from datetime import datetime
import json
import os
from pathlib import Path
import re
import stat
import time

SOURCE_DIR = '/opt/posta/data'
SOURCE_NAME = 'posta.sqlite'
PROC_ROOT = '/proc'
MAX_PROCESS_ROWS = 16
MAX_STDOUT_BYTES = 18000
MAX_CGROUP_BYTES = 4096
NAMESPACES = ('net', 'mnt', 'pid')
FILE_KINDS = (('database', ''), ('wal', '-wal'), ('shm', '-shm'))
DOCKER_UTC = re.compile(r'([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]{1,9}))?Z')


def unavailable(reason):
    return {'value': None, 'reason': reason}


def _file_stat(info):
    return {'dev': info.st_dev, 'ino': info.st_ino, 'uid': info.st_uid,
            'gid': info.st_gid, 'mode': oct(stat.S_IMODE(info.st_mode)),
            'nlink': info.st_nlink, 'size': info.st_size,
            'mtimeNs': info.st_mtime_ns, 'ctimeNs': info.st_ctime_ns}


def source_chain():
    """Open only ancestor directories; lstat leaf names without opening them."""
    descriptors = []
    try:
        current = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        descriptors.append(current)
        chain = {'/': _file_stat(os.fstat(current))}
        path = ''
        for name in SOURCE_DIR.strip('/').split('/'):
            current = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                              dir_fd=current)
            descriptors.append(current)
            path += '/' + name
            chain[path] = _file_stat(os.fstat(current))
        files, identities = {}, {}
        for label, suffix in FILE_KINDS:
            try:
                info = os.stat(SOURCE_NAME + suffix, dir_fd=current, follow_symlinks=False)
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    files[label] = unavailable('not_single_link_regular_file')
                    continue
                files[label] = {'value': _file_stat(info), 'reason': None}
                identities[label] = (info.st_dev, info.st_ino)
            except FileNotFoundError:
                files[label] = unavailable('not_observed')
            except OSError:
                files[label] = unavailable('stat_unavailable')
        fs = os.fstatvfs(current)
        return {'value': {'chain': chain, 'files': files,
                          'freeBytes': fs.f_bavail * fs.f_frsize,
                          'filesystemReadOnly': bool(fs.f_flag & getattr(os, 'ST_RDONLY', 1))},
                'reason': None}, identities
    except FileNotFoundError:
        return unavailable('ancestor_not_observed'), {}
    except OSError:
        return unavailable('ancestor_symlink_or_unavailable'), {}
    finally:
        for fd in reversed(descriptors):
            os.close(fd)


def mount_metadata(inventory):
    """Select the longest /proc/self/mountinfo prefix; emit no source path."""
    try:
        raw = inventory.read_proc_text(PROC_ROOT + '/self/mountinfo', 'utf-8')
        choices = []
        for line in raw.splitlines():
            left, separator, right = line.partition(' - ')
            before, after = left.split(), right.split()
            if not separator or len(before) < 6 or not after:
                return unavailable('mountinfo_invalid')
            point = re.sub(r'\\([0-7]{3})', lambda match: chr(int(match.group(1), 8)), before[4])
            if point == '/' or SOURCE_DIR == point or SOURCE_DIR.startswith(point.rstrip('/') + '/'):
                if (not before[0].isdigit() or not before[1].isdigit() or
                        not re.fullmatch(r'\d+:\d+', before[2]) or
                        not re.fullmatch(r'[A-Za-z0-9_.-]{1,64}', after[0])):
                    return unavailable('mountinfo_invalid')
                choices.append((len(point), {'mountId': int(before[0]), 'parentId': int(before[1]),
                                             'device': before[2], 'filesystem': after[0],
                                             'readOnly': 'ro' in before[5].split(','),
                                             'mountPointSha256': hashlib.sha256(point.encode()).hexdigest()}))
        if not choices:
            return unavailable('mount_not_observed')
        longest = max(item[0] for item in choices)
        selected = [item[1] for item in choices if item[0] == longest]
        return {'value': selected[0], 'reason': None} if len(selected) == 1 else unavailable('mount_ambiguous')
    except (OSError, UnicodeError, ValueError):
        return unavailable('mountinfo_unavailable')


def _docker_started_at(raw):
    if not isinstance(raw, str):
        return None
    match = DOCKER_UTC.fullmatch(raw)
    if not match:
        return None
    try:
        parsed = datetime.strptime(match.group(1), '%Y-%m-%dT%H:%M:%S')
    except ValueError:
        return None
    fraction = (match.group(2) or '').rstrip('0')
    return parsed.isoformat(timespec='seconds') + ('.' + fraction if fraction else '') + 'Z'


def _container(item):
    value = item.get('value')
    if not isinstance(value, dict):
        return unavailable(item.get('reason') or 'container_unavailable')
    mounts = value.get('databaseMounts')
    if not isinstance(mounts, list):
        return unavailable('container_mounts_unavailable')
    started = _docker_started_at(value.get('startedAt'))
    if started is None:
        return unavailable('started_at_invalid')
    return {'value': {'id': value.get('id'), 'imageId': value.get('imageId'),
                      'pid': value.get('pid'), 'startedAt': started,
                      'status': value.get('status'), 'restart': value.get('restart'),
                      'databaseMounts': [{'type': row.get('type'), 'rw': row.get('rw'),
                                          'sourceIsFixed': row.get('source') == SOURCE_DIR,
                                          'destinationIsFixed': row.get('destination') == '/app/data'}
                                         for row in mounts]}, 'reason': item.get('reason')}


def _units(items, allowed_units):
    output = {}
    allowed = frozenset(allowed_units)
    for name in allowed_units:
        item = items.get(name, unavailable('unit_not_observed'))
        value = item.get('value')
        if not isinstance(value, dict):
            output[name] = unavailable(item.get('reason') or 'unit_unavailable')
            continue
        dependencies = value.get('dependencies') or {}
        output[name] = {'value': {'load': value.get('load'), 'active': value.get('active'),
                                  'sub': value.get('sub'), 'pid': value.get('pid'),
                                  'cgroupSha256': hashlib.sha256((value.get('cgroup') or '').encode()).hexdigest()
                                  if value.get('cgroup') else None,
                                  'fragmentSha256': hashlib.sha256((value.get('fragmentPath') or '').encode()).hexdigest()
                                  if value.get('fragmentPath') else None,
                                  'dropInCount': len(value.get('dropInPaths') or []),
                                  'restart': value.get('restart'),
                                  'needDaemonReload': value.get('needDaemonReload'),
                                  'activationDependencies': {key: [unit for unit in names if unit in allowed]
                                                             for key, names in dependencies.items()},
                                  'otherDependencyCounts': {key: sum(unit not in allowed for unit in names)
                                                            for key, names in dependencies.items()}},
                        'reason': item.get('reason')}
    return output


def _process_detail(inventory, row):
    pid, start = row['pid'], row['start_tick']
    base = Path(PROC_ROOT) / str(pid)
    try:
        if inventory._process_start_tick(base) != start:
            return unavailable('process_identity_changed')
        cgroup = inventory.read_proc_text(str(base / 'cgroup'), 'utf-8')
        if len(cgroup.encode()) > MAX_CGROUP_BYTES:
            return unavailable('cgroup_over_limit')
        namespaces = {}
        for name in NAMESPACES:
            try:
                value = os.readlink(base / 'ns' / name)
                match = re.fullmatch(name + r':\[(\d+)\]', value)
                namespaces[name] = match.group(1) if match else None
            except OSError:
                namespaces[name] = None
        if inventory._process_start_tick(base) != start:
            return unavailable('process_identity_changed')
        return {'value': {'cgroupSha256': hashlib.sha256(cgroup.encode()).hexdigest(),
                          'namespaceIds': namespaces},
                'reason': 'namespace_partial' if any(value is None for value in namespaces.values()) else None}
    except (OSError, UnicodeError, ValueError):
        return unavailable('process_detail_unavailable')


def _processes(inventory, raw, root_pids):
    rows = raw.get('value')
    if not isinstance(rows, list):
        return {'rows': [], 'observedRecords': None, 'visibilityReason': raw.get('reason'),
                'completeHostInventory': False}
    related = set(root_pids)
    for _ in range(64):
        expanded = related | {row['pid'] for row in rows if row['ppid'] in related}
        if expanded == related:
            break
        related = expanded
    relevant = sorted((row for row in rows if row['pid'] in related or row['matching_fds']),
                      key=lambda row: (not bool(row['matching_fds']), row['pid']))
    output = []
    for row in relevant[:MAX_PROCESS_ROWS]:
        fd_counts = {label: sum(match['resource'] == label for match in row['matching_fds'])
                     for label, _ in FILE_KINDS}
        output.append({'pid': row['pid'], 'startTick': row['start_tick'], 'ppid': row['ppid'],
                       'uid': row['uid'], 'gid': row['gid'], 'class': row['executable_class'],
                       'networkNamespace': row['network_namespace'], 'databaseFdCounts': fd_counts,
                       'containerDescendant': row['pid'] in related,
                       'procMetadata': _process_detail(inventory, row)})
    return {'rows': output, 'observedRecords': len(rows),
            'observedRelevantRecords': len(relevant),
            'omittedRelevantRecords': max(0, len(relevant) - len(output)),
            'omittedDatabaseMatchRecords': sum(bool(row['matching_fds']) for row in relevant[MAX_PROCESS_ROWS:]),
            'unavailableObservations': raw.get('unavailable_observations'),
            'unavailableByKind': raw.get('unavailable_by_kind'),
            'visibilityReason': raw.get('reason'), 'completeHostInventory': False}


def render_stdout(result):
    encoded = (json.dumps(result, separators=(',', ':'), ensure_ascii=True) + '\n').encode()
    if len(encoded) > MAX_STDOUT_BYTES:
        raise ValueError('report_exceeds_stdout_budget')
    return encoded.decode()


def _same_source(before, after):
    if before.get('reason') is not None or after.get('reason') is not None:
        return False
    first, last = before['value'], after['value']
    if first['files'] != last['files'] or first['filesystemReadOnly'] != last['filesystemReadOnly']:
        return False
    # Directory mtime and free space can change because of unrelated work.
    # Their identity, permissions and link count must remain fixed.
    keys = ('dev', 'ino', 'uid', 'gid', 'mode', 'nlink')
    if first['chain'].keys() != last['chain'].keys():
        return False
    return all(tuple(first['chain'][path][key] for key in keys) ==
               tuple(last['chain'][path][key] for key in keys)
               for path in first['chain'])


def collect(inventory, p0):
    """Observe fixed host metadata; injected modules enable isolated fixtures."""
    source_before, identities = source_chain()
    boot_before = inventory.boot_identity(PROC_ROOT)
    app_before, caddy_before = p0.container(inventory, 'app'), p0.container(inventory, 'caddy')
    systemd = p0.units(inventory)
    roots = {item['value']['pid'] for item in (app_before, caddy_before)
             if isinstance(item.get('value'), dict) and item['value'].get('pid', 0) > 0}
    raw = inventory.process_inventory(PROC_ROOT, identities)
    process_rows = _processes(inventory, raw, roots)
    app_after, caddy_after = p0.container(inventory, 'app'), p0.container(inventory, 'caddy')
    projected_app, projected_caddy = _container(app_after), _container(caddy_after)
    boot_after = inventory.boot_identity(PROC_ROOT)
    source_after, _ = source_chain()
    stable = (_same_source(source_before, source_after) and
              boot_before.get('reason') is None and boot_before == boot_after and
              all(item.get('reason') is None for item in (app_before, caddy_before)) and
              app_before == app_after and caddy_before == caddy_after and
              projected_app.get('reason') is None and projected_caddy.get('reason') is None)
    if not stable:
        process_rows = {'rows': [], 'observedRecords': None,
                        'visibilityReason': 'source_boot_or_container_changed',
                        'completeHostInventory': False}
    result = {'protocol': 'POSTA_POST_P1_HOST_METADATA_CANDIDATE_V1',
              'checkedAtUnix': int(time.time()), 'ready': False,
              'migrationSourceEligible': False, 'sendPermitted': False,
              'identityStableDuringObservation': stable,
              'bootIdentity': boot_after,
              'sourcePaths': source_before,
              'mount': mount_metadata(inventory),
              'containers': {'app': projected_app, 'caddy': projected_caddy},
              'units': _units(systemd, p0.UNITS), 'processes': process_rows,
              'runtimeGates': {'SEND_ENABLED': unavailable('environment_not_read'),
                               'TEST_SEND_ENABLED': unavailable('environment_not_read')},
              'externalBackupVerified': False,
              'limits': {'stdoutBytes': MAX_STDOUT_BYTES,
                         'processRows': MAX_PROCESS_ROWS,
                         'sourceFilesOpened': False, 'sqliteOpened': False,
                         'environmentRead': False, 'dockerConfigEnvRead': False,
                         'backupOpened': False, 'serviceChanged': False}}
    render_stdout(result)
    return result
