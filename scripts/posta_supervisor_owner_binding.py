"""Bind a V3 owner operation to its exact V2 reserve before releasing the RPC.

Use the same exclusive, private ledger directory. A crash between the V2
prepare and the seal leaves an unusable reserve, never an authorized send.
A seal authenticates a prior request, not freshness or an external result.
"""
import hashlib
import hmac
import json
import os
import stat

from scripts.posta_supervisor_owner_dispatch import OwnerLedgerDispatch
from scripts.posta_supervisor_owner_revision import (
    _NORMAL_ACTIONS, _authority_id, _fields, _operation_pins, _require, live_selection_sha256,
)


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True,
                      allow_nan=False).encode('ascii')


def _name(ledger, op):
    label = _canonical([ledger.anchor_digest, op])
    return '.owner-' + hashlib.sha256(label).hexdigest()


def _expected(ledger, entry, binding):
    body = dict(protocol='POSTA_OWNER_RESERVE_V1', anchorDigest=ledger.anchor_digest,
                binding=binding, sequence=entry['sequence'], reserveDigest=entry['requestDigest'])
    mac = hmac.new(ledger.key, b'posta/owner-reserve/v1\0' + _canonical(body), hashlib.sha256)
    return _canonical(dict(body=body, mac=mac.hexdigest()))


def _seal(ledger, name, expected=None, *, create=False):
    parent = ledger.path.parent
    directory = os.open(parent, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_DIRECTORY)
    try:
        ledger._validate_directory()
        _require(os.path.samestat(parent.lstat(), os.fstat(directory)))
        flags = os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK
        flags |= (os.O_WRONLY | os.O_CREAT | os.O_EXCL) if create else os.O_RDONLY
        fd = os.open(name, flags, 0o400, dir_fd=directory)
        try:
            if create:
                _require(os.write(fd, expected) == len(expected))
                os.fsync(fd)
                os.fsync(directory)
            info = os.fstat(fd)
            _require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o400
                     and info.st_uid == os.geteuid() and info.st_gid == os.getegid()
                     and info.st_nlink == 1 and 0 < info.st_size <= 2048)
            raw = expected if create else os.read(fd, info.st_size + 1)
            _require(len(raw) == info.st_size and (expected is None or hmac.compare_digest(raw, expected)))
            _require(os.path.samestat(info, os.stat(name, dir_fd=directory, follow_symlinks=False))
                     and os.path.samestat(parent.lstat(), os.fstat(directory)))
            return raw
        finally:
            os.close(fd)
    except OSError:
        raise RuntimeError('owner binding unavailable') from None
    finally:
        os.close(directory)


def _read_binding(ledger, entry):
    payload = entry['payload']
    name = _name(ledger, payload['operationId'])
    raw = _seal(ledger, name)
    try:
        binding = json.loads(raw)['body']['binding']
        _fields(binding, 'operationId', 'operationUuid', 'requestDigest', 'operationKind', 'action', 'selectionSha256')
        op, uuid, _ = _operation_pins(binding)
        kind, action = binding['operationKind'], binding['action']
        _require(kind == payload['operationType'] and action in _NORMAL_ACTIONS[kind]
                 and binding['selectionSha256'] == ledger._selection_hash
                 and op == payload['operationId'] == _authority_id(ledger._archive, action, uuid)
                 and hmac.compare_digest(raw, _expected(ledger, entry, binding)))
    except (KeyError, TypeError, ValueError, RecursionError):
        raise RuntimeError('owner binding unavailable') from None
    return name, raw


def _revision_history(ledger, reservation):
    # There is no campaign recovery grant. Only a fully observed, contiguous
    # reserve/confirm cycle can precede another operation after a restart.
    start = reservation['sequence'] - 1
    cycle = ledger.entries[start:start+4]
    _require([e['method'] for e in cycle] == ['reserve', 'observe', 'confirm', 'observe'])
    base, successor = reservation['payload'], cycle[2]['payload']
    _require(cycle[1]['payload'] == base and cycle[3]['payload'] == successor
             and cycle[0]['response'] == cycle[1]['response'] and cycle[2]['response'] == cycle[3]['response']
             and all(successor[key] == value for key, value in base.items())
             and int(successor['position']) == int(base['previousPosition']) + 1
             and successor['nextCommitment'] != base['previousCommitment'])
    for entry, state in zip(cycle, ('PREPARED', 'PREPARED', 'CONFIRMED', 'CONFIRMED')):
        _require(entry['phase'] == 'RESOLVED' and entry['response']['transport'] == 'RESPONSE_RECEIVED'
                 and entry['response']['remoteState'] == state)
    return cycle[-1]['sequence']


