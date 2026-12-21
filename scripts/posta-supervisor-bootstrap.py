#!/usr/bin/env python3
"""Closed candidate bootstrap for one systemd identity, not an admission gate.

It marks the fixed installation dirty and terminates unexpected members of its
own child cgroup. It does not start a coordinator, mount or open a database,
clear that record or grant ACK.
The host, kernel, Python runtime libraries and administrators remain trusted.
The interpreter executable, supervisor sources and role scripts are measured
against root-owned manifests before a role is accepted.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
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
import types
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
PINNED_UNIT_FRAGMENTS = ALLOWED_GENERATION_UNITS + (
    'posta-coordinator-supervisor.service',
    'posta-mediator-preflight.service',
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
_CONTROL_FRAGMENTS = (
    '/etc/systemd/system/posta-coordinator-supervisor.service',
    '/etc/systemd/system/posta-mediator-preflight.service',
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
    if (not isinstance(payload, dict) or set(payload) != {'version', 'interpreter', 'sources', 'fragments'} or
            payload['version'] != 1):
        raise RuntimeError('supervisor unavailable')
    interpreter = payload['interpreter']
    if not isinstance(interpreter, dict) or set(interpreter) != {'path', 'sha256'}:
        raise RuntimeError('supervisor unavailable')
    sources = payload['sources']
    if not isinstance(sources, dict) or set(sources) != set(_SUPERVISOR_SOURCES):
        raise RuntimeError('supervisor unavailable')
    fragments = payload['fragments']
    if not isinstance(fragments, dict) or set(fragments) != set(_CONTROL_FRAGMENTS):
        raise RuntimeError('supervisor unavailable')
    checked = {}
    for path, digest in ((interpreter['path'], interpreter['sha256']), *sources.items(), *fragments.items()):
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
        'fragments': {path: checked[path] for path in _CONTROL_FRAGMENTS},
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
    artifacts.update(manifest['fragments'])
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
    if not isinstance(fragments, dict) or set(fragments) != set(PINNED_UNIT_FRAGMENTS):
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
    if not isinstance(fragments, dict) or set(fragments) != set(PINNED_UNIT_FRAGMENTS):
        raise RuntimeError('supervisor unavailable')
    for unit in PINNED_UNIT_FRAGMENTS:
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


def _load_role_policy(profile=None, payload=None):
    """Load the administrator-owned allowlist without following path links."""
    if profile is not None:
        try:
            policy = profile.load_policy(payload)
        except (AttributeError, TypeError, ValueError, RuntimeError):
            raise RuntimeError('supervisor unavailable') from None
        digest = getattr(profile, 'policy_digest', None)
        if digest is not None and (not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest)):
            raise RuntimeError('supervisor unavailable')
        return policy, digest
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


def _effective_role_commands(unit, profile=None):
    """Read the command arrays actually loaded by systemd over its local D-Bus."""
    allowed_units = tuple(getattr(profile, 'allowed_generation_units', ALLOWED_GENERATION_UNITS)) if profile is not None else ALLOWED_GENERATION_UNITS
    if unit not in allowed_units:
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


def _load_ledger(profile=None):
    if profile is not None:
        ledger = getattr(profile, 'ledger', None)
        if ledger is None:
            raise RuntimeError('supervisor unavailable')
        return ledger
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


def prepare(generation=None, *, profile=None):
    before = identity()
    ledger = _load_ledger(profile)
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


def _verify_host_role_processes(expected, *, proc_root=Path('/proc'), user_lookup=pwd.getpwnam, profile=None):
    """Reject a role UID process outside its one observed systemd cgroup.

    This is a host-wide periodic observation, not a kernel-enforced UID fence.
    Root, a process created between scans and an already issued external call
    remain outside the guarantee.
    """
    if profile is not None:
        try:
            return profile.verify_host(expected, proc_root=proc_root, user_lookup=user_lookup)
        except (AttributeError, TypeError, ValueError, RuntimeError):
            raise RuntimeError('supervisor unavailable') from None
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


OWNER_SES_WRITER_UNIT = 'posta-owner-ses-writer.service'


def start_owner_ses_writer():
    """Real policy 11: start the optional writer unit for the one armed attempt (no retry)."""
    subprocess.run(['/usr/bin/systemctl', '--system', 'start', OWNER_SES_WRITER_UNIT],
                   check=True, capture_output=True, text=True, timeout=3,
                   env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'})


def owner_ses_writer_exit(invocation):
    """The writer's exit code, a negative signal number, or None when not proven for `invocation`."""
    try:
        lines = subprocess.run(['/usr/bin/systemctl', '--system', 'show',
                                '--property=InvocationID,ActiveState,ExecMainCode,ExecMainStatus',
                                OWNER_SES_WRITER_UNIT], check=True, capture_output=True, text=True, timeout=3,
                               env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}).stdout.splitlines()
    except (OSError, subprocess.SubprocessError):
        return None
    if not all('=' in line for line in lines):
        return None
    props = dict(line.split('=', 1) for line in lines)
    if (len(props) != len(lines) or props.get('InvocationID') != invocation
            or props.get('ActiveState') not in ('inactive', 'failed')
            or not props.get('ExecMainStatus', '').isdecimal()):
        return None
    status = int(props['ExecMainStatus'])
    # CLD_EXITED = 1; CLD_KILLED = 2 and CLD_DUMPED = 3 carry a signal number.
    return {'1': status, '2': -status, '3': -status}.get(props.get('ExecMainCode'))


