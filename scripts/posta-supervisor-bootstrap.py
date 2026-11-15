#!/usr/bin/env python3
"""Closed candidate bootstrap for one systemd identity, not an admission gate.

It marks the fixed installation dirty and terminates unexpected members of its
own child cgroup. It does not start a coordinator, mount or open a database,
clear that record or grant ACK.
The host, kernel, Python runtime libraries and administrators remain trusted.
The interpreter executable, supervisor sources and role scripts are measured
against root-owned manifests before a role is accepted.
"""
import importlib.util
import importlib.machinery
import hashlib
import json
import os
import pwd
import re
import subprocess
import stat
import sys
import time
import uuid
from pathlib import Path

UNIT = 'posta-coordinator-supervisor.service'
GROUP = '/system.slice/' + UNIT
CHILD_GROUP = Path('/sys/fs/cgroup' + GROUP + '/posta-generation')
GENERATION_SLICE = Path('/sys/fs/cgroup/system.slice/system-posta.slice')
ALLOWED_GENERATION_UNITS = (
    'posta-coordinator.service',
    'posta-receiver.service',
    'posta-worker.service',
)
ROLE_UNIT_IDENTITY = {
    'posta-coordinator.service': ('posta-coordinator', 'posta-channel'),
    'posta-receiver.service': ('posta-receiver', 'posta-channel'),
    'posta-worker.service': ('posta-worker', 'posta-channel'),
}
_ROLE_SANDBOX_PROPERTIES = (
    'UMask',
    'CapabilityBoundingSet',
    'ReadWritePaths',
    'InaccessiblePaths',
    'PrivateTmp',
    'PrivateDevices',
    'ProtectControlGroups',
    'PrivateNetwork',
    'ProtectHome',
    'ProtectSystem',
    'NoNewPrivileges',
    'RestrictAddressFamilies',
)
_ROLE_SANDBOX_COMMON = {
    'UMask': '0077',
    'CapabilityBoundingSet': '',
    'PrivateTmp': 'yes',
    'PrivateDevices': 'yes',
    'ProtectControlGroups': 'yes',
    'PrivateNetwork': 'yes',
    'ProtectHome': 'yes',
    'ProtectSystem': 'strict',
    'NoNewPrivileges': 'yes',
    'RestrictAddressFamilies': 'AF_UNIX',
}
_ROLE_DATA_PATHS = '/opt/posta/data /var/lib/posta-coordinator'
# Stable administrator-managed source path. It deliberately does not traverse
# the application's mutable `current` symlink.
_LEDGER_PARTS = ('opt', 'posta-supervisor', 'lib', 'posta_generation_ledger.py')
_ROLE_POLICY_PARTS = ('opt', 'posta-supervisor', 'lib', 'posta-role-policy.json')
_INTEGRITY_PARTS = ('opt', 'posta-supervisor', 'lib', 'posta-supervisor-integrity.json')
_SUPERVISOR_SOURCES = (
    '/opt/posta-supervisor/lib/posta-supervisor-allowlisted.py',
    '/opt/posta-supervisor/lib/posta-supervisor-bootstrap.py',
    '/opt/posta-supervisor/lib/posta_generation_ledger.py',
)
_OWNER = 0
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_ROLE_POLICY_LIMIT = 65536
_ROLE_ARTIFACT_LIMIT = 16 * 1024 * 1024
_ROLE_ARTIFACT_MAX = 16
_SERVICE_HOOKS = ('ExecStart', 'ExecCondition', 'ExecStartPre', 'ExecStartPost',
                  'ExecReload', 'ExecStop', 'ExecStopPost')


def _check_protected(info, *, directory):
    expected = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
    if not expected or info.st_uid != _OWNER or info.st_mode & 0o022 or (not directory and info.st_nlink != 1):
        raise RuntimeError('supervisor unavailable')


