"""In-process authorization for one normal V3 operation or bound recovery. No transport or RPC parser.

Only the trusted session owner may supply a verified authority anchor, predecessor,
local commit and authenticated reply. They are independent of the RPC being checked.
Recovery requires the original reserve in the V2 ledger. Discovery alone cannot
authorize confirmation or cancellation. The FD6 owner serializes every call. An attachment is
local to this interpreter and has no meaning on FD23. Before any
release integration, pin the supervisor-to-dispatcher channel, persist the domain
binding in the exclusive ledger and reconcile uncertain effects after restart.
The common dispatcher and its RPC allowlist remain unchanged.
"""
from contextlib import contextmanager
import hashlib
import json
import os

from scripts.posta_supervisor_owner_revision import (
    OwnerRevisionWriteNegotiation, _authority_id, _fields, _matches, _operation_pins, _require, _UUID4,
)

_PROTOCOL = 'POSTA_AUTHORITY_RPC_V2'
_STEPS = (('reserve', 'base', 'UNCERTAIN'), ('observe', 'base', 'PREPARED'),
          ('confirm', 'confirmation', 'UNCERTAIN'), ('observe', 'confirmation', 'CONFIRMED'))
_RECOVERY_STEPS = (
    ('discoverPrepared', 'empty', 'PREPARED'),
    ('observe', 'base', 'PREPARED'),
    ('observeFinalizationPrepared', 'confirmation', 'PREPARED'),
    ('confirm', 'confirmation', 'UNCERTAIN'),
    ('observe', 'confirmation', 'CONFIRMED'),
    ('observeHead', 'head', 'CONFIRMED'),
    ('observeFinalization', 'head', 'CONFIRMED'),
)
_CANCELLATION_STEPS = (
    ('discoverPrepared', 'empty', 'PREPARED'),
    ('observe', 'base', 'PREPARED'),
    ('claimCancellation', 'base', 'UNCERTAIN'),
    ('observe', 'base', 'CANCELLING'),
    ('finalizeCancellation', 'confirmation', 'UNCERTAIN'),
    ('observe', 'confirmation', 'CANCELLED'),
    ('observeHead', 'head', 'CONFIRMED'),
    ('observeFinalization', 'head', 'CONFIRMED'),
)
_RESUME_STEPS = (('discoverPrepared', 'empty', 'CANCELLING'), *_CANCELLATION_STEPS[3:])
_AUTHORITY = ('installationId', 'storeId', 'generationId', 'epochId', 'rootVersion', 'generationRecordSha256')
_BINDING = ('operationId', 'operationUuid', 'requestDigest', 'operationKind', 'action')
_UINT64 = 2**64 - 1


def _number(value):
    _matches(value, r'0|[1-9][0-9]{0,19}')
    _require(int(value) <= _UINT64)
    return int(value)


def _wire(value):
    return json.dumps(value, separators=(',', ':'), ensure_ascii=True, allow_nan=False).encode('ascii')


def claim_owner_dispatch(session, identity, selection, *, scope_id, binding, authority, predecessor):
    """Attach once to an existing normal grant. Neither a transcript nor a scope ID suffices."""
    return _claim(session, identity, selection, scope_id, binding, authority, predecessor, 'normal', None)


def claim_owner_recovery(session, identity, selection, *, scope_id, binding, authority, predecessor, successor):
    """Attach to one committed login. The verified journal must supply both heads before discovery."""
    return _claim(session, identity, selection, scope_id, binding, authority, predecessor, 'reconcile-committed', successor)


def claim_owner_cancellation(session, identity, selection, *, scope_id, binding, authority, predecessor):
    """Attach to one uncommitted login. RPCs require OwnerLedgerDispatch and its original local reserve."""
    return _claim(session, identity, selection, scope_id, binding, authority, predecessor, 'reconcile-uncommitted', None)


def claim_owner_terminal(session, identity, selection, *, scope_id, binding, authority, predecessor, successor):
    """Read back one attempted login terminal mutation, never retry it.

    The supervisor first audits both journal heads and the entry between them:
    auth-session for committed or cancel-auth-session for uncommitted recovery.
    Both use the original auth-session reservation on the authority wire.
    """
    return _claim(session, identity, selection, scope_id, binding, authority, predecessor, 'terminal', successor)


def claim_owner_revision_recovery(session, identity, selection, *, scope_id, binding, authority, predecessor, successor):
    """Confirm a journal-audited committed review or approval with no prior confirm attempt."""
    return _claim(session, identity, selection, scope_id, binding, authority, predecessor,
                  'reconcile-committed', successor, revision=True)


