"""POSTA_INGRESS_PROOF_V1 codec and refusal rules. Standard library only, no I/O.

This module never grants admission, ACK or sending. It only decides whether a
fresh witness observation, already signature-checked by the pinned peer,
binds the predecessor generation tightly enough to allow a new ingress start.
The supervisor does not verify the signature: the pinned peer does, with
``ed25519_verify`` from this same measured module, exactly as for the MAIN
remote state.
"""
import base64
import binascii
import hashlib
import hmac
import json
import re
import secrets
import struct
import time
import uuid

PROTOCOL = 'POSTA_INGRESS_PROOF_V1'
LIMIT = 4096
KINDS = ('genesis', 'notice', 'capture', 'record', 'observe-request', 'observation/ed25519')
RECORD_FIELDS = frozenset((
    'protocol', 'kind', 'installationId', 'generationId', 'epochId', 'localGeneration', 'bootId',
    'supervisorInvocationId', 'releaseSha256', 'coordinatorInvocationId', 'ledgerTipSha256',
    'mainDev', 'mainIno', 'spoolDev', 'spoolIno', 'noticeTerminal', 'captureTerminal', 'coverage',
    'pending', 'receiverSocket', 'previousRecordSha256'))
REQUEST_FIELDS = frozenset(('protocol', 'op', 'installationId', 'predecessorSha256', 'bootId',
                            'supervisorInvocationId', 'nonce'))
PAYLOAD_FIELDS = frozenset(('protocol', 'op', 'requestSha256', 'nonce', 'installationId', 'witnessRevision',
                            'state', 'record', 'recordSha256'))
DEADLINE_SECONDS = 20
_HEX64 = re.compile('[a-f0-9]{64}')
_HEX32 = re.compile('[a-f0-9]{32}')
_INTEGER = re.compile('0|[1-9][0-9]{0,19}')
_NAME = re.compile('[A-Za-z0-9._-]{1,128}')
_B64URL = re.compile('[A-Za-z0-9_-]+')


class ProofRefused(RuntimeError):
    """Fixed refusal with a short reason; never carries record contents."""

    def __init__(self, reason):
        self.reason = reason
        super().__init__('ingress proof refused: ' + reason)


def _refuse(reason='malformed'):
    raise ProofRefused(reason)


def canonical(value):
    try:
        raw = (json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True,
                          allow_nan=False) + '\n').encode('ascii')
    except (TypeError, ValueError):
        _refuse()
    if len(raw) > LIMIT:
        _refuse()
    return raw


def _pairs(items):
    result = {}
    for key, value in items:
        if key in result:
            _refuse()
        result[key] = value
    return result


def parse(raw):
    if type(raw) is not bytes or not 0 < len(raw) <= LIMIT:
        _refuse()
    try:
        value = json.loads(raw.decode('ascii'), object_pairs_hook=_pairs, parse_constant=lambda _: _refuse(),
                           parse_float=lambda _: _refuse())
    except (UnicodeError, ValueError):
        _refuse()
    if type(value) is not dict or canonical(value) != raw:
        _refuse()
    return value


def domain(kind):
    if kind not in KINDS:
        _refuse()
    return ('posta/ingress-proof/' + kind + '/v1\n').encode('ascii')


def digest(kind, value):
    return hashlib.sha256(domain(kind) + canonical(value)).hexdigest()


def frame(fields):
    """Same u32BE length-prefixed framing as server/intake/envelope.mjs frame()."""
    if type(fields) not in (list, tuple):
        _refuse()
    parts = []
    for field in fields:
        if type(field) is not str or not field:
            _refuse()
        data = field.encode('utf-8')
        if len(data) > 65536:
            _refuse()
        parts.append(struct.pack('!I', len(data)) + data)
    return b''.join(parts)


def _integer(value):
    if type(value) is not str or _INTEGER.fullmatch(value) is None or int(value) >= 2 ** 64:
        _refuse()
    return value


def _hex64(value):
    if type(value) is not str or _HEX64.fullmatch(value) is None:
        _refuse()
    return value


def _uuid(value):
    if type(value) is not str:
        _refuse()
    try:
        parsed = uuid.UUID(value)
    except ValueError:
        _refuse()
    if str(parsed) != value:
        _refuse()
    return value


def _name(value):
    if type(value) is not str or _NAME.fullmatch(value) is None:
        _refuse()
    return value


def _key(value):
    if type(value) is not bytes or len(value) != 32:
        _refuse()
    return value


