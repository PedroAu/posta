#!/usr/bin/env python3
"""Provision the closed supervisor integrity manifest on its fixed host path.

This CLI only measures already-installed root-owned files. It does not start a
service, clear reconciliation state, grant admission, acknowledge ingress or
enable sending. Replacing a manifest is an administrative maintenance action.
"""
import hashlib
import grp
import ipaddress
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
# Real policy 11 (lot S4b-4a): allow-lists for the v11 sender unit and the
# writer unit. Line based and exact: every listed directive appears once with
# exactly this value, and the forbidden material appears nowhere. The supervisor
# re-checks the effective systemd properties at runtime.
OWNER_SES_UNIT = 'posta-owner-ses.service'
OWNER_SES_WRITER_UNIT = 'posta-owner-ses-writer.service'
OWNER_SES_WRITER_CONFIG = '/etc/posta/intake/posta-owner-ses-writer-config.json'
# E4 (2026-12-20): the sender runs as its own new account, distinct from the
# writer and the coordinator, with a new SES credential and no legacy token.
OWNER_SES_ACCOUNT = 'posta-owner-ses'
OWNER_SES_WRITER_ACCOUNT = 'posta-owner-ses-writer'
OWNER_SES_V11_LINES = {
    b'User': b'User=posta-owner-ses', b'Group': b'Group=posta-owner-ses',
    b'SupplementaryGroups': b'SupplementaryGroups=posta-owner-ses-channel',
    b'ExecStart': b'ExecStart=/usr/bin/python3 -I -B /opt/posta/libexec/posta-owner-ses-v11-supervised-openat.py',
    b'PrivateNetwork': b'PrivateNetwork=yes', b'RestrictAddressFamilies': b'RestrictAddressFamilies=AF_UNIX',
    b'IPAddressDeny': b'IPAddressDeny=any', b'Restart': b'Restart=no', b'NoNewPrivileges': b'NoNewPrivileges=yes',
    b'CapabilityBoundingSet': b'CapabilityBoundingSet=',
}
OWNER_SES_V11_CREDENTIAL_LINES = frozenset((
    b'LoadCredential=posta-owner-ses-release-selection:/etc/posta/intake/posta-owner-ses-release-selection.json',
    b'LoadCredential=posta-owner-ses-config:/etc/posta/intake/posta-owner-ses-config.json',
    b'LoadCredential=posta-owner-ses-config-sha256:/etc/posta/intake/posta-owner-ses-config-sha256',
    b'LoadCredential=posta-owner-ses-pair-peer-sha256:/etc/posta/intake/posta-owner-ses-pair-peer-sha256',
    b'LoadCredential=posta-owner-ses-handoff-pair-sha256:/etc/posta/intake/posta-owner-ses-handoff-pair-sha256',
    b'LoadCredential=posta-coordinator-launcher-sha256:/etc/posta/intake/posta-coordinator-launcher-sha256',
))
# The one SES credential line (E4, provisional): a plain file name under
# /etc/posta/intake. The candidate's placeholder (a token between at-signs) is
# refused here, so an unprovisioned unit is never measured.
OWNER_SES_CREDENTIAL = re.compile(rb'LoadCredential=posta-owner-ses-credentials:/etc/posta/intake/[A-Za-z0-9][A-Za-z0-9._-]{0,127}')
OWNER_SES_WRITER_LINES = {
    b'User': b'User=posta-owner-ses-writer', b'Group': b'Group=posta-owner-ses-writer',
    b'ExecStart': b'ExecStart=/usr/bin/python3 -I -B /opt/posta/libexec/posta-owner-ses-writer-openat.py',
    b'RestrictAddressFamilies': b'RestrictAddressFamilies=AF_UNIX AF_INET', b'IPAddressDeny': b'IPAddressDeny=any',
    b'Restart': b'Restart=no', b'TasksMax': b'TasksMax=1', b'NoNewPrivileges': b'NoNewPrivileges=yes',
    b'CapabilityBoundingSet': b'CapabilityBoundingSet=',
}
OWNER_SES_WRITER_CREDENTIAL_LINES = frozenset((
    b'LoadCredential=posta-owner-ses-writer-config:/etc/posta/intake/posta-owner-ses-writer-config.json',
    b'LoadCredential=posta-owner-ses-writer-ca.pem:/etc/posta/intake/posta-owner-ses-writer-ca.pem',
))
OWNER_SES_FORBIDDEN = (b'LoadCredentialEncrypted', b'SetCredential', b'ImportCredential', b'DynamicUser',
                       b'NetworkNamespacePath', b'IPCNamespacePath', b'JoinsNamespaceOf', b'AF_INET6')
# An at-sign is a leftover installer placeholder on every directive line except the
# systemd syscall-set names (`@system-service`), which only SystemCallFilter uses.
OWNER_SES_AT_ALLOWED = b'SystemCallFilter='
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
    # Policy 11 = policy 10 + the v11 owner SES sender, its FD34 pair and the optional writer unit.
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
        _require_owner_ses_v11_units()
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


