#!/usr/bin/env python3
"""Candidate local dirty record; never establishes admission or freshness.

The state directory is provisioned separately and is fixed for this single
installation. Missing records, restored filesystems, other privileged actors,
and writes whose fsync fails require independent reconciliation. Nothing in
this module starts a process, clears a record or grants production authority.
"""
import hashlib
import json
import os
import re
import stat
import sys
import uuid

_STATE_COMPONENTS = ("var", "lib", "posta-supervisor")
_RECORD = "generation.dirty"
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


class LedgerUnavailable(RuntimeError):
    pass


def _uuid(value):
    if not isinstance(value, str):
        raise LedgerUnavailable("generation ledger unavailable")
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError):
        raise LedgerUnavailable("generation ledger unavailable") from None
    if str(parsed) != value:
        raise LedgerUnavailable("generation ledger unavailable")
    return value


def _open_state_dir():
    if sys.platform != "linux" or os.geteuid() != 0:
        raise LedgerUnavailable("generation ledger unavailable")
    fd = os.open("/", _DIR_FLAGS)
    try:
        for component in (None, *_STATE_COMPONENTS):
            if component is not None:
                child = os.open(component, _DIR_FLAGS, dir_fd=fd)
                os.close(fd)
                fd = child
            info = os.fstat(fd)
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
                raise LedgerUnavailable("generation ledger unavailable")
        info = os.fstat(fd)
        if stat.S_IMODE(info.st_mode) != 0o700:
            raise LedgerUnavailable("generation ledger unavailable")
        return fd
    except BaseException:
        os.close(fd)
        raise