def _open_ledger_from(root_fd):
    """Internal directory-fd seam; public bootstrap always starts at /."""
    fd = os.dup(root_fd)
    try:
        _check_protected(os.fstat(fd), directory=True)
        for part in _LEDGER_PARTS[:-1]:
            child = os.open(part, _DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
            _check_protected(os.fstat(fd), directory=True)
        # A corrupt or substituted FIFO must fail validation instead of
        # blocking the supervisor before it can report an unsafe startup.
        source = os.open(_LEDGER_PARTS[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=fd)
        try:
            _check_protected(os.fstat(source), directory=False)
            return source
        except BaseException:
            os.close(source)
            raise
    finally:
        os.close(fd)


def _open_protected_file_from(root_fd, parts):
    """Open one root-protected regular file through a pinned directory chain."""
    if not isinstance(parts, tuple) or not parts or any(not re.fullmatch(r'[A-Za-z0-9._-]+', part) for part in parts):
        raise RuntimeError('supervisor unavailable')
    fd = os.dup(root_fd)
    try:
        _check_protected(os.fstat(fd), directory=True)
        for part in parts[:-1]:
            child = os.open(part, _DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
            _check_protected(os.fstat(fd), directory=True)
        source = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=fd)
        try:
            _check_protected(os.fstat(source), directory=False)
            return source
        except BaseException:
            os.close(source)
            raise
    finally:
        os.close(fd)


def _strict_json_object_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate key')
        result[key] = value
    return result


def _read_stable_digest(fd, *, limit=_ROLE_ARTIFACT_LIMIT):
    """Hash one already-protected descriptor and reject concurrent changes."""
    before = os.fstat(fd)
    if before.st_size < 1 or before.st_size > limit:
        raise RuntimeError('supervisor unavailable')
    digest = hashlib.sha256()
    total = 0
    while total <= limit:
        chunk = os.read(fd, min(65536, limit + 1 - total))
        if not chunk:
            break
        total += len(chunk)
        digest.update(chunk)
    after = os.fstat(fd)
    fields = ('st_dev', 'st_ino', 'st_uid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
    if (total != before.st_size or total > limit or
            any(getattr(before, name) != getattr(after, name) for name in fields)):
        raise RuntimeError('supervisor unavailable')
    return digest.hexdigest()


def _validate_integrity_manifest(payload):
    if (not isinstance(payload, dict) or set(payload) != {'version', 'interpreter', 'sources'} or
            payload['version'] != 1):
        raise RuntimeError('supervisor unavailable')
    interpreter = payload['interpreter']
    if not isinstance(interpreter, dict) or set(interpreter) != {'path', 'sha256'}:
        raise RuntimeError('supervisor unavailable')
    sources = payload['sources']
    if not isinstance(sources, dict) or set(sources) != set(_SUPERVISOR_SOURCES):
        raise RuntimeError('supervisor unavailable')
    checked = {}
    for path, digest in ((interpreter['path'], interpreter['sha256']), *sources.items()):
        parts = path[1:].split('/') if isinstance(path, str) and path.startswith('/') else []
        if (not isinstance(path, str) or os.path.normpath(path) != path or not parts or
                any(not re.fullmatch(r'[A-Za-z0-9._-]+', part) for part in parts) or
                not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest) or
                digest == '0' * 64):
            raise RuntimeError('supervisor unavailable')
        checked[path] = digest
    return {
        'interpreter': {'path': interpreter['path'], 'sha256': interpreter['sha256']},
        'sources': {path: checked[path] for path in _SUPERVISOR_SOURCES},
    }


def _load_integrity_manifest_from(root_fd):
    fd = _open_protected_file_from(root_fd, _INTEGRITY_PARTS)
    try:
        before = os.fstat(fd)
        if before.st_size < 2 or before.st_size > _ROLE_POLICY_LIMIT:
            raise RuntimeError('supervisor unavailable')
        data = os.read(fd, _ROLE_POLICY_LIMIT + 1)
        after = os.fstat(fd)
        fields = ('st_dev', 'st_ino', 'st_uid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        if (len(data) != before.st_size or len(data) > _ROLE_POLICY_LIMIT or
                any(getattr(before, name) != getattr(after, name) for name in fields)):
            raise RuntimeError('supervisor unavailable')
        return _validate_integrity_manifest(
            json.loads(data.decode('utf-8'), object_pairs_hook=_strict_json_object_pairs))
    except (OSError, UnicodeError, ValueError, TypeError):
        raise RuntimeError('supervisor unavailable') from None
    finally:
        os.close(fd)


def _verify_supervisor_chain_from(root_fd):
    manifest = _load_integrity_manifest_from(root_fd)
    artifacts = dict(manifest['sources'])
    artifacts[manifest['interpreter']['path']] = manifest['interpreter']['sha256']
    for path, expected in sorted(artifacts.items()):
        fd = _open_protected_file_from(root_fd, tuple(path[1:].split('/')))
        try:
            if _read_stable_digest(fd) != expected:
                raise RuntimeError('supervisor unavailable')
        finally:
            os.close(fd)
    return manifest


def _verify_supervisor_chain():
    root_fd = os.open('/', _DIR_FLAGS)
    try:
        return _verify_supervisor_chain_from(root_fd)
    finally:
        os.close(root_fd)


def _validate_role_policy(payload):
    """Return an immutable-shaped command policy or fail closed."""
    if (not isinstance(payload, dict) or set(payload) != {'version', 'units', 'artifacts', 'fragments'} or
            payload['version'] != 3):
        raise RuntimeError('supervisor unavailable')
    units = payload['units']
    if not isinstance(units, dict) or set(units) != set(ALLOWED_GENERATION_UNITS):
        raise RuntimeError('supervisor unavailable')
    validated = {}
    required_artifacts = set()
    for unit in ALLOWED_GENERATION_UNITS:
        hooks = units[unit]
        if not isinstance(hooks, dict) or set(hooks) != set(_SERVICE_HOOKS):
            raise RuntimeError('supervisor unavailable')
        checked_hooks = {}
        for hook in _SERVICE_HOOKS:
            entries = hooks[hook]
            if not isinstance(entries, list) or len(entries) > 4 or (hook == 'ExecStart' and len(entries) != 1):
                raise RuntimeError('supervisor unavailable')
            checked = []
            for entry in entries:
                if not isinstance(entry, dict) or set(entry) != {'path', 'argv', 'ignoreFailure'}:
                    raise RuntimeError('supervisor unavailable')
                path, argv, ignored = entry['path'], entry['argv'], entry['ignoreFailure']
                if (not isinstance(path, str) or not path.startswith('/') or os.path.normpath(path) != path or
                        not isinstance(argv, list) or not argv or len(argv) > 32 or argv[0] != path or
                        any(not isinstance(item, str) or not item or len(item.encode('utf-8')) > 4096 for item in argv) or
                        ignored is not False):
                    raise RuntimeError('supervisor unavailable')
                for item in (path, *argv[1:]):
                    if item.startswith('/opt/'):
                        required_artifacts.add(item)
                checked.append((path, tuple(argv), False))
            checked_hooks[hook] = tuple(checked)
        validated[unit] = checked_hooks
    artifacts = payload['artifacts']
    if (not isinstance(artifacts, dict) or not 1 <= len(artifacts) <= _ROLE_ARTIFACT_MAX or
            set(artifacts) != required_artifacts):
        raise RuntimeError('supervisor unavailable')
    checked_artifacts = {}
    for path, digest in artifacts.items():
        parts = path[1:].split('/') if isinstance(path, str) and path.startswith('/') else []
        if (not isinstance(path, str) or os.path.normpath(path) != path or not parts or
                any(not re.fullmatch(r'[A-Za-z0-9._-]+', part) for part in parts) or
                not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest) or
                digest == '0' * 64):
            raise RuntimeError('supervisor unavailable')
        checked_artifacts[path] = digest
    fragments = payload['fragments']
    if not isinstance(fragments, dict) or set(fragments) != set(ALLOWED_GENERATION_UNITS):
        raise RuntimeError('supervisor unavailable')
    checked_fragments = {}
    for unit, digest in fragments.items():
        if (not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest) or
                digest == '0' * 64):
            raise RuntimeError('supervisor unavailable')
        checked_fragments[unit] = digest
    return {'units': validated, 'artifacts': checked_artifacts, 'fragments': checked_fragments}