def _read_owner_ses_file(path):
    fd = _open_protected(path)
    try:
        raw = os.read(fd, 1024 * 1024 + 1)
    finally:
        os.close(fd)
    if not 0 < len(raw) <= 1024 * 1024:
        raise RuntimeError('integrity manifest unavailable')
    return raw


def _unit_lines(raw, required, credentials, *, extra_credentials=0, forbidden=()):
    """The directive lines of a unit, checked against an exact allow-list.

    Comment lines are skipped; a line continuation is refused outright, so
    every directive is exactly one physical line. The forbidden material may
    appear on no directive line."""
    lines = [line.strip() for line in raw.split(b'\n')]
    lines = [line for line in lines if line and not line.startswith((b'#', b';'))]
    if any(line.endswith(b'\\') or any(item in line for item in (*OWNER_SES_FORBIDDEN, *forbidden))
           or (b'@' in line and not line.startswith(OWNER_SES_AT_ALLOWED)) for line in lines):
        raise RuntimeError('integrity manifest unavailable')
    for key, expected in required.items():
        if [line for line in lines if line.split(b'=', 1)[0].strip() == key] != [expected]:
            raise RuntimeError('integrity manifest unavailable')
    loaded = [line for line in lines if line.startswith(b'LoadCredential')]
    known = [line for line in loaded if line in credentials]
    if set(known) != credentials or len(known) != len(credentials) or len(loaded) != len(known) + extra_credentials:
        raise RuntimeError('integrity manifest unavailable')
    return lines, [line for line in loaded if line not in credentials]


def _account_ids(name):
    uid, gid = pwd.getpwnam(name).pw_uid, grp.getgrnam(name).gr_gid
    if type(uid) is not int or type(gid) is not int or uid <= 0 or gid <= 0:
        raise RuntimeError('integrity manifest unavailable')
    return uid, gid


def _pinnable(address):
    """The writer's production rule for a pinned SES address: global unicast only."""
    return (address.is_global and not (address.is_loopback or address.is_private or address.is_link_local
                                       or address.is_unspecified or address.is_multicast or address.is_reserved))


def _require_owner_ses_v11_units():
    """Real policy 11: measure only the v11 sender unit and a writer unit whose pins equal its config."""
    _lines, ses = _unit_lines(_read_owner_ses_file('/etc/systemd/system/' + OWNER_SES_UNIT), OWNER_SES_V11_LINES,
                              OWNER_SES_V11_CREDENTIAL_LINES, extra_credentials=1, forbidden=(b'AF_INET',))
    if len(ses) != 1 or OWNER_SES_CREDENTIAL.fullmatch(ses[0]) is None:
        raise RuntimeError('integrity manifest unavailable')
    lines, _none = _unit_lines(_read_owner_ses_file('/etc/systemd/system/' + OWNER_SES_WRITER_UNIT),
                               OWNER_SES_WRITER_LINES, OWNER_SES_WRITER_CREDENTIAL_LINES)
    if any(line.startswith(b'PrivateNetwork') and line != b'PrivateNetwork=no' for line in lines):
        raise RuntimeError('integrity manifest unavailable')
    try:
        config = json.loads(_read_owner_ses_file(OWNER_SES_WRITER_CONFIG).decode('ascii'))
        pins = config['pinnedAddresses']
        sender = config['sender']
        addresses = [ipaddress.IPv4Address(pin) for pin in pins]
    except (ValueError, UnicodeError, KeyError, TypeError):
        raise RuntimeError('integrity manifest unavailable') from None
    if (not isinstance(pins, list) or not 1 <= len(pins) <= 16 or len(set(pins)) != len(pins)
            or any(str(address) != pin or not _pinnable(address) for address, pin in zip(addresses, pins))):
        raise RuntimeError('integrity manifest unavailable')
    allowed = [line for line in lines if line.split(b'=', 1)[0].strip() == b'IPAddressAllow']
    if sorted(allowed) != sorted(b'IPAddressAllow=%s/32' % pin.encode('ascii') for pin in pins):
        raise RuntimeError('integrity manifest unavailable')
    # E4: the writer only accepts the handoff from the new sender account, and the
    # sender, the writer and the coordinator never share a uid or a gid.
    sender_ids = _account_ids(OWNER_SES_ACCOUNT)
    ids = (sender_ids, _account_ids(OWNER_SES_WRITER_ACCOUNT), _account_ids('posta-intake-coordinator'))
    if (not isinstance(sender, dict) or sorted(sender) != ['gid', 'uid']
            or (sender['uid'], sender['gid']) != sender_ids
            or len({item[0] for item in ids}) != 3 or len({item[1] for item in ids}) != 3):
        raise RuntimeError('integrity manifest unavailable')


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
        _require_owner_ses_v11_units()
        roles[OWNER_SES_UNIT] = (OWNER_SES_ACCOUNT, 'posta-owner-ses-v11-supervised-openat.py')
        roles[OWNER_SES_WRITER_UNIT] = (OWNER_SES_WRITER_ACCOUNT, 'posta-owner-ses-writer-openat.py')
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
