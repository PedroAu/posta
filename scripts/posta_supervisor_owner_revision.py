"""FD6 owner revision negotiation. Only the explicit V3 class can issue grants.

The transport checks canonical framing and authenticates the peer. The supervisor
must supply a freshly verified inventory and selection on every observation,
monitor while idle and close FD6 on any failure. No release selection here.
"""
import hashlib
import json
import os
import re
import secrets
import time


_REQUEST = 'POSTA_SUPERVISOR_OPERATION_SCOPE_V1'
_RESPONSE = 'POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V1'
_LIVE_RESPONSE = 'POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V2'
_PLAN = 'c629cc6c706cb25253a7a64a17f87d23cec6403c2341ab43aad4a235aa2ec068'
_CATALOGUE = 'f4b3ee8336e76a7fded887699c9716589c6de3ccf6950dc7b92ebbef38bc7084'
_UUID4 = r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
_IDS = ('installationId', 'tenantId', 'generationId', 'epochId', 'policyVersion')
_INVOCATIONS = ('supervisorInvocationId', 'senderInvocationId', 'coordinatorInvocationId')
_INODES = ('senderInode', 'coordinatorInode', 'scopeInode')


def _require(valid):
    if not valid:
        raise RuntimeError('owner revision negotiation unavailable')


def _fields(value, *keys):
    _require(type(value) is dict and value.keys() == set(keys)
             and all(type(key) is str for key in value))


def _matches(value, pattern):
    _require(type(value) is str and re.fullmatch(pattern, value) is not None)


def _digest(value):
    raw = json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii')
    return hashlib.sha256(raw + b'\n').hexdigest()


def selection_sha256(selection):
    """Digest the exact 0019 selection, independent of input field order."""
    _fields(selection, *_IDS, 'storeId', 'mainDev', 'mainIno', 'actor', 'campaign',
            'schemaVersion', 'checkpointVersion', 'planSha256', 'catalogueSha256',
            'anchorSha256', 'originSha256')
    for key in _IDS:
        _matches(selection[key], r'[A-Za-z0-9._-]{1,128}')
    for key in ('actor', 'campaign'):
        _matches(selection[key], r'[A-Za-z0-9._:-]{1,128}')
    for key in ('mainDev', 'mainIno'):
        _matches(selection[key], r'0|[1-9][0-9]{0,19}')
        _require(int(selection[key]) < 2**64)
    _require(selection['mainIno'] != '0')
    for key in ('anchorSha256', 'originSha256'):
        _matches(selection[key], r'[0-9a-f]{64}')
    _require(type(selection['checkpointVersion']) is int and selection['checkpointVersion'] == 2)
    for key, expected in (('storeId', 'main'), ('schemaVersion', '0019'),
                          ('planSha256', _PLAN), ('catalogueSha256', _CATALOGUE)):
        _require(type(selection[key]) is str and selection[key] == expected)
    return _digest(selection)


def live_selection_sha256(selection):
    """Bind a distinct active MAIN to the exact historical selection."""
    _fields(selection, 'archive', 'activeMainDev', 'activeMainIno')
    archive = selection['archive']
    selection_sha256(archive)
    for key in ('activeMainDev', 'activeMainIno'):
        _matches(selection[key], r'0|[1-9][0-9]{0,19}')
        _require(int(selection[key]) < 2**64)
    _require(selection['activeMainIno'] != '0')
    _require((selection['activeMainDev'], selection['activeMainIno']) !=
             (archive['mainDev'], archive['mainIno']))
    return _digest(selection)


def _identity(identity):
    _fields(identity, 'localGeneration', 'bootId', *_INVOCATIONS, *_INODES, 'releaseSha256')
    for key in ('localGeneration', 'bootId'):
        _matches(identity[key], _UUID4)
    for key in _INVOCATIONS:
        _matches(identity[key], r'[0-9a-f]{32}')
    for key in _INODES:
        _require(type(identity[key]) is int and 0 < identity[key] < 2**53)
    _require(len({identity[key] for key in _INVOCATIONS}) == 3
             and len({identity[key] for key in _INODES}) == 3)
    _matches(identity['releaseSha256'], r'[0-9a-f]{64}')
    return identity.copy()