def _verify_role_artifacts_from(root_fd, artifacts):
    """Hash exact protected role scripts through pinned descriptors."""
    if not isinstance(artifacts, dict) or not artifacts:
        raise RuntimeError('supervisor unavailable')
    for path, expected in sorted(artifacts.items()):
        parts = tuple(path[1:].split('/'))
        fd = _open_protected_file_from(root_fd, parts)
        try:
            if _read_stable_digest(fd) != expected:
                raise RuntimeError('supervisor unavailable')
        finally:
            os.close(fd)
    return True


def _verify_role_artifacts(artifacts):
    root_fd = os.open('/', _DIR_FLAGS)
    try:
        return _verify_role_artifacts_from(root_fd, artifacts)
    finally:
        os.close(root_fd)


def _verify_role_fragments_from(root_fd, fragments):
    """Hash each fixed systemd fragment without accepting a policy path."""
    if not isinstance(fragments, dict) or set(fragments) != set(ALLOWED_GENERATION_UNITS):
        raise RuntimeError('supervisor unavailable')
    for unit in ALLOWED_GENERATION_UNITS:
        expected = fragments[unit]
        if (not isinstance(expected, str) or not re.fullmatch(r'[0-9a-f]{64}', expected) or
                expected == '0' * 64):
            raise RuntimeError('supervisor unavailable')
        fd = _open_protected_file_from(root_fd, ('etc', 'systemd', 'system', unit))
        try:
            if _read_stable_digest(fd) != expected:
                raise RuntimeError('supervisor unavailable')
        finally:
            os.close(fd)
    return True


def _verify_role_fragments(fragments):
    root_fd = os.open('/', _DIR_FLAGS)
    try:
        return _verify_role_fragments_from(root_fd, fragments)
    finally:
        os.close(root_fd)


