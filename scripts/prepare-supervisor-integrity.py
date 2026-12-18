#!/usr/bin/env python3
"""Provision the closed supervisor integrity manifest on its fixed host path.

This CLI only measures already-installed root-owned files. It does not start a
service, clear reconciliation state, grant admission, acknowledge ingress or
enable sending. Replacing a manifest is an administrative maintenance action.
"""
import hashlib
import grp
import json
import os
import pwd
import re
import stat
import sys
import types
import uuid


OUTPUT = '/opt/posta-supervisor/lib/posta-supervisor-integrity.json'
SOURCES = (
    '/opt/posta-supervisor/lib/posta-supervisor-allowlisted.py',
    '/opt/posta-supervisor/lib/posta-supervisor-bootstrap.py',
    '/opt/posta-supervisor/lib/posta_generation_ledger.py',
)
FRAGMENTS = (
    '/etc/systemd/system/posta-coordinator-supervisor.service',
    '/etc/systemd/system/posta-mediator-preflight.service',
)
PYTHON = '/usr/bin/python3'
V2_ENTRY = '/opt/posta-supervisor/lib/posta-supervisor-operational-v2.py'
V2_OUTPUT = '/opt/posta-supervisor/lib/posta-supervisor-v2-integrity.json'
V2_POLICY = '/opt/posta-supervisor/lib/posta-role-policy-v2.json'
V2_ROLES = {
    'posta-intake-coordinator.service': ('posta-intake-coordinator', 'posta-intake-coordinator-openat.py'),
    'posta-witness-observe.service': ('posta-witness-observer', 'posta-witness-observe-service.py'),
    'posta-witness-egress-main.service': ('posta-witness-egress-main', 'posta-witness-egress-dialer.py'),
    'posta-witness-egress-dlq.service': ('posta-witness-egress-dlq', 'posta-witness-egress-dialer.py'),
}
# Policy 11 (E1): the sender unit fragment must be the inert form. The supervisor
# enforces the network sandbox at runtime; SES credential material is refused here.
OWNER_SES_UNIT = 'posta-owner-ses.service'
OWNER_SES_INERT_REQUIRED = (b'PrivateNetwork=yes\n', b'RestrictAddressFamilies=AF_UNIX\n')
OWNER_SES_INERT_FORBIDDEN = (b'posta-owner-ses-credentials', b'AF_INET', b'LoadCredentialEncrypted=',
                             b'SetCredential', b'ImportCredential=')
# Whitelist: exactly these LoadCredential lines, and no directive that joins another
# network/IPC namespace (which would bypass PrivateNetwork=yes).
OWNER_SES_CREDENTIAL_LINES = frozenset((
    b'LoadCredential=posta-owner-ses-release-selection:/etc/posta/intake/posta-owner-ses-release-selection.json',
    b'LoadCredential=posta-owner-ses-pair-peer-sha256:/etc/posta/intake/posta-owner-ses-pair-peer-sha256',
    b'LoadCredential=posta-coordinator-launcher-sha256:/etc/posta/intake/posta-coordinator-launcher-sha256',
))
OWNER_SES_NAMESPACE_DIRECTIVES = (b'NetworkNamespacePath', b'IPCNamespacePath', b'JoinsNamespaceOf')
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
_LIMIT = 16 * 1024 * 1024


def _protected(info, *, directory, owner=0):
    kind = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
    if not kind or info.st_uid != owner or info.st_mode & 0o022 or (not directory and info.st_nlink != 1):
        raise RuntimeError('integrity manifest unavailable')