def _retire_slice_if_present(expected_identity):
    # Only absence on opening the slice itself is tolerated. A disappearance
    # during inspection or retirement is uncertain and remains a failure.
    return _retire_generation_slice(expected_identity, missing_ok=True)


RECEIVER_SOCKET_UNIT = 'posta-receiver.socket'
RECEIVER_SERVICE_UNIT = 'posta-receiver.service'
PUBLIC_INTAKE_SOCKET = '/run/posta-public-intake/http.sock'
INGRESS_PAIR_SOCKET = '/run/posta-supervisor/ingress-pair.sock'


def _ingress_profile(profile):
    return profile is not None and getattr(profile, 'ingress_pair_class', None) is not None


def _receiver_paths_absent(owned_pair=None):
    # 90-stop-intake.conf stops the receiver with --no-block, so absence is
    # observed here instead of inferred from a stopped coordinator.
    for path in (PUBLIC_INTAKE_SOCKET, INGRESS_PAIR_SOCKET):
        try:
            info = os.lstat(path)
        except FileNotFoundError:
            continue
        if (path == INGRESS_PAIR_SOCKET and owned_pair is not None and
                (info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode) == owned_pair):
            continue
        raise RuntimeError('receiver containment unavailable')


def _receiver_unit_inactive(unit):
    output = subprocess.run(['/usr/bin/systemctl', '--system', 'show', '--all',
        '--property=LoadState,ActiveState,MainPID,ControlPID', unit],
        check=True, capture_output=True, text=True, timeout=5,
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}).stdout
    rows = [line.split('=', 1) for line in output.splitlines()]
    value = dict(rows)
    if (len(value) != len(rows) or value.get('LoadState') != 'loaded' or
            value.get('ActiveState') not in ('inactive', 'failed') or
            any(value.get(key, '0') != '0' for key in ('MainPID', 'ControlPID'))):
        raise RuntimeError('receiver containment unavailable')
    return tuple(sorted(value.items()))


def _prove_receiver_contained(profile, *, owned_pair=None):
    """Observe the public receiver as stopped, before and after the unit checks."""
    if not _ingress_profile(profile):
        return True
    if sys.platform != 'linux' or os.geteuid() != 0:
        raise RuntimeError('receiver containment unavailable')
    _receiver_paths_absent(owned_pair)
    first = tuple(_receiver_unit_inactive(unit) for unit in (RECEIVER_SOCKET_UNIT, RECEIVER_SERVICE_UNIT))
    _receiver_paths_absent(owned_pair)
    if tuple(_receiver_unit_inactive(unit) for unit in (RECEIVER_SOCKET_UNIT, RECEIVER_SERVICE_UNIT)) != first:
        raise RuntimeError('receiver containment unavailable')
    _receiver_paths_absent(owned_pair)
    return True


class _IngressSuccession:
    """One live-session witness observation and the following ``open``.

    The pinned peer verifies the witness signature. This object checks only
    echo, freshness and the fields that bind the predecessor; nothing is kept
    across sessions and nothing here can write ``seal`` or clear a record.
    """

    def __init__(self, profile, material, before):
        proof = getattr(profile, 'ingress_proof', None)
        if proof is None:
            raise RuntimeError('ingress witness unavailable')
        proof.validate_witness_config(getattr(profile, 'ingress_witness', None))
        self.proof, self.profile, self.material, self.before = proof, profile, material, before
        request = material.request
        self.expected = {'installationId': request['installationId'],
                         'predecessorSha256': material.predecessor['predecessorSha256'],
                         'mainDev': request['mainDev'], 'mainIno': request['mainIno'],
                         'spoolDev': None, 'spoolIno': None}
        self.request = proof.observe_request(installation_id=request['installationId'],
            predecessor_sha256=self.expected['predecessorSha256'], boot_id=before[0],
            supervisor_invocation_id=before[1])
        self.deadline = time.monotonic() + proof.DEADLINE_SECONDS
        self.observation = None
        self.open = None
        self.open_request = None

    def challenge(self):
        return {'nonce': self.request['nonce'], 'observeRequestSha256': self.proof.request_sha256(self.request)}

    def _verify(self, value):
        payload = self.proof.validate_observation(value, request=self.request, deadline=self.deadline)
        record = self.proof.require_sealed_predecessor(payload, expected=self.expected)
        local = self.profile.ledger.inspect_ingress_marker()
        if local['predecessorSha256'] != self.expected['predecessorSha256']:
            raise self.proof.ProofRefused('ledger-tip-mismatch')
        self.proof.check_local_marker(record, local['marker'])
        return payload

    def accept(self, value):
        if self.observation is not None:
            raise self.proof.ProofRefused('observation-replay')
        payload = self._verify(value)
        self.observation = (self.proof.canonical(value), payload)
        return True

    def recheck(self):
        # Same-session revalidation only; without a valid observation, no claim.
        if self.observation is None:
            raise self.proof.ProofRefused('observation-missing')
        raw, payload = self.observation
        if self._verify(self.proof.parse(raw)) != payload:
            raise self.proof.ProofRefused('observation-changed')
        return True

    def prepare_open(self, generation, claim_sha256):
        if self.observation is None or self.open is not None:
            raise self.proof.ProofRefused('observation-missing')
        request = self.material.request
        self.open = self.proof.open_record(installation_id=request['installationId'],
            generation_id=request['generationId'], epoch_id=request['epochId'], local_generation=generation,
            boot_id=self.before[0], supervisor_invocation_id=self.before[1],
            release_sha256=request['releaseSelectionSha256'], ledger_tip_sha256=claim_sha256,
            main_dev=request['mainDev'], main_ino=request['mainIno'],
            previous_record_sha256=self.observation[1]['recordSha256'])
        self.open_request = self.proof.observe_request(installation_id=request['installationId'],
            predecessor_sha256=claim_sha256, boot_id=self.before[0], supervisor_invocation_id=self.before[1])
        return self.proof.canonical(self.open)

    def open_receipt(self, claim_sha256):
        if self.open is None or self.open['ledgerTipSha256'] != claim_sha256:
            raise self.proof.ProofRefused('open-unconfirmed')
        return {'open': self.open, 'nonce': self.open_request['nonce'],
                'observeRequestSha256': self.proof.request_sha256(self.open_request)}

    def confirm_open(self, value):
        self.proof.validate_open_confirmation(value, request=self.open_request, record=self.open,
                                              deadline=self.deadline)
        return True