def claim_owner_revision_terminal(session, identity, selection, *, scope_id, binding, authority, predecessor, successor):
    """Observe an exact original campaign confirmation. Never send it again."""
    return _claim(session, identity, selection, scope_id, binding, authority, predecessor,
                  'terminal', successor, revision=True)


def claim_owner_logout_recovery(session, identity, selection, *, scope_id, binding, authority, predecessor, successor):
    """Confirm a committed logout on its original sealed reservation."""
    return _claim(session, identity, selection, scope_id, binding, authority, predecessor,
                  'reconcile-committed', successor, logout_flow='reconcile-committed')


def claim_owner_logout_terminal(session, identity, selection, *, scope_id, binding, authority, predecessor, successor):
    """Observe the original logout confirmation attempt without redispatch."""
    return _claim(session, identity, selection, scope_id, binding, authority, predecessor,
                  'terminal', successor, logout_flow='reconcile-committed')


def claim_owner_logout_cancellation(session, identity, selection, *, scope_id, binding, authority, predecessor):
    """Attach to a sealed logout reserve after the journal proves no local effect."""
    return _claim(session, identity, selection, scope_id, binding, authority, predecessor,
                  'reconcile-uncommitted', None, logout_flow='reconcile-uncommitted')


def claim_owner_logout_cancellation_terminal(session, identity, selection, *, scope_id, binding, authority,
                                             predecessor, successor):
    """Observe an attempted logout cancellation with a verified local cancel entry."""
    return _claim(session, identity, selection, scope_id, binding, authority, predecessor,
                  'terminal', successor, logout_flow='reconcile-uncommitted')


def _claim(session, identity, selection, scope_id, binding, authority, predecessor, flow, successor,
           *, revision=False, logout_flow=None):
    mode = 'normal' if flow == 'normal' else 'recovery'
    _require(type(session) is OwnerRevisionWriteNegotiation)
    try:
        _require(session._dispatch_pid == os.getpid())
        session.check(identity, selection)
        _fields(binding, *_BINDING)
        _require(all(type(v) is str for v in binding.values()))
        pins = (*_operation_pins(binding), binding['operationKind'], binding['action'])
        _matches(scope_id, r'[a-f0-9]{64}')
        _require(session._mode == mode and session._active == (pins[0], scope_id)
                 and session._active_binding == pins and session._dispatch is None
                 and pins[0] not in session._dispatch_operations)
        terminal = flow == 'terminal'
        if terminal:
            _require(pins[3] in ('reconcile-committed', 'reconcile-uncommitted'))
            flow = pins[3]
        if mode == 'recovery':
            # Review and approval have one ID namespace. The reserve seal
            # supplies the original action before any recovery RPC is allowed.
            action = 'review' if revision else 'auth.login'
            if logout_flow is not None:
                action = 'auth.logout'
                _require(flow == logout_flow)
            _require((not revision or flow == 'reconcile-committed') and pins[3:] == (flow, 'reconcile')
                     and pins[0] == _authority_id(selection['archive'], action, pins[1]))
        _fields(authority, *_AUTHORITY)
        for key in _AUTHORITY[:4]:
            _matches(authority[key], r'[A-Za-z0-9][A-Za-z0-9._:-]{0,127}')
            _require(authority[key] == selection['archive'][key])
        _number(authority['rootVersion'])
        _matches(authority['generationRecordSha256'], r'[a-f0-9]{64}')
        _fields(predecessor, 'version', 'position', 'commitment')
        _matches(predecessor['commitment'], r'[a-f0-9]{64}')
        _require(_number(predecessor['position']) < _UINT64 and _number(predecessor['version']) <= _UINT64 - 2)
        # A later scope in the same installation cannot silently select a
        # different authority root or rewind a previously confirmed head.
        _require(session._dispatch_origin is None or session._dispatch_origin == (authority, predecessor))
        dispatch = _OwnerDispatch(session, scope_id, pins, authority, predecessor, successor,
                                  terminal=terminal, revision=revision, logout=logout_flow is not None)
        session._dispatch_operations.add(pins[0])
        session._dispatch = dispatch
        return dispatch
    except BaseException:
        session.close()
        raise


