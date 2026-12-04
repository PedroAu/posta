"""Strict V5 closed-profile wire values; parsing is never supervisor authority.

The authenticated supervisor must bind these values to its own live release,
processes and physical FDs before sending any response. This module does not
open sockets, select a profile, grant a scope, or issue a capability.
"""
import json
import re

V5 = 'POSTA_SUPERVISOR_OPERATION_SCOPE_V5'
MAIN = 'POSTA_SUPERVISOR_OPERATION_SCOPE_V1'
SPOOL = 'POSTA_SUPERVISOR_SPOOL_SCOPE_V1'
PROFILE = 'main+spool-closed-v1'
LIMIT = 4096
COMMON = frozenset(('localGeneration', 'bootId', 'supervisorInvocationId',
                    'coordinatorInvocationId', 'releaseSha256'))
RUNTIME = COMMON | frozenset(('installationId', 'generationId', 'epochId',
                               'storeId', 'mainDev', 'mainIno', 'spoolDev', 'spoolIno'))
UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\Z')
NAME = re.compile(r'[A-Za-z0-9._-]{1,128}\Z')
DECIMAL = re.compile(r'(?:0|[1-9][0-9]{0,19})\Z')


def _fail():
    raise RuntimeError('closed spool protocol unavailable')


def _hex(value, size):
    return type(value) is str and re.fullmatch('[0-9a-f]{' + str(size) + '}', value) is not None


def _pairs(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            _fail()
        value[key] = item
    return value


def canonical(value):
    try:
        raw = json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True,
                         allow_nan=False).encode('ascii') + b'\n'
    except (ValueError, TypeError, UnicodeError, RecursionError):
        _fail()
    if len(raw) > LIMIT:
        _fail()
    return raw


def parse_frame(raw):
    if type(raw) is not bytes or not 1 < len(raw) <= LIMIT:
        _fail()
    try:
        value = json.loads(raw.decode('ascii'), object_pairs_hook=_pairs,
                           parse_constant=lambda _: _fail())
    except (ValueError, UnicodeError, RecursionError):
        _fail()
    if type(value) is not dict or canonical(value) != raw:
        _fail()
    return value


def capture_identity(value, phase, launcher=None):
    if phase not in ('launcher', 'runtime') or type(value) is not dict:
        _fail()
    if set(value) != (COMMON if phase == 'launcher' else RUNTIME):
        _fail()
    for key in ('localGeneration', 'bootId'):
        if type(value[key]) is not str or UUID.fullmatch(value[key]) is None:
            _fail()
    for key in ('supervisorInvocationId', 'coordinatorInvocationId'):
        if not _hex(value[key], 32):
            _fail()
    if not _hex(value['releaseSha256'], 64):
        _fail()
    if phase == 'runtime':
        if type(launcher) is not dict or capture_identity(launcher, 'launcher') != {key: value[key] for key in COMMON}:
            _fail()
        for key in ('installationId', 'generationId', 'epochId'):
            if type(value[key]) is not str or NAME.fullmatch(value[key]) is None:
                _fail()
        if value['storeId'] != 'main':
            _fail()
        for key in ('mainDev', 'mainIno', 'spoolDev', 'spoolIno'):
            part = value[key]
            if type(part) is not str or DECIMAL.fullmatch(part) is None or int(part) > (1 << 64) - 1:
                _fail()
        if (value['mainDev'], value['mainIno']) == (value['spoolDev'], value['spoolIno']):
            _fail()
    elif launcher is not None:
        _fail()
    return dict(value)


def parse_mode_response(raw, phase, request_id, launcher=None, launcher_mode=None):
    value = parse_frame(raw)
    fields = {'protocol', 'op', 'phase', 'requestId', 'mode', 'recoveryRequestSha256',
              'providerDiagnosticsConfigured', 'ingressConfigured', 'certificateConfigured',
              'scopeProfile', 'spoolRequestProtocol', 'spoolAdmission', 'identity'}
    if (set(value) != fields or value['protocol'] != V5 or value['op'] != 'mode' or
            phase not in ('launcher', 'runtime') or value['phase'] != phase or
            not _hex(request_id, 32) or value['requestId'] != request_id or
            value['scopeProfile'] != PROFILE or value['spoolRequestProtocol'] != SPOOL or
            value['spoolAdmission'] != 'closed' or value['mode'] not in ('normal', 'recovery')):
        _fail()
    recovery = value['mode'] == 'recovery'
    if (phase == 'launcher' and launcher_mode is not None) or (phase == 'runtime' and launcher_mode != value['mode']):
        _fail()
    if ((_hex(value['recoveryRequestSha256'], 64) if recovery else value['recoveryRequestSha256'] is None) is not True or
            any(type(value[key]) is not bool or value[key] is recovery for key in
                ('providerDiagnosticsConfigured', 'ingressConfigured', 'certificateConfigured'))):
        _fail()
    value['identity'] = capture_identity(value['identity'], phase, launcher)
    return value


def parse_refusal(raw, request_id, operation_id):
    value = parse_frame(raw)
    if (set(value) != {'protocol', 'op', 'requestId', 'operationId', 'reason'} or
            value['protocol'] != SPOOL or value['op'] != 'refuse' or
            not _hex(request_id, 32) or value['requestId'] != request_id or
            not _hex(operation_id, 64) or value['operationId'] != operation_id or
            value['reason'] != 'spool-unavailable'):
        _fail()
    return value