def _report_ingress_refusal(error):
    reason = getattr(error, 'reason', None)
    if isinstance(reason, str) and re.fullmatch(r'[a-z-]{1,40}', reason):
        print(f'ingress proof refused reason={reason}', file=sys.stderr, flush=True)
    else:
        fixed = {'receiver containment unavailable': 'receiver-containment',
                 'ingress requires authenticated succession': 'succession-required',
                 'ingress witness unavailable': 'witness-unavailable'}.get(str(error))
        if fixed is not None:
            print(f'ingress proof refused reason={fixed}', file=sys.stderr, flush=True)


def prove_recovery_containment(profile):
    """Read-only precondition for a new recovery session, never stop/clear state."""
    if sys.platform != 'linux' or os.geteuid() != 0 or profile is None:
        raise RuntimeError('recovery containment unavailable')
    roles = tuple(getattr(profile, 'configured_generation_units', profile.allowed_generation_units))
    outside = ('posta-authority-v2-dispatch.service',
               'posta-authority-egress-v2-main-guard.service',
               'posta-authority-egress-v2-dlq-guard.service')
    sockets = ('posta-authority-v2-dispatch.socket', 'posta-witness-observe.socket',
               'posta-witness-egress-main.socket', 'posta-witness-egress-dlq.socket')
    ingress = _ingress_profile(profile)
    if ingress:
        # Profiles without the receiver unit keep the previous list.
        sockets += (RECEIVER_SOCKET_UNIT,)
    paths = [Path(profile.generation_slice_path)]
    paths += [Path('/sys/fs/cgroup/system.slice') / unit for unit in outside]

    def empty_group(path):
        try:
            fd = os.open(path, _DIR_FLAGS)
        except FileNotFoundError:
            return
        try:
            opened = os.fstat(fd)
            if _parse_populated(_read_events('cgroup.events', dir_fd=fd)):
                raise RuntimeError('recovery containment unavailable')
            if _read_events('cgroup.procs', dir_fd=fd).strip():
                raise RuntimeError('recovery containment unavailable')
            edge = os.stat(path, follow_symlinks=False)
            if (opened.st_dev, opened.st_ino) != (edge.st_dev, edge.st_ino):
                raise RuntimeError('recovery containment unavailable')
        finally:
            os.close(fd)

    def observe():
        if ingress:
            _receiver_paths_absent()
        _load_role_policy(profile)
        observations = []
        for unit in (*roles, *outside, *sockets):
            output = subprocess.run(['/usr/bin/systemctl', '--system', 'show', '--all',
                '--property=LoadState,ActiveState,MainPID,ControlPID,ControlGroup', unit],
                check=True, capture_output=True, text=True, timeout=5,
                env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}).stdout
            rows = [line.split('=', 1) for line in output.splitlines()]
            value = dict(rows)
            failure = ('receiver containment unavailable' if unit in (RECEIVER_SOCKET_UNIT, RECEIVER_SERVICE_UNIT)
                       else 'recovery containment unavailable')
            if len(value) != len(rows) or value.get('LoadState') != 'loaded' or value.get('ActiveState') not in ('inactive', 'failed'):
                raise RuntimeError(failure)
            if any(value.get(key, '0') != '0' for key in ('MainPID', 'ControlPID')):
                raise RuntimeError(failure)
            expected = ('/system.slice/system-posta.slice/' if unit in roles else '/system.slice/') + unit
            if value.get('ControlGroup', '') not in ('', expected):
                raise RuntimeError('recovery containment unavailable')
            observations.append((unit, tuple(sorted(value.items()))))
        for path in paths:
            empty_group(path)
        _verify_host_role_processes({}, profile=profile)
        dispatcher_uid = pwd.getpwnam('posta-authority-v2-dispatch').pw_uid
        for item in Path('/proc').iterdir():
            if not item.name.isdecimal():
                continue
            try:
                fd = os.open(item, _DIR_FLAGS)
            except FileNotFoundError:
                continue
            try:
                try:
                    ids = _parse_proc_uids(_read_proc_leaf(fd, 'status'))
                except FileNotFoundError:
                    continue
                if dispatcher_uid in ids:
                    raise RuntimeError('recovery containment unavailable')
            finally:
                os.close(fd)
        if ingress:
            _receiver_paths_absent()
        return tuple(observations)

    first = observe()
    if observe() != first:
        raise RuntimeError('recovery containment unavailable')
    return True