def _request_id(request, phase):
    _fields(request, 'protocol', 'op', 'phase', 'requestId')
    _require(all(type(value) is str for value in request.values())
             and request['protocol'] == _REQUEST and request['op'] == 'mode'
             and request['phase'] == phase)
    _matches(request['requestId'], r'[0-9a-f]{32}')
    return request['requestId']


def _reply(protocol, phase, request_id, identity, selection_hash, launcher_hash):
    return dict(protocol=protocol, op='mode', phase=phase, requestId=request_id,
                mode='closed', profile='owner-test-v1', identity=identity,
                pairVerified=phase == 'runtime', grant=False, ack=False,
                deletePermitted=False, send=False, selectionSha256=selection_hash,
                launcherSha256=launcher_hash)


def validate_launcher(request, response, selection):
    """Validate the decoded launcher frame. Local FD and host checks remain mandatory."""
    return _validate_launcher(request, response, selection_sha256(selection), _RESPONSE)


def validate_live_launcher(request, response, selection):
    return _validate_launcher(request, response, live_selection_sha256(selection), _LIVE_RESPONSE)


def _validate_launcher(request, response, selection_hash, protocol):
    request_id = _request_id(request, 'launcher')
    _require(type(response) is dict)
    expected = _reply(protocol, 'launcher', request_id, _identity(response.get('identity')),
                      selection_hash, None)
    _fields(response, *expected)
    # Python treats 0 and False as equal, unlike the wire protocol.
    _require(all(type(response[key]) is type(value) and response[key] == value
                 for key, value in expected.items()))
    return _digest(expected)


class OwnerRevisionNegotiation:
    """Single serialized FD6 connection. Any error permanently ends negotiation."""

    _protocol = _RESPONSE
    _selection_digest = staticmethod(selection_sha256)

    def __init__(self, selection):
        self._selection_hash = self._selection_digest(selection)
        self._next = 'launcher'
        self._identity_hash = self._launcher_id = self._launcher_hash = None

    def close(self):
        self._next = None

    def _observe(self, identity, selection):
        _require(self._selection_digest(selection) == self._selection_hash)
        observed = _identity(identity)
        digest = _digest(observed)
        if self._identity_hash is None:
            self._identity_hash = digest
        _require(digest == self._identity_hash)
        return observed

    def respond(self, request, identity, selection):
        phase = self._next
        self.close()  # Only a fully validated exchange can advance the connection.
        _require(phase in ('launcher', 'runtime'))
        request_id = _request_id(request, phase)
        _require(request_id != self._launcher_id)
        observed = self._observe(identity, selection)
        response = _reply(self._protocol, phase, request_id, observed, self._selection_hash, self._launcher_hash)
        if phase == 'launcher':
            self._launcher_id = request_id
            self._launcher_hash = _digest(response)
            self._next = 'runtime'
        else:
            self._next = 'monitor'
        return response

    def check(self, identity, selection):
        phase = self._next
        self.close()
        _require(phase == 'monitor')
        self._observe(identity, selection)
        self._next = 'monitor'
        return True


class OwnerRevisionLiveNegotiation(OwnerRevisionNegotiation):
    """Explicit V2 only. The client cannot negotiate a downgrade to archive mode."""

    _protocol = _LIVE_RESPONSE
    _selection_digest = staticmethod(live_selection_sha256)


_WRITE_PROTOCOL = 'POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V3'
_LEASE_NS = 60_000_000_000
_PINS = ('operationId', 'operationUuid', 'requestDigest')
# A V5 login verifies its password only inside the granted scope. Its own
# action lets this supervisor require a confirmed FD9 charge for every V5
# begin. The authority ID keeps the shared 'auth.login' domain, so existing
# journals and seals that recorded 'auth.login' remain recoverable.
_V5_LOGIN = 'auth.login.v5'
_LOGIN_ACTIONS = ('auth.login', _V5_LOGIN)
_NORMAL_ACTIONS = {'auth-session': ('auth.login', 'auth.logout', _V5_LOGIN),
                   'campaign-revision': ('review', 'approve')}
