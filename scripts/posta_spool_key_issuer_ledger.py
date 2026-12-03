#!/usr/bin/python3
"""Private write-ahead custody for an administrative spool-key issuer.

This filesystem component freezes bytes; it does not authenticate a witness,
perform network I/O, issue key attestations or enable a spool. Production must
compose it with the fixed administrative issuer and fresh verified observations.
"""
import fcntl
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import stat
import struct
import sys

DIRECTORY = '/var/lib/posta-spool-key-issuer'
FLAGS = os.O_NOFOLLOW | os.O_CLOEXEC
MAX_INTENT = 262144
UUID = re.compile('[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}')
HASH = re.compile('[0-9a-f]{64}')


def _fail():
    raise RuntimeError('spool key issuer ledger unavailable')


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True) + '\n').encode('ascii')


def _pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            _fail()
        result[key] = value
    return result


def _parse(raw):
    try:
        result = json.loads(raw, object_pairs_hook=_pairs, parse_constant=lambda _: _fail())
    except (ValueError, UnicodeError, RecursionError):
        _fail()
    return result


def _digest(raw):
    return hashlib.sha256(raw).hexdigest()


def _identity(value):
    return dict(dev=str(value.st_dev), ino=str(value.st_ino), size=str(value.st_size))


def capture_intent(raw):
    if type(raw) is not bytes or not 1 < len(raw) <= MAX_INTENT:
        _fail()
    value = _parse(raw)
    if (type(value) is not dict or canonical(value) != raw or set(value) !=
            {'protocol', 'operationId', 'configurationSha256', 'operationDigest', 'transactionBody', 'materialSha256'} or
            value['protocol'] != 'POSTA_SPOOL_KEY_ISSUER_INTENT_V1' or
            not isinstance(value['operationId'], str) or UUID.fullmatch(value['operationId']) is None):
        _fail()
    for field in ('configurationSha256', 'operationDigest'):
        if not isinstance(value[field], str) or HASH.fullmatch(value[field]) is None:
            _fail()
    materials = value['materialSha256']
    if (type(materials) is not dict or not materials or not set(materials) <= {'payload', 'dedup'} or
            any(not isinstance(item, str) or HASH.fullmatch(item) is None for item in materials.values()) or
            len(set(materials.values())) != len(materials)):
        _fail()
    body = value['transactionBody']
    if not isinstance(body, str) or not 1 < len(body.encode('utf8')) <= MAX_INTENT // 2:
        _fail()
    transaction = _parse(body)
    if (type(transaction) is not dict or set(transaction) != {'TransactItems', 'ClientRequestToken'} or
            type(transaction['TransactItems']) is not list or not 1 <= len(transaction['TransactItems']) <= 100 or
            json.dumps(transaction, separators=(',', ':'), ensure_ascii=False) != body):
        _fail()
    unsigned = {'TransactItems': transaction['TransactItems']}
    token_bytes = json.dumps(['posta/spool-key-reservation-transaction/v1', unsigned], separators=(',', ':'), ensure_ascii=False).encode('utf8')
    if transaction['ClientRequestToken'] != _digest(token_bytes)[:36]:
        _fail()
    return value


def _verify_materials(intent, materials):
    transaction = _parse(intent['transactionBody'])
    puts = [item.get('Put', {}).get('Item') for item in transaction['TransactItems'] if type(item) is dict]
    puts = [item for item in puts if type(item) is dict]
    operations = [item for item in puts if item.get('sk') == {'S': 'OP#' + intent['operationId']}]
    if len(operations) != 1 or operations[0].get('operation_digest') != {'S': intent['operationDigest']}:
        _fail()
    statement = operations[0].get('statement_bytes', {}).get('S')
    if not isinstance(statement, str) or _digest(statement.encode('utf8')) != intent['operationDigest']:
        _fail()
    rows = [item for item in puts if isinstance(item.get('sk', {}).get('S'), str) and item['sk']['S'].startswith('MATERIAL#')]
    if len(rows) != len(materials):
        _fail()
    seen = set()
    for row in rows:
        purpose = row.get('purpose', {}).get('S')
        installation = row.get('installation_id', {}).get('S')
        if (purpose not in materials or purpose in seen or not isinstance(installation, str) or
                re.fullmatch('[A-Za-z0-9._-]{1,128}', installation) is None):
            _fail()
        seen.add(purpose)
        material = materials[purpose]
        fingerprint = _digest(material)
        fields = ['posta/key-material-commitment/v1', installation]
        framed = b''.join(struct.pack('>I', len(value.encode('utf8'))) + value.encode('utf8') for value in fields)
        commitment = hmac.new(material, framed, hashlib.sha256).hexdigest()
        if (row.get('sk') != {'S': 'MATERIAL#' + fingerprint} or
                row.get('material_sha256') != {'S': fingerprint} or
                row.get('material_commitment') != {'S': commitment}):
            _fail()