class _OwnerDispatch:
    def __init__(self, session, scope_id, pins, authority, head, successor, *, terminal, revision, logout):
        self._session, self._scope_id, self._pins = session, scope_id, pins
        self._attached = None
        self._terminal = terminal
        self._logout_recovery = logout
        self._authority = {key: authority[key] for key in _AUTHORITY}
        recovery = session._mode == 'recovery'
        self._revision = revision or pins[3] == 'campaign-revision'
        self._cancellation = recovery and pins[3] == 'reconcile-uncommitted'
        self._steps = _RECOVERY_STEPS if recovery else _STEPS
        if self._cancellation:
            self._steps = _CANCELLATION_STEPS
        if terminal:
            self._steps = self._steps[-3:]
        self._base = dict(operationId=pins[0], operationType='campaign-revision' if self._revision else 'auth-session',
                          expectedVersion=head['version'], previousCommitment=head['commitment'],
                          previousPosition=head['position'])
        self._payloads = {'base': self._base}
        if recovery:
            self._payloads['empty'] = {}
            if terminal or not self._cancellation:
                self._pin_successor(successor)
        self._step = 0
        self._pending = None

    def __reduce_ex__(self, protocol):
        raise TypeError('live owner dispatch cannot be copied')

    @property
    def complete(self):
        if self._step != len(self._steps) or self._pending is not None:
            return False
        if (self._terminal or self._revision or self._logout_recovery) and not self._attached._dispatching:
            # Keep the same exclusive ledger through the supervisor's end.
            _require(self._attached._attempt is None)
            self._attached._check_ledger()
        return True

    @contextmanager
    def _guard(self, identity, selection, *, pin=False):
        owner = self._session
        try:
            _require(owner._dispatch_pid == os.getpid())
            owner.check(identity, selection)
            if self._terminal or self._cancellation or self._revision or self._logout_recovery:
                _require(self._attached is not None and (self._attached._dispatching or (pin and not self._terminal)))
            _require(owner._dispatch is self and owner._active == (self._pins[0], self._scope_id)
                     and owner._active_binding == self._pins and not self.complete)
            yield
            _require(owner._dispatch is self and owner._active == (self._pins[0], self._scope_id))
        except BaseException:
            owner.close()
            raise

    def prepare(self, method, request_id, body, identity, selection):
        """Pin one RPC attempt before persistence. This does not authorize sending."""
        with self._guard(identity, selection):
            name, payload, _ = self._steps[self._step]
            _require(self._pending is None and type(method) is str and method == name and payload in self._payloads)
            _matches(request_id, _UUID4)
            seen = self._session._dispatch_requests
            _require(request_id not in seen and len(seen) < 65536)
            expected = dict(protocol=_PROTOCOL, requestId=request_id, identity=self._authority, payload=self._payloads[payload])
            _require(type(body) is bytes and body == _wire(expected))
            seen.add(request_id)
            token = object()
            self._pending = (token, method, request_id, body)
            self._spent = False
            return token

    def consume(self, token, method, body, identity, selection):
        """Recheck the same bytes and live pair immediately before the one permitted dispatch."""
        with self._guard(identity, selection):
            _require(self._pending is not None and not self._spent)
            attempt, name, _, data = self._pending
            _require(token is attempt and type(method) is str and method == name and type(body) is bytes and body == data)
            self._spent = True
            return True

    def accept(self, token, reply, identity, selection):
        """Check the already authenticated RPC response before advancing."""
        with self._guard(identity, selection):
            _require(self._pending is not None and self._spent)
            attempt, method, request_id, body = self._pending
            _require(token is attempt)
            # RPC requestDigest covers only the exact wire body. Neither the
            # domain fingerprint nor the local ledger method+NUL digest is it.
            _fields(reply, 'protocol', 'requestId', 'requestDigest', 'identity', 'result')
            _fields(reply['identity'], *_AUTHORITY)
            result = reply['result']
            extra = ('operation',) if method == 'discoverPrepared' else ()
            _fields(result, 'transport', 'remoteState', 'clean', 'admission', 'ack', *extra)
            if method == 'discoverPrepared':
                operation = result['operation']
                _fields(operation, *self._base)
                _require(all(type(v) is str for v in operation.values()) and operation == self._base)
            _require(all(type(reply[key]) is str for key in ('protocol', 'requestId', 'requestDigest'))
                     and all(type(value) is str for value in reply['identity'].values())
                     and type(result['remoteState']) is str and type(result['transport']) is str)
            if self._cancellation and method == 'discoverPrepared' and result['remoteState'] == 'CANCELLING':
                self._steps = _RESUME_STEPS
            _require(reply['protocol'] == _PROTOCOL and reply['requestId'] == request_id
                     and reply['requestDigest'] == hashlib.sha256(body).hexdigest()
                     and reply['identity'] == self._authority and result['transport'] == 'RESPONSE_RECEIVED'
                     and result['remoteState'] == self._steps[self._step][2] and result['clean'] is False
                     and result['admission'] is False and result['ack'] is False)
            self._pending = None
            self._step += 1
            if self.complete:
                self._session._dispatch_origin = (self._authority.copy(), self._successor.copy())

    def pin_commit(self, binding, successor, identity, selection):
        """The local journal must supply this head only after a verified commit."""
        with self._guard(identity, selection, pin=True):
            _require(self._session._mode == 'normal' and self._step == 2 and self._pending is None)
            if self._revision:
                _require(self._attached._attempt is None)
                self._attached._check_ledger()
            self._pin_binding(binding, successor)

    def pin_cancellation(self, binding, successor, identity, selection):
        """The trusted journal reader must first verify the cancel-auth-session entry for this login."""
        with self._guard(identity, selection, pin=True):
            _require(self._cancellation and self._steps[self._step][0] == 'finalizeCancellation'
                     and self._pending is None and self._attached._attempt is None)
            self._attached._check_ledger()
            self._pin_binding(binding, successor)

    def _pin_binding(self, binding, successor):
        _fields(binding, *_BINDING)
        _require(all(type(v) is str for v in binding.values())
                 and tuple(binding[key] for key in _BINDING) == self._pins)
        self._pin_successor(successor)

    def _pin_successor(self, successor):
        _require('confirmation' not in self._payloads)
        _fields(successor, 'version', 'position', 'commitment')
        _matches(successor['commitment'], r'[a-f0-9]{64}')
        _require(_number(successor['position']) == int(self._base['previousPosition']) + 1
                 and _number(successor['version']) == int(self._base['expectedVersion']) + 2
                 and successor['commitment'] != self._base['previousCommitment'])
        self._successor = successor.copy()
        if self._session._mode == 'recovery':
            self._payloads['head'] = dict(expectedVersion=successor['version'], previousPosition=successor['position'],
                                          previousCommitment=successor['commitment'])
        self._payloads['confirmation'] = dict(self._base, position=successor['position'],
                                            nextCommitment=successor['commitment'])