def _record_at(dir_fd, generation, invocation, boot):
    """Internal dirfd seam for tests. A success is a local record only."""
    generation, boot = _uuid(generation), _uuid(boot)
    if not isinstance(invocation, str) or not re.fullmatch(r"[0-9a-f]{32}", invocation):
        raise LedgerUnavailable("generation ledger unavailable")
    data = (json.dumps({"v": 1, "generation": generation, "invocation": invocation, "boot": boot},
                       sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")
    try:
        try: os.stat(_RECONCILIATION, dir_fd=dir_fd, follow_symlinks=False)
        except FileNotFoundError: pass
        else: raise LedgerUnavailable("generation ledger requires reconciliation")
        fd = os.open(_RECORD, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600, dir_fd=dir_fd)
        try:
            offset = 0
            while offset < len(data):
                written = os.write(fd, data[offset:])
                if written <= 0:
                    raise OSError("short ledger write")
                offset += written
            os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(dir_fd)
        try: os.stat(_RECONCILIATION, dir_fd=dir_fd, follow_symlinks=False)
        except FileNotFoundError: pass
        else: raise LedgerUnavailable("generation ledger requires reconciliation")
    except OSError as exc:
        # Never remove a partial or uncertain record. In particular, a failed
        # fsync cannot be equated with either durable creation or absence.
        raise LedgerUnavailable("generation ledger requires reconciliation") from exc
    return {"recorded": True, "admission": False, "ack": False}


def record_generation(generation, invocation):
    """Record one generation at the fixed path, without granting admission."""
    fd = _open_state_dir()
    try:
        with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as source:
            boot = source.read(128).strip()
        return _record_at(fd, generation, invocation, boot)
    finally:
        os.close(fd)


def _pin_at(dir_fd, generation, invocation, boot, *, owner=0, check_directory=lambda: None):
    """Pin the exact local record; this does not establish freshness/authority."""
    generation, boot = _uuid(generation), _uuid(boot)
    if not isinstance(invocation, str) or not re.fullmatch(r'[0-9a-f]{32}', invocation):
        raise LedgerUnavailable('generation ledger unavailable')
    expected = (json.dumps({'v': 1, 'generation': generation, 'invocation': invocation, 'boot': boot},
                           sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
    directory = os.dup(dir_fd)
    fd = -1
    try:
        fd = os.open(_RECORD, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory)
        initial = os.fstat(fd)
        fields = ('st_dev', 'st_ino', 'st_uid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        class Pin:
            closed = False
            def check(self):
                if self.closed: raise LedgerUnavailable('generation ledger unavailable')
                try:
                    check_directory()
                    before = os.fstat(fd)
                    path = os.stat(_RECORD, dir_fd=directory, follow_symlinks=False)
                    if (not stat.S_ISREG(before.st_mode) or before.st_uid != owner or stat.S_IMODE(before.st_mode) != 0o600 or before.st_nlink != 1 or
                        not stat.S_ISREG(path.st_mode) or (path.st_dev, path.st_ino) != (initial.st_dev, initial.st_ino) or
                        any(getattr(initial, name) != getattr(before, name) for name in fields) or
                        os.pread(fd, len(expected) + 1, 0) != expected):
                        raise LedgerUnavailable('generation ledger unavailable')
                    after = os.fstat(fd)
                    path_after = os.stat(_RECORD, dir_fd=directory, follow_symlinks=False)
                    if (not stat.S_ISREG(path_after.st_mode) or
                            (path_after.st_dev, path_after.st_ino) != (initial.st_dev, initial.st_ino)):
                        raise LedgerUnavailable('generation ledger unavailable')
                    if any(getattr(initial, name) != getattr(after, name) for name in fields):
                        raise LedgerUnavailable('generation ledger unavailable')
                    check_directory()
                except OSError as exc:
                    raise LedgerUnavailable('generation ledger unavailable') from exc
                return True
            def close(self):
                if not self.closed:
                    self.closed = True
                    os.close(fd)
                    os.close(directory)
        pin = Pin()
        pin.check()
        return pin
    except BaseException:
        if fd >= 0: os.close(fd)
        os.close(directory)
        raise


def pin_generation(generation, invocation, boot):
    """Pin only the fixed state directory on Linux; no production admission."""
    directory = _open_state_dir()
    try:
        identity = os.fstat(directory)
        def check_directory():
            current = _open_state_dir()
            try:
                actual = os.fstat(current)
                if (actual.st_dev, actual.st_ino) != (identity.st_dev, identity.st_ino):
                    raise LedgerUnavailable('generation ledger unavailable')
            finally: os.close(current)
        return _pin_at(directory, generation, invocation, boot, check_directory=check_directory)
    finally:
        os.close(directory)


_RECONCILIATION = 'reconciliation.required'
_REASONS = frozenset(('supervisor_failure', 'startup_failure', 'child_failure'))


def _reconciliation_at(dir_fd, generation, invocation, boot, reason, *, owner=0):
    """Write one immutable local failure observation; never clear dirty."""
    if type(reason) is not str or reason not in _REASONS: raise LedgerUnavailable('generation ledger unavailable')
    pin = _pin_at(dir_fd, generation, invocation, boot, owner=owner)
    try:
        pin.check()
        data = (json.dumps({'v': 1, 'generation': generation, 'invocation': invocation,
                            'boot': boot, 'reason': reason}, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
        fd = os.open(_RECONCILIATION, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600, dir_fd=dir_fd)
        try:
            offset = 0
            while offset < len(data):
                written = os.write(fd, data[offset:])
                if written <= 0: raise OSError('short reconciliation write')
                offset += written
            os.fsync(fd)
        finally: os.close(fd)
        os.fsync(dir_fd)
        pin.check()
        return {'recorded': True, 'reconciliationRequired': True, 'admission': False, 'ack': False}
    except OSError as exc:
        raise LedgerUnavailable('reconciliation record unavailable') from exc
    finally: pin.close()


def record_reconciliation(generation, invocation, boot, reason):
    pin = pin_generation(generation, invocation, boot)
    try:
        directory = _open_state_dir()
        try:
            result = _reconciliation_at(directory, generation, invocation, boot, reason)
            pin.check()
            return result
        finally: os.close(directory)
    finally: pin.close()


def _inspect_at(dir_fd, *, owner=0):
    """Describe local facts; absence never establishes independent authority."""
    try:
        fd = os.open(_RECORD, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=dir_fd)
    except FileNotFoundError:
        return {'state': 'unanchored', 'reconciliationRequired': True, 'admission': False, 'ack': False}
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1:
            raise LedgerUnavailable('generation ledger unavailable')
        raw = os.read(fd, 4097)
        if len(raw) > 4096: raise LedgerUnavailable('generation ledger unavailable')
        try: record = json.loads(raw)
        except (ValueError, UnicodeError) as exc: raise LedgerUnavailable('generation ledger unavailable') from exc
    finally: os.close(fd)
    if type(record) is not dict or set(record) != {'v', 'generation', 'invocation', 'boot'} or type(record['v']) is not int or record['v'] != 1:
        raise LedgerUnavailable('generation ledger unavailable')
    pin = _pin_at(dir_fd, record['generation'], record['invocation'], record['boot'], owner=owner)
    try:
        pin.check()
        try: fd = os.open(_RECONCILIATION, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=dir_fd)
        except FileNotFoundError:
            return {'state': 'dirty', 'reconciliationRequired': True, 'reason': None, 'admission': False, 'ack': False}
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode): raise LedgerUnavailable('reconciliation record unavailable')
            raw = os.read(fd, 4097); after = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or len(raw) > 4096 or
                any(getattr(info, key) != getattr(after, key) for key in ('st_dev','st_ino','st_uid','st_mode','st_nlink','st_size','st_mtime_ns','st_ctime_ns'))):
                raise LedgerUnavailable('reconciliation record unavailable')
            try: value = json.loads(raw)
            except (ValueError, UnicodeError) as exc: raise LedgerUnavailable('reconciliation record unavailable') from exc
            if type(value) is not dict or set(value) != {'v', 'generation', 'invocation', 'boot', 'reason'} or type(value.get('reason')) is not str or value.get('reason') not in _REASONS:
                raise LedgerUnavailable('reconciliation record unavailable')
            expected = {**record, 'reason': value['reason']}
            canonical = (json.dumps(expected, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
            if raw != canonical: raise LedgerUnavailable('reconciliation record unavailable')
            path = os.stat(_RECONCILIATION, dir_fd=dir_fd, follow_symlinks=False)
            if (path.st_dev, path.st_ino) != (info.st_dev, info.st_ino) or not stat.S_ISREG(path.st_mode):
                raise LedgerUnavailable('reconciliation record unavailable')
        finally: os.close(fd)
        pin.check()
        return {'state': 'dirty', 'reconciliationRequired': True, 'reason': value['reason'], 'admission': False, 'ack': False}
    finally: pin.close()


def inspect_reconciliation():
    directory = _open_state_dir()
    try:
        original = os.fstat(directory)
        result = _inspect_at(directory)
        current = _open_state_dir()
        try:
            actual = os.fstat(current)
            if (actual.st_dev, actual.st_ino) != (original.st_dev, original.st_ino):
                raise LedgerUnavailable('generation ledger unavailable')
        finally: os.close(current)
        return result
    finally: os.close(directory)


_RECOVERY_REQUEST_FIELDS = frozenset((
    'version', 'protocol', 'requestId', 'predecessorSha256', 'installationId',
    'storeId', 'generationId', 'epochId', 'mainDev', 'mainIno',
    'mainAnchorSha256', 'releaseSelectionSha256', 'authorityAnchorSha256',
))
_PIN_FIELDS = ('st_dev', 'st_ino', 'st_uid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
_SUCCESSION_PROTOCOL = 'POSTA_SUPERVISOR_SUCCESSION_REQUEST_V1'
_SUCCESSION_FIELDS = (_RECOVERY_REQUEST_FIELDS | frozenset((
    'selectionSha256', 'migrationSealSha256', 'handoverSha256', 'finalizationEvidenceSha256',
    'policyVersion', 'predecessorGenerationId', 'predecessorEpochId',
    'recoveryClaimSha256', 'recoveryResultSha256',
)))


def _canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True) + '\n').encode('ascii')


_INGRESS_PROTOCOL = 'POSTA_INGRESS_PROOF_V1'


def _marker_pairs(pairs):
    keys = [key for key, _ in pairs]
    if len(set(keys)) != len(keys):
        raise ValueError('duplicate key')
    return dict(pairs)


def _marker_constant(_name):
    raise ValueError('non-finite number')


def _ingress_marker_name(tip):
    return 'recovery-' + tip + '.ingress.json'


def _validate_ingress_marker(raw, tip, normal):
    """Bind one local POSTA_INGRESS_PROOF_V1 marker to its chain node only.

    Full record validation belongs to the pinned proof module. The ledger only
    refuses a marker that is non-canonical, of the wrong kind for its node, or
    bound to another tip. Releases without this rule see an unknown chain file
    and refuse to start, which is intended for an open ingress generation.
    """
    try:
        if type(raw) is not bytes or not 0 < len(raw) <= 4096:
            raise LedgerUnavailable('ingress marker unavailable')
        value = json.loads(raw, object_pairs_hook=_marker_pairs, parse_constant=_marker_constant)
        if (type(value) is not dict or _canonical(value) != raw or value.get('protocol') != _INGRESS_PROTOCOL or
                value.get('kind') != ('open' if normal else 'seal') or value.get('ledgerTipSha256') != tip):
            raise LedgerUnavailable('ingress marker unavailable')
        return value
    except (ValueError, TypeError, UnicodeError) as exc:
        raise LedgerUnavailable('ingress marker unavailable') from exc


def _sha(raw):
    return hashlib.sha256(raw).hexdigest()


def validate_recovery_request(raw):
    try:
        if type(raw) is not bytes or not 0 < len(raw) <= 8192:
            raise LedgerUnavailable('recovery request unavailable')
        value = json.loads(raw)
        if type(value) is not dict or set(value) != _RECOVERY_REQUEST_FIELDS or _canonical(value) != raw:
            raise LedgerUnavailable('recovery request unavailable')
        if type(value['version']) is not int or value['version'] != 1 or value['protocol'] != 'POSTA_SUPERVISOR_RECOVERY_REQUEST_V1' or value['storeId'] != 'main':
            raise LedgerUnavailable('recovery request unavailable')
        _uuid(value['requestId'])
        for key in ('predecessorSha256', 'mainAnchorSha256', 'releaseSelectionSha256', 'authorityAnchorSha256'):
            if type(value[key]) is not str or not re.fullmatch(r'[a-f0-9]{64}', value[key]):
                raise LedgerUnavailable('recovery request unavailable')
        for key in ('installationId', 'generationId', 'epochId'):
            if type(value[key]) is not str or not re.fullmatch(r'[A-Za-z0-9._-]{1,128}', value[key]):
                raise LedgerUnavailable('recovery request unavailable')
        for key in ('mainDev', 'mainIno'):
            if type(value[key]) is not str or not re.fullmatch(r'0|[1-9][0-9]{0,19}', value[key]):
                raise LedgerUnavailable('recovery request unavailable')
        return value
    except (ValueError, UnicodeError, TypeError) as exc:
        raise LedgerUnavailable('recovery request unavailable') from exc


def validate_succession_request(raw):
    """Parse protected V3 selection bindings; this is not authority evidence."""
    try:
        if type(raw) is not bytes or not 0 < len(raw) <= 16384:
            raise LedgerUnavailable('succession request unavailable')
        value = json.loads(raw)
        if type(value) is not dict or set(value) != _SUCCESSION_FIELDS or _canonical(value) != raw or value['protocol'] != _SUCCESSION_PROTOCOL:
            raise LedgerUnavailable('succession request unavailable')
        base = {key: value[key] for key in _RECOVERY_REQUEST_FIELDS}
        base['protocol'] = 'POSTA_SUPERVISOR_RECOVERY_REQUEST_V1'
        validate_recovery_request(_canonical(base))
        for key in ('selectionSha256', 'migrationSealSha256', 'handoverSha256', 'finalizationEvidenceSha256'):
            if type(value[key]) is not str or not re.fullmatch(r'[a-f0-9]{64}', value[key]):
                raise LedgerUnavailable('succession request unavailable')
        for key in ('policyVersion', 'predecessorGenerationId', 'predecessorEpochId'):
            if type(value[key]) is not str or not re.fullmatch(r'[A-Za-z0-9._-]{1,128}', value[key]):
                raise LedgerUnavailable('succession request unavailable')
        if value['generationId'] == value['predecessorGenerationId'] or value['epochId'] == value['predecessorEpochId']:
            raise LedgerUnavailable('succession requires a new authority generation')
        for key in ('recoveryClaimSha256', 'recoveryResultSha256'):
            if value[key] is not None and (type(value[key]) is not str or not re.fullmatch(r'[a-f0-9]{64}', value[key])):
                raise LedgerUnavailable('succession recovery link unavailable')
        if (value['recoveryClaimSha256'] is None) != (value['recoveryResultSha256'] is None):
            raise LedgerUnavailable('succession recovery link unavailable')
        return value
    except (ValueError, TypeError, UnicodeError) as exc:
        raise LedgerUnavailable('succession request unavailable') from exc


def _validate_chain_request(value):
    if type(value) is not dict:
        raise LedgerUnavailable('generation chain request unavailable')
    raw = _canonical(value)
    return validate_succession_request(raw) if value.get('protocol') == _SUCCESSION_PROTOCOL else validate_recovery_request(raw)


def _check_chain_transition(request, prior, files, tip):
    normal = request['protocol'] == _SUCCESSION_PROTOCOL
    if not normal:
        if prior and any(request[key] != prior[key] for key in _RECOVERY_REQUEST_FIELDS - {'requestId', 'predecessorSha256', 'protocol'}):
            raise LedgerUnavailable('recovery materials changed')
        return
    if prior is None:
        if request['recoveryClaimSha256'] is not None or _RECONCILIATION in files:
            raise LedgerUnavailable('succession requires predecessor reconciliation')
        return
    # A consumed normal claim cannot be resumed as a new normal invocation.
    # Its uncertainty must first pass through a distinct recovery session.
    if prior['protocol'] == _SUCCESSION_PROTOCOL:
        raise LedgerUnavailable('succession requires predecessor reconciliation')
    result_name = 'recovery-' + tip + '.result.json'
    if result_name not in files or request['recoveryClaimSha256'] != tip or request['recoveryResultSha256'] != _sha(files[result_name][0]):
        raise LedgerUnavailable('succession recovery result unavailable')
    result = _validate_recovery_result(files[result_name][0], tip)
    if result['outcome'] != 'reconciled':
        raise LedgerUnavailable('succession predecessor remains uncertain')
    if request['installationId'] != prior['installationId'] or request['storeId'] != prior['storeId'] or request['predecessorGenerationId'] != prior['generationId'] or request['predecessorEpochId'] != prior['epochId']:
        raise LedgerUnavailable('succession predecessor identity differs')


def _read_recovery_file(directory, name, owner):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory)
    try:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_uid != owner or stat.S_IMODE(before.st_mode) != 0o600 or before.st_nlink != 1 or not 0 < before.st_size <= 16384:
            raise LedgerUnavailable('recovery ledger unavailable')
        raw = os.pread(fd, 16385, 0)
        after = os.fstat(fd)
        edge = os.stat(name, dir_fd=directory, follow_symlinks=False)
        pin = tuple(getattr(before, key) for key in _PIN_FIELDS)
        if len(raw) != before.st_size or pin != tuple(getattr(after, key) for key in _PIN_FIELDS) or pin != tuple(getattr(edge, key) for key in _PIN_FIELDS):
            raise LedgerUnavailable('recovery ledger unavailable')
        return raw, pin
    finally:
        os.close(fd)


def _write_exclusive(directory, name, data):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory)
    try:
        offset = 0
        while offset < len(data):
            written = os.write(fd, data[offset:])
            if written <= 0:
                raise OSError('short recovery ledger write')
            offset += written
        os.fsync(fd)
    finally:
        os.close(fd)
    os.fsync(directory)


def _chain_names(directory):
    # dup()/fork() share a directory open-file offset. Open a fresh description
    # for each enumeration, so simultaneous readers cannot skip each other's
    # entries while retaining the already-pinned parent directory.
    scan = os.open('.', _DIR_FLAGS, dir_fd=directory)
    try: return {name for name in os.listdir(scan) if name.startswith('recovery-')}
    finally: os.close(scan)


def _recovery_chain_at(directory, owner):
    # Inspect the unchanged V1 root and its optional failure detail first.
    if _inspect_at(directory, owner=owner)['state'] != 'dirty':
        raise LedgerUnavailable('recovery predecessor unavailable')
    files = {_RECORD: _read_recovery_file(directory, _RECORD, owner)}
    try:
        files[_RECONCILIATION] = _read_recovery_file(directory, _RECONCILIATION, owner)
    except FileNotFoundError:
        pass
    names = _chain_names(directory)
    if len(names) > 2048:
        raise LedgerUnavailable('recovery chain unavailable')
    tip = _sha(files[_RECORD][0])
    root_record = json.loads(files[_RECORD][0])
    requests, sessions = set(), {root_record['generation']}
    invocations = {root_record['invocation']}
    normal_generations, normal_epochs = set(), set()
    prior_request = None
    while True:
        name = 'recovery-' + tip + '.claim.json'
        if name not in names:
            break
        raw, pin = _read_recovery_file(directory, name, owner)
        try:
            claim = json.loads(raw)
            if type(claim) is not dict or set(claim) != {'v', 'protocol', 'predecessorSha256', 'requestSha256', 'request', 'generation', 'invocation', 'boot'} or _canonical(claim) != raw:
                raise LedgerUnavailable('recovery claim unavailable')
            request = _validate_chain_request(claim['request'])
            normal = request['protocol'] == _SUCCESSION_PROTOCOL
            protocol = 'POSTA_SUPERVISOR_SUCCESSION_CLAIM_V1' if normal else 'POSTA_SUPERVISOR_RECOVERY_CLAIM_V1'
            if type(claim['v']) is not int or claim['v'] != 1 or claim['protocol'] != protocol or claim['predecessorSha256'] != tip or request['predecessorSha256'] != tip or claim['requestSha256'] != _sha(_canonical(request)):
                raise LedgerUnavailable('recovery claim unavailable')
            _uuid(claim['generation']); _uuid(claim['boot'])
            if type(claim['invocation']) is not str or not re.fullmatch(r'[a-f0-9]{32}', claim['invocation']) or request['requestId'] in requests or claim['generation'] in sessions:
                raise LedgerUnavailable('recovery claim unavailable')
            _check_chain_transition(request, prior_request, files, tip)
            if normal and (claim['invocation'] in invocations or request['generationId'] in normal_generations or request['epochId'] in normal_epochs):
                raise LedgerUnavailable('succession replay unavailable')
        except (ValueError, TypeError, UnicodeError) as exc:
            raise LedgerUnavailable('recovery claim unavailable') from exc
        requests.add(request['requestId']); sessions.add(claim['generation'])
        invocations.add(claim['invocation'])
        if normal:
            normal_generations.update((request['predecessorGenerationId'], request['generationId']))
            normal_epochs.update((request['predecessorEpochId'], request['epochId']))
        prior_request = request
        files[name] = (raw, pin)
        names.remove(name)
        tip = _sha(raw)
        marker_name = _ingress_marker_name(tip)
        if marker_name in names:
            marker_raw, marker_pin = _read_recovery_file(directory, marker_name, owner)
            _validate_ingress_marker(marker_raw, tip, normal)
            files[marker_name] = (marker_raw, marker_pin)
            names.remove(marker_name)
        result_name = 'recovery-' + tip + '.result.json'
        if result_name in names:
            if normal:
                raise LedgerUnavailable('normal succession cannot carry a recovery result')
            result_raw, result_pin = _read_recovery_file(directory, result_name, owner)
            _validate_recovery_result(result_raw, tip)
            files[result_name] = (result_raw, result_pin)
            names.remove(result_name)
    if names:
        # Orphans, partial publications and branches cannot be ignored.
        raise LedgerUnavailable('recovery chain unavailable')
    if _chain_names(directory) != {name for name in files if name.startswith('recovery-')}:
        raise LedgerUnavailable('recovery chain changed during inspection')
    return files, tip, requests, sessions


def _validate_recovery_result(raw, claim_sha256):
    try:
        value = json.loads(raw)
        if type(value) is not dict or set(value) != {'v', 'claimSha256', 'operation', 'outcome'} or _canonical(value) != raw or type(value['v']) is not int or value['v'] != 1 or value['claimSha256'] != claim_sha256:
            raise LedgerUnavailable('recovery result unavailable')
        if value['operation'] not in ('reconcile-committed', 'reconcile-uncommitted', 'recovery-barrier') or value['outcome'] not in ('reconciled', 'barrier-installed', 'uncertain', 'failed'):
            raise LedgerUnavailable('recovery result unavailable')
        if (value['outcome'] == 'reconciled' and value['operation'] == 'recovery-barrier') or (value['outcome'] == 'barrier-installed' and value['operation'] != 'recovery-barrier'):
            raise LedgerUnavailable('recovery result unavailable')
        return value
    except (ValueError, TypeError, UnicodeError) as exc:
        raise LedgerUnavailable('recovery result unavailable') from exc


def _claim_recovery_at(directory, raw, generation, invocation, boot, *, owner=0, check_directory=lambda: None, _succession=False):
    request = validate_succession_request(raw) if _succession else validate_recovery_request(raw)
    _uuid(generation); _uuid(boot)
    if type(invocation) is not str or not re.fullmatch(r'[a-f0-9]{32}', invocation):
        raise LedgerUnavailable('recovery session unavailable')
    held = os.dup(directory)
    try:
        check_directory()
        ancestors, predecessor, requests, sessions = _recovery_chain_at(held, owner)
        if request['predecessorSha256'] != predecessor or request['requestId'] in requests or generation in sessions:
            raise LedgerUnavailable('recovery predecessor already consumed')
        previous_claim = next((json.loads(value[0]) for name, value in ancestors.items() if name.endswith('.claim.json') and _sha(value[0]) == predecessor), None)
        _check_chain_transition(request, previous_claim['request'] if previous_claim else None, ancestors, predecessor)
        if _succession:
            for name, value in ancestors.items():
                if name == _RECORD or name.endswith('.claim.json'):
                    ancestor = json.loads(value[0])
                    normal_ancestor = ancestor.get('protocol') == 'POSTA_SUPERVISOR_SUCCESSION_CLAIM_V1'
                    old = ancestor.get('request', {})
                    if ancestor['invocation'] == invocation or (normal_ancestor and (request['generationId'] in (old['generationId'], old['predecessorGenerationId']) or request['epochId'] in (old['epochId'], old['predecessorEpochId']))):
                        raise LedgerUnavailable('succession replay unavailable')
        claim = {'v': 1, 'protocol': 'POSTA_SUPERVISOR_SUCCESSION_CLAIM_V1' if _succession else 'POSTA_SUPERVISOR_RECOVERY_CLAIM_V1', 'predecessorSha256': predecessor, 'requestSha256': _sha(raw), 'request': request, 'generation': generation, 'invocation': invocation, 'boot': boot}
        claim_bytes = _canonical(claim)
        _write_exclusive(held, 'recovery-' + predecessor + '.claim.json', claim_bytes)
        expected, tip, _, _ = _recovery_chain_at(held, owner)
        if tip != _sha(claim_bytes) or any(expected.get(name) != value for name, value in ancestors.items()):
            raise LedgerUnavailable('recovery chain changed during claim')
        class RecoveryPin:
            closed = False
            claim_sha256 = tip
            def check(self):
                if self.closed:
                    raise LedgerUnavailable('recovery pin unavailable')
                check_directory()
                actual, actual_tip, _, _ = _recovery_chain_at(held, owner)
                if actual != expected or actual_tip != tip:
                    raise LedgerUnavailable('recovery chain changed')
                check_directory()
                return True
            def record_result(self, operation, outcome):
                if _succession:
                    raise LedgerUnavailable('normal succession cannot issue recovery results')
                self.check()
                data = _canonical({'v': 1, 'claimSha256': tip, 'operation': operation, 'outcome': outcome})
                _validate_recovery_result(data, tip)
                name = 'recovery-' + tip + '.result.json'
                # Identical durable acknowledgement may be retried, but a
                # different result can never overwrite a previous outcome.
                if name in expected:
                    if expected[name][0] != data:
                        raise LedgerUnavailable('recovery result conflicts')
                    return True
                _write_exclusive(held, name, data)
                current, current_tip, _, _ = _recovery_chain_at(held, owner)
                if current_tip != tip or any(current.get(key) != value for key, value in expected.items()):
                    raise LedgerUnavailable('recovery chain changed during result')
                expected.update(current)
                self.check()
                return True
            def record_ingress(self, raw):
                # One exclusive marker per chain node, written and synced
                # before the witness is asked to accept the same record.
                # This patch writes only ``open``; no seal writer exists.
                if not _succession:
                    raise LedgerUnavailable('recovery sessions cannot record ingress markers')
                self.check()
                _validate_ingress_marker(raw, tip, _succession)
                name = _ingress_marker_name(tip)
                if name in expected:
                    raise LedgerUnavailable('ingress marker already recorded')
                _write_exclusive(held, name, raw)
                current, current_tip, _, _ = _recovery_chain_at(held, owner)
                if current_tip != tip or current.get(name, (None,))[0] != raw or any(current.get(key) != value for key, value in expected.items()):
                    raise LedgerUnavailable('recovery chain changed during ingress marker')
                expected.update(current)
                self.check()
                return True
            def close(self):
                if not self.closed:
                    self.closed = True
                    os.close(held)
        pin = RecoveryPin()
        pin.check()
        if _succession:
            # Deliberately expose no recovery-only operation on the normal pin.
            class SuccessionPin:
                claim_sha256 = tip
                def check(self): return pin.check()
                def record_ingress_open(self, raw): return pin.record_ingress(raw)
                def close(self): pin.close()
            return SuccessionPin()
        return pin
    except OSError as exc:
        os.close(held)
        raise LedgerUnavailable('recovery claim requires reconciliation') from exc
    except BaseException:
        os.close(held)
        raise


def _claim_fixed(request_raw, generation, invocation, boot, *, succession=False):
    """Claim a successor after the protected bootstrap proves containment.

    This ledger is not itself a containment verifier or an admission issuer.
    It preserves the V1 predecessor and excludes a second successor.
    """
    directory = _open_state_dir()
    try:
        identity = os.fstat(directory)
        def check_directory():
            current = _open_state_dir()
            try:
                actual = os.fstat(current)
                if (actual.st_dev, actual.st_ino) != (identity.st_dev, identity.st_ino):
                    raise LedgerUnavailable('recovery directory changed')
            finally:
                os.close(current)
        return _claim_recovery_at(directory, request_raw, generation, invocation, boot, check_directory=check_directory, _succession=succession)
    finally:
        os.close(directory)


def claim_recovery(request_raw, generation, invocation, boot):
    return _claim_fixed(request_raw, generation, invocation, boot)


def claim_succession(request_raw, generation, invocation, boot):
    """Claim one normal successor after protected bootstrap checks live authority.

    A local claim never supplies containment or authority evidence itself.
    The bootstrap must revalidate its pinned V3 selection and live authority
    before admitting children/scopes, and keep this chain pin for its lifetime.
    """
    return _claim_fixed(request_raw, generation, invocation, boot, succession=True)


def inspect_succession_predecessor():
    """Read local lineage for request construction, without issuing admission."""
    directory = _open_state_dir()
    try:
        identity = os.fstat(directory)
        files, tip, _, _ = _recovery_chain_at(directory, 0)
        latest = next((json.loads(raw) for name, (raw, _) in files.items()
                       if name.endswith('.claim.json') and _sha(raw) == tip), None)
        result_name = 'recovery-' + tip + '.result.json'
        recovery = latest is not None and latest['protocol'] == 'POSTA_SUPERVISOR_RECOVERY_CLAIM_V1'
        result = _validate_recovery_result(files[result_name][0], tip) if result_name in files else None
        current = _open_state_dir()
        try:
            actual = os.fstat(current)
            checked, checked_tip, _, _ = _recovery_chain_at(current, 0)
            if (actual.st_dev, actual.st_ino) != (identity.st_dev, identity.st_ino) or checked != files or checked_tip != tip:
                raise LedgerUnavailable('succession lineage changed during inspection')
        finally: os.close(current)
        return {'predecessorSha256': tip, 'predecessorMode': 'recovery' if recovery else 'normal' if latest else 'dirty',
                'recoveryClaimSha256': tip if recovery and result and result['outcome'] == 'reconciled' else None,
                'recoveryResultSha256': _sha(files[result_name][0]) if recovery and result and result['outcome'] == 'reconciled' else None,
                'admission': False, 'ack': False}
    finally: os.close(directory)


def _latest_ingress_marker(files):
    # Chain files are collected root first, so the last marker is the newest.
    markers = [name for name in files if name.endswith('.ingress.json')]
    return files[markers[-1]][0] if markers else None


def inspect_ingress_marker():
    """Return the latest local ingress marker of the verified chain, or None.

    A marker is diagnostic and comparison material only. Its absence never
    proves coverage; the independent witness remains the admission source.
    """
    directory = _open_state_dir()
    try:
        identity = os.fstat(directory)
        files, tip, _, _ = _recovery_chain_at(directory, 0)
        current = _open_state_dir()
        try:
            actual = os.fstat(current)
            checked, checked_tip, _, _ = _recovery_chain_at(current, 0)
            if (actual.st_dev, actual.st_ino) != (identity.st_dev, identity.st_ino) or checked != files or checked_tip != tip:
                raise LedgerUnavailable('ingress marker changed during inspection')
        finally: os.close(current)
        return {'predecessorSha256': tip, 'marker': _latest_ingress_marker(files)}
    finally: os.close(directory)


if __name__ == '__main__':
    try:
        if len(sys.argv) != 2 or sys.argv[1] != '--inspect': raise LedgerUnavailable('generation ledger unavailable')
        print(json.dumps(inspect_reconciliation(), sort_keys=True))
    except (LedgerUnavailable, OSError, ValueError):
        print(json.dumps({'state': 'unknown', 'reconciliationRequired': True, 'admission': False, 'ack': False}), file=sys.stderr)
        sys.exit(1)