def genesis_digest(installation_id, local_generation):
    return digest('genesis', {'installationId': _name(installation_id), 'localGeneration': _uuid(local_generation)})


def notice_mac(key, installation_id, local_generation, position, notice_id, mode, previous):
    fields = ['posta/ingress-proof/notice/v1', _name(installation_id), _uuid(local_generation),
              _integer(position), _name(notice_id), _name(mode), _hex64(previous)]
    return hmac.new(_key(key), frame(fields), hashlib.sha256).hexdigest()


def capture_mac(key, installation_id, local_generation, position, notice_digest, mode, cipher_digest, previous):
    fields = ['posta/ingress-proof/capture/v1', _name(installation_id), _uuid(local_generation),
              _integer(position), _hex64(notice_digest), _name(mode), _hex64(cipher_digest), _hex64(previous)]
    return hmac.new(_key(key), frame(fields), hashlib.sha256).hexdigest()


def _terminal(value):
    if type(value) is not dict or set(value) != {'position', 'digest'}:
        _refuse()
    _integer(value['position'])
    _hex64(value['digest'])
    return value


def validate_record(value):
    if type(value) is not dict or set(value) != RECORD_FIELDS or value['protocol'] != PROTOCOL:
        _refuse()
    if value['kind'] not in ('open', 'seal'):
        _refuse()
    for name in ('installationId', 'generationId', 'epochId'):
        _name(value[name])
    _uuid(value['localGeneration'])
    _uuid(value['bootId'])
    if type(value['supervisorInvocationId']) is not str or _HEX32.fullmatch(value['supervisorInvocationId']) is None:
        _refuse()
    if value['coordinatorInvocationId'] is not None and (
            type(value['coordinatorInvocationId']) is not str or _HEX32.fullmatch(value['coordinatorInvocationId']) is None):
        _refuse()
    _hex64(value['releaseSha256'])
    _hex64(value['ledgerTipSha256'])
    _integer(value['mainDev'])
    _integer(value['mainIno'])
    if (value['spoolDev'] is None) != (value['spoolIno'] is None):
        _refuse()
    if value['spoolDev'] is not None:
        _integer(value['spoolDev'])
        _integer(value['spoolIno'])
    _terminal(value['noticeTerminal'])
    _terminal(value['captureTerminal'])
    if value['coverage'] not in ('complete', 'unknown') or type(value['pending']) is not bool:
        _refuse()
    if value['receiverSocket'] not in ('inactive', 'unknown'):
        _refuse()
    if value['previousRecordSha256'] is not None:
        _hex64(value['previousRecordSha256'])
    if value['kind'] == 'open':
        genesis = genesis_digest(value['installationId'], value['localGeneration'])
        if (value['coordinatorInvocationId'] is not None or value['coverage'] != 'unknown' or value['pending'] or
                value['receiverSocket'] != 'unknown' or
                value['noticeTerminal'] != {'position': '0', 'digest': genesis} or
                value['captureTerminal'] != {'position': '0', 'digest': genesis}):
            _refuse()
    if value['coverage'] == 'complete' and (
            value['noticeTerminal']['position'] != value['captureTerminal']['position'] or value['pending'] or
            value['receiverSocket'] != 'inactive'):
        _refuse()
    canonical(value)
    return value


def record_sha256(record):
    return digest('record', validate_record(record))


def open_record(*, installation_id, generation_id, epoch_id, local_generation, boot_id, supervisor_invocation_id,
                release_sha256, ledger_tip_sha256, main_dev, main_ino, previous_record_sha256):
    genesis = genesis_digest(installation_id, local_generation)
    return validate_record({
        'protocol': PROTOCOL, 'kind': 'open', 'installationId': installation_id, 'generationId': generation_id,
        'epochId': epoch_id, 'localGeneration': local_generation, 'bootId': boot_id,
        'supervisorInvocationId': supervisor_invocation_id, 'releaseSha256': release_sha256,
        'coordinatorInvocationId': None, 'ledgerTipSha256': ledger_tip_sha256, 'mainDev': main_dev,
        'mainIno': main_ino, 'spoolDev': None, 'spoolIno': None,
        'noticeTerminal': {'position': '0', 'digest': genesis}, 'captureTerminal': {'position': '0', 'digest': genesis},
        'coverage': 'unknown', 'pending': False, 'receiverSocket': 'unknown',
        'previousRecordSha256': previous_record_sha256})