class IssuerLedger:
    """Own an already-open protected directory and its nonblocking flock.

    Alternate owned directory FDs support isolated tests, as in the existing
    PreparedPublication. Public production entry uses open_fixed_issuer only.
    """
    def __init__(self, directory_fd, owner=0, group=0, directory_path=None):
        self.directory = os.dup(directory_fd)
        self.owner, self.group, self.path = owner, group, directory_path
        self.lock = -1
        try:
            info = os.fstat(self.directory)
            if (not stat.S_ISDIR(info.st_mode) or (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (owner, group, 0o700)):
                _fail()
            self.directory_identity = (info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode)
            self.lock = os.open('issuer.lock', os.O_RDWR | os.O_CREAT | FLAGS, 0o600, dir_fd=self.directory)
            lock = os.fstat(self.lock)
            if (not stat.S_ISREG(lock.st_mode) or lock.st_nlink != 1 or
                    (lock.st_uid, lock.st_gid, stat.S_IMODE(lock.st_mode)) != (owner, group, 0o600)):
                _fail()
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            os.fsync(self.lock)
            os.fsync(self.directory)
            self.lock_identity = (lock.st_dev, lock.st_ino)
            self._check()
        except BaseException:
            self.close()
            raise

    def close(self):
        for field in ('lock', 'directory'):
            descriptor = getattr(self, field, -1)
            if descriptor >= 0:
                os.close(descriptor)
                setattr(self, field, -1)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def _check(self):
        info = os.fstat(self.directory)
        actual = (info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode)
        if actual != self.directory_identity:
            _fail()
        if self.path is not None:
            edge = os.stat(self.path, follow_symlinks=False)
            if (edge.st_dev, edge.st_ino, edge.st_uid, edge.st_gid, edge.st_mode) != actual:
                _fail()
        lock = os.stat('issuer.lock', dir_fd=self.directory, follow_symlinks=False)
        pinned = os.fstat(self.lock)
        if ((lock.st_dev, lock.st_ino) != self.lock_identity or
                (pinned.st_dev, pinned.st_ino) != self.lock_identity or lock.st_nlink != 1 or
                (lock.st_uid, lock.st_gid, stat.S_IMODE(lock.st_mode)) != (self.owner, self.group, 0o600)):
            _fail()

    def _read(self, name, limit):
        self._check()
        fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | FLAGS, dir_fd=self.directory)
        try:
            before = os.fstat(fd)
            if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or not 0 < before.st_size <= limit or
                    (before.st_uid, before.st_gid, stat.S_IMODE(before.st_mode)) != (self.owner, self.group, 0o400)):
                _fail()
            raw = os.pread(fd, limit + 1, 0)
            after = os.fstat(fd)
            edge = os.stat(name, dir_fd=self.directory, follow_symlinks=False)
            fields = ('st_dev','st_ino','st_uid','st_gid','st_mode','st_nlink','st_size','st_mtime_ns','st_ctime_ns')
            if (len(raw) != before.st_size or any(getattr(before, field) != getattr(after, field) or
                    getattr(after, field) != getattr(edge, field) for field in fields)):
                _fail()
            self._check()
            return raw, dict(_identity(after), sha256=_digest(raw))
        finally:
            os.close(fd)

    def _write_once(self, name, raw):
        self._check()
        try:
            previous, identity = self._read(name, MAX_INTENT)
        except FileNotFoundError:
            previous = None
        if previous is not None:
            if previous != raw:
                _fail()
            # A prior fsync may have failed after all bytes were written. Reuse
            # only after syncing the same inode, never by assuming durability.
            fd = os.open(name, os.O_RDONLY | FLAGS, dir_fd=self.directory)
            try:
                info = os.fstat(fd)
                if _identity(info) != {field: identity[field] for field in ('dev', 'ino', 'size')}:
                    _fail()
                os.fsync(fd)
                os.fsync(self.directory)
            finally:
                os.close(fd)
            if self._read(name, MAX_INTENT) != (raw, identity):
                _fail()
            return identity
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | FLAGS, 0o400, dir_fd=self.directory)
        try:
            offset = 0
            while offset < len(raw):
                count = os.write(fd, raw[offset:])
                if count <= 0:
                    _fail()
                offset += count
            os.fchown(fd, self.owner, self.group)
            os.fchmod(fd, 0o400)
            os.fsync(fd)
            self._check()
            os.fsync(self.directory)
        finally:
            os.close(fd)
        # Partial files deliberately remain after any failure. Never replace,
        # truncate or regenerate a key whose durable intent may have escaped.
        return self._read(name, MAX_INTENT)[1]

    def prepare(self, raw, materials):
        intent = capture_intent(raw)
        if (type(materials) is not dict or set(materials) != set(intent['materialSha256']) or
                any(type(value) is not bytes or len(value) != 32 or _digest(value) != intent['materialSha256'][purpose]
                    for purpose, value in materials.items())):
            _fail()
        _verify_materials(intent, materials)
        op = intent['operationId']
        plan = self._write_once(op + '.intent.json', raw)
        pinned = {}
        for purpose in sorted(materials):
            pinned[purpose] = self._write_once(op + '.' + purpose + '.key', materials[purpose])
        seal = dict(protocol='POSTA_SPOOL_KEY_ISSUER_PREPARED_V1', operationId=op,
                    intent=plan, materials=pinned,
                    lockDev=str(self.lock_identity[0]), lockIno=str(self.lock_identity[1]))
        self._write_once(op + '.prepared.json', canonical(seal))
        return self.inspect(op)

    def inspect(self, operation_id):
        if not isinstance(operation_id, str) or UUID.fullmatch(operation_id) is None:
            _fail()
        raw, identity = self._read(operation_id + '.intent.json', MAX_INTENT)
        intent = capture_intent(raw)
        seal_raw, seal_identity = self._read(operation_id + '.prepared.json', MAX_INTENT)
        seal = _parse(seal_raw)
        if (canonical(seal) != seal_raw or type(seal) is not dict or set(seal) !=
                {'protocol','operationId','intent','materials','lockDev','lockIno'} or
                seal['protocol'] != 'POSTA_SPOOL_KEY_ISSUER_PREPARED_V1' or seal['operationId'] != operation_id or
                seal['intent'] != identity or seal['lockDev'] != str(self.lock_identity[0]) or
                seal['lockIno'] != str(self.lock_identity[1]) or type(seal['materials']) is not dict or
                set(seal['materials']) != set(intent['materialSha256'])):
            _fail()
        checked_materials = {}
        for purpose, expected in seal['materials'].items():
            key, actual = self._read(operation_id + '.' + purpose + '.key', 32)
            if len(key) != 32 or actual != expected or actual['sha256'] != intent['materialSha256'][purpose]:
                _fail()
            checked_materials[purpose] = key
        _verify_materials(intent, checked_materials)
        return dict(operationId=operation_id, intentSha256=identity['sha256'], preparedSha256=seal_identity['sha256'],
                    operationDigest=intent['operationDigest'], transactionSha256=_digest(intent['transactionBody'].encode()),
                    materialWritePermitted=False, authorityCurrent=False, ack=False, send=False)

    def begin_dispatch(self, operation_id):
        prepared = self.inspect(operation_id)
        receipt = canonical(dict(protocol='POSTA_SPOOL_KEY_ISSUER_DISPATCH_V1', **prepared))
        name = operation_id + '.dispatch.json'
        try:
            raw, _ = self._read(name, MAX_INTENT)
        except FileNotFoundError:
            raw = None
        if raw is not None:
            if raw != receipt:
                _fail()
            return None  # Reopen is observation-only, never automatic replay.
        self._write_once(name, receipt)
        self.inspect(operation_id)
        intent_raw, _ = self._read(operation_id + '.intent.json', MAX_INTENT)
        return capture_intent(intent_raw)['transactionBody'].encode('utf8')


def open_fixed_issuer():
    if sys.platform != 'linux' or os.geteuid() != 0 or os.getegid() != 0:
        _fail()
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY | FLAGS)
    try:
        for part in Path(DIRECTORY).parts[1:]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
            info = os.fstat(fd)
            if info.st_uid != 0 or info.st_mode & 0o022:
                _fail()
        return IssuerLedger(fd, directory_path=DIRECTORY)
    finally:
        os.close(fd)