def _retire_residual_child(before):
    # Only genuine absence is harmless. Never remove an existing group whose
    # creation was not observed in this invocation.
    try: os.stat(CHILD_GROUP, follow_symlinks=False)
    except FileNotFoundError: return False
    return _retire_child_group(before)


def _role_identity(unit, *, cgroup_processes, stopping=False, allow_starting=False, policy=None, profile=None, inspect_role=None):
    """Validate one fixed generation role against systemd and procfs.

    This observes a process identity; it does not prove that the process still
    owns the database, an AWS credential or a live application protocol.
    """
    if profile is not None:
        try:
            inspect = profile.role_identity if inspect_role is None else inspect_role
            return inspect(
                unit,
                cgroup_processes=cgroup_processes,
                stopping=stopping,
                allow_starting=allow_starting,
                policy=policy,
            )
        except (AttributeError, TypeError, ValueError, RuntimeError) as error:
            # The watchdog can stop retirement before the outer error handler
            # runs. Report only the fixed unit and numeric source locations.
            locations = []
            for _ in range(4):
                if error is None:
                    break
                trace = error.__traceback__
                while trace is not None:
                    locations.append(trace.tb_lineno)
                    trace = trace.tb_next
                error = error.__cause__ or error.__context__
            print(f'role verification failed unit={unit} lines={locations}', file=sys.stderr, flush=True)
            raise RuntimeError('supervisor unavailable') from None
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


def _starting_population(slice_fd, units):
    population = {}
    for unit in sorted(units):
        fd = os.open(unit, _DIR_FLAGS, dir_fd=slice_fd)
        try:
            if _parse_populated(_read_events('cgroup.events', dir_fd=fd)):
                population[unit] = _parse_cgroup_processes(_read_events('cgroup.procs', dir_fd=fd))
        finally:
            os.close(fd)
    return population


def _settle_starting_groups(slice_fd, first, allowed, ids_ready=None, required=None):
    # systemd can start the application before its witness dependencies.
    # Only a growing subset is admissible while waiting. No role, scope or
    # heartbeat is accepted here. The full two-snapshot inspection follows.
    if not first:
        return first
    # At most one normal poll period, inside the existing startup deadline.
    deadline = time.monotonic() + 1
    prior = None
    # Optional units (policy 11: the writer) are allowed but never awaited.
    required = allowed if required is None else required
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(.025, remaining))
        current = _slice_directories(slice_fd)
        if not first <= current <= allowed:
            raise RuntimeError('supervisor unavailable')
        if required <= current:
            population = _starting_population(slice_fd, current)
            # Type=simple can publish a stable PID while systemd is still
            # preparing its namespace as root. This only schedules the scan.
            # On timeout the strict identity and host checks still run.
            if required <= set(population) and (ids_ready is None or ids_ready(population)):
                if population == prior:
                    return current
                prior = population
            else:
                prior = None
        first = current
    return first


