"""In-process authorization for one normal V3 operation. No transport or RPC parser.

Only the trusted session owner may supply a verified authority anchor, predecessor,
local commit and authenticated reply. They are independent of the RPC being checked.
The FD6 owner serializes every call. An attachment is local to this interpreter and has no meaning on FD23. Before any
release integration, pin the supervisor-to-dispatcher channel, persist the domain
binding in the exclusive ledger and reconcile uncertain effects after restart.
The common dispatcher and its RPC allowlist remain unchanged.
"""
from contextlib import contextmanager
import hashlib
import json
import os

from scripts.posta_supervisor_owner_revision import (
    OwnerRevisionWriteNegotiation, _fields, _matches, _operation_pins, _require, _UUID4,
)

_PROTOCOL = 'POSTA_AUTHORITY_RPC_V2'
_STEPS = (('reserve', 'UNCERTAIN'), ('observe', 'PREPARED'),
          ('confirm', 'UNCERTAIN'), ('observe', 'CONFIRMED'))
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
    _require(type(session) is OwnerRevisionWriteNegotiation)
    try:
        _require(session._dispatch_pid == os.getpid())
        session.check(identity, selection)
        _fields(binding, *_BINDING)
        _require(all(type(v) is str for v in binding.values()))
        pins = (*_operation_pins(binding), binding['operationKind'], binding['action'])
        _matches(scope_id, r'[a-f0-9]{64}')
        _require(session._mode == 'normal' and session._active == (pins[0], scope_id)
                 and session._active_binding == pins and session._dispatch is None
                 and pins[0] not in session._dispatch_operations)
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
        dispatch = _OwnerDispatch(session, scope_id, pins, authority, predecessor)
        session._dispatch_operations.add(pins[0])
        session._dispatch = dispatch
        return dispatch
    except BaseException:
        session.close()
        raise


class _OwnerDispatch:
    def __init__(self, session, scope_id, pins, authority, head):
        self._session, self._scope_id, self._pins = session, scope_id, pins
        self._authority = {key: authority[key] for key in _AUTHORITY}
        self._payload = dict(operationId=pins[0], operationType=pins[3], expectedVersion=head['version'],
                             previousCommitment=head['commitment'], previousPosition=head['position'])
        self._step = 0
        self._pending = None

    def __reduce_ex__(self, protocol):
        raise TypeError('live owner dispatch cannot be copied')

    @property
    def complete(self):
        return self._step == len(_STEPS) and self._pending is None

    @contextmanager
    def _guard(self, identity, selection):
        owner = self._session
        try:
            _require(owner._dispatch_pid == os.getpid())
            owner.check(identity, selection)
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
            _require(self._pending is None and type(method) is str and method == _STEPS[self._step][0])
            _require(self._step < 2 or 'nextCommitment' in self._payload)
            _matches(request_id, _UUID4)
            seen = self._session._dispatch_requests
            _require(request_id not in seen and len(seen) < 65536)
            expected = dict(protocol=_PROTOCOL, requestId=request_id, identity=self._authority, payload=self._payload)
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
            attempt, _, request_id, body = self._pending
            _require(token is attempt)
            # RPC requestDigest covers only the exact wire body. Neither the
            # domain fingerprint nor the local ledger method+NUL digest is it.
            _fields(reply, 'protocol', 'requestId', 'requestDigest', 'identity', 'result')
            _fields(reply['identity'], *_AUTHORITY)
            _fields(reply['result'], 'transport', 'remoteState', 'clean', 'admission', 'ack')
            result = reply['result']
            _require(all(type(reply[key]) is str for key in ('protocol', 'requestId', 'requestDigest'))
                     and all(type(value) is str for value in reply['identity'].values())
                     and type(result['remoteState']) is str and type(result['transport']) is str)
            _require(reply['protocol'] == _PROTOCOL and reply['requestId'] == request_id
                     and reply['requestDigest'] == hashlib.sha256(body).hexdigest()
                     and reply['identity'] == self._authority and result['transport'] == 'RESPONSE_RECEIVED'
                     and result['remoteState'] == _STEPS[self._step][1] and result['clean'] is False
                     and result['admission'] is False and result['ack'] is False)
            self._pending = None
            self._step += 1
            if self.complete:
                head = dict(version=str(int(self._payload['expectedVersion']) + 2),
                            position=self._payload['position'], commitment=self._payload['nextCommitment'])
                self._session._dispatch_origin = (self._authority.copy(), head)

    def pin_commit(self, binding, successor, identity, selection):
        """The local journal must supply this head only after a verified commit."""
        with self._guard(identity, selection):
            _require(self._step == 2 and self._pending is None and 'nextCommitment' not in self._payload)
            _fields(binding, *_BINDING)
            _require(all(type(v) is str for v in binding.values())
                     and tuple(binding[key] for key in _BINDING) == self._pins)
            _fields(successor, 'version', 'position', 'commitment')
            _matches(successor['commitment'], r'[a-f0-9]{64}')
            _require(_number(successor['position']) == int(self._payload['previousPosition']) + 1
                     and _number(successor['version']) == int(self._payload['expectedVersion']) + 2
                     and successor['commitment'] != self._payload['previousCommitment'])
            self._payload.update(position=successor['position'], nextCommitment=successor['commitment'])
