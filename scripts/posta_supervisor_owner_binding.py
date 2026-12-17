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
    _LOGIN_ACTIONS, _NORMAL_ACTIONS, _authority_id, _fields, _operation_pins, _require, live_selection_sha256,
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


def _sealed_login_action(ledger, name):
    """Return the login domain of the original seal: 'auth.login' or the charged V5 login.

    Both share one authority ID. Seals written before the V5 action existed
    record 'auth.login' and stay recoverable. The full seal, including this
    action, is compared again with the original reserve before any RPC.
    """
    try:
        action = json.loads(_seal(ledger, name))['body']['binding']['action']
    except (KeyError, TypeError, ValueError, RecursionError):
        raise RuntimeError('owner binding unavailable') from None
    _require(type(action) is str and action in _LOGIN_ACTIONS)
    return action


_LOGOUT_RECOVERY_READS = frozenset(('observe', 'discoverPrepared', 'observeFinalizationPrepared'))


def _reads(entries, steps, base):
    """Validate earlier read-only attempts. A restart always starts at step zero."""
    progress = 0
    for entry in entries:
        if entry['method'] == steps[0][0]:
            # A complete preflight can be interrupted just before confirm.
            # A complete terminal verification has no further steps.
            _require(progress < len(steps) or entry['method'] == 'discoverPrepared')
            progress = 0
        _require(progress < len(steps))
        method, payload, state = steps[progress]
        _require(entry['method'] == method and entry['payload'] == payload)
        reply = entry['response']
        if entry['phase'] == 'UNCERTAIN':
            # On reopening, V2 converts an unanswered PREPARED read to UNKNOWN.
            _require(reply['transport'] == 'UNKNOWN' and reply['remoteState'] == 'UNCERTAIN')
            progress = 0
            continue
        _require(entry['phase'] == 'RESOLVED' and reply['transport'] == 'RESPONSE_RECEIVED'
                 and reply['remoteState'] == state)
        if method == 'discoverPrepared':
            _require(reply['operation'] == base)
        progress += 1
    return progress == len(steps)


def _revision_history(cycle, *, pending):
    # The original reserve and observation precede the local commit. Later
    # observations can replace the response stored in the V2 mutation row.
    base = cycle[0]['payload']
    _require(len(cycle) >= 2 and cycle[0]['phase'] == 'RESOLVED'
             and _reads(cycle[1:2], [('observe', base, 'PREPARED')], base))
    confirms = [i for i, e in enumerate(cycle) if e['method'] == 'confirm']
    _require(len(confirms) <= 1)
    index = confirms[0] if confirms else len(cycle)
    before = cycle[2:index]
    targets = [e['payload'] for e in cycle if e['method'] in ('confirm', 'observeFinalizationPrepared')]
    target = targets[0] if targets else None
    if target is not None:
        _require(all(item == target for item in targets) and all(target[k] == v for k, v in base.items())
                 and int(target['position']) == int(base['previousPosition']) + 1
                 and target['nextCommitment'] != base['previousCommitment'])
    ready = _reads(before, [('discoverPrepared', {}, 'PREPARED'), ('observe', base, 'PREPARED'),
                            ('observeFinalizationPrepared', target, 'PREPARED')], base)
    last = next(e for e in reversed(cycle[1:index]) if e['method'] == 'observe' and e['phase'] == 'RESOLVED')
    _require(cycle[0]['response'] == last['response'])
    if not confirms:
        _require(pending)
        return False, target

    _require(not before or ready)
    confirm = cycle[index]
    tip = dict(expectedVersion=str(int(base['expectedVersion']) + 2),
               previousPosition=target['position'], previousCommitment=target['nextCommitment'])
    after = cycle[index+1:]
    verified = _reads(after, [('observe', target, 'CONFIRMED'), ('observeHead', tip, 'CONFIRMED'),
                              ('observeFinalization', tip, 'CONFIRMED')], base)
    observed = next((e for e in reversed(after) if e['method'] == 'observe' and e['phase'] == 'RESOLVED'), None)
    if observed is None:
        _require(confirm['phase'] == 'UNCERTAIN' and confirm['response']['remoteState'] == 'UNCERTAIN')
    else:
        _require(confirm['phase'] == 'RESOLVED' and confirm['response'] == observed['response'])
    # The uninterrupted normal flow ends with its first exact observation.
    normal = not before and len(after) == 1 and observed is not None and 'ownerRecovery' not in observed
    if not normal:
        for i, entry in enumerate(after):
            if entry['method'] == 'observe' and 'ownerRecovery' not in entry:
                # A normal operation can also stop after sending its observation.
                _require(not before and i == 0 and entry['phase'] == 'UNCERTAIN')
    _require((verified or normal) != pending)
    return True, target