_RECONCILE = ('reconcile-committed', 'reconcile-uncommitted')


def _write_mode(mode, recovery_hash):
    _require(type(mode) is str and mode in ('normal', 'recovery'))
    if mode == 'recovery':
        _matches(recovery_hash, r'[0-9a-f]{64}')
    else:
        _require(recovery_hash is None)


def _write_hello(request, phase, observed, selection_hash, launcher_hash, mode, recovery_hash):
    _fields(request, 'protocol', 'op', 'phase', 'requestId')
    _require(all(type(value) is str for value in request.values()) and
             request['protocol'] == _WRITE_PROTOCOL and request['op'] == 'mode' and request['phase'] == phase)
    _matches(request['requestId'], r'[0-9a-f]{32}')
    response = _reply(_WRITE_PROTOCOL, phase, request['requestId'], observed, selection_hash, launcher_hash)
    response.update(mode=mode, recoveryRequestSha256=recovery_hash)
    return response


def validate_write_launcher(request, response, selection, *, mode, recovery_request_sha256=None):
    """The launcher pins its mode independently of the response."""
    _write_mode(mode, recovery_request_sha256)
    _require(type(response) is dict)
    expected = _write_hello(request, 'launcher', _identity(response.get('identity')),
                            live_selection_sha256(selection), None, mode, recovery_request_sha256)
    _fields(response, *expected)
    _require(all(type(response[k]) is type(v) and response[k] == v for k, v in expected.items()))
    return _digest(expected)


def _authority_id(archive, action, operation_uuid):
    # Domain IDs use compact JSON *without* the LF of an FD6 frame.
    if action in _NORMAL_ACTIONS['auth-session']:
        data = ['posta/auth-session-operation/v1', archive['installationId'],
                archive['tenantId'], 'auth.login' if action == _V5_LOGIN else action, operation_uuid]
    else:
        data = ['posta/campaign-revision/authority/v1', archive['installationId'], 'main',
                archive['tenantId'], archive['actor'], archive['campaign'], operation_uuid]
    return hashlib.sha256(json.dumps(data, separators=(',', ':')).encode('utf-8')).hexdigest()


def _operation_pins(value):
    _matches(value['operationUuid'], _UUID4)
    _matches(value['operationId'], r'[0-9a-f]{64}')
    _matches(value['requestDigest'], r'[0-9a-f]{64}')
    return tuple(value[key] for key in _PINS)


def recovery_request_digest(selection, recovery):
    """A recovery decision covers exactly one direction on one live selection."""
    _fields(recovery, *_PINS, 'operationKind')
    _operation_pins(recovery)
    _require(type(recovery['operationKind']) is str and recovery['operationKind'] in _RECONCILE)
    return _digest({'protocol': 'POSTA_OWNER_REVISION_RECOVERY_V1',
                    'selectionSha256': live_selection_sha256(selection), **recovery})


def _clock_sample(sampler, boot_id):
    # Same kernel envelope as the V4 timed grants. The loader supplies the
    # pinned KernelClock instance. No wall-clock or caller timestamp fallback.
    value = sampler.sample()
    numeric = ('realtimeNs', 'monotonicNs', 'maxErrorNs', 'lowerNs', 'upperNs')
    _fields(value, 'source', 'bootId', 'kernelState', 'kernelStatus', *numeric)
    _require(type(value['source']) is str and value['source'] == 'linux-adjtimex'
             and type(value['bootId']) is str and value['bootId'] == boot_id
             and type(value['kernelState']) is int and 0 <= value['kernelState'] <= 4
             and type(value['kernelStatus']) is int and 0 <= value['kernelStatus'] <= 0x7fffffff
             and not value['kernelStatus'] & (0x40 | 0x1000))
    for key in numeric:
        _matches(value[key], r'0|[1-9][0-9]{0,24}')
    real, error = int(value['realtimeNs']), int(value['maxErrorNs'])
    _require(0 < int(value['lowerNs']) == real - error and int(value['upperNs']) == real + error)
    return value.copy()