def _load_role_policy():
    """Load the administrator-owned allowlist without following path links."""
    root_fd = os.open('/', _DIR_FLAGS)
    try:
        fd = _open_protected_file_from(root_fd, _ROLE_POLICY_PARTS)
    finally:
        os.close(root_fd)
    try:
        before = os.fstat(fd)
        if before.st_size < 2 or before.st_size > _ROLE_POLICY_LIMIT:
            raise RuntimeError('supervisor unavailable')
        chunks, remaining = [], _ROLE_POLICY_LIMIT + 1
        while remaining:
            chunk = os.read(fd, min(16384, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        data = b''.join(chunks)
        after = os.fstat(fd)
        fields = ('st_dev', 'st_ino', 'st_uid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        if len(data) != before.st_size or any(getattr(before, name) != getattr(after, name) for name in fields):
            raise RuntimeError('supervisor unavailable')
        payload = json.loads(data.decode('utf-8'), object_pairs_hook=_strict_json_object_pairs)
        policy = _validate_role_policy(payload)
        _verify_supervisor_chain()
        _verify_role_artifacts(policy['artifacts'])
        _verify_role_fragments(policy['fragments'])
        return policy, hashlib.sha256(data).hexdigest()
    except (OSError, UnicodeError, ValueError, TypeError):
        raise RuntimeError('supervisor unavailable') from None
    finally:
        os.close(fd)


def _effective_role_commands(unit):
    """Read the command arrays actually loaded by systemd over its local D-Bus."""
    if unit not in ALLOWED_GENERATION_UNITS:
        raise RuntimeError('supervisor unavailable')
    suffix = ''.join(ch if ch.isascii() and ch.isalnum() else f'_{ord(ch):02x}' for ch in unit)
    result = subprocess.run(['/usr/bin/busctl', '--system', '--json=short', 'get-property',
        'org.freedesktop.systemd1', '/org/freedesktop/systemd1/unit/' + suffix,
        'org.freedesktop.systemd1.Service', *_SERVICE_HOOKS], check=True, capture_output=True,
        text=True, timeout=10, env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}).stdout.splitlines()
    if len(result) != len(_SERVICE_HOOKS):
        raise RuntimeError('supervisor unavailable')
    observed = {}
    try:
        for hook, line in zip(_SERVICE_HOOKS, result):
            value = json.loads(line, object_pairs_hook=_strict_json_object_pairs)
            if not isinstance(value, dict) or value.get('type') != 'a(sasbttttuii)' or set(value) != {'type', 'data'}:
                raise RuntimeError('supervisor unavailable')
            entries = value['data']
            if not isinstance(entries, list) or len(entries) > 4:
                raise RuntimeError('supervisor unavailable')
            checked = []
            for entry in entries:
                if (not isinstance(entry, list) or len(entry) != 10 or not isinstance(entry[0], str) or
                        not isinstance(entry[1], list) or not all(isinstance(item, str) for item in entry[1]) or
                        entry[2] is not False):
                    raise RuntimeError('supervisor unavailable')
                checked.append((entry[0], tuple(entry[1]), False))
            observed[hook] = tuple(checked)
    except (ValueError, TypeError):
        raise RuntimeError('supervisor unavailable') from None
    return observed


def _open_ledger():
    """Root-owned path checks are not an independent code-signing pin."""
    fd = os.open('/', _DIR_FLAGS)
    try:
        return _open_ledger_from(fd)
    finally:
        os.close(fd)


def _load_ledger():
    manifest = _verify_supervisor_chain()
    fd = _open_ledger()
    try:
        before = os.fstat(fd)
        if _read_stable_digest(fd) != manifest['sources']['/opt/posta-supervisor/lib/posta_generation_ledger.py']:
            raise RuntimeError('supervisor unavailable')
        os.lseek(fd, 0, os.SEEK_SET)
        # Import through the already-open file description. Reopening the
        # original pathname after checking it would reintroduce a swap race.
        loader = importlib.machinery.SourceFileLoader('posta_generation_ledger', f'/proc/self/fd/{fd}')
        spec = importlib.util.spec_from_loader(loader.name, loader)
        if spec is None:
            raise RuntimeError('supervisor unavailable')
        ledger = importlib.util.module_from_spec(spec)
        # Compile from the pinned descriptor, then verify the source metadata
        # before running any module code. Privileged/root mutation and runtime
        # libraries remain outside this check's trust boundary.
        code = loader.get_code(loader.name)
        if code is None:
            raise RuntimeError('supervisor unavailable')
        after = os.fstat(fd)
        fields = ('st_dev', 'st_ino', 'st_uid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        if any(getattr(before, name) != getattr(after, name) for name in fields):
            raise RuntimeError('supervisor unavailable')
        exec(code, ledger.__dict__)  # fixed root-protected source, not user input
        return ledger
    finally:
        os.close(fd)


def identity(*, stopping=False):
    if sys.platform != 'linux' or os.geteuid() != 0:
        raise RuntimeError('supervisor unavailable')
    value = subprocess.run(['/usr/bin/systemctl', '--system', 'show', '--all',
        '--property=MainPID,ControlGroup,InvocationID,ActiveState,Delegate,Restart', UNIT],
        check=True, capture_output=True, text=True, timeout=10,
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}).stdout
    lines = value.splitlines()
    if any('=' not in line for line in lines):
        raise RuntimeError('supervisor unavailable')
    props = dict(line.split('=', 1) for line in lines)
    if len(props) != len(lines) or set(props) != {'MainPID', 'ControlGroup', 'InvocationID', 'ActiveState', 'Delegate', 'Restart'}:
        raise RuntimeError('supervisor unavailable')
    invocation = props['InvocationID']
    if (props['MainPID'] != str(os.getpid()) or props['ControlGroup'] != GROUP or
            props['ActiveState'] not in (('active', 'activating', 'deactivating') if stopping else ('active', 'activating')) or props['Delegate'] != 'yes' or
            props['Restart'] != 'no' or not re.fullmatch(r'[0-9a-f]{32}', invocation) or
            os.environ.get('INVOCATION_ID') != invocation):
        raise RuntimeError('supervisor unavailable')
    memberships = Path('/proc/self/cgroup').read_text(encoding='ascii').splitlines()
    if memberships.count('0::' + GROUP) != 1:
        raise RuntimeError('supervisor unavailable')
    boot = Path('/proc/sys/kernel/random/boot_id').read_text(encoding='ascii').strip()
    if str(uuid.UUID(boot)) != boot:
        raise RuntimeError('supervisor unavailable')
    return (boot, invocation, props['MainPID'], props['ControlGroup'])


def prepare(generation=None):
    before = identity()
    ledger = _load_ledger()
    if identity() != before:
        raise RuntimeError('supervisor unavailable')
    result = ledger.record_generation(generation if generation is not None else str(uuid.uuid4()), before[1])
    # A changed identity after the write remains dirty and requires recovery.
    if identity() != before or result != {'recorded': True, 'admission': False, 'ack': False}:
        raise RuntimeError('supervisor unavailable')
    return {'recorded': True, 'admission': False, 'ack': False}


def _parse_populated(text):
    if len(text.encode('ascii')) > 4096:
        raise RuntimeError('supervisor unavailable')
    lines = [line.split() for line in text.splitlines()]
    if any(len(line) != 2 for line in lines) or len({line[0] for line in lines}) != len(lines):
        raise RuntimeError('supervisor unavailable')
    value = dict(lines).get('populated')
    if value not in ('0', '1'):
        raise RuntimeError('supervisor unavailable')
    return value == '1'


def _parse_cgroup_processes(text):
    """Return the exact process set observed in one role cgroup.

    ``cgroup.events`` only reports whether a group is populated.  A valid
    MainPID can therefore hide an additional process in the same unit.  The
    supervisor treats an empty, duplicate, malformed or oversized process
    snapshot as uncertain instead of accepting the named MainPID alone.
    """
    if not isinstance(text, str) or len(text.encode('ascii')) > 4096:
        raise RuntimeError('supervisor unavailable')
    lines = text.splitlines()
    if not lines or any(not re.fullmatch(r'[1-9][0-9]*', line) for line in lines):
        raise RuntimeError('supervisor unavailable')
    values = tuple(int(line, 10) for line in lines)
    if any(value <= 1 for value in values) or len(set(values)) != len(values):
        raise RuntimeError('supervisor unavailable')
    return frozenset(values)


def _parse_proc_uids(text):
    """Read the four kernel UID identities from one bounded proc status."""
    if not isinstance(text, str) or len(text.encode('ascii')) > 65536:
        raise RuntimeError('supervisor unavailable')
    matches = [line for line in text.splitlines() if line.startswith('Uid:')]
    if len(matches) != 1:
        raise RuntimeError('supervisor unavailable')
    fields = matches[0].split()
    if len(fields) != 5 or fields[0] != 'Uid:' or any(not re.fullmatch(r'(?:0|[1-9][0-9]*)', value) for value in fields[1:]):
        raise RuntimeError('supervisor unavailable')
    values = tuple(int(value, 10) for value in fields[1:])
    if any(value < 0 or value > 2 ** 32 - 1 for value in values):
        raise RuntimeError('supervisor unavailable')
    return values


def _read_proc_leaf(process_fd, name, *, limit=65536):
    """Read one fixed proc leaf through an already pinned process directory."""
    if name not in ('status', 'cgroup') or not isinstance(limit, int) or isinstance(limit, bool) or limit < 1:
        raise RuntimeError('supervisor unavailable')
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=process_fd)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise RuntimeError('supervisor unavailable')
        data = os.read(fd, limit + 1)
        if len(data) > limit:
            raise RuntimeError('supervisor unavailable')
        return data.decode('ascii')
    finally:
        os.close(fd)


def _verify_host_role_processes(expected, *, proc_root=Path('/proc'), user_lookup=pwd.getpwnam):
    """Reject a role UID process outside its one observed systemd cgroup.

    This is a host-wide periodic observation, not a kernel-enforced UID fence.
    Root, a process created between scans and an already issued external call
    remain outside the guarantee.
    """
    if (not isinstance(expected, dict) or not set(expected).issubset(ALLOWED_GENERATION_UNITS) or
            not callable(user_lookup)):
        raise RuntimeError('supervisor unavailable')
    role_uids = {}
    expected_by_uid = {}
    try:
        for unit in ALLOWED_GENERATION_UNITS:
            user = ROLE_UNIT_IDENTITY[unit][0]
            entry = user_lookup(user)
            uid = entry.pw_uid
            if not isinstance(uid, int) or isinstance(uid, bool) or uid <= 0 or uid > 2 ** 32 - 1 or uid in role_uids:
                raise RuntimeError('supervisor unavailable')
            role_uids[uid] = unit
            value = expected.get(unit)
            if value is not None:
                if (not isinstance(value, tuple) or len(value) != 2 or
                        not isinstance(value[0], int) or isinstance(value[0], bool) or value[0] <= 1 or
                        value[1] != '/system.slice/system-posta.slice/' + unit):
                    raise RuntimeError('supervisor unavailable')
                expected_by_uid[uid] = value
    except (KeyError, AttributeError, TypeError, ValueError):
        raise RuntimeError('supervisor unavailable') from None

    proc_fd = os.open(proc_root, _DIR_FLAGS)
    try:
        root_info = os.fstat(proc_fd)
        if not stat.S_ISDIR(root_info.st_mode):
            raise RuntimeError('supervisor unavailable')

        def scan():
            found = {}
            for name in os.listdir(proc_fd):
                if not re.fullmatch(r'[1-9][0-9]*', name):
                    continue
                pid = int(name, 10)
                if pid <= 1:
                    continue
                try:
                    process_fd = os.open(name, _DIR_FLAGS, dir_fd=proc_fd)
                except FileNotFoundError:
                    continue
                try:
                    opened = os.fstat(process_fd)
                    try:
                        uids = _parse_proc_uids(_read_proc_leaf(process_fd, 'status'))
                        cgroups = _read_proc_leaf(process_fd, 'cgroup').splitlines()
                        current = os.stat(name, dir_fd=proc_fd, follow_symlinks=False)
                    except FileNotFoundError:
                        # A process that disappeared while pinned cannot retain
                        # a live database descriptor. A reused PID is observed
                        # by the second complete scan.
                        continue
                    if (not stat.S_ISDIR(current.st_mode) or
                            (opened.st_dev, opened.st_ino) != (current.st_dev, current.st_ino)):
                        raise RuntimeError('supervisor unavailable')
                    matched = set(uids) & set(role_uids)
                    if not matched:
                        continue
                    if len(matched) != 1 or len(set(uids)) != 1:
                        raise RuntimeError('supervisor unavailable')
                    uid = next(iter(matched))
                    allowed = expected_by_uid.get(uid)
                    if (allowed is None or pid != allowed[0] or cgroups.count('0::' + allowed[1]) != 1 or uid in found):
                        raise RuntimeError('supervisor unavailable')
                    found[uid] = (pid, allowed[1])
                finally:
                    os.close(process_fd)
            if found != expected_by_uid:
                raise RuntimeError('supervisor unavailable')
            return found

        first = scan()
        second = scan()
        current_root = os.stat(proc_root, follow_symlinks=False)
        if first != second or (root_info.st_dev, root_info.st_ino) != (current_root.st_dev, current_root.st_ino):
            raise RuntimeError('supervisor unavailable')
        return True
    finally:
        os.close(proc_fd)


def _read_events(path, *, dir_fd=None):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=dir_fd)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise RuntimeError('supervisor unavailable')
        data = os.read(fd, 4097)
        if len(data) > 4096:
            raise RuntimeError('supervisor unavailable')
        return data.decode('ascii')
    finally:
        os.close(fd)


