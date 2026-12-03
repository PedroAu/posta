"""Candidate inspection body. Invoked only by the separately approved SSM payload.

inventory_module and clock_module are pinned reviewed sources loaded in RAM by
that payload. This file performs no writes and never opens SQLite or credentials.
"""
import hashlib
import json
import os
import re
import stat
import time

ROOT = '/var/lib/posta-main-checkpoint-migration'
DATABASES = ('/opt/posta/data/posta.sqlite', '/var/lib/posta-intake-coordinator/main.sqlite')
PUBLIC = ('selection.json', 'rebuild-evidence.json', 'migration-plan.json')
HASH = re.compile(r'[0-9a-f]{64}')
IDENTIFIER = re.compile(r'[A-Za-z0-9._-]{1,128}')
DECIMAL = re.compile(r'(?:0|[1-9][0-9]{0,19})')


def unknown(reason):
    return {'value': None, 'reason': reason}


def public_material(name):
    """No symlink traversal or raw JSON output; only fixed non-secret materials."""
    fds = []
    try:
        assert name in PUBLIC
        fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
        fds.append(fd)
        for part in ROOT.split('/')[1:]:
            fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            fds.append(fd)
            info = os.fstat(fd)
            if info.st_uid != 0 or info.st_mode & 0o022:
                return unknown('directory_not_protected')
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        fds.append(fd)
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or
                stat.S_IMODE(before.st_mode) != 0o444 or before.st_nlink != 1 or
                before.st_size > 65536):
            return unknown('material_not_protected_or_limit')
        raw = os.read(fd, 65537)
        after = os.fstat(fd)
        current = os.stat(name, dir_fd=fds[-2], follow_symlinks=False)
        identity = lambda s: (s.st_dev, s.st_ino, s.st_mode, s.st_uid, s.st_gid, s.st_nlink, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
        if identity(before) != identity(after) or identity(after) != identity(current) or len(raw) != before.st_size:
            return unknown('material_changed')
        def pairs(items):
            result = {}
            for key, value in items:
                if key in result:
                    raise ValueError('duplicate')
                result[key] = value
            return result
        value = json.loads(raw, object_pairs_hook=pairs)
        if type(value) is not dict:
            return unknown('invalid_public_material')
        selected = {}
        for key in ('protocol', 'selectionId', 'sourceSchemaVersion', 'targetSchemaVersion'):
            v = value.get(key)
            if isinstance(v, str) and IDENTIFIER.fullmatch(v):
                selected[key] = v
        for key in ('mainAnchorSha256', 'supervisorManifestSha256', 'releaseSelectionSha256',
                    'targetSchemaHash', 'targetIndexCatalogHash', 'targetGenesisRoot',
                    'migrationPlanSha256', 'planSha256'):
            v = value.get(key)
            if isinstance(v, str) and HASH.fullmatch(v):
                selected[key] = v
        identity = value.get('identity', {})
        if type(identity) is dict:
            selected['declaredIdentity'] = {k: identity[k] for k in
                ('installationId', 'storeId', 'generationId', 'epochId') if
                isinstance(identity.get(k), str) and IDENTIFIER.fullmatch(identity[k])}
        head = value.get('head', {})
        if type(head) is dict:
            selected['selectionGenesisOnly'] = {k: head[k] for k in
                ('position', 'version', 'commitment', 'snapshot') if
                isinstance(head.get(k), str) and
                (DECIMAL if k in ('position', 'version') else HASH).fullmatch(head[k])}
        return {'value': {'sha256': hashlib.sha256(raw).hexdigest(),
                         'dev': str(before.st_dev), 'ino': str(before.st_ino),
                         'size': before.st_size, 'declared': selected}, 'reason': None}
    except FileNotFoundError:
        return unknown('not_observed')
    except (OSError, ValueError, UnicodeError, AssertionError, RecursionError):
        return unknown('unavailable_or_invalid')
    finally:
        for fd in reversed(fds):
            os.close(fd)


def collect(inventory_module, clock_module):
    additional = ('posta-intake-coordinator.service', 'posta-witness-observe.service',
                  'posta-witness-egress-main.service', 'posta-witness-egress-dlq.service',
                  'posta-application.service', 'posta-provider-diagnostics.service',
                  'posta-sns-certificate.service', 'chronyd.service',
                  'systemd-timesyncd.service')
    inventory_module.UNITS = tuple(dict.fromkeys(inventory_module.UNITS + additional))
    inventory_module.PROCESS_UNITS = frozenset(u for u in inventory_module.UNITS if u.endswith('.service'))
    reports = {path: inventory_module.inventory(path) for path in DATABASES}
    try:
        clock = {'value': clock_module.KernelClock().sample(), 'reason': None}
    except (OSError, RuntimeError, ValueError):
        clock = unknown('kernel_clock_unavailable')
    return {'protocol': 'POSTA_HOST_METADATA_REVIEW_V1', 'checkedAtUnix': int(time.time()),
            'ready': False, 'reports': reports, 'clock': clock,
            'publicMaterials': {name: public_material(name) for name in PUBLIC},
            'currentDatabaseHead': unknown('database_not_opened'),
            'currentDatabaseSchema': unknown('database_not_opened'),
            'authenticatedAuthorityHead': unknown('authority_not_contacted'),
            'backupRestoreVerified': False}
