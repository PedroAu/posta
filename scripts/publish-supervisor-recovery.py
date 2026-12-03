#!/usr/bin/env python3
"""Publish the fixed recovery request and supervisor manifest after containment."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import types
import uuid

ENTRY = '/opt/posta-supervisor/lib/posta-supervisor-operational-v2.py'
LEDGER = '/opt/posta-supervisor/lib/posta_generation_ledger.py'
MANIFEST = '/opt/posta-supervisor/lib/posta-supervisor-v2-integrity.json'
REQUEST = '/etc/posta/intake/posta-supervisor-recovery.json'
MAIN = '/etc/posta/intake/posta-intake-main-anchor.json'
SELECTION = '/etc/posta/intake/posta-intake-coordinator-release-selection.json'
AUTHORITY = '/etc/posta/intake/posta-authority-v2-dispatch-anchor.json'
STATE = '/var/lib/posta-supervisor'
PROTOCOL = 'POSTA_SUPERVISOR_V2_RECOVERY_V1'
V3_PROTOCOL = 'POSTA_SUPERVISOR_V3_RECOVERY_V1'
SUCCESSION_PROTOCOL = 'POSTA_SUPERVISOR_V3_SUCCESSION_V1'
FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


def _canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')


def _sha(raw):
    return hashlib.sha256(raw).hexdigest()


def _directory(path, owner=0):
    if not path.startswith('/') or os.path.normpath(path) != path:
        raise RuntimeError('recovery publication unavailable')
    fd = os.open('/', FLAGS)
    try:
        for part in path.split('/')[1:]:
            child = os.open(part, FLAGS, dir_fd=fd)
            os.close(fd); fd = child
            info = os.fstat(fd)
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or info.st_mode & 0o022:
                raise RuntimeError('recovery publication unavailable')
        return fd
    except BaseException:
        os.close(fd)
        raise


def _read(path, owner=0):
    directory = _directory(str(Path(path).parent), owner)
    fd = -1
    try:
        fd = os.open(Path(path).name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory)
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_uid != owner or before.st_nlink != 1 or before.st_mode & 0o022 or not 0 < before.st_size <= 1048576:
            raise RuntimeError('recovery publication unavailable')
        raw = os.pread(fd, 1048577, 0)
        after = os.fstat(fd)
        edge = os.stat(Path(path).name, dir_fd=directory, follow_symlinks=False)
        fields = ('st_dev','st_ino','st_mode','st_uid','st_nlink','st_size','st_mtime_ns','st_ctime_ns')
        if len(raw) != before.st_size or any(getattr(before, key) != getattr(after, key) or getattr(before,key) != getattr(edge,key) for key in fields):
            raise RuntimeError('recovery publication unavailable')
        return raw
    finally:
        if fd >= 0: os.close(fd)
        os.close(directory)


def _replace(path, data, mode=0o400, owner=0):
    directory = _directory(str(Path(path).parent), owner)
    name = '.' + Path(path).name + '.' + uuid.uuid4().hex
    fd = -1
    try:
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, mode, dir_fd=directory)
        offset = 0
        while offset < len(data):
            count = os.write(fd, data[offset:])
            if count <= 0: raise OSError('short recovery publication')
            offset += count
        os.fsync(fd)
        os.close(fd); fd = -1
        os.rename(name, Path(path).name, src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
    finally:
        if fd >= 0: os.close(fd)
        os.close(directory)


def _archive(ledger, directory, kind, raw, owner):
    name = 'publication-' + kind + '-' + _sha(raw) + '.json'
    try:
        ledger._write_exclusive(directory, name, raw)
    except FileExistsError:
        if ledger._read_recovery_file(directory, name, owner)[0] != raw:
            raise RuntimeError('recovery publication archive conflicts')


def _restore_consumed_request(ledger, directory, manifest, request_path, owner):
    """Resume an interrupted request-before-manifest publication safely.

    Only a request already consumed by the immutable chain can be restored.
    Its claim cannot start a second supervisor session.
    """
    if manifest.get('protocol') not in (PROTOCOL, V3_PROTOCOL):
        return
    expected = manifest['recoveryRequestSha256'] if manifest.get('protocol') == V3_PROTOCOL else manifest['recoveryRequest']['sha256']
    current = _read(request_path, owner)
    if _sha(current) == expected:
        return
    files, _, _, _ = ledger._recovery_chain_at(directory, owner)
    consumed = [_canonical(json.loads(raw)['request']) for name, (raw, _) in files.items() if name.endswith('.claim.json')]
    matching = [raw for raw in consumed if _sha(raw) == expected]
    if len(matching) != 1:
        raise RuntimeError('interrupted recovery publication unavailable')
    _archive(ledger, directory, 'interrupted-request', current, owner)
    _replace(request_path, matching[0], owner=owner)


def _publish(entry, ledger, paths, *, owner=0):
    directory = ledger._open_state_dir()
    lock = -1
    profile = None
    try:
        lock = os.open('publication.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory)
        info = os.fstat(lock)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1:
            raise RuntimeError('publication lock unavailable')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        old_manifest_raw = _read(paths['manifest'], owner)
        old_manifest = json.loads(old_manifest_raw)
        _restore_consumed_request(ledger, directory, old_manifest, paths['request'], owner)
        bootstrap, profile, manifest = entry.load_runtime()
        if bootstrap.prove_recovery_containment(profile) is not True:
            raise RuntimeError('recovery containment unavailable')
        files, predecessor, _, _ = ledger._recovery_chain_at(directory, owner)
        anchor_raw = _read(paths['main'], owner)
        anchor = json.loads(anchor_raw)
        selection_raw = _read(paths['selection'], owner)
        authority_raw = _read(paths['authority'], owner)
        request = {
            'version': 1, 'protocol': 'POSTA_SUPERVISOR_RECOVERY_REQUEST_V1',
            'predecessorSha256': predecessor, 'installationId': anchor['installationId'],
            'storeId': anchor['storeId'], 'generationId': anchor['generationId'], 'epochId': anchor['epochId'],
            'mainDev': anchor['mainDev'], 'mainIno': anchor['mainIno'],
            'mainAnchorSha256': _sha(anchor_raw), 'releaseSelectionSha256': _sha(selection_raw),
            'authorityAnchorSha256': _sha(authority_raw),
        }
        request['requestId'] = str(uuid.uuid5(uuid.NAMESPACE_URL, 'posta-recovery:' + _sha(_canonical(request))))
        raw = _canonical(request)
        ledger.validate_recovery_request(raw)
        if bootstrap.validate_recovery_material(profile, request) is not True:
            raise RuntimeError('recovery material unavailable')
        if manifest.get('protocol') in (SUCCESSION_PROTOCOL, V3_PROTOCOL):
            normal_raw, normal_identity = entry.read_recovery_material(entry.NORMAL_MANIFEST)
            checkpoint_raw, checkpoint_identity = entry.read_recovery_material(entry.CHECKPOINT_SELECTION)
            normal = entry.validate_manifest(entry.parse_json(normal_raw))
            if manifest.get('protocol') == SUCCESSION_PROTOCOL and normal_raw != old_manifest_raw:
                raise RuntimeError('normal selected manifest unavailable')
            desired = {**normal, 'protocol': V3_PROTOCOL,
                       'normalManifestSha256': _sha(normal_raw), 'selectionSha256': _sha(checkpoint_raw),
                       'recoveryRequestSha256': _sha(raw)}
            entry.validate_manifest(desired)
            entry.validate_recovery_delta(desired, normal_raw, checkpoint_raw)
            def recheck_v3():
                if entry.read_recovery_material(entry.NORMAL_MANIFEST) != (normal_raw, normal_identity) or entry.read_recovery_material(entry.CHECKPOINT_SELECTION) != (checkpoint_raw, checkpoint_identity):
                    raise RuntimeError('selected recovery references changed')
        else:
            desired = {**manifest, 'protocol': PROTOCOL, 'recoveryRequest': {'path': REQUEST, 'sha256': _sha(raw)}}
            def recheck_v3():
                pass
        desired_raw = _canonical(desired)
        _archive(ledger, directory, 'manifest', old_manifest_raw, owner)
        try:
            old_request = _read(paths['request'], owner)
        except FileNotFoundError:
            old_request = None
        if old_request is not None:
            _archive(ledger, directory, 'request', old_request, owner)
            if old_request != raw and not any(name.endswith('.claim.json') and json.loads(value[0])['requestSha256'] == _sha(old_request) for name, value in files.items()):
                raise RuntimeError('unconsumed administrative request exists')
        # Revalidate every input and containment before selecting a new request.
        entry.capture_chain()
        if bootstrap.prove_recovery_containment(profile) is not True or ledger._recovery_chain_at(directory, owner)[0] != files or _read(paths['main'], owner) != anchor_raw or _read(paths['selection'], owner) != selection_raw or _read(paths['authority'], owner) != authority_raw:
            raise RuntimeError('recovery publication inputs changed')
        recheck_v3()
        if old_request != raw:
            _replace(paths['request'], raw, owner=owner)
        if _read(paths['manifest'], owner) != old_manifest_raw:
            raise RuntimeError('supervisor manifest changed')
        recheck_v3()
        if old_manifest_raw != desired_raw:
            _replace(paths['manifest'], desired_raw, 0o600, owner)
        if _read(paths['request'], owner) != raw or _read(paths['manifest'], owner) != desired_raw:
            raise RuntimeError('recovery publication unavailable')
        return {'published': True, 'requestSha256': _sha(raw), 'predecessorSha256': predecessor, 'admission': False, 'send': False}
    finally:
        verifier = getattr(profile, 'release_verifier', None)
        if verifier is not None: verifier.close()
        if lock >= 0: os.close(lock)
        os.close(directory)


def publish():
    if sys.platform != 'linux' or os.geteuid() != 0:
        raise RuntimeError('recovery publication unavailable')
    # Validate the ledger source against the root-protected selected manifest
    # before executing it, including during an interrupted publication retry.
    manifest = json.loads(_read(MANIFEST))
    entry_bytes = _read(ENTRY)
    ledger_bytes = _read(LEDGER)
    if manifest['sources'][LEDGER] != _sha(ledger_bytes) or manifest['sources'][ENTRY] != _sha(entry_bytes):
        raise RuntimeError('recovery ledger source unavailable')
    entry = types.ModuleType('posta_recovery_admin_entry')
    entry.__file__ = ENTRY
    exec(compile(entry_bytes, ENTRY, 'exec'), entry.__dict__)
    ledger = types.ModuleType('posta_recovery_admin_ledger')
    ledger.__file__ = LEDGER
    exec(compile(ledger_bytes, LEDGER, 'exec'), ledger.__dict__)
    return _publish(entry, ledger, {'manifest': MANIFEST, 'request': REQUEST, 'main': MAIN, 'selection': SELECTION, 'authority': AUTHORITY})


if __name__ == '__main__':
    try:
        if sys.argv[1:] != ['--publish']:
            raise RuntimeError('recovery publication unavailable')
        print(json.dumps(publish(), sort_keys=True))
    except (RuntimeError, OSError, ValueError, KeyError):
        print('recovery publication unavailable; preserved evidence requires inspection', file=sys.stderr)
        sys.exit(1)