def _history(ledger):
    seals = {}
    head = None
    ledger._pending = None
    entries = ledger.entries
    starts = [i for i, entry in enumerate(entries) if entry['method'] == 'reserve']
    _require(not entries or (starts and starts[0] == 0))
    for start, stop in zip(starts, starts[1:] + [len(entries)]):
        cycle = entries[start:stop]
        base = cycle[0]['payload']
        name, raw = _read_binding(ledger, cycle[0])
        _require(name not in seals and (start == 0 or (head and all(base[k] == v for k, v in head.items()))))
        seals[name] = raw
        pending = ledger._revision_only and stop == len(entries)
        if base['operationType'] == 'campaign-revision':
            terminal, target = _revision_history(cycle, pending=pending)
            if pending:
                ledger._pending = (json.loads(raw)['body']['binding'], terminal, target)
        head = None
        for entry in cycle:
            payload = entry['payload']
            _require(entry['adoptionOf'] is None and entry['recoveryOf'] is None)
            if 'operationType' in payload:
                _require(all(payload[k] == v for k, v in base.items()))
            if entry['method'] in ('confirm', 'finalizeCancellation') and entry['phase'] == 'RESOLVED':
                state = 'CONFIRMED' if entry['method'] == 'confirm' else 'CANCELLED'
                _require(head is None and entry['response']['remoteState'] == state
                         and int(payload['position']) == int(base['previousPosition']) + 1
                         and payload['nextCommitment'] != base['previousCommitment'])
                if stop < len(entries):
                    _require(any(e['method'] == 'observe' and e['sequence'] > entry['sequence']
                                 and e['phase'] == 'RESOLVED' and e['payload'] == payload
                                 and e['response'] == entry['response'] for e in cycle))
                head = dict(expectedVersion=str(int(payload['expectedVersion']) + 2),
                            previousPosition=payload['position'], previousCommitment=payload['nextCommitment'])
    _require(not ledger._revision_only or ledger._pending is not None)
    ledger._prior_seals = seals
    return head


def _open(opener, path, anchor, key, selection, *, revision_only=False):
    digest = live_selection_sha256(selection)
    archive = selection['archive']
    _require(type(key) is bytes and len(key) == 32 and type(anchor) is dict and all(
        archive[k] == anchor.get(k) for k in ('installationId', 'storeId', 'generationId', 'epochId')))
    # Separate key domain: neither a generic V2 file nor a different selected
    # installation may open this journal, even before the first reservation.
    scoped = hmac.digest(key, b'posta/owner-ledger/v1\0' + digest.encode('ascii'), 'sha256')
    ledger = opener(path, anchor, scoped)
    try:
        ledger._revision_only = revision_only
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

    @staticmethod
    def reopen_revision(v2, path, anchor, key, selection):
        """Open only a sealed pending campaign tail for one committed recovery."""
        return _open(v2._OwnerRevisionLedger, path, anchor, key, selection, revision_only=True)

    def __init__(self, capability, v2, ledger):
        self._sealed = False
        super().__init__(capability, v2, ledger)
        try:
            op, uuid, digest, kind, action = capability._pins
            if self._dedicated:
                head = _history(ledger)
            if capability._session._mode == 'recovery':
                if capability._revision:
                    original, terminal, target = ledger._pending
                    _require(terminal == capability._terminal
                             and (target is None or target == capability._payloads['confirmation']))
                    kind, action = 'campaign-revision', original['action']
                else:
                    kind = 'auth-session'
                    action = ('auth.logout' if capability._logout_recovery
                              else _sealed_login_action(ledger, _name(ledger, op)))
            self._binding = dict(operationId=op, operationUuid=uuid, requestDigest=digest,
                                 operationKind=kind, action=action,
                                 selectionSha256=capability._session._selection_hash)
            # Match the authority namespace. Login and logout can share a
            # caller UUID, while review and approve share one authority ID.
            self._name = _name(ledger, op)
            if self._dedicated and capability._session._mode == 'normal':
                _require(self._name not in ledger._prior_seals
                         and (not ledger.entries or (head and all(capability._base[k] == v for k, v in head.items()))))
            if capability._session._mode == 'recovery':
                if capability._revision:
                    _require(original == self._binding)
                self._sealed = True
                self._check_ledger()
                if capability._logout_recovery:
                    self._check_logout_history()
        except BaseException:
            capability._session.close()
            raise

    def _check_logout_history(self):
        cap = self._cap
        entries = self._ledger.entries
        reserve = next((i for i in reversed(range(len(entries))) if entries[i]['method'] == 'reserve'), None)
        _require(reserve is not None)
        cycle = entries[reserve:]
        base = cap._base
        _require(cycle[0]['payload'] == base)
        if cap._cancellation:
            # The ordinary cancellation checks already verify the original
            # local mutations. A sealed reserve can have lost its first reply.
            return
        _require(cycle[0]['phase'] == 'RESOLVED'
                 and _reads(cycle[1:2], [('observe', base, 'PREPARED')], base))
        if not cap._terminal:
            # Any previous confirm attempt must be resolved by terminal observation.
            # Refuse it explicitly instead of relying on _reads raising.
            _require(all(e['method'] in _LOGOUT_RECOVERY_READS for e in cycle[1:]))
            confirmation = cap._payloads['confirmation']
            # The result is ignored on purpose: an incomplete earlier preflight
            # is harmless because recovery restarts its reads at step zero.
            _reads(cycle[2:], [('discoverPrepared', {}, 'PREPARED'), ('observe', base, 'PREPARED'),
                               ('observeFinalizationPrepared', confirmation, 'PREPARED')], base)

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