def _retire_group(group, expected_identity, *, timeout=10, missing_ok=False):
    """Terminate members of a fixed internal group, without clearing state.

    A successful observation covers this cgroup only. It does not establish
    that another cgroup, credentials or provider calls are fenced.
    """
    if identity(stopping=True) != expected_identity:
        raise RuntimeError('supervisor unavailable')
    if group not in (CHILD_GROUP, GENERATION_SLICE):
        raise RuntimeError('supervisor unavailable')
    try:
        group_fd = os.open(group, _DIR_FLAGS)
    except FileNotFoundError:
        if missing_ok:
            return False
        raise
    try:
        def assert_group_identity():
            opened = os.fstat(group_fd)
            current = os.stat(group, follow_symlinks=False)
            if (not stat.S_ISDIR(opened.st_mode) or not stat.S_ISDIR(current.st_mode) or
                    (opened.st_dev, opened.st_ino) != (current.st_dev, current.st_ino)):
                raise RuntimeError('supervisor unavailable')

        def populated():
            assert_group_identity()
            value = _parse_populated(_read_events('cgroup.events', dir_fd=group_fd))
            assert_group_identity()
            return value

        if not populated():
            if identity(stopping=True) != expected_identity:
                raise RuntimeError('supervisor unavailable')
            return False
        if identity(stopping=True) != expected_identity:
            raise RuntimeError('supervisor unavailable')
        assert_group_identity()
        fd = os.open('cgroup.kill', os.O_WRONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=group_fd)
        try:
            if os.write(fd, b'1') != 1:
                raise RuntimeError('supervisor unavailable')
        finally:
            os.close(fd)
        deadline = time.monotonic() + timeout
        while populated():
            if identity(stopping=True) != expected_identity or time.monotonic() >= deadline:
                raise RuntimeError('supervisor unavailable')
            time.sleep(.05)
        if identity(stopping=True) != expected_identity:
            raise RuntimeError('supervisor unavailable')
        return True
    finally:
        os.close(group_fd)