def validate_observe_request(value):
    if type(value) is not dict or set(value) != REQUEST_FIELDS or value['protocol'] != PROTOCOL or value['op'] != 'observe-request':
        _refuse()
    _name(value['installationId'])
    _hex64(value['predecessorSha256'])
    _uuid(value['bootId'])
    if type(value['supervisorInvocationId']) is not str or _HEX32.fullmatch(value['supervisorInvocationId']) is None:
        _refuse()
    _hex64(value['nonce'])
    canonical(value)
    return value


def observe_request(*, installation_id, predecessor_sha256, boot_id, supervisor_invocation_id, nonce=None):
    return validate_observe_request({
        'protocol': PROTOCOL, 'op': 'observe-request', 'installationId': installation_id,
        'predecessorSha256': predecessor_sha256, 'bootId': boot_id,
        'supervisorInvocationId': supervisor_invocation_id,
        'nonce': secrets.token_hex(32) if nonce is None else nonce})


def request_sha256(request):
    return digest('observe-request', validate_observe_request(request))


def signed_message(payload):
    """Bytes the witness signs and the pinned peer verifies."""
    return domain('observation/ed25519') + canonical(payload)


# RFC 8032 Ed25519 verification, standard library only. It lives in this
# manifest-measured module, so the verifier is pinned exactly like the
# supervisor sources (no external binary or library decides acceptance).
_P = 2**255 - 19
_Q = 2**252 + 27742317777372353535851937790883648493
_D = -121665 * pow(121666, -1, _P) % _P
_I = pow(2, (_P - 1) // 4, _P)


def _point_add(a, b):
    # extended twisted Edwards addition (a = -1)
    x1, y1, z1, t1 = a
    x2, y2, z2, t2 = b
    pa = (y1 - x1) * (y2 - x2) % _P
    pb = (y1 + x1) * (y2 + x2) % _P
    pc = 2 * t1 * t2 * _D % _P
    pd = 2 * z1 * z2 % _P
    e, f, g, h = pb - pa, pd - pc, pd + pc, pb + pa
    return (e * f % _P, g * h % _P, f * g % _P, e * h % _P)


def _scalar_mul(point, scalar):
    result = (0, 1, 1, 0)
    while scalar:
        if scalar & 1:
            result = _point_add(result, point)
        point = _point_add(point, point)
        scalar >>= 1
    return result


def _encode_point(point):
    zinv = pow(point[2], -1, _P)
    x, y = point[0] * zinv % _P, point[1] * zinv % _P
    return (y | ((x & 1) << 255)).to_bytes(32, 'little')


def _decode_point(raw):
    value = int.from_bytes(raw, 'little')
    sign, y = value >> 255, value & ((1 << 255) - 1)
    if y >= _P:
        return None
    x2 = (y * y - 1) * pow(_D * y * y + 1, -1, _P) % _P
    x = pow(x2, (_P + 3) // 8, _P)
    if (x * x - x2) % _P:
        x = x * _I % _P
    if (x * x - x2) % _P or (x == 0 and sign):
        return None
    if x & 1 != sign:
        x = _P - x
    return (x, y, 1, x * y % _P)


_BY = 4 * pow(5, -1, _P) % _P
_BASE = _decode_point(_BY.to_bytes(32, 'little'))


def ed25519_verify(public_key, message, signature):
    """True only for a canonical, valid RFC 8032 signature (strict S < L)."""
    if type(public_key) is not bytes or len(public_key) != 32 or type(signature) is not bytes or len(signature) != 64:
        return False
    a_point, r_point = _decode_point(public_key), _decode_point(signature[:32])
    s_value = int.from_bytes(signature[32:], 'little')
    if a_point is None or r_point is None or s_value >= _Q:
        return False
    k = int.from_bytes(hashlib.sha512(signature[:32] + public_key + message).digest(), 'little') % _Q
    left = _scalar_mul(_BASE, s_value)
    right = _point_add(r_point, _scalar_mul(a_point, k))
    return _encode_point(left) == _encode_point(right)


def _signature(value):
    if type(value) is not str or len(value) != 86 or _B64URL.fullmatch(value) is None:
        _refuse('signature')
    try:
        raw = base64.urlsafe_b64decode(value + '==')
    except (binascii.Error, ValueError):
        _refuse('signature')
    if len(raw) != 64 or base64.urlsafe_b64encode(raw).decode('ascii').rstrip('=') != value:
        _refuse('signature')
    return value


def validate_witness_config(value):
    if type(value) is not dict or set(value) != {'publicKeyEd25519'}:
        _refuse('witness-unconfigured')
    key = value['publicKeyEd25519']
    if type(key) is not str or len(key) != 43 or _B64URL.fullmatch(key) is None:
        _refuse('witness-unconfigured')
    try:
        raw = base64.urlsafe_b64decode(key + '=')
    except (binascii.Error, ValueError):
        _refuse('witness-unconfigured')
    if len(raw) != 32 or base64.urlsafe_b64encode(raw).decode('ascii').rstrip('=') != key:
        _refuse('witness-unconfigured')
    point = _decode_point(raw)
    # Reject non-decodable keys and any key of small order ([8]A == identity, incl. all-zero).
    if point is None or _encode_point(_scalar_mul(point, 8)) == _encode_point((0, 1, 1, 0)):
        _refuse('witness-unconfigured')
    return value


def validate_payload(payload):
    if type(payload) is not dict or set(payload) != PAYLOAD_FIELDS or payload['protocol'] != PROTOCOL or payload['op'] != 'observation':
        _refuse()
    _hex64(payload['requestSha256'])
    _hex64(payload['nonce'])
    _name(payload['installationId'])
    _integer(payload['witnessRevision'])
    state = payload['state']
    if state == 'genesis':
        if payload['record'] is not None or payload['recordSha256'] is not None:
            _refuse()
    elif state in ('open', 'sealed'):
        record = validate_record(payload['record'])
        if record['kind'] != ('open' if state == 'open' else 'seal') or record['installationId'] != payload['installationId']:
            _refuse()
        if payload['recordSha256'] != record_sha256(record):
            _refuse('record-digest')
    else:
        _refuse()
    canonical(payload)
    return payload


def validate_observation(value, *, request, deadline):
    """Validate shape, freshness and echo of one live-session observation."""
    if type(deadline) not in (int, float) or time.monotonic() >= deadline:
        _refuse('deadline')
    validate_observe_request(request)
    if type(value) is not dict or set(value) != {'payload', 'signature'}:
        _refuse()
    _signature(value['signature'])
    payload = validate_payload(value['payload'])
    if payload['nonce'] != request['nonce'] or payload['requestSha256'] != request_sha256(request):
        _refuse('observation-replay')
    if payload['installationId'] != request['installationId']:
        _refuse('installation')
    return payload


def require_sealed_predecessor(payload, *, expected):
    """Admission rule for a new ingress start; any doubt refuses."""
    if (type(expected) is not dict or
            set(expected) != {'installationId', 'predecessorSha256', 'mainDev', 'mainIno', 'spoolDev', 'spoolIno'}):
        _refuse()
    validate_payload(payload)
    if payload['state'] != 'sealed':
        _refuse('witness-' + payload['state'])
    record = payload['record']
    # Specific causes first; ``complete`` is impossible with any of them.
    if record['pending']:
        _refuse('pending')
    if record['receiverSocket'] != 'inactive':
        _refuse('receiver-socket')
    if record['noticeTerminal']['position'] != record['captureTerminal']['position']:
        _refuse('terminal-divergent')
    if record['coverage'] != 'complete':
        _refuse('coverage-unknown')
    if record['installationId'] != expected['installationId']:
        _refuse('installation')
    if record['ledgerTipSha256'] != expected['predecessorSha256']:
        _refuse('ledger-tip-mismatch')
    if any(record[key] != expected[key] for key in ('mainDev', 'mainIno', 'spoolDev', 'spoolIno')):
        _refuse('physical-identity')
    return record


def check_local_marker(record, marker_raw):
    """Compare the witness seal with the latest local ledger marker, if any.

    A missing marker does not weaken the witness (Lote U loss). A present one
    must either be the same seal or the open that this seal closes.
    """
    validate_record(record)
    if marker_raw is None:
        return True
    marker = validate_record(parse(marker_raw))
    if marker['kind'] == 'seal':
        if record_sha256(marker) == record_sha256(record):
            return True
        if (marker['noticeTerminal'] != record['noticeTerminal'] or
                marker['captureTerminal'] != record['captureTerminal']):
            _refuse('local-terminal-divergent')
        _refuse('local-marker-divergent')
    if (record['previousRecordSha256'] != record_sha256(marker) or
            record['localGeneration'] != marker['localGeneration']):
        _refuse('local-marker-divergent')
    return True


def validate_open_confirmation(value, *, request, record, deadline):
    """The witness confirms an open by a fresh observation of that same record."""
    payload = validate_observation(value, request=request, deadline=deadline)
    if (payload['state'] != 'open' or payload['record'] != validate_record(record) or
            record['kind'] != 'open' or request['predecessorSha256'] != record['ledgerTipSha256']):
        _refuse('open-unconfirmed')
    return payload