def inspect_allowlisted_generation(expected_identity, *, stopping=False, require_all=False, profile=None, policy=None):
    """Observe only the fixed systemd role cgroups in the generation slice.

    Missing or empty allowlisted role groups are acceptable because the
    supervisor starts before the roles. Any other child cgroup is a failure.
    """
    if not isinstance(require_all, bool) or identity(stopping=stopping) != expected_identity:
        raise RuntimeError('supervisor unavailable')
    generation_slice = Path(getattr(profile, 'generation_slice_path', GENERATION_SLICE)) if profile is not None else GENERATION_SLICE
    allowed_units = tuple(getattr(profile, 'allowed_generation_units', ALLOWED_GENERATION_UNITS)) if profile is not None else ALLOWED_GENERATION_UNITS
    # Allowed but never required (policy 11: the writer); empty for policies 4 to 10.
    optional_units = frozenset(getattr(profile, 'optional_generation_units', ())) if profile is not None else frozenset()
    if not optional_units <= set(allowed_units):
        raise RuntimeError('supervisor unavailable')
    # systemd creates the fixed role groups during activation. Capture the
    # pinned policy before taking the two strict population snapshots so the
    # policy I/O cannot stretch the interval between those snapshots.
    if profile is not None and not require_all and not stopping and policy is None:
        policy, _policy_digest = _load_role_policy(profile)
    slice_fd = os.open(generation_slice, _DIR_FLAGS)
    try:
        opened = os.fstat(slice_fd)
        current = os.stat(generation_slice, follow_symlinks=False)
        if (not stat.S_ISDIR(opened.st_mode) or not stat.S_ISDIR(current.st_mode) or
                (opened.st_dev, opened.st_ino) != (current.st_dev, current.st_ino)):
            raise RuntimeError('supervisor unavailable')
        first = _slice_directories(slice_fd)
        allowed = set(allowed_units)
        required = allowed - optional_units
        if not first.issubset(allowed) or (require_all and not required <= first):
            raise RuntimeError('supervisor unavailable')
        if profile is not None and not require_all and not stopping:
            first = _settle_starting_groups(slice_fd, first, allowed,
                                            getattr(profile, 'activation_ids_ready', None), required=required)
        # Measure the supervisor chain, role policy and role artifacts once per
        # observation cycle. Per-role systemd/proc checks still happen below.
        if policy is None:
            policy, _policy_digest = _load_role_policy(profile)

        # Hold every cgroup open across the batched systemd snapshot. Each
        # unit still authenticates all its hooks and process descriptors.
        members = {}
        with ExitStack() as opened_units:
            for unit in sorted(first):
                unit_fd = os.open(unit, _DIR_FLAGS, dir_fd=slice_fd)
                opened_units.callback(os.close, unit_fd)
                if _parse_populated(_read_events('cgroup.events', dir_fd=unit_fd)):
                    processes = _parse_cgroup_processes(_read_events('cgroup.procs', dir_fd=unit_fd))
                    members[unit] = unit_fd, processes

            batch = getattr(profile, 'capture_role_batch', None)
            inspect_role = batch(tuple(members)) if callable(batch) and len(members) > 1 else None

            def inspect_unit(unit):
                unit_fd, processes = members[unit]
                options = {}
                if profile is not None:
                    options['profile'] = profile
                if inspect_role is not None:
                    options['inspect_role'] = inspect_role
                role = _role_identity(unit, cgroup_processes=processes, stopping=stopping,
                                      allow_starting=not stopping and not require_all, policy=policy, **options)
                after = _parse_cgroup_processes(_read_events('cgroup.procs', dir_fd=unit_fd))
                if after != processes:
                    print(f'posta-supervisor: cgroup population changed unit={unit} '
                          f'before={len(processes)} after={len(after)}', file=sys.stderr)
                    raise RuntimeError('supervisor unavailable')
                return role

            # V2 roles have distinct release verifiers. Join every check before
            # the host scan and health notification. Never retry a failed role.
            if profile is not None and len(members) > 1:
                with ThreadPoolExecutor(max_workers=min(6, len(members))) as pool:
                    checked = list(pool.map(inspect_unit, members))
            else:
                checked = [inspect_unit(unit) for unit in members]

        observed = [role for role in checked if role is not None]
        expected_processes = {}
        for unit, (_, processes) in members.items():
            group = '/system.slice/system-posta.slice/' + unit
            if profile is None:
                expected_processes[unit] = (next(iter(processes)), group)
            else:
                expected_processes[unit] = {'pids': frozenset(processes), 'cgroup': group}
        if profile is None:
            _verify_host_role_processes(expected_processes)
        else:
            _verify_host_role_processes(expected_processes, profile=profile)
        second = _slice_directories(slice_fd)
        after = os.fstat(slice_fd)
        current = os.stat(generation_slice, follow_symlinks=False)
        if (first != second or (opened.st_dev, opened.st_ino) != (after.st_dev, after.st_ino) or
                (after.st_dev, after.st_ino) != (current.st_dev, current.st_ino) or
                identity(stopping=stopping) != expected_identity):
            raise RuntimeError('supervisor unavailable')
        # Every required unit, plus every present optional unit, must be observed.
        if require_all and len(observed) != len(required) + len(set(members) & optional_units):
            raise RuntimeError('supervisor unavailable')
        return tuple(observed)
    finally: os.close(slice_fd)


def _pin_generation(generation, before, *, profile=None):
    return _load_ledger(profile).pin_generation(generation, before[1], before[0])


def _note_reconciliation(generation, before, reason, *, profile=None):
    try:
        result = _load_ledger(profile).record_reconciliation(generation, before[1], before[0], reason)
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


def validate_recovery_material(profile, request):
    verifier = profile.release_verifier
    verifier._refresh_release()
    selection, _ = verifier._open_read(verifier._selection['path'], 4096)
    anchor_raw, _ = verifier._open_read('/etc/posta/intake/posta-intake-main-anchor.json', 16384)
    authority_raw, _ = verifier._open_read('/etc/posta/intake/posta-authority-v2-dispatch-anchor.json', 16384)
    if any(hashlib.sha256(raw).hexdigest() != request[key] for raw, key in (
            (selection, 'releaseSelectionSha256'), (anchor_raw, 'mainAnchorSha256'),
            (authority_raw, 'authorityAnchorSha256'))):
        raise RuntimeError('recovery material unavailable')
    anchor = json.loads(anchor_raw)
    authority = json.loads(authority_raw)
    if any(anchor.get(key) != request[key] for key in
            ('installationId', 'storeId', 'generationId', 'epochId', 'mainDev', 'mainIno')):
        raise RuntimeError('recovery material unavailable')
    if any(authority.get(key) != request[key] for key in
            ('installationId', 'storeId', 'generationId', 'epochId')):
        raise RuntimeError('recovery material unavailable')
    info = os.stat('/var/lib/posta-intake-coordinator/main.sqlite', follow_symlinks=False)
    uid = pwd.getpwnam('posta-intake-coordinator').pw_uid
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_nlink != 1
            or stat.S_IMODE(info.st_mode) != 0o600 or str(info.st_dev) != request['mainDev']
            or str(info.st_ino) != request['mainIno']):
        raise RuntimeError('recovery material unavailable')
    return True