def _retire_child_group(expected_identity, *, timeout=10):
    return _retire_group(CHILD_GROUP, expected_identity, timeout=timeout)


def _retire_generation_slice(expected_identity, *, timeout=10, missing_ok=False):
    # This fixed slice is a separate systemd hierarchy, not a child of the
    # supervisor. Retirement alone does not prevent it from being restarted.
    return _retire_group(GENERATION_SLICE, expected_identity, timeout=timeout, missing_ok=missing_ok)


def _retire_slice_if_present(expected_identity):
    # Only absence on opening the slice itself is tolerated. A disappearance
    # during inspection or retirement is uncertain and remains a failure.
    return _retire_generation_slice(expected_identity, missing_ok=True)


def _retire_residual_child(before):
    # Only genuine absence is harmless. Never remove an existing group whose
    # creation was not observed in this invocation.
    try: os.stat(CHILD_GROUP, follow_symlinks=False)
    except FileNotFoundError: return False
    return _retire_child_group(before)


def _role_identity(unit, *, cgroup_processes, stopping=False, allow_starting=False, policy=None):
    """Validate one fixed generation role against systemd and procfs.

    This observes a process identity; it does not prove that the process still
    owns the database, an AWS credential or a live application protocol.
    """
    if unit not in ALLOWED_GENERATION_UNITS or sys.platform != 'linux' or os.geteuid() != 0:
        raise RuntimeError('supervisor unavailable')
    if (not isinstance(allow_starting, bool) or not isinstance(cgroup_processes, frozenset) or
            not cgroup_processes or any(not isinstance(value, int) or isinstance(value, bool) or value <= 1
                                        for value in cgroup_processes)):
        raise RuntimeError('supervisor unavailable')
    expected_user, expected_role_group = ROLE_UNIT_IDENTITY[unit]
    base_properties = ('MainPID', 'ControlPID', 'ControlGroup', 'InvocationID', 'ActiveState', 'Restart',
                       'LoadState', 'FragmentPath', 'DropInPaths', 'NeedDaemonReload', 'User', 'Group', 'Slice')
    value = subprocess.run(['/usr/bin/systemctl', '--system', 'show', '--all',
        '--property=' + ','.join((*base_properties, *_ROLE_SANDBOX_PROPERTIES)), unit],
        check=True, capture_output=True, text=True, timeout=10,
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}).stdout
    lines = value.splitlines()
    if any('=' not in line for line in lines):
        raise RuntimeError('supervisor unavailable')
    props = dict(line.split('=', 1) for line in lines)
    expected_group = '/system.slice/system-posta.slice/' + unit
    states = ('active', 'activating', 'deactivating') if stopping else ('active', 'activating')
    try:
        pid = int(props.get('MainPID', ''), 10)
        control_pid = int(props.get('ControlPID', ''), 10)
    except ValueError: raise RuntimeError('supervisor unavailable') from None
    expected_properties = set(base_properties) | set(_ROLE_SANDBOX_PROPERTIES)
    expected_sandbox = dict(_ROLE_SANDBOX_COMMON)
    if unit == 'posta-coordinator.service':
        expected_sandbox.update({'ReadWritePaths': _ROLE_DATA_PATHS, 'InaccessiblePaths': ''})
    else:
        expected_sandbox.update({'ReadWritePaths': '', 'InaccessiblePaths': _ROLE_DATA_PATHS})
    if (len(props) != len(lines) or set(props) != expected_properties or
            props['ControlGroup'] != expected_group or
            props['Restart'] != 'no' or props['LoadState'] != 'loaded' or
            props['FragmentPath'] != f'/etc/systemd/system/{unit}' or props['DropInPaths'] or
            props['NeedDaemonReload'] != 'no' or props['User'] != expected_user or
            props['Group'] != expected_role_group or props['Slice'] != 'system-posta.slice' or
            any(props[name] != expected for name, expected in expected_sandbox.items()) or
            not re.fullmatch(r'[0-9a-f]{32}', props['InvocationID'])):
        raise RuntimeError('supervisor unavailable')
    if policy is None:
        policy, _policy_digest = _load_role_policy()
    elif (not isinstance(policy, dict) or set(policy) != {'units', 'artifacts', 'fragments'} or
          not isinstance(policy.get('units'), dict) or set(policy['units']) != set(ALLOWED_GENERATION_UNITS)):
        raise RuntimeError('supervisor unavailable')
    if _effective_role_commands(unit) != policy['units'][unit]:
        raise RuntimeError('supervisor unavailable')
    # ExecStartPre belongs to the fixed unit cgroup while systemd still
    # reports MainPID=0. Accept that exact ControlPID only during the bounded
    # bootstrap window; it is not counted as a converged application role.
    if allow_starting and props['ActiveState'] == 'activating' and pid == 0 and control_pid > 1:
        if cgroup_processes != frozenset((control_pid,)):
            raise RuntimeError('supervisor unavailable')
        memberships = Path(f'/proc/{control_pid}/cgroup').read_text(encoding='ascii').splitlines()
        if memberships.count('0::' + expected_group) != 1:
            raise RuntimeError('supervisor unavailable')
        return None
    if pid <= 1 or control_pid != 0 or props['ActiveState'] not in states or cgroup_processes != frozenset((pid,)):
        raise RuntimeError('supervisor unavailable')
    memberships = Path(f'/proc/{pid}/cgroup').read_text(encoding='ascii').splitlines()
    if memberships.count('0::' + expected_group) != 1:
        raise RuntimeError('supervisor unavailable')
    return (unit, pid, props['InvocationID'], expected_group)