class OwnerLedgerDispatch:
    """Serialize one V3 grant through the exclusive open V2 ledger.

    The trusted supervisor supplies the pinned V2 implementation and already
    locked ledger. No path, key, client or permission arrives in an RPC.
    Losing a response leaves the persisted attempt for restart reconciliation.
    """

    def __init__(self, capability, v2, ledger):
        _require(type(capability) is _OwnerDispatch)
        self._cap = capability
        self._v2 = v2
        self._ledger = ledger
        self._ledger_digest = None
        self._attempt = None
        self._dispatching = False
        try:
            _require(capability._session._dispatch is capability and not capability._attached
                     and capability._step == 0 and capability._pending is None)
            self._dedicated = type(ledger) is v2._OwnerRevisionLedger
            if self._dedicated:
                from scripts.posta_supervisor_owner_binding import BoundOwnerLedgerDispatch
                _require(type(self) is BoundOwnerLedgerDispatch
                         and getattr(ledger, '_selection_hash', None) == capability._session._selection_hash
                         and ledger._revision_only == (capability._revision and capability._session._mode == 'recovery'))
            else:
                _require(not (capability._revision or capability._logout_recovery)
                         and type(ledger) is v2.DurableDispatchLedger)
            self._check_ledger()
            if capability._terminal:
                self._require_terminal_history()
            elif capability._cancellation:
                self._require_local_reserve()
            capability._attached = self
        except BaseException:
            self._cap._session.close()
            raise

    def _require_local_reserve(self):
        # Common V2 permits adoption for cancellation. This scope accepts only
        # a locally reserved operation and cannot repeat an existing claim.
        base = self._cap._base
        _require(not any(e['adoptionOf'] is not None and e['payload']['operationId'] == base['operationId']
                         for e in self._ledger.entries))
        mutations = [e for e in self._ledger.entries if e['method'] in self._v2.MUTATIONS]
        own = [e for e in mutations if e['payload']['operationId'] == base['operationId']]
        _require([e['method'] for e in own] in (['reserve'], ['reserve', 'claimCancellation'])
                 and own == mutations[-len(own):])
        _require(all(e['payload'] == base and e['response'] is not None
                     and e['response']['remoteState'] in ('UNCERTAIN', 'PREPARED', 'CANCELLING') for e in own))
        if len(own) == 2 or own[0]['response']['remoteState'] == 'CANCELLING':
            self._cap._steps = _RESUME_STEPS

    def _require_terminal_history(self):
        # Discovery or a matching successor alone cannot prove local dispatch.
        # Check the original wire digests too: the ledger retains parsed payloads.
        cap = self._cap
        base, confirmation = cap._base, cap._payloads['confirmation']
        entries = self._ledger.entries
        mutations = [e for e in entries if e['method'] in self._v2.MUTATIONS]
        own = [e for e in mutations if e['payload']['operationId'] == base['operationId']]
        methods = [e['method'] for e in own]
        if cap._cancellation:
            _require(methods in (['reserve', 'claimCancellation', 'finalizeCancellation'],
                                 ['reserve', 'finalizeCancellation']))
        else:
            _require(methods == ['reserve', 'confirm'])
        _require(own == mutations[-len(own):])
        expected = cap._steps[0][2]
        for entry in entries:
            same = entry['payload'].get('operationId') == base['operationId']
            if same or entry['sequence'] >= own[0]['sequence']:
                _require(entry['adoptionOf'] is None)
            if same and entry['method'] == 'observe' and entry['response'] is not None:
                state = entry['response']['remoteState']
                if state in self._v2.OPERATION_TERMINAL:
                    _require(state == expected and entry['payload'] == confirmation
                             and entry['sequence'] > own[-1]['sequence'])
        for entry in own:
            payload = confirmation if entry is own[-1] else base
            body = _wire(dict(protocol=_PROTOCOL, requestId=entry['requestId'], identity=cap._authority, payload=payload))
            _require(entry['payload'] == payload and entry['bodySha256'] == hashlib.sha256(body).hexdigest()
                     and entry['requestDigest'] == hashlib.sha256(entry['method'].encode('ascii') + b'\0' + body).hexdigest())
        # A resumed cancellation can already be CANCELLING on the local reserve.
        for entry in own[:-1]:
            state = 'CANCELLING' if cap._cancellation and entry is own[-2] else 'PREPARED'
            _require(entry['phase'] == 'RESOLVED' and entry['response']['remoteState'] == state)
        last = own[-1]
        if last['response'] is not None:
            state = expected if last['phase'] == 'RESOLVED' else 'UNCERTAIN'
            _require(last['response']['remoteState'] == state)

    def _check_ledger(self, *, advanced=False):
        _require(self._ledger.lock_fd >= 0 and all(
            self._ledger.anchor[key] == value for key, value in self._cap._authority.items()))
        self._ledger._validate_directory()
        _require(self._ledger._load() == self._ledger.entries)
        if self._cap._terminal or self._dedicated:
            # Only this gate may change the exclusive ledger between reads.
            digest = hashlib.sha256(_wire(self._ledger.entries)).digest()
            _require(advanced or self._ledger_digest in (None, digest))
            self._ledger_digest = digest

    def _dispatch(self, stage, *args):
        # Bound revisions, cancellation and terminal reads require this gate.
        _require(not self._dispatching)
        self._dispatching = True
        try:
            return stage(*args)
        finally:
            self._dispatching = False

    def _before_prepare(self, method):
        pass

    def _before_release(self):
        pass

    def authorize(self, method, body, identity, selection):
        """Persist before releasing a single attempt. The caller owns transport."""
        try:
            self._check_ledger()
            _require(self._attempt is None)
            self._before_prepare(method)
            if self._cap._revision:
                request = self._v2._capture_request(method, body, self._ledger._entry_payload)
            else:
                request = self._v2.capture_request(method, body)
            token = self._dispatch(self._cap.prepare, method, request['requestId'], body, identity, selection)
            prepare = self._ledger._prepare if self._dedicated else self._ledger.prepare
            entry, allowed = prepare(method, request, body)
            _require(allowed is True and (not (self._dedicated or self._cap._cancellation or self._cap._terminal)
                                          or entry['adoptionOf'] is None))
            self._check_ledger(advanced=True)
            self._attempt = (token, method, request, body, entry)
            self._before_release()
            return self._dispatch(self._cap.consume, token, method, body, identity, selection)
        except BaseException:
            self._cap._session.close()
            raise

    def finish(self, response, identity, selection):
        """Check the authenticated response and persist it before returning it."""
        try:
            self._check_ledger()
            _require(self._attempt is not None)
            token, method, request, body, entry = self._attempt
            capture = self._ledger._read_response if self._cap._revision else self._v2.capture_response
            value = capture(method, request, body, response)
            self._dispatch(self._cap.accept, token, json.loads(response), identity, selection)
            finish = self._ledger._finish if self._dedicated else self._ledger.finish
            raw = finish(entry, value)
            self._check_ledger(advanced=True)
            self._cap._session.check(identity, selection)
            self._attempt = None
            return raw
        except BaseException:
            self._cap._session.close()
            raise
