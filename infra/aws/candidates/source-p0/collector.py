"""Fixed, read-only MAIN source scope candidate for a separately approved SSM run.

The injected inventory module supplies bounded subprocess and /proc readers.
No SQLite database is opened, and no environment, command line or raw Docker
inspection payload is emitted. Every observation remains non-authoritative.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import time

SOURCE = '/opt/posta/data/posta.sqlite'
PUBLIC_DIRECTORY = '/var/lib/posta-main-checkpoint-migration'
PUBLIC_FILES = ('selection.json', 'rebuild-evidence.json', 'migration-plan.json')
STAGING_PARENT = '/var/lib'
WORKDIR = '/opt/posta/app/infra/aws'
PROJECT = 'aws'
DOCKER = ('/usr/bin/docker', '--host', 'unix:///var/run/docker.sock')
UNITS = (
    'posta.service', 'posta-backup.service', 'posta-backup.timer', 'docker.service',
    'posta-coordinator-supervisor.service', 'posta-coordinator.service',
    'posta-receiver.service', 'posta-worker.service', 'posta-receiver.socket',
    'system-posta.slice', 'posta-intake-coordinator.service',
    'posta-witness-observe.service', 'posta-witness-egress-main.service',
    'posta-witness-egress-dlq.service', 'posta-application.service',
    'posta-provider-diagnostics.service', 'posta-sns-certificate.service',
    'chronyd.service', 'systemd-timesyncd.service',
)
PROPERTIES = ('LoadState', 'ActiveState', 'SubState', 'MainPID', 'ControlGroup',
              'FragmentPath', 'DropInPaths', 'Restart', 'NeedDaemonReload',
              'Requires', 'Wants', 'Requisite', 'BindsTo', 'Upholds', 'TriggeredBy',
              'After', 'OnFailure', 'OnSuccess')
DEPENDENCIES = frozenset(PROPERTIES[9:])
NON_SERVICE_PROPERTIES = tuple(name for name in PROPERTIES if name not in
                               ('MainPID', 'ControlGroup', 'Restart'))
INSPECT_FORMAT = ('{"id":{{json .Id}},"imageId":{{json .Image}},'
                  '"imageRef":{{json .Config.Image}},"pid":{{json .State.Pid}},'
                  '"startedAt":{{json .State.StartedAt}},"status":{{json .State.Status}},'
                  '"restart":{{json .HostConfig.RestartPolicy.Name}},'
                  '"project":{{json (index .Config.Labels "com.docker.compose.project")}},'
                  '"service":{{json (index .Config.Labels "com.docker.compose.service")}},'
                  '"workingDir":{{json (index .Config.Labels "com.docker.compose.project.working_dir")}}}')
MOUNT_FORMAT = ('{{range .Mounts}}{{if or (eq .Source "/opt/posta/data") '
                '(eq .Destination "/app/data")}}'
                '{"Type":{{json .Type}},"Source":{{json .Source}},'
                '"Destination":{{json .Destination}},"RW":{{json .RW}}}'
                '{{println}}{{end}}{{end}}')
HEX64 = re.compile(r'[a-f0-9]{64}')
UNIT_NAME = re.compile(r'[A-Za-z0-9_.@:\\-]{1,160}')
SAFE_PATH = re.compile(r'/[A-Za-z0-9_./@:\\-]{0,511}')
SAFE_REF = re.compile(r'[A-Za-z0-9_.:/@\\-]{1,256}')
SAFE_STATE = re.compile(r'[a-z-]{1,64}')
MAX_ROWS = 24
MAX_STDOUT = 20000


def unknown(reason):
    return {'value': None, 'reason': reason}


def render_stdout(result):
    """Include the final line feed in the exact SSM stdout byte budget."""
    output = json.dumps(result, separators=(',', ':'), ensure_ascii=True) + '\n'
    if len(output.encode()) > MAX_STDOUT:
        raise ValueError('report_exceeds_ssm_budget')
    return output


def _file_stat(value):
    return {'dev': value.st_dev, 'ino': value.st_ino, 'uid': value.st_uid,
            'gid': value.st_gid, 'mode': oct(stat.S_IMODE(value.st_mode)),
            'nlink': value.st_nlink, 'size': value.st_size,
            'mtimeNs': value.st_mtime_ns, 'ctimeNs': value.st_ctime_ns}


def safe_source_paths(directory='/opt/posta/data'):
    """Pin the fixed ancestor chain and open DB/WAL/SHM without reading bytes."""
    if (not directory.startswith('/') or os.path.normpath(directory) != directory or
            any(part in ('', '.', '..') for part in directory.split('/')[1:])):
        raise ValueError('invalid_directory')
    descriptors = []
    try:
        fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        descriptors.append(fd)
        chain = {'/': _file_stat(os.fstat(fd))}
        current = ''
        for component in directory.split('/')[1:]:
            fd = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
            descriptors.append(fd)
            current += '/' + component
            chain[current] = _file_stat(os.fstat(fd))
        files = {}
        identities = {}
        for label, name in (('database', 'posta.sqlite'), ('wal', 'posta.sqlite-wal'), ('shm', 'posta.sqlite-shm')):
            try:
                before = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
                    files[label] = unknown('not_single_link_regular_file')
                    continue
                leaf = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=fd)
                try:
                    opened = os.fstat(leaf)
                    after = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    if _file_stat(before) != _file_stat(opened) or _file_stat(opened) != _file_stat(after):
                        files[label] = unknown('file_changed_during_open')
                    else:
                        files[label] = {'value': _file_stat(after), 'reason': None}
                        identities[label] = (after.st_dev, after.st_ino)
                finally:
                    os.close(leaf)
            except FileNotFoundError:
                files[label] = unknown('not_observed')
            except OSError:
                files[label] = unknown('stat_or_open_unavailable')
        space = os.fstatvfs(fd)
        free_bytes = space.f_bavail * space.f_frsize
        return {'value': {'chain': chain, 'files': files, 'freeBytes': free_bytes,
                          'filesystemReadOnly': bool(space.f_flag & getattr(os, 'ST_RDONLY', 1))},
                'reason': None}, identities
    except FileNotFoundError:
        return unknown('ancestor_not_observed'), {}
    except OSError:
        return unknown('ancestor_symlink_or_unavailable'), {}
    finally:
        for descriptor in reversed(descriptors):
            os.close(descriptor)


def safe_public_paths(directory=PUBLIC_DIRECTORY):
    """Report only fixed public path presence and identity, never file contents."""
    if (not directory.startswith('/') or os.path.normpath(directory) != directory or
            any(part in ('', '.', '..') for part in directory.split('/')[1:])):
        raise ValueError('invalid_directory')
    descriptors = []
    try:
        fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        descriptors.append(fd)
        for component in directory.split('/')[1:]:
            fd = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                         dir_fd=fd)
            descriptors.append(fd)
        result = {}
        for name in PUBLIC_FILES:
            try:
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                result[name] = ({'value': _file_stat(info), 'reason': None}
                                if stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                                else unknown('not_single_link_regular_file'))
            except FileNotFoundError:
                result[name] = unknown('not_observed')
            except OSError:
                result[name] = unknown('stat_unavailable')
        return {'value': result, 'reason': None}
    except FileNotFoundError:
        return unknown('ancestor_not_observed')
    except OSError:
        return unknown('ancestor_symlink_or_unavailable')
    finally:
        for descriptor in reversed(descriptors):
            os.close(descriptor)


def safe_staging_parent(directory=STAGING_PARENT):
    """Observe the proposed P1 parent, never create a staging directory."""
    if (not directory.startswith('/') or os.path.normpath(directory) != directory or
            any(part in ('', '.', '..') for part in directory.split('/')[1:])):
        raise ValueError('invalid_directory')
    descriptors = []
    try:
        fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        descriptors.append(fd)
        for component in directory.split('/')[1:]:
            fd = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                         dir_fd=fd)
            descriptors.append(fd)
        info = os.fstat(fd)
        space = os.fstatvfs(fd)
        try:
            proposed = os.stat('posta-source-proof', dir_fd=fd, follow_symlinks=False)
            proposed_state = ({'value': _file_stat(proposed), 'reason': None}
                              if stat.S_ISDIR(proposed.st_mode)
                              else unknown('proposed_root_not_directory_or_symlink'))
        except FileNotFoundError:
            proposed_state = unknown('not_observed')
        except OSError:
            proposed_state = unknown('stat_unavailable')
        return {'value': {'parent': _file_stat(info),
                          'freeBytes': space.f_bavail * space.f_frsize,
                          'filesystemReadOnly': bool(space.f_flag & getattr(os, 'ST_RDONLY', 1)),
                          'proposedRoot': proposed_state}, 'reason': None}
    except FileNotFoundError:
        return unknown('ancestor_not_observed')
    except OSError:
        return unknown('ancestor_symlink_or_unavailable')
    finally:
        for descriptor in reversed(descriptors):
            os.close(descriptor)


def mount_identity(inventory, target=SOURCE):
    try:
        text = inventory.read_proc_text('/proc/self/mountinfo', 'utf-8')
        candidates = []
        for line in text.splitlines():
            left, sep, right = line.partition(' - ')
            a, b = left.split(), right.split()
            if not sep or len(a) < 6 or len(b) < 1:
                return unknown('mountinfo_invalid')
            point = re.sub(r'\\([0-7]{3})', lambda m: chr(int(m.group(1), 8)), a[4])
            if not SAFE_PATH.fullmatch(point):
                continue
            if target == point or target.startswith(point.rstrip('/') + '/') or point == '/':
                if (not a[0].isdigit() or not a[1].isdigit() or
                        not re.fullmatch(r'\d+:\d+', a[2]) or
                        not re.fullmatch(r'[A-Za-z0-9_.-]{1,64}', b[0])):
                    return unknown('mountinfo_invalid')
                candidates.append((len(point), {'mountId': int(a[0]), 'parentId': int(a[1]),
                    'device': a[2], 'mountPoint': point, 'filesystem': b[0],
                    'readOnly': 'ro' in a[5].split(',')}))
        if not candidates:
            return unknown('mount_not_observed')
        longest = max(n for n, _ in candidates)
        selected = [v for n, v in candidates if n == longest]
        return {'value': selected[0], 'reason': None} if len(selected) == 1 else unknown('mount_ambiguous')
    except (OSError, UnicodeError, ValueError):
        return unknown('mountinfo_unavailable')


def parse_container(raw, role, expected_id):
    try:
        value = json.loads(raw)
        if type(value) is not dict or set(value) != {'id', 'imageId', 'imageRef', 'pid', 'startedAt',
                'status', 'restart', 'project', 'service', 'workingDir', 'mounts'}:
            return unknown('inspect_shape')
        if (value['id'] != expected_id or value['project'] != PROJECT or value['service'] != role or
                value['workingDir'] != WORKDIR or not isinstance(value['pid'], int) or value['pid'] < 0 or
                not isinstance(value['status'], str) or not SAFE_STATE.fullmatch(value['status']) or
                not isinstance(value['restart'], str) or value['restart'] not in
                    ('', 'no', 'always', 'unless-stopped', 'on-failure') or
                not isinstance(value['startedAt'], str) or len(value['startedAt']) > 64 or
                not isinstance(value['imageId'], str) or not re.fullmatch(r'sha256:[a-f0-9]{64}', value['imageId']) or
                not isinstance(value['imageRef'], str) or not SAFE_REF.fullmatch(value['imageRef']) or
                type(value['mounts']) is not list or len(value['mounts']) > 8):
            return unknown('inspect_invalid')
        mounts = []
        for item in value['mounts']:
            if type(item) is not dict:
                return unknown('mount_shape')
            source, dest = item.get('Source'), item.get('Destination')
            if not isinstance(source, str) or not isinstance(dest, str):
                return unknown('mount_shape')
            if source == '/opt/posta/data' or dest == '/app/data':
                if not SAFE_PATH.fullmatch(source) or not SAFE_PATH.fullmatch(dest) or type(item.get('RW')) is not bool:
                    return unknown('database_mount_invalid')
                kind = item.get('Type')
                if kind not in ('bind', 'volume', 'tmpfs'):
                    return unknown('database_mount_invalid')
                mounts.append({'type': kind, 'source': source, 'destination': dest, 'rw': item['RW']})
        return {'value': {'id': value['id'], 'imageId': value['imageId'], 'imageRef': value['imageRef'],
                'pid': value['pid'], 'startedAt': value['startedAt'], 'status': value['status'],
                'restart': value['restart'], 'databaseMounts': mounts},
                'reason': None if role != 'app' or len(mounts) == 1 else 'database_mount_not_unique'}
    except (ValueError, TypeError, UnicodeError):
        return unknown('inspect_invalid')


def container(inventory, role):
    args = [*DOCKER, 'ps', '-aq', '--no-trunc', '--filter',
            f'label=com.docker.compose.project.working_dir={WORKDIR}',
            '--filter', f'label=com.docker.compose.service={role}',
            '--filter', f'label=com.docker.compose.project={PROJECT}']
    listed = inventory.query(args, timeout=8, output_limit=4096)
    if listed['reason']:
        return listed
    ids = listed['value'].splitlines()
    if len(ids) != 1 or not HEX64.fullmatch(ids[0]):
        return unknown('full_container_id_not_unique')
    inspected = inventory.query([*DOCKER, 'inspect', '--type', 'container', '--format', INSPECT_FORMAT, ids[0]],
                                timeout=8, output_limit=65536)
    if inspected['reason']:
        return inspected
    mounts = inventory.query([*DOCKER, 'inspect', '--type', 'container', '--format', MOUNT_FORMAT, ids[0]],
                             timeout=8, output_limit=8192)
    if mounts['reason']:
        return mounts
    try:
        metadata = json.loads(inspected['value'])
        if type(metadata) is not dict or 'mounts' in metadata:
            return unknown('inspect_shape')
        metadata['mounts'] = [json.loads(line) for line in mounts['value'].splitlines() if line]
        return parse_container(json.dumps(metadata), role, ids[0])
    except (ValueError, TypeError):
        return unknown('inspect_invalid')


def docker_version(inventory):
    raw = inventory.query([*DOCKER, 'version', '--format', '{{.Client.Version}}|{{.Server.Version}}'],
                          timeout=8, output_limit=256)
    if raw['reason']:
        return raw
    value = raw['value'].strip().split('|')
    if len(value) != 2 or any(not re.fullmatch(r'[0-9A-Za-z.+_-]{1,64}', x) for x in value):
        return unknown('docker_version_invalid')
    return {'value': {'client': value[0], 'server': value[1]}, 'reason': None}


def _safe_unit_path(value):
    return value if value == '' or SAFE_PATH.fullmatch(value) else None


def parse_unit(raw, properties=PROPERTIES):
    values = {}
    for line in raw.splitlines():
        key, sep, value = line.partition('=')
        if not sep or key not in properties or key in values:
            return unknown('unit_response_invalid')
        values[key] = value
    if set(values) != set(properties):
        return unknown('unit_response_incomplete')
    for key in ('LoadState', 'ActiveState', 'SubState', 'NeedDaemonReload', 'Restart'):
        if key not in values:
            continue
        if values[key] and not SAFE_STATE.fullmatch(values[key]):
            return unknown('unit_response_invalid')
    if ((('MainPID' in values) and not values['MainPID'].isdigit()) or
            _safe_unit_path(values.get('ControlGroup', '')) is None or
            _safe_unit_path(values['FragmentPath']) is None):
        return unknown('unit_response_invalid')
    drops = values['DropInPaths'].split() if values['DropInPaths'] else []
    if len(drops) > 8 or any(_safe_unit_path(x) is None for x in drops):
        return unknown('unit_dropin_limit')
    dependencies = {}
    for key in DEPENDENCIES:
        tokens = values[key].split()
        if len(tokens) > 32 or any(not UNIT_NAME.fullmatch(token) for token in tokens):
            return unknown('unit_dependency_limit_or_invalid')
        dependencies[key] = tokens
    return {'value': {'load': values['LoadState'], 'active': values['ActiveState'],
            'sub': values['SubState'], 'pid': int(values['MainPID']) if 'MainPID' in values else None,
            'cgroup': values.get('ControlGroup'), 'fragmentPath': values['FragmentPath'],
            'dropInPaths': drops, 'restart': values.get('Restart'),
            'needDaemonReload': values['NeedDaemonReload'], 'dependencies': dependencies}, 'reason': None}


def units(inventory):
    result = {}
    for unit in UNITS:
        properties = PROPERTIES if unit.endswith('.service') else NON_SERVICE_PROPERTIES
        command = ['/usr/bin/systemctl', '--system', '--no-pager', 'show', '--all',
                   '--property=' + ','.join(properties), unit]
        raw = inventory.query(command, timeout=4, output_limit=8192)
        result[unit] = raw if raw['reason'] else parse_unit(raw['value'], properties)
    return result


def _container_descendants(rows, roots):
    related = set(roots)
    for _ in range(64):
        new = related | {r['pid'] for r in rows if r['ppid'] in related}
        if new == related:
            break
        related = new
    return related


def process_extras(inventory, pid, expected_start_tick):
    """Read only fixed /proc metadata for a selected PID; emit no raw path."""
    base = f'/proc/{pid}'
    try:
        if inventory._process_start_tick(Path(base)) != expected_start_tick:
            return unknown('process_identity_changed')
    except (OSError, UnicodeError, ValueError):
        return unknown('process_identity_unavailable')
    try:
        status = inventory.read_proc_text(base + '/status', 'utf-8')
        kernel_thread = bool(re.search(r'^Kthread:\s*1\s*$', status, re.MULTILINE))
    except (OSError, UnicodeError, ValueError):
        kernel_thread = False
    try:
        os.readlink(base + '/exe')
        executable = 'observed'
    except FileNotFoundError:
        executable = 'kernel_thread' if kernel_thread else 'missing_or_exited'
    except PermissionError:
        executable = 'access_denied'
    except OSError:
        executable = 'unavailable'
    namespaces = {}
    for name in ('net', 'mnt', 'pid'):
        try:
            value = os.readlink(base + '/ns/' + name)
            match = re.fullmatch(name + r':\[(\d+)\]', value)
            namespaces[name] = match.group(1) if match else None
        except OSError:
            namespaces[name] = None
    try:
        cgroup = inventory.read_proc_text(base + '/cgroup', 'utf-8')
        cgroup_digest = hashlib.sha256(cgroup.encode()).hexdigest()
    except (OSError, UnicodeError, ValueError):
        cgroup_digest = None
    try:
        if inventory._process_start_tick(Path(base)) != expected_start_tick:
            return unknown('process_identity_changed')
    except (OSError, UnicodeError, ValueError):
        return unknown('process_identity_unavailable')
    return {'value': {'executableObservation': executable, 'namespaceIds': namespaces,
                      'cgroupSha256': cgroup_digest}, 'reason': None}


def selected_processes(inventory, raw, roots):
    rows = raw.get('value')
    if not isinstance(rows, list):
        return {'rows': [], 'observedRecords': None, 'visibilityReason': raw.get('reason'),
                'completeHostInventory': False}
    related = _container_descendants(rows, roots)
    selected = sorted((r for r in rows if r['pid'] in related or r['matching_fds']),
                      key=lambda r: (not bool(r['matching_fds']), r['pid']))
    output = []
    for row in selected[:MAX_ROWS]:
        matches = {label: sum(x['resource'] == label for x in row['matching_fds'])
                   for label in ('database', 'wal', 'shm')}
        output.append({'pid': row['pid'], 'startTick': row['start_tick'], 'ppid': row['ppid'],
            'uid': row['uid'], 'gid': row['gid'], 'class': row['executable_class'],
            'networkNamespace': row['network_namespace'], 'databaseFdCounts': matches,
            'containerDescendant': row['pid'] in related,
            'procMetadata': process_extras(inventory, row['pid'], row['start_tick']) if inventory is not None else None})
    return {'rows': output, 'observedRecords': len(rows), 'observedRelevantRecords': len(selected),
            'omittedRelevantRecords': max(0, len(selected) - len(output)),
            'omittedDatabaseMatchRecords': sum(bool(r['matching_fds']) for r in selected[MAX_ROWS:]),
            'unavailableObservations': raw.get('unavailable_observations'),
            'unavailableByKind': raw.get('unavailable_by_kind'),
            'visibilityReason': raw.get('reason'), 'completeHostInventory': False}


def _sha256_file(path, max_bytes=200_000_000):
    try:
        with open(path, 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > max_bytes:
                return unknown('executable_not_regular_or_over_limit')
            digest = hashlib.sha256()
            remaining = max_bytes + 1
            while remaining:
                chunk = stream.read(min(1024 * 1024, remaining))
                if not chunk:
                    break
                digest.update(chunk)
                remaining -= len(chunk)
            after = os.fstat(stream.fileno())
            if (remaining == 0 or
                    (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns) !=
                    (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns)):
                return unknown('executable_changed_or_over_limit')
            return {'value': digest.hexdigest(), 'reason': None}
    except OSError:
        return unknown('executable_unavailable')


def runtime_versions(processes, inventory):
    python = {'version': '.'.join(str(x) for x in sys.version_info[:3]),
              'executableSha256': _sha256_file(sys.executable)}
    try:
        import _sqlite3
        import sqlite3  # Library metadata only: no connection and no database open.
        python['sqliteLibraryVersion'] = {'value': sqlite3.sqlite_version, 'reason': None}
        python['sqliteModuleSha256'] = _sha256_file(_sqlite3.__file__)
    except ImportError:
        python['sqliteLibraryVersion'] = unknown('sqlite_library_unavailable')
        python['sqliteModuleSha256'] = unknown('sqlite_library_unavailable')
    nodes = [r for r in processes['rows'] if r['class'] == 'node' and
             any(r['databaseFdCounts'].values())]
    node_hash = unknown('node_owner_not_unique_or_unobserved')
    if len(nodes) == 1:
        node_pid = nodes[0]['pid']
        try:
            before = inventory._process_start_tick(Path(f'/proc/{node_pid}'))
            if before == nodes[0]['startTick']:
                observed = _sha256_file(f'/proc/{node_pid}/exe')
                after = inventory._process_start_tick(Path(f'/proc/{node_pid}'))
                node_hash = observed if after == before else unknown('process_identity_changed')
            else:
                node_hash = unknown('process_identity_changed')
        except (OSError, UnicodeError, ValueError):
            node_hash = unknown('process_identity_unavailable')
    node = {'version': unknown('not_observed_without_extra_process_execution'),
            'executableSha256': node_hash}
    return {'python': python, 'node': node}


def _same_source(before, after):
    return (before.get('reason') is None and after.get('reason') is None and
            before['value']['chain'] == after['value']['chain'] and
            before['value']['files'] == after['value']['files'])


def collect(inventory):
    before, identities = safe_source_paths()
    boot_before = inventory.boot_identity('/proc')
    app, proxy = container(inventory, 'app'), container(inventory, 'caddy')
    docker_runtime = docker_version(inventory)
    systemd = units(inventory)
    roots = {x['value']['pid'] for x in (app, proxy) if isinstance(x.get('value'), dict) and x['value']['pid'] > 0}
    raw = inventory.process_inventory('/proc', identities)
    processes = selected_processes(inventory, raw, roots)
    app_after, proxy_after = container(inventory, 'app'), container(inventory, 'caddy')
    containers_stable = app == app_after and proxy == proxy_after and all(
        x.get('reason') is None for x in (app, proxy))
    boot_after = inventory.boot_identity('/proc')
    after, _ = safe_source_paths()
    stable = (_same_source(before, after) and containers_stable and boot_before == boot_after and
              boot_before.get('reason') is None)
    if not stable:
        processes = {'rows': [], 'observedRecords': None, 'visibilityReason': 'source_or_boot_changed',
                     'completeHostInventory': False}
    mount = mount_identity(inventory) if before.get('reason') is None else unknown('source_ancestor_unavailable')
    public = safe_public_paths()
    staging = safe_staging_parent()
    staging_mount = mount_identity(inventory, STAGING_PARENT) if staging.get('reason') is None else unknown('staging_parent_unavailable')
    result = {'protocol': 'POSTA_SOURCE_P0_METADATA_V1', 'checkedAtUnix': int(time.time()),
              'ready': False, 'p1ScopeClosed': False, 'migrationSourceEligible': False,
              'identityStableDuringObservation': stable, 'containerIdentityStable': containers_stable,
              'bootIdentity': boot_after,
              'sourcePaths': before, 'publicSelectionPaths': public, 'mount': mount,
              'stagingParent': staging, 'stagingMount': staging_mount,
              'containers': {'app': app, 'caddy': proxy},
              'dockerVersion': docker_runtime,
              'units': systemd, 'processes': processes, 'runtimes': runtime_versions(processes, inventory),
              'limits': {'stdoutBytes': MAX_STDOUT, 'processRows': MAX_ROWS,
                         'processScanSeconds': inventory.PROCESS_SCAN_SECONDS,
                         'sourceFilesRead': False, 'sqliteOpened': False,
                         'environmentRead': False, 'serviceChanged': False}}
    render_stdout(result)
    return result
