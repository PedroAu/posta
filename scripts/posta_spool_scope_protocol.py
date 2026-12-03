"""SPOOL-only FD6 codec. It does not issue a scope or authenticate a peer.

The supervisor's single active-scope state must arbitrate MAIN and SPOOL before
using this codec. Legacy MAIN frames and profiles are not modified here.
"""
import json
import re

PROTOCOL = 'POSTA_SUPERVISOR_SPOOL_SCOPE_V1'
KINDS = frozenset(('spool-persist', 'spool-reconcile-committed',
                   'spool-reconcile-uncommitted', 'spool-recovery-barrier'))
RECOVERY_KINDS = KINDS - {'spool-persist'}
LIMIT = 4096
IDENTITY_FIELDS = frozenset(('localGeneration', 'bootId',
    'supervisorInvocationId', 'coordinatorInvocationId', 'releaseSha256',
    'installationId', 'generationId', 'epochId', 'storeId', 'spoolDev', 'spoolIno'))


def _fail():
    raise RuntimeError('spool supervisor protocol unavailable')


def _hex(value, length):
    return isinstance(value, str) and re.fullmatch('[0-9a-f]{' + str(length) + '}', value) is not None


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii') + b'\n'


def _pairs(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            _fail()
        value[key] = item
    return value


def parse_request(raw, *, recovery_only=False):
    if type(raw) is not bytes or not 1 < len(raw) <= LIMIT or type(recovery_only) is not bool:
        _fail()
    try:
        value = json.loads(raw.decode('ascii'), object_pairs_hook=_pairs,
                           parse_constant=lambda _: _fail())
    except (ValueError, UnicodeError, RecursionError):
        _fail()
    if (type(value) is not dict or canonical(value) != raw or
            value.get('protocol') != PROTOCOL or not _hex(value.get('requestId'), 32) or
            not _hex(value.get('operationId'), 64)):
        _fail()
    if value.get('op') == 'begin':
        if (set(value) != {'protocol', 'op', 'requestId', 'operationId', 'operationKind'} or
                not isinstance(value['operationKind'], str) or
                value['operationKind'] not in (RECOVERY_KINDS if recovery_only else KINDS)):
            _fail()
    elif value.get('op') == 'end':
        if (set(value) != {'protocol', 'op', 'requestId', 'operationId', 'scopeId'} or
                not _hex(value['scopeId'], 64)):
            _fail()
    else:
        _fail()
    return value


def capture_identity(value):
    if type(value) is not dict or set(value) != IDENTITY_FIELDS or value['storeId'] != 'spool':
        _fail()
    for name in ('installationId', 'generationId', 'epochId'):
        if not isinstance(value[name], str) or re.fullmatch('[A-Za-z0-9._-]{1,128}', value[name]) is None:
            _fail()
    for name in ('localGeneration', 'bootId'):
        if not isinstance(value[name], str) or re.fullmatch('[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', value[name]) is None:
            _fail()
    for name in ('supervisorInvocationId', 'coordinatorInvocationId'):
        if not _hex(value[name], 32):
            _fail()
    if not _hex(value['releaseSha256'], 64):
        _fail()
    for name in ('spoolDev', 'spoolIno'):
        if (not isinstance(value[name], str) or re.fullmatch('0|[1-9][0-9]{0,19}', value[name]) is None or
                int(value[name]) > (1 << 64) - 1):
            _fail()
    return dict(value)