class OwnerRevisionWriteNegotiation(OwnerRevisionLiveNegotiation):
    """Single serialized V3 transport, bound to the launcher and live V2 selection.

    The transport authenticates the inventory on every call. It must poll
    check() even when no request arrives, and revoke by closing the channel.
    """
    _protocol = _WRITE_PROTOCOL

    def __init__(self, selection, *, mode, clock_sampler=None, recovery_request_sha256=None, recovery=None):
        super().__init__(selection)
        _write_mode(mode, recovery_request_sha256)
        self._mode = mode
        self._recovery_hash = recovery_request_sha256
        self._sampler = clock_sampler
        if mode == 'normal':
            _require(recovery is None and callable(getattr(clock_sampler, 'sample', None)))
        else:
            _require(clock_sampler is None and type(recovery) is dict)
            recovery = recovery.copy()
            _require(recovery_request_sha256 == recovery_request_digest(selection, recovery))
            self._recovery_pins = (*_operation_pins(recovery), recovery['operationKind'])
            _require(any(recovery['operationId'] == _authority_id(selection['archive'], action, recovery['operationUuid'])
                         for actions in _NORMAL_ACTIONS.values() for action in actions))
        self._seen = set()
        self._bindings = {}
        # The optional local verifier is never selected by an FD6 frame.
        self._dispatch = self._active_binding = None
        self._dispatch_origin = None
        self._dispatch_pid = os.getpid()
        self._dispatch_operations = set()
        self._dispatch_requests = set()
        self._active = None
        self._last_ns = 0
        self._login_peer = None
        self._login_admitted = False
        self._v5_only = False

    @classmethod
    def for_http_login(cls, selection, *, clock_sampler, channel, limit_path, v5_only=False):
        """The launcher pins this pair before the handoff. FD6 cannot opt in.

        With v5_only the launcher also pins the generation as V5: the charged
        pair then grants auth.login.v5 only, never the V4 auth.login.
        """
        owner = cls(selection, mode='normal', clock_sampler=clock_sampler)
        _require(channel is not None and limit_path is not None and type(v5_only) is bool)
        owner._login_peer = (channel, limit_path)
        owner._v5_only = v5_only
        return owner

    def charge_http_login(self, identity, selection):
        """Consume the sole FD9 request for this monitored application generation."""
        from scripts.posta_owner_login_limiter import serve_once
        try:
            _require(self._next == 'monitor' and self._login_peer is not None
                     and self._active is None and not self._login_admitted)
            self._next = 'validating'
            self._monitor(self._observe(identity, selection))
            self._login_admitted = serve_once(*self._login_peer) is True
            self._monitor(self._observe(identity, selection))
            self._advance('monitor' if self._login_admitted else 'spent')
            return self._login_admitted
        except BaseException:
            self.close()
            raise

    def __reduce_ex__(self, protocol):
        raise TypeError('live owner session cannot be copied')

    def close(self):
        super().close()
        self._dispatch = self._active_binding = None
        self._active = self._grant_clock = None

    def _tick(self):
        now = time.monotonic_ns()
        _require(type(now) is int and now >= self._last_ns)
        self._last_ns = now
        if self._active is not None:
            _require(now - self._start_ns < _LEASE_NS)
        return now

    def _monitor(self, observed):
        self._tick()
        if self._active is not None and self._mode == 'normal':
            sample = _clock_sample(self._sampler, observed['bootId'])
            grant = self._grant_clock
            current = int(sample['monotonicNs'])
            elapsed = current - int(grant['monotonicNs'])
            _require(current >= self._last_clock_ns and 0 <= elapsed < _LEASE_NS
                     and int(sample['lowerNs']) >= int(grant['lowerNs']) + elapsed
                     and int(sample['upperNs']) <= int(grant['upperNs']) + elapsed)
            self._last_clock_ns = current
            self._tick()

    def _begin(self, request, observed, archive):
        _fields(request, 'protocol', 'op', 'requestId', 'operationKind', 'action', *_PINS)
        pins = _operation_pins(request)
        kind, action = request['operationKind'], request['action']
        _require(self._active is None)
        if self._login_peer is not None:
            _require(self._login_admitted and kind == 'auth-session'
                     and action in ((_V5_LOGIN,) if self._v5_only else _LOGIN_ACTIONS))
            self._login_admitted = False
        else:
            # Never grant a V5 login on an ordinary or recovery pair: its
            # password check would run inside a scope without an FD9 charge.
            _require(action != _V5_LOGIN)
        self._start_ns = self._tick()
        clock = None
        if self._mode == 'normal':
            _require(kind in _NORMAL_ACTIONS and action in _NORMAL_ACTIONS[kind]
                     and pins[0] == _authority_id(archive, action, pins[1]))
            binding = (action, pins[2])
            _require(self._bindings.setdefault(pins[0], binding) == binding)
            clock = _clock_sample(self._sampler, observed['bootId'])
            self._grant_clock = clock.copy()
            self._last_clock_ns = int(clock['monotonicNs'])
        else:
            _require(action == 'reconcile' and (*pins, kind) == self._recovery_pins)
        scope_id = secrets.token_hex(32)
        self._active = (pins[0], scope_id)
        self._active_binding = (*pins, kind, action)
        self._tick()
        return dict(request, scopeId=scope_id, clock=clock, grant=True)

    def _operation(self, request, observed, selection):
        if request['op'] == 'begin':
            result = self._begin(request, observed, selection['archive'])
        else:
            _fields(request, 'protocol', 'op', 'requestId', 'operationId', 'scopeId')
            _require(request['op'] == 'end' and self._active == (request['operationId'], request['scopeId']))
            self._monitor(observed)
            _require(self._dispatch is None or self._dispatch.complete)
            self._dispatch = self._active_binding = None
            self._active = self._grant_clock = None
            result = dict(request, ended=True, grant=False)
        result.update(identity=observed, selectionSha256=self._selection_hash, launcherSha256=self._launcher_hash,
                      mode=self._mode, recoveryRequestSha256=self._recovery_hash, pairVerified=True,
                      ack=False, deletePermitted=False, send=False)
        return result

    def _advance(self, phase):
        # A close or a reentrant observation while sampling must stay terminal.
        _require(self._next == 'validating')
        self._next = phase

    def respond(self, request, identity, selection):
        try:
            phase = self._next
            _require(phase in ('launcher', 'runtime', 'monitor'))
            self._next = 'validating'
            _require(type(request) is dict and all(type(v) is str for v in request.values())
                     and request.get('protocol') == _WRITE_PROTOCOL)
            request_id = request.get('requestId')
            _matches(request_id, r'[0-9a-f]{32}')
            _require(len(self._seen) < 65536 and request_id not in self._seen)
            self._seen.add(request_id)
            observed = self._observe(identity, selection)
            if phase == 'monitor':
                _require(request.get('op') in ('begin', 'end'))
                result = self._operation(request.copy(), observed, selection)
                # Keep monitoring the pair while the client verifies the last
                # recovery receipt. No further request is valid in this phase.
                single = self._mode == 'recovery' or self._login_peer is not None
                self._advance('spent' if single and result['op'] == 'end' else 'monitor')
            else:
                result = _write_hello(request, phase, observed, self._selection_hash,
                                      self._launcher_hash, self._mode, self._recovery_hash)
                if phase == 'launcher':
                    self._launcher_hash = _digest(result)
                self._advance('runtime' if phase == 'launcher' else 'monitor')
            return result
        except BaseException:
            self.close()
            raise

    def check(self, identity, selection):
        try:
            phase = self._next
            _require(phase in ('monitor', 'spent'))
            self._next = 'validating'
            self._monitor(self._observe(identity, selection))
            self._advance(phase)
            return True
        except BaseException:
            self.close()
            raise