def supervise_allowlisted(stop, notify, *, interval=1, startup_timeout=20, profile=None):
    return _supervise_allowlisted(stop, notify, interval=interval,
                                 startup_timeout=startup_timeout, profile=profile)


def supervise_recovery_allowlisted(stop, notify, *, interval=1, startup_timeout=20, profile):
    if not isinstance(getattr(profile, 'recovery_request_bytes', None), bytes):
        raise RuntimeError('supervisor recovery unavailable')
    return _supervise_allowlisted(stop, notify, interval=interval,
                                 startup_timeout=startup_timeout, profile=profile, recovery=True)


def _supervise_allowlisted(stop, notify, *, interval=1, startup_timeout=20, profile=None, recovery=False):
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
    acquired = False
    pin = None
    scope_server = None
    ingress_server = None
    certificate_server = None
    owner_ses_server = None
    owner_ses_session = None
    succession = not recovery and getattr(profile, 'succession_adapter', None) is not None
    ingress_required = not recovery and _ingress_profile(profile)
    ingress_session = None
    material = None
    try:
        # V2 must reject a legacy generation before recording or pinning its
        # own ledger entry. This preflight is observational only; it never
        # retires a cgroup owned by a prior generation.
        if profile is not None:
            inspect_allowlisted_generation(before, profile=profile)
        if not recovery and not succession:
            requires = getattr(getattr(profile, 'release_verifier', None), 'requires_checkpoint_succession', None)
            if callable(requires) and requires() is not False:
                raise RuntimeError('V3 normal startup requires authenticated succession')
        if ingress_required:
            # Ingress starts only through authenticated succession with a
            # configured witness. Refused before any record or claim.
            if not succession:
                raise RuntimeError('ingress requires authenticated succession')
            if getattr(profile, 'ingress_proof', None) is None:
                raise RuntimeError('ingress witness unavailable')
            profile.ingress_proof.validate_witness_config(getattr(profile, 'ingress_witness', None))
        if recovery:
            prove_recovery_containment(profile)
            ledger = _load_ledger(profile)
            request = ledger.validate_recovery_request(profile.recovery_request_bytes)
            if hashlib.sha256(profile.recovery_request_bytes).hexdigest() != profile.recovery_request_sha256:
                raise RuntimeError('supervisor recovery unavailable')
            validate_recovery_material(profile, request)
            if identity() != before or stop.is_set():
                raise RuntimeError('supervisor recovery unavailable')
            pin = ledger.claim_recovery(profile.recovery_request_bytes, generation, before[1], before[0])
            profile.recovery_material_request = request
            recorded = True
        elif succession:
            adapter = profile.succession_adapter
            prove_recovery_containment(profile)
            material = adapter.SuccessionMaterial(profile, before)
            if ingress_required:
                ingress_session = _IngressSuccession(profile, material, before)
            def recheck_preclaim():
                if identity() != before or stop.is_set():
                    raise RuntimeError('supervisor succession unavailable')
                prove_recovery_containment(profile)
                if material.check_predecessor() is not True:
                    raise RuntimeError('supervisor succession unavailable')
                if ingress_session is not None:
                    ingress_session.recheck()
                return True
            options = {} if ingress_session is None else {'ingress': ingress_session}
            with adapter.obtain_authorization(manifest=profile.succession_manifest,
                    bindings=material.bindings, recheck=recheck_preclaim, stop=stop, **options) as peer:
                recheck_preclaim(); peer.check()
                claim = profile.ledger.claim_succession(material.request_raw, generation, before[1], before[0])
                recorded = True
                pin = adapter.SuccessionPin(claim, material)
                if pin.check() is not True or identity() != before or stop.is_set():
                    raise RuntimeError('supervisor succession unavailable')
                if ingress_session is None:
                    adapter.finish_claim(peer, claim.claim_sha256)
                else:
                    # The local marker is synced before the witness may record
                    # ``open``; any loss after this point leaves ``open``.
                    claim.record_ingress_open(ingress_session.prepare_open(generation, claim.claim_sha256))
                    if pin.check() is not True:
                        raise RuntimeError('supervisor succession unavailable')
                    adapter.finish_claim(peer, claim.claim_sha256, ingress=ingress_session)
            material = None  # Ownership moved into the combined ledger/material pin.
        else:
            result = prepare(generation, profile=profile)
            recorded = result == {'recorded': True, 'admission': False, 'ack': False}
        if not recorded or identity() != before or stop.is_set():
            raise RuntimeError('supervisor unavailable')
        if not recovery and not succession:
            pin = _pin_generation(generation, before, profile=profile)
        if pin.check() is not True or identity() != before:
            raise RuntimeError('supervisor unavailable')
        acquired = True
        ingress_class = getattr(profile, 'ingress_pair_class', None)
        if ingress_class is not None and not recovery:
            # Repeat receiver containment after the confirmed ``open`` and
            # before the FD32 broker exists.
            _prove_receiver_contained(profile)
            if pin.check() is not True or identity() != before or stop.is_set():
                raise RuntimeError('supervisor unavailable')
            ingress_server = ingress_class(bootstrap=sys.modules.get(__name__) or types.SimpleNamespace(
                identity=identity, inspect_allowlisted_generation=inspect_allowlisted_generation),
                profile=profile, generation=generation, before=before, pin=pin, stop=stop)
            profile.ingress_pair = ingress_server
        certificate_class = getattr(profile, 'certificate_pair_class', None)
        if certificate_class is not None and not recovery:
            certificate_server = certificate_class(bootstrap=sys.modules.get(__name__) or types.SimpleNamespace(
                identity=identity, inspect_allowlisted_generation=inspect_allowlisted_generation),
                profile=profile, generation=generation, before=before, pin=pin, stop=stop)
            profile.certificate_pair = certificate_server
        # Policy 11 only (E1): the inert sender's FD34 broker. Profiles 4-10
        # carry no owner_ses_pair_class, so this branch never runs for them.
        owner_ses_class = getattr(profile, 'owner_ses_pair_class', None)
        if owner_ses_class is not None and not recovery:
            owner_ses_server = owner_ses_class(bootstrap=sys.modules.get(__name__) or types.SimpleNamespace(
                identity=identity, inspect_allowlisted_generation=inspect_allowlisted_generation),
                profile=profile, generation=generation, before=before, pin=pin, stop=stop)
            profile.owner_ses_pair = owner_ses_server
        # Real policy 11 only (S4b-4a): the writer session (veto owner, writer
        # broker, fd 35 handoff receiver, FD34 relay) next to the FD34 broker.
        # Its ledger is reconciled BEFORE READY: an attempt the crash rules
        # cannot resolve refuses READY.
        owner_ses_session_class = getattr(profile, 'owner_ses_session_class', None)
        if owner_ses_session_class is not None and not recovery:
            if owner_ses_server is None:
                raise RuntimeError('supervisor unavailable')
            owner_ses_session = owner_ses_session_class(bootstrap=sys.modules.get(__name__) or types.SimpleNamespace(
                identity=identity, start_owner_ses_writer=start_owner_ses_writer,
                owner_ses_writer_exit=owner_ses_writer_exit),
                profile=profile, generation=generation, before=before, pin=pin, stop=stop)
            profile.owner_ses_session = owner_ses_session
            owner_ses_session.reconcile()
            if pin.check() is not True or identity() != before or stop.is_set():
                raise RuntimeError('supervisor unavailable')
        scope_class = getattr(profile, 'operation_scope_server_class', None)
        if scope_class is not None:
            scope_server = scope_class(bootstrap=sys.modules.get(__name__) or types.SimpleNamespace(
                identity=identity, inspect_allowlisted_generation=inspect_allowlisted_generation),
                profile=profile, generation=generation, before=before, pin=pin, stop=stop)
        if profile is None:
            inspect_allowlisted_generation(before)
        else:
            inspect_allowlisted_generation(before, profile=profile)
        if ingress_server is not None:
            # Same receiver check immediately before READY; only the broker
            # socket created by this generation may exist.
            _prove_receiver_contained(profile, owned_pair=getattr(ingress_server, 'socket_identity', None))
            if pin.check() is not True or identity() != before or stop.is_set():
                raise RuntimeError('supervisor unavailable')
        if notify('READY=1\nSTATUS=authority and application admission remain closed') is not True:
            raise RuntimeError('supervisor unavailable')
        startup_started = time.monotonic()
        converged = False
        # READY starts the watchdog. Spend the first interval inspecting the
        # generation, not sleeping. No heartbeat is issued for elapsed time.
        first_cycle = True
        delay = 0
        while not stop.wait(delay):
            stage = 'pin'
            cycle_start = time.monotonic_ns()
            if pin.check() is not True:
                raise RuntimeError('supervisor unavailable')
            if ingress_server is not None:
                ingress_server.poll(converged=converged)
                if notify('WATCHDOG=1') is not True:
                    raise RuntimeError('supervisor unavailable')
            if certificate_server is not None:
                certificate_server.poll(converged=converged)
                if notify('WATCHDOG=1') is not True:
                    raise RuntimeError('supervisor unavailable')
            if owner_ses_server is not None:
                stage = 'owner-ses-pair'
                owner_ses_server.poll(converged=converged)
                if notify('WATCHDOG=1') is not True:
                    raise RuntimeError('supervisor unavailable')
            if owner_ses_session is not None:
                stage = 'owner-ses-writer'
                owner_ses_session.poll(converged=converged)
                # Attempt section (design 2.3): between arming and the outcome
                # only the session and the pin are served, so the writer's 3 s
                # answer budget never waits for a full role inspection. The
                # session bounds the section and revokes the generation after it.
                while owner_ses_session.in_attempt:
                    if pin.check() is not True or stop.is_set() or identity() != before:
                        raise RuntimeError('supervisor unavailable')
                    if notify('WATCHDOG=1') is not True:
                        raise RuntimeError('supervisor unavailable')
                    time.sleep(.02)
                    owner_ses_session.poll(converged=converged)
                if notify('WATCHDOG=1') is not True:
                    raise RuntimeError('supervisor unavailable')
            stage = 'role-inspection'
            # The first READY opens only the systemd dependency transaction.
            # During a bounded bootstrap window, the supervisor keeps its own
            # watchdog alive while rejecting every unexpected cgroup. This is
            # not application readiness or admission. Once all fixed roles are
            # observed, every later heartbeat requires all of them; a partial
            # slice can therefore never look healthy indefinitely.
            if profile is None:
                roles = inspect_allowlisted_generation(before, require_all=converged)
            else:
                roles = inspect_allowlisted_generation(before, require_all=converged, profile=profile)
            expected_count = len(getattr(profile, 'allowed_generation_units', ALLOWED_GENERATION_UNITS)) if profile is not None else len(ALLOWED_GENERATION_UNITS)
            optional_units = set(getattr(profile, 'optional_generation_units', ())) if profile is not None else set()
            was_converged = converged
            if optional_units:
                # Converged once every required unit is observed; an optional unit never counts.
                expected_count -= len(optional_units)
                if len({role[0] for role in roles} - optional_units) == expected_count:
                    converged = True
                elif time.monotonic() - startup_started >= startup_timeout:
                    raise RuntimeError('supervisor unavailable')
            elif len(roles) == expected_count:
                converged = True
            elif time.monotonic() - startup_started >= startup_timeout:
                raise RuntimeError('supervisor unavailable')
            if (first_cycle or (not was_converged and converged)) and scope_server is not None:
                elapsed = int((time.monotonic() - startup_started) * 1000)
                print(f'initial role inspection elapsedMs={elapsed} verified={len(roles)} expected={expected_count}',
                      file=sys.stderr, flush=True)
            first_cycle = False
            if scope_server is not None:
                # The completed role inspection is a valid health checkpoint.
                # Scope processing performs another full inspection before a
                # grant; do not combine both scans into one watchdog interval.
                if notify('WATCHDOG=1') is not True:
                    raise RuntimeError('supervisor unavailable')
                stage = 'scope'
                if not converged and roles:
                    print(f'activation scope begin verified={len(roles)}', file=sys.stderr, flush=True)
                scope_server.poll(converged=converged)
                if not converged and roles:
                    print('activation scope complete', file=sys.stderr, flush=True)
            if notify('WATCHDOG=1') is not True:
                raise RuntimeError('supervisor unavailable')
            # Keep the configured polling period between the start of scans,
            # rather than adding an idle second to two full role inspections.
            delay = interval
            if scope_server is not None:
                period = interval if converged else min(interval, .35)
                delay = max(0, period - (time.monotonic_ns() - cycle_start) / 1_000_000_000)
        if pin.check() is not True:
            raise RuntimeError('supervisor unavailable')
        if recovery and scope_server is not None and scope_server.completed:
            # The verified recovery caller closes its main descriptor after
            # receiving end. Retirement below now owns shutdown; requiring its
            # writable descriptor again would turn completed recovery into a
            # false identity failure.
            if identity(stopping=True) != before:
                raise RuntimeError('supervisor recovery unavailable')
        elif profile is None:
            inspect_allowlisted_generation(before, stopping=True)
        else:
            inspect_allowlisted_generation(before, stopping=True, profile=profile)
    except BaseException as error:
        if ingress_required:
            _report_ingress_refusal(error)
        if scope_server is not None and 'cycle_start' in locals():
            elapsed = (time.monotonic_ns() - cycle_start) // 1_000_000
            trace = sys.exc_info()[2]
            while trace.tb_next is not None:
                trace = trace.tb_next
            print(f'supervisor observation failed stage={stage} elapsedMs={elapsed} line={trace.tb_lineno}',
                  file=sys.stderr, flush=True)
        if recorded and not recovery and not succession and not _note_reconciliation(generation, before, 'supervisor_failure', profile=profile):
            print('reconciliation detail unavailable; generation remains closed', file=sys.stderr)
        raise
    finally:
        try:
            try:
                if owner_ses_session is not None:
                    owner_ses_session.close()
                if owner_ses_server is not None:
                    owner_ses_server.close()
                if certificate_server is not None:
                    certificate_server.close()
                if ingress_server is not None:
                    ingress_server.close()
                if scope_server is not None:
                    scope_server.close()
            finally:
                if acquired or (succession and recorded) or profile is None:
                    _retire_slice_if_present(before)
                    if recovery or succession:
                        subprocess.run(['/usr/bin/systemctl', '--system', 'stop',
                            *getattr(profile, 'configured_generation_units', profile.allowed_generation_units),
                            'posta-authority-v2-dispatch.socket', 'posta-authority-v2-dispatch.service',
                            'posta-witness-observe.socket', 'posta-witness-egress-main.socket',
                            'posta-witness-egress-dlq.socket', 'posta-authority-egress-v2-main-guard.service',
                            'posta-authority-egress-v2-dlq-guard.service',
                            *((RECEIVER_SOCKET_UNIT,) if _ingress_profile(profile) else ())],
                            check=True, capture_output=True, text=True, timeout=10,
                            env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'})
                        prove_recovery_containment(profile)
        finally:
            pin.close() if pin is not None else None
            if material is not None:
                material.close()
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