def _slice_directories(slice_fd):
    result = set()
    for name in os.listdir(slice_fd):
        info = os.stat(name, dir_fd=slice_fd, follow_symlinks=False)
        if stat.S_ISDIR(info.st_mode):
            result.add(name)
        elif not stat.S_ISREG(info.st_mode):
            raise RuntimeError('supervisor unavailable')
    return result


def inspect_allowlisted_generation(expected_identity, *, stopping=False, require_all=False):
    """Observe only the fixed systemd role cgroups in the generation slice.

    Missing or empty allowlisted role groups are acceptable because the
    supervisor starts before the roles. Any other child cgroup is a failure.
    """
    if not isinstance(require_all, bool) or identity(stopping=stopping) != expected_identity:
        raise RuntimeError('supervisor unavailable')
    slice_fd = os.open(GENERATION_SLICE, _DIR_FLAGS)
    try:
        opened = os.fstat(slice_fd)
        current = os.stat(GENERATION_SLICE, follow_symlinks=False)
        if (not stat.S_ISDIR(opened.st_mode) or not stat.S_ISDIR(current.st_mode) or
                (opened.st_dev, opened.st_ino) != (current.st_dev, current.st_ino)):
            raise RuntimeError('supervisor unavailable')
        first = _slice_directories(slice_fd)
        allowed = set(ALLOWED_GENERATION_UNITS)
        if not first.issubset(allowed) or (require_all and first != allowed):
            raise RuntimeError('supervisor unavailable')
        # Measure the supervisor chain, role policy and role artifacts once per
        # observation cycle. Per-role systemd/proc checks still happen below.
        policy, _policy_digest = _load_role_policy()
        observed = []
        expected_processes = {}
        for unit in sorted(first):
            unit_fd = os.open(unit, _DIR_FLAGS, dir_fd=slice_fd)
            try:
                populated = _parse_populated(_read_events('cgroup.events', dir_fd=unit_fd))
                if populated:
                    processes = _parse_cgroup_processes(_read_events('cgroup.procs', dir_fd=unit_fd))
                    role = _role_identity(unit, cgroup_processes=processes, stopping=stopping,
                                          allow_starting=not stopping and not require_all, policy=policy)
                    if _parse_cgroup_processes(_read_events('cgroup.procs', dir_fd=unit_fd)) != processes:
                        raise RuntimeError('supervisor unavailable')
                    if role is not None:
                        observed.append(role)
                    expected_processes[unit] = (next(iter(processes)), '/system.slice/system-posta.slice/' + unit)
            finally: os.close(unit_fd)
        _verify_host_role_processes(expected_processes)
        second = _slice_directories(slice_fd)
        after = os.fstat(slice_fd)
        current = os.stat(GENERATION_SLICE, follow_symlinks=False)
        if (first != second or (opened.st_dev, opened.st_ino) != (after.st_dev, after.st_ino) or
                (after.st_dev, after.st_ino) != (current.st_dev, current.st_ino) or
                identity(stopping=stopping) != expected_identity):
            raise RuntimeError('supervisor unavailable')
        if require_all and len(observed) != len(ALLOWED_GENERATION_UNITS):
            raise RuntimeError('supervisor unavailable')
        return tuple(observed)
    finally: os.close(slice_fd)


def _pin_generation(generation, before):
    return _load_ledger().pin_generation(generation, before[1], before[0])


def _note_reconciliation(generation, before, reason):
    try:
        result = _load_ledger().record_reconciliation(generation, before[1], before[0], reason)
        return result == {'recorded': True, 'reconciliationRequired': True, 'admission': False, 'ack': False}
    except (RuntimeError, OSError, ValueError):
        # A missing detail is not evidence of a clean generation.
        return False


