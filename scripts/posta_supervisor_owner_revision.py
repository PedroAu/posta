"""Closed FD6 owner revision handshake. No socket handling or operation grants.

The transport checks canonical framing and authenticates the peer. The supervisor
must supply a freshly verified inventory and selection on every observation.
"""
import hashlib
import json
import re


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