def _open_protected(path, *, owner=0):
    if not isinstance(path, str) or not path.startswith('/') or os.path.normpath(path) != path:
        raise RuntimeError('integrity manifest unavailable')
    parts = path[1:].split('/')
    if not parts or any(not re.fullmatch(r'[A-Za-z0-9._-]+', part) for part in parts):
        raise RuntimeError('integrity manifest unavailable')
    fd = os.open('/', _DIR_FLAGS)
    try:
        _protected(os.fstat(fd), directory=True, owner=owner)
        for part in parts[:-1]:
            child = os.open(part, _DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
            _protected(os.fstat(fd), directory=True, owner=owner)
        source = os.open(parts[-1], _FILE_FLAGS, dir_fd=fd)
        try:
            _protected(os.fstat(source), directory=False, owner=owner)
            return source
        except BaseException:
            os.close(source)
            raise
    finally:
        os.close(fd)


def _digest(path, *, owner=0):
    fd = _open_protected(path, owner=owner)
    try:
        before = os.fstat(fd)
        if before.st_size < 1 or before.st_size > _LIMIT:
            raise RuntimeError('integrity manifest unavailable')
        value, total = hashlib.sha256(), 0
        while total <= _LIMIT:
            chunk = os.read(fd, min(65536, _LIMIT + 1 - total))
            if not chunk:
                break
            value.update(chunk)
            total += len(chunk)
        after = os.fstat(fd)
        fields = ('st_dev', 'st_ino', 'st_uid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        if (total != before.st_size or total > _LIMIT or
                any(getattr(before, name) != getattr(after, name) for name in fields)):
            raise RuntimeError('integrity manifest unavailable')
        return value.hexdigest()
    finally:
        os.close(fd)


def build_manifest(*, python_path=PYTHON, sources=SOURCES, fragments=FRAGMENTS, owner=0):
    interpreter = os.path.realpath(python_path)
    if not interpreter.startswith('/') or interpreter == python_path and os.path.islink(python_path):
        raise RuntimeError('integrity manifest unavailable')
    if tuple(sources) != SOURCES or tuple(fragments) != FRAGMENTS:
        raise RuntimeError('integrity manifest unavailable')
    return {
        'version': 1,
        'interpreter': {'path': interpreter, 'sha256': _digest(interpreter, owner=owner)},
        'sources': {path: _digest(path, owner=owner) for path in SOURCES},
        'fragments': {path: _digest(path, owner=owner) for path in FRAGMENTS},
    }


def _load_v2_contract():
    # This administrative CLI measures an already-installed, root-controlled
    # entrypoint. It never imports code from cwd or chooses a runtime profile.
    fd = _open_protected(V2_ENTRY)
    try:
        before = os.fstat(fd)
        raw = os.read(fd, 262145)
        after = os.fstat(fd)
        fields = ('st_dev', 'st_ino', 'st_uid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        if (not 0 < len(raw) <= 262144 or len(raw) != before.st_size or
                any(getattr(before, name) != getattr(after, name) for name in fields)):
            raise RuntimeError('integrity manifest unavailable')
    finally:
        os.close(fd)
    module = types.ModuleType('posta_supervisor_v2_provisioning_contract')
    module.__file__ = V2_ENTRY
    exec(compile(raw, V2_ENTRY, 'exec'), module.__dict__)
    return module, hashlib.sha256(raw).hexdigest()


def build_v2_manifest(*, application=False, diagnostics=False, succession=False, ingress=False, certificate=False, ingress_witness=None, owner_launcher=False, owner_ses=False):
    if certificate and not ingress:
        raise RuntimeError("integrity manifest unavailable")
    # Policy 11 = policy 10 + inert owner SES sender and its supervisor FD34 pair.
    if owner_ses and not owner_launcher:
        raise RuntimeError('integrity manifest unavailable')
    # Policy 10 = policy 9 + V5 owner launcher; constants come from the entry.
    if owner_launcher and ingress_witness is None:
        raise RuntimeError('integrity manifest unavailable')
    # Policy 9 = policy 8 + ingress proof + pinned witness key; succession only.
    if ingress_witness is not None and not (succession and ingress and certificate):
        raise RuntimeError('integrity manifest unavailable')
    if (succession or ingress) and not diagnostics:
        raise RuntimeError('integrity manifest unavailable')
    contract, entry_digest = _load_v2_contract()
    interpreter = os.path.realpath(PYTHON)
    version = 11 if owner_ses else 10 if owner_launcher else 9 if ingress_witness is not None else 8 if certificate else 7 if ingress else 6 if diagnostics else 5 if application else 4
    if owner_ses:
        _require_inert_owner_ses_unit()
    payload = {
        'version': 1, 'profile': 'RoleProfileV2', 'policyVersion': version,
        'interpreter': {'path': interpreter, 'sha256': _digest(interpreter)},
        'sources': {path: _digest(path) for path in contract.sources_for_policy(version, **({'succession': True} if succession else {}))},
        'fragments': {path: _digest(path) for path in contract.fragments_for_policy(version, **({'succession': True} if succession else {}))},
        'rolePolicy': {'path': contract.POLICY, 'sha256': _digest(contract.POLICY)},
    }
    if succession:
        payload['protocol'] = contract.SUCCESSION_PROTOCOL
    if ingress_witness is not None:
        payload['ingressWitness'] = {'publicKeyEd25519': ingress_witness}
    if owner_launcher:
        payload['ownerSessionProfile'] = contract.OWNER_SESSION_PROFILE
        payload['ownerLoginLimitPath'] = contract.OWNER_LOGIN_LIMIT_PATH
    if payload['sources'].get(V2_ENTRY) != entry_digest:
        raise RuntimeError('integrity manifest unavailable')
    return contract.validate_manifest(payload)


def _require_inert_owner_ses_unit():
    """E1: refuse to measure a sender fragment that could hold SES material or IP sockets."""
    fd = _open_protected('/etc/systemd/system/' + OWNER_SES_UNIT)
    try:
        raw = os.read(fd, 1024 * 1024 + 1)
    finally:
        os.close(fd)
    if (not 0 < len(raw) <= 1024 * 1024 or
            any(raw.count(item) != 1 for item in OWNER_SES_INERT_REQUIRED) or
            any(item in raw for item in OWNER_SES_INERT_FORBIDDEN) or
            not _owner_ses_inert_lines(raw)):
        raise RuntimeError('integrity manifest unavailable')


def _owner_ses_inert_lines(raw):
    lines = [line.strip() for line in raw.split(b'\n')]
    credentials = [line for line in lines if line.startswith(b'LoadCredential')]
    return (set(credentials) == OWNER_SES_CREDENTIAL_LINES and len(credentials) == len(OWNER_SES_CREDENTIAL_LINES) and
            sum(line.startswith(b'PrivateNetwork') for line in lines) == 1 and
            sum(line.startswith(b'RestrictAddressFamilies') for line in lines) == 1 and
            not any(line.startswith(OWNER_SES_NAMESPACE_DIRECTIVES) for line in lines))


def build_v2_policy(*, application=False, diagnostics=False, ingress=False, certificate=False, ingress_proof=False, owner_launcher=False, owner_ses=False):
    """Measure fixed commands and identities; never learn an allowlist from /proc.

    Must run during administrative maintenance before the V2 manifest is
    measured. Effective systemd commands/properties are still checked by the
    supervisor. Writing policy does not authorize activation or sending.
    """
    if certificate and not ingress:
        raise RuntimeError("integrity manifest unavailable")
    if ingress and not diagnostics:
        raise RuntimeError('integrity manifest unavailable')
    if ingress_proof and not certificate:
        raise RuntimeError('integrity manifest unavailable')
    if owner_launcher and not ingress_proof:
        raise RuntimeError('integrity manifest unavailable')
    if owner_ses and not owner_launcher:
        raise RuntimeError('integrity manifest unavailable')
    units, artifacts, identities = {}, {}, {}
    roles = dict(V2_ROLES)
    if application or diagnostics:
        roles['posta-application.service'] = ('posta-application', 'posta-operational-application-openat.py')
    if diagnostics:
        roles['posta-provider-diagnostics.service'] = ('posta-provider-diagnostics', 'posta-provider-diagnostics-openat.py')
    if ingress:
        roles['posta-receiver.service'] = ('posta-receiver', 'posta-operational-receiver-openat.py')
    if certificate:
        roles['posta-sns-certificate.service'] = ('posta-sns-certificate', 'posta-sns-certificate-service.py')
    if owner_ses:
        _require_inert_owner_ses_unit()
        roles[OWNER_SES_UNIT] = ('posta-owner-ses', 'posta-owner-ses-supervised-openat.py')
    for unit, (user, script) in roles.items():
        uid, gid = pwd.getpwnam(user).pw_uid, grp.getgrnam(user).gr_gid
        if (type(uid) is not int or type(gid) is not int or uid <= 0 or gid <= 0 or
                any(uid == prior[0] or gid == prior[1] for prior in identities.values())):
            raise RuntimeError('integrity manifest unavailable')
        identities[unit] = (uid, gid)
        source = '/opt/posta/libexec/' + script
        units[unit] = {name: [] for name in (
            'ExecStart', 'ExecCondition', 'ExecStartPre', 'ExecStartPost',
            'ExecReload', 'ExecStop', 'ExecStopPost')}
        units[unit]['ExecStart'] = [{'path': PYTHON, 'argv': [PYTHON, '-I', '-B', source],
                                    'ignoreFailure': False}]
        artifacts[source] = _digest(source)
    coordinator = 'posta-intake-coordinator.service'
    uid, gid = identities[coordinator]
    helpers = {}
    for kind, source, channel, interpreter_fd, source_fd in (
            ('authority', 'posta-authority-v2-dispatch-unix-peer.py', 23, 24, 25),
            ('witness', 'posta-witness-observe-peer.py', 24, 26, 27)):
        source = '/opt/posta/libexec/' + source
        helpers[kind] = {
            'parentUnit': coordinator, 'uid': uid, 'gid': gid,
            'argv': [f'/proc/self/fd/{interpreter_fd}', '-I', '-B', f'/proc/self/fd/{source_fd}'],
            'fdSet': [0, 1, 2, channel, interpreter_fd, source_fd],
            'sourceFd': source_fd, 'source': source, 'sha256': _digest(source),
        }
    fragments = (*roles, 'posta-coordinator-supervisor.service',
                 'posta-authority-v2-dispatch.service', 'posta-witness-observe.socket',
                 'posta-witness-egress-main.socket', 'posta-witness-egress-dlq.socket')
    if ingress:
        fragments += ('posta-receiver.socket',)
    return {'version': 11 if owner_ses else 10 if owner_launcher else 9 if ingress_proof else 8 if certificate else 7 if ingress else 6 if diagnostics else 5 if application else 4, 'profile': 'RoleProfileV2', 'units': units, 'helpers': helpers,
            'artifacts': artifacts,
            'fragments': {unit: _digest('/etc/systemd/system/' + unit) for unit in fragments}}


def write_manifest(payload, output=OUTPUT, *, owner=0):
    if os.path.normpath(output) != output or not output.startswith('/'):
        raise RuntimeError('integrity manifest unavailable')
    directory, name = os.path.split(output)
    if directory != os.path.dirname(SOURCES[0]) or not re.fullmatch(r'[A-Za-z0-9._-]+', name):
        raise RuntimeError('integrity manifest unavailable')
    # Opening a fixed source validates every ancestor of the output directory.
    source_fd = _open_protected(V2_ENTRY if output in (V2_OUTPUT, V2_POLICY) else SOURCES[0], owner=owner)
    os.close(source_fd)
    dir_fd = os.open(directory, _DIR_FLAGS)
    _protected(os.fstat(dir_fd), directory=True, owner=owner)
    temp = '.' + name + '.' + uuid.uuid4().hex + '.tmp'
    fd = -1
    try:
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600, dir_fd=dir_fd)
        data = (json.dumps(payload, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
        offset = 0
        while offset < len(data):
            written = os.write(fd, data[offset:])
            if written <= 0:
                raise OSError('short manifest write')
            offset += written
        os.fsync(fd)
        os.close(fd)
        fd = -1
        os.rename(temp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        os.fsync(dir_fd)
    except BaseException:
        if fd >= 0:
            os.close(fd)
        try:
            os.unlink(temp, dir_fd=dir_fd)
        except FileNotFoundError:
            pass
        raise
    finally:
        os.close(dir_fd)
    return payload


def main():
    if sys.platform != 'linux' or os.geteuid() != 0 or sys.argv[1:] not in ([], ['--v2'], ['--v2-policy'], ['--v2-domain'], ['--v2-domain-policy'], ['--v2-diagnostics'], ['--v2-diagnostics-policy'], ['--v2-ingress'], ['--v2-ingress-policy'], ['--v2-certificate'], ['--v2-certificate-policy'], ['--v3-succession'], ['--v3-ingress-proof-policy'], ['--v3-owner-launcher-policy'], ['--v3-owner-ses-policy']) and not (len(sys.argv) == 3 and sys.argv[1] in ('--v3-ingress-proof', '--v3-owner-launcher', '--v3-owner-ses')):
        raise RuntimeError('integrity manifest unavailable')
    if sys.argv[1:] == ['--v3-owner-ses-policy']:
        output, payload = V2_POLICY, build_v2_policy(diagnostics=True, ingress=True, certificate=True, ingress_proof=True, owner_launcher=True, owner_ses=True)
    elif len(sys.argv) == 3 and sys.argv[1] == '--v3-owner-ses':
        output, payload = V2_OUTPUT, build_v2_manifest(diagnostics=True, succession=True, ingress=True, certificate=True, ingress_witness=sys.argv[2], owner_launcher=True, owner_ses=True)
    elif sys.argv[1:] == ['--v3-owner-launcher-policy']:
        output, payload = V2_POLICY, build_v2_policy(diagnostics=True, ingress=True, certificate=True, ingress_proof=True, owner_launcher=True)
    elif len(sys.argv) == 3 and sys.argv[1] == '--v3-owner-launcher':
        output, payload = V2_OUTPUT, build_v2_manifest(diagnostics=True, succession=True, ingress=True, certificate=True, ingress_witness=sys.argv[2], owner_launcher=True)
    elif sys.argv[1:] == ['--v3-ingress-proof-policy']:
        output, payload = V2_POLICY, build_v2_policy(diagnostics=True, ingress=True, certificate=True, ingress_proof=True)
    elif len(sys.argv) == 3 and sys.argv[1] == '--v3-ingress-proof':
        output, payload = V2_OUTPUT, build_v2_manifest(diagnostics=True, succession=True, ingress=True, certificate=True, ingress_witness=sys.argv[2])
    elif sys.argv[1:] == ['--v2-certificate-policy']:
        output, payload = V2_POLICY, build_v2_policy(diagnostics=True, ingress=True, certificate=True)
    elif sys.argv[1:] == ['--v2-certificate']:
        output, payload = V2_OUTPUT, build_v2_manifest(diagnostics=True, ingress=True, certificate=True)
    elif sys.argv[1:] == ['--v2-ingress-policy']:
        output, payload = V2_POLICY, build_v2_policy(diagnostics=True, ingress=True)
    elif sys.argv[1:] == ['--v2-ingress']:
        output, payload = V2_OUTPUT, build_v2_manifest(diagnostics=True, ingress=True)
    elif sys.argv[1:] == ['--v3-succession']:
        output, payload = V2_OUTPUT, build_v2_manifest(diagnostics=True, succession=True)
    elif sys.argv[1:] == ['--v2-diagnostics-policy']:
        output, payload = V2_POLICY, build_v2_policy(diagnostics=True)
    elif sys.argv[1:] == ['--v2-diagnostics']:
        output, payload = V2_OUTPUT, build_v2_manifest(diagnostics=True)
    elif sys.argv[1:] == ['--v2-domain-policy']:
        output, payload = V2_POLICY, build_v2_policy(application=True)
    elif sys.argv[1:] == ['--v2-domain']:
        output, payload = V2_OUTPUT, build_v2_manifest(application=True)
    elif sys.argv[1:] == ['--v2-policy']:
        output, payload = V2_POLICY, build_v2_policy()
    elif sys.argv[1:] == ['--v2']:
        output, payload = V2_OUTPUT, build_v2_manifest()
    else:
        output, payload = OUTPUT, build_manifest()
    write_manifest(payload, output)
    print(json.dumps({'written': output, 'admission': False, 'ack': False, 'send': False}, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        sys.stderr.write('integrity manifest unavailable admission=false ack=false send=false\n')
        sys.exit(1)