def supervise_closed(stop, *, interval=1):
    """Keep an empty delegated child until an explicit stop or observed failure.

    This is a closed lifecycle candidate: there is no API for starting a
    generation, accepting ingress, mounting files or clearing the ledger.
    A dirty ledger always survives normal exit and process death. Root and the
    system manager remain trusted; this is not an anti-restore or host fence.
    """
    if not callable(getattr(stop, 'wait', None)) or interval <= 0 or interval > 10:
        raise RuntimeError('supervisor unavailable')
    before = identity()
    entered = False
    recorded = False
    generation = str(uuid.uuid4())
    try:
        try:
            result = prepare(generation)
            recorded = result == {'recorded': True, 'admission': False, 'ack': False}
            if identity() != before or not recorded:
                raise RuntimeError('supervisor unavailable')
            if stop.is_set():
                raise RuntimeError('supervisor unavailable')
            pin = _pin_generation(generation, before)
            try:
                if pin.check() is not True or identity() != before:
                    raise RuntimeError('supervisor unavailable')
                entered = True
                return _supervise_with_pin(stop, before, pin, interval)
            finally:
                pin.close()
        finally:
            # Even a startup/pin failure must try to retire the separate fixed
            # generation slice while identity is valid; it never clears dirty.
            if not entered:
                try: _retire_slice_if_present(before)
                finally: _retire_residual_child(before)
    except BaseException:
        if recorded and not _note_reconciliation(generation, before, 'supervisor_failure'):
            print('reconciliation detail unavailable; generation remains closed', file=sys.stderr)
        raise


def _supervise_with_pin(stop, before, pin, interval):
    created = False
    try:
        if stop.is_set() or pin.check() is not True:
            raise RuntimeError('supervisor unavailable')
        CHILD_GROUP.mkdir(mode=0o700)
        created = True
        while True:
            if pin.check() is not True:
                raise RuntimeError('supervisor unavailable')
            if identity(stopping=stop.is_set()) != before:
                raise RuntimeError('supervisor unavailable')
            if _retire_slice_if_present(before):
                raise RuntimeError('supervisor unavailable')
            if _parse_populated(_read_events(CHILD_GROUP / 'cgroup.events')):
                raise RuntimeError('supervisor unavailable')
            if stop.wait(interval):
                break
        if pin.check() is not True or identity(stopping=True) != before:
            raise RuntimeError('supervisor unavailable')
    finally:
        # Unexpected members are terminated before removing the group, but
        # their presence still requires recovery and cannot return success.
        try:
            slice_killed = _retire_slice_if_present(before)
        finally:
            if created:
                killed = _retire_child_group(before)
                CHILD_GROUP.rmdir()
            else:
                # A failed mkdir can leave a populated residual group.
                killed = _retire_residual_child(before)
        if killed or slice_killed:
            raise RuntimeError('supervisor unavailable')
    return {'stopped': True, 'admission': False, 'ack': False}


def supervise_allowlisted(stop, notify, *, interval=1, startup_timeout=20):
    """Candidate lifecycle for fixed systemd roles, still closed to work.

    READY means only that the dirty generation was recorded, the local pin is
    held and the slice contains no unexpected cgroup. Application admission,
    ACK, queue deletion and sending remain independently disabled.
    """
    if (not callable(getattr(stop, 'wait', None)) or not callable(notify) or
            isinstance(interval, bool) or not isinstance(interval, (int, float)) or
            isinstance(startup_timeout, bool) or not isinstance(startup_timeout, (int, float)) or
            interval <= 0 or interval > 10 or not interval <= startup_timeout <= 25):
        raise RuntimeError('supervisor unavailable')
    before = identity()
    generation = str(uuid.uuid4())
    recorded = False
    pin = None
    try:
        result = prepare(generation)
        recorded = result == {'recorded': True, 'admission': False, 'ack': False}
        if not recorded or identity() != before or stop.is_set():
            raise RuntimeError('supervisor unavailable')
        pin = _pin_generation(generation, before)
        if pin.check() is not True or identity() != before:
            raise RuntimeError('supervisor unavailable')
        inspect_allowlisted_generation(before)
        if notify('READY=1\nSTATUS=authority and application admission remain closed') is not True:
            raise RuntimeError('supervisor unavailable')
        startup_started = time.monotonic()
        converged = False
        while not stop.wait(interval):
            if pin.check() is not True:
                raise RuntimeError('supervisor unavailable')
            # The first READY opens only the systemd dependency transaction.
            # During a bounded bootstrap window, the supervisor keeps its own
            # watchdog alive while rejecting every unexpected cgroup. This is
            # not application readiness or admission. Once all fixed roles are
            # observed, every later heartbeat requires all of them; a partial
            # slice can therefore never look healthy indefinitely.
            roles = inspect_allowlisted_generation(before, require_all=converged)
            if len(roles) == len(ALLOWED_GENERATION_UNITS):
                converged = True
            elif time.monotonic() - startup_started >= startup_timeout:
                raise RuntimeError('supervisor unavailable')
            if notify('WATCHDOG=1') is not True:
                raise RuntimeError('supervisor unavailable')
        if pin.check() is not True:
            raise RuntimeError('supervisor unavailable')
        inspect_allowlisted_generation(before, stopping=True)
    except BaseException:
        if recorded and not _note_reconciliation(generation, before, 'supervisor_failure'):
            print('reconciliation detail unavailable; generation remains closed', file=sys.stderr)
        raise
    finally:
        try:
            _retire_slice_if_present(before)
        finally:
            pin.close() if pin is not None else None
    return {'stopped': True, 'admission': False, 'ack': False, 'send': False}


if __name__ == '__main__':
    try:
        if len(sys.argv) != 1:
            raise RuntimeError('supervisor unavailable')
        import signal
        class StopSignal:
            requested = False
            def set(self, *_args): self.requested = True
            def is_set(self): return self.requested
            def wait(self, seconds):
                if not self.requested: time.sleep(seconds)
                return self.requested
        stop = StopSignal()
        signal.signal(signal.SIGTERM, stop.set)
        signal.signal(signal.SIGINT, stop.set)
        print(json.dumps(supervise_closed(stop), sort_keys=True))
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError):
        # Failure may occur after the dirty record reached disk; do not infer
        # absence from the missing confirmation.
        print(json.dumps({'recorded': None, 'admission': False, 'ack': False}), file=sys.stderr)
    # This closed candidate does not signal readiness or allow work.
    sys.exit(1)