def _history(ledger):
    seals = {}
    head = None
    through = 0
    base = None
    for entry in ledger.entries:
        payload = entry['payload']
        _require(entry['adoptionOf'] is None and entry['recoveryOf'] is None)
        if entry['method'] == 'reserve':
            name, raw = _read_binding(ledger, entry)
            _require(name not in seals and (head is None or all(payload[k] == v for k, v in head.items())))
            seals[name] = raw
            base = payload
            if payload['operationType'] == 'campaign-revision':
                through = _revision_history(ledger, entry)
        if 'operationType' in payload:
            _require(base is not None and all(payload[k] == v for k, v in base.items()))
        if payload.get('operationType') == 'campaign-revision':
            _require(entry['sequence'] <= through)
        if entry['method'] in ('confirm', 'finalizeCancellation') and entry['phase'] == 'RESOLVED':
            head = dict(expectedVersion=str(int(payload['expectedVersion']) + 2),
                        previousPosition=payload['position'], previousCommitment=payload['nextCommitment'])
    ledger._prior_seals = seals
    return head


def _open(opener, path, anchor, key, selection):
    digest = live_selection_sha256(selection)
    archive = selection['archive']
    _require(type(key) is bytes and len(key) == 32 and type(anchor) is dict and all(
        archive[k] == anchor.get(k) for k in ('installationId', 'storeId', 'generationId', 'epochId')))
    # Separate key domain: neither a generic V2 file nor a different selected
    # installation may open this journal, even before the first reservation.
    scoped = hmac.digest(key, b'posta/owner-ledger/v1\0' + digest.encode('ascii'), 'sha256')
    ledger = opener(path, anchor, scoped)
    try:
        ledger._selection_hash = digest
        ledger._archive = archive.copy()
        _history(ledger)
        return ledger
    except BaseException:
        ledger.close()
        raise


class BoundOwnerLedgerDispatch(OwnerLedgerDispatch):
    """Private FD6 supervisor path. Never accept a key, file or binding via RPC."""

    @staticmethod
    def provision(v2, path, anchor, key, selection):
        return _open(v2._OwnerRevisionLedger.provision, path, anchor, key, selection)

    @staticmethod
    def reopen(v2, path, anchor, key, selection):
        return _open(v2._OwnerRevisionLedger, path, anchor, key, selection)

    def __init__(self, capability, v2, ledger):
        self._sealed = False
        super().__init__(capability, v2, ledger)
        try:
            op, uuid, digest, kind, action = capability._pins
            if capability._session._mode == 'recovery':
                # All recovery paths in this profile are limited to login.
                kind, action = 'auth-session', 'auth.login'
            self._binding = dict(operationId=op, operationUuid=uuid, requestDigest=digest,
                                 operationKind=kind, action=action,
                                 selectionSha256=capability._session._selection_hash)
            # Match the authority namespace. Login and logout can share a
            # caller UUID, while review and approve share one authority ID.
            self._name = _name(ledger, op)
            if self._dedicated:
                head = _history(ledger)
                if capability._session._mode == 'normal':
                    _require(self._name not in ledger._prior_seals
                             and (head is None or all(capability._base[k] == v for k, v in head.items())))
            if capability._session._mode == 'recovery':
                self._sealed = True
                self._check_ledger()
        except BaseException:
            capability._session.close()
            raise

    def _expected(self):
        ledger = self._ledger
        reservations = [e for e in ledger.entries if e['method'] == 'reserve'
                        and e['payload']['operationId'] == self._binding['operationId']]
        _require(len(reservations) == 1)
        entry = reservations[0]
        _require(entry['payload'] == self._cap._base and entry['adoptionOf'] is None
                 and entry['identity'] == self._cap._authority)
        return _expected(ledger, entry, self._binding)

    def _check_ledger(self, *, advanced=False):
        super()._check_ledger(advanced=advanced)
        if self._dedicated:
            for name, raw in self._ledger._prior_seals.items():
                _seal(self._ledger, name, raw)
        if self._sealed:
            _seal(self._ledger, self._name, self._expected())

    def _before_prepare(self, method):
        _require(self._sealed or method == 'reserve')
        if not self._sealed:
            try:
                (self._ledger.path.parent / self._name).lstat()
            except FileNotFoundError:
                return
            raise RuntimeError('owner binding already exists')

    def _before_release(self):
        if not self._sealed:
            _seal(self._ledger, self._name, self._expected(), create=True)
            self._sealed = True
        self._check_ledger()
