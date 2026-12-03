#!/usr/bin/python3
"""Serve fixed-region SNS certificate fetches on a supervised FD33 session."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import select
import signal
import socket
import stat
import sys
import time
import types

UNIT = 'posta-sns-certificate.service'
CREDENTIALS = '/run/credentials/' + UNIT
SERVICE = '/opt/posta/libexec/posta-sns-certificate-service.py'
BASE = '/opt/posta/libexec/posta-intake-coordinator-openat.py'
PAIR = '/opt/posta/libexec/posta_sns_certificate_pair_peer.py'
TRANSPORT = '/opt/posta/libexec/posta_sns_certificate_transport.py'
PROTOCOL = 'POSTA_SNS_CERTIFICATE_FETCH_V1'
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
UUID = re.compile(r'^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$')
IDENTIFIER = re.compile(r'^[A-Za-z0-9._-]{1,128}$')
HEX = re.compile(r'^[a-f0-9]{64}$')


def _fail():
    raise RuntimeError('SNS certificate service unavailable')


def _identity(info):
    return (info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode,
            info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def _read_fd(fd, maximum):
    before = os.fstat(fd)
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or not 0 < before.st_size <= maximum:
        _fail()
    data = b''
    while len(data) < before.st_size:
        part = os.read(fd, before.st_size - len(data))
        if not part:
            _fail()
        data += part
    if _identity(os.fstat(fd)) != _identity(before):
        _fail()
    return data, before


def _credential(directory, name, maximum):
    fd = os.open(name, FILE_FLAGS, dir_fd=directory)
    try:
        data, info = _read_fd(fd, maximum)
        edge = os.stat(name, dir_fd=directory, follow_symlinks=False)
        if (info.st_uid != os.geteuid() or info.st_gid not in (0, os.getegid())
                or stat.S_IMODE(info.st_mode) != 0o400 or _identity(info) != _identity(edge)):
            _fail()
        return data
    finally:
        os.close(fd)


def _digest_credential(directory, name):
    raw = _credential(directory, name, 65)
    if re.fullmatch(rb'[a-f0-9]{64}\n', raw) is None:
        _fail()
    return raw[:-1].decode('ascii')


def _coordinator_digest(directory):
    # The existing coordinator pin predates the newline-terminated pins above.
    raw = _credential(directory, 'posta-coordinator-launcher-sha256', 65)
    if re.fullmatch(rb'[a-f0-9]{64}\n?', raw) is None:
        _fail()
    return raw.rstrip(b'\n').decode('ascii')


def _read_root(path, mode, expected_digest):
    parent = os.open('/', DIRECTORY_FLAGS)
    fd = None
    try:
        target = Path(path)
        for component in target.parent.parts[1:]:
            child = os.open(component, DIRECTORY_FLAGS, dir_fd=parent)
            os.close(parent)
            parent = child
            directory = os.fstat(parent)
            if directory.st_uid != 0 or stat.S_IMODE(directory.st_mode) & 0o022:
                _fail()
        fd = os.open(target.name, FILE_FLAGS, dir_fd=parent)
        data, info = _read_fd(fd, 1024 * 1024)
        edge = os.stat(target.name, dir_fd=parent, follow_symlinks=False)
        if (info.st_uid != 0 or info.st_gid != 0 or stat.S_IMODE(info.st_mode) != mode
                or _identity(info) != _identity(edge)
                or hashlib.sha256(data).hexdigest() != expected_digest):
            _fail()
        return data, _identity(info)
    finally:
        if fd is not None:
            os.close(fd)
        os.close(parent)


def _load_module(path, digest, name, mode=0o444):
    raw, identity = _read_root(path, mode, digest)
    module = types.ModuleType(name)
    module.__file__ = path
    exec(compile(raw, path, 'exec'), module.__dict__)
    return module, identity


def _pairs(items):
    value = {}
    for name, item in items:
        if name in value:
            _fail()
        value[name] = item
    return value


def _canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True) + '\n').encode('ascii')


def _parse(raw):
    try:
        value = json.loads(raw.decode('ascii'), object_pairs_hook=_pairs,
                           parse_constant=lambda _value: _fail())
    except (ValueError, UnicodeError, TypeError):
        _fail()
    if type(value) is not dict or _canonical(value) != raw:
        _fail()
    return value


def _config(raw):
    value = _parse(raw)
    fields = {'protocol', 'installationId', 'tenantId', 'storeId', 'generationId',
              'epochId', 'policyVersion', 'region', 'mainAnchorSha256'}
    if (set(value) != fields or value['protocol'] != 'POSTA_SNS_CERTIFICATE_CONFIG_V1'
            or value['storeId'] != 'main'
            or any(not isinstance(value[key], str) or IDENTIFIER.fullmatch(value[key]) is None
                   for key in ('installationId', 'generationId', 'epochId', 'tenantId', 'policyVersion'))
            or not isinstance(value['region'], str)
            or re.fullmatch(r'[a-z]{2}(?:-[a-z]+)+-[1-9]', value['region']) is None
            or not isinstance(value['mainAnchorSha256'], str) or HEX.fullmatch(value['mainAnchorSha256']) is None):
        _fail()
    return value


def _session(value):
    if (type(value) is not dict or set(value) != {'localGeneration', 'bootId', 'supervisorInvocationId'}
            or not isinstance(value['localGeneration'], str) or UUID.fullmatch(value['localGeneration']) is None
            or not isinstance(value['bootId'], str) or UUID.fullmatch(value['bootId']) is None
            or not isinstance(value['supervisorInvocationId'], str)
            or re.fullmatch(r'[a-f0-9]{32}', value['supervisorInvocationId']) is None):
        _fail()
    return dict(value)


def _read_frame(channel):
    data = b''
    deadline = None
    while True:
        timeout = 1 if deadline is None else max(0, deadline - time.monotonic())
        if deadline is not None and timeout <= 0:
            _fail()
        readable, _, exceptional = select.select([channel], [], [channel], timeout)
        if exceptional:
            _fail()
        if not readable:
            continue
        part = channel.recv(2049 - len(data))
        if not part:
            _fail()
        if deadline is None:
            deadline = time.monotonic() + 5
        data += part
        if len(data) > 2048:
            _fail()
        if b'\n' in data:
            if data.count(b'\n') != 1 or not data.endswith(b'\n'):
                _fail()
            return _parse(data)


def run_session(fd, session, config, transport):
    expected = _session(session)
    region = _config(_canonical(config))['region']
    stream = socket.socket(fileno=fd)
    if stream.family != socket.AF_UNIX or stream.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_STREAM:
        stream.close()
        _fail()
    sequence = 0
    try:
        while True:
            request = _read_frame(stream)
            fields = {'protocol', 'sequence', 'requestId', 'url', 'session'}
            if (set(request) != fields or request['protocol'] != PROTOCOL
                    or type(request['sequence']) is not int or request['sequence'] != sequence + 1
                    or not isinstance(request['requestId'], str)
                    or re.fullmatch(r'[a-f0-9]{32}', request['requestId']) is None
                    or not isinstance(request['url'], str) or len(request['url']) > 1024
                    or _session(request['session']) != expected):
                _fail()
            sequence = request['sequence']
            try:
                certificate = transport.fetch_sns_certificate(region, request['url'])
                if not isinstance(certificate, bytes) or not 0 < len(certificate) <= 20000:
                    _fail()
                response = dict(request, status='ok', certificate=base64.b64encode(certificate).decode('ascii'))
            except (OSError, RuntimeError, ValueError):
                response = dict(request, status='unavailable', certificate=None)
                stream.settimeout(5)
                stream.sendall(_canonical(response))
                _fail()
            raw = _canonical(response)
            if len(raw) > 32768:
                _fail()
            stream.settimeout(5)
            stream.sendall(raw)
    finally:
        stream.close()


def main():
    if (sys.platform != 'linux' or len(sys.argv) != 1 or os.geteuid() <= 0
            or os.getresuid() != (os.geteuid(),) * 3 or os.getresgid() != (os.getegid(),) * 3
            or os.environ.get('CREDENTIALS_DIRECTORY') != CREDENTIALS
            or re.fullmatch(r'[a-f0-9]{32}', os.environ.get('INVOCATION_ID', '')) is None
            or any(name.startswith(('AWS_', 'SES_', 'SQS_')) or name in
                   ('SSLKEYLOGFILE', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'OPENSSL_CONF', 'OPENSSL_MODULES',
                    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy')
                   for name in os.environ)):
        _fail()
    directory = os.open(CREDENTIALS, DIRECTORY_FLAGS)
    try:
        info = os.fstat(directory)
        if (info.st_uid != os.geteuid() or info.st_gid not in (0, os.getegid())
                or stat.S_IMODE(info.st_mode) not in (0o500, 0o700)):
            _fail()
        config_raw = _credential(directory, 'posta-sns-certificate-config', 8192)
        if hashlib.sha256(config_raw).hexdigest() != _digest_credential(directory, 'posta-sns-certificate-config-sha256'):
            _fail()
        config = _config(config_raw)
        own_digest = _digest_credential(directory, 'posta-sns-certificate-service-sha256')
        _read_root(SERVICE, 0o444, own_digest)
        base, _ = _load_module(BASE, _coordinator_digest(directory), 'sns_supervisor_base', 0o555)
        pair, _ = _load_module(PAIR, _digest_credential(directory, 'posta-sns-certificate-pair-sha256'), 'sns_certificate_pair')
        transport, _ = _load_module(TRANSPORT, _digest_credential(directory, 'posta-sns-certificate-transport-sha256'), 'sns_certificate_transport')
    finally:
        os.close(directory)
    descriptor, session = pair.acquire_certificate_descriptor(base, 'certificate', own_digest)
    if descriptor != 33:
        os.close(descriptor)
        _fail()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    signal.signal(signal.SIGINT, lambda *_: sys.exit(0))
    run_session(descriptor, session, config, transport)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        frames = []
        frame = error.__traceback__
        while frame is not None:
            code = frame.tb_frame.f_code
            frames.append((os.path.basename(code.co_filename), code.co_name, frame.tb_lineno))
            frame = frame.tb_next
        print('SNS certificate service failed:', type(error).__name__, frames[-8:], file=sys.stderr)
        sys.exit(1)
