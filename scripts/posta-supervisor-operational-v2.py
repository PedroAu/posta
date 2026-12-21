#!/usr/bin/python3
"""Fixed, closed V2 supervisor entry. Never select a profile from caller input.

Only captured and hash-verified bytes are executed. The root-owned manifest
pins every local dependency; this proves neither external authority nor a
production fence. Role readiness never grants admission, ACK or sending.
"""
import hashlib
import json
import os
import pwd
import re
import signal
import socket
import stat
import sys
import time
import types
import traceback

ENTRY = '/opt/posta-supervisor/lib/posta-supervisor-operational-v2.py'
BOOTSTRAP = '/opt/posta-supervisor/lib/posta-supervisor-bootstrap.py'
PROFILE = '/opt/posta-supervisor/lib/posta_supervisor_role_profile_v2.py'
RELEASE = '/opt/posta-supervisor/lib/posta_supervisor_release_v2.py'
SCOPE = '/opt/posta-supervisor/lib/posta_supervisor_operation_scope.py'
CLOCK = '/opt/posta-supervisor/lib/posta_supervisor_clock.py'
CERTIFICATE_PAIR = '/opt/posta-supervisor/lib/posta_supervisor_sns_certificate_pair.py'
CERTIFICATE_RELEASE = '/opt/posta-supervisor/lib/posta_supervisor_certificate_release.py'
INGRESS_PAIR = '/opt/posta-supervisor/lib/posta_supervisor_ingress_pair.py'
RECEIVER_RELEASE = '/opt/posta-supervisor/lib/posta_supervisor_receiver_release.py'
INGRESS_PROOF = '/opt/posta-supervisor/lib/posta_ingress_proof.py'
# Policy 9 = policy 8 composition plus the ingress proof module and a pinned
# witness public key. It is valid only for authenticated succession manifests.
INGRESS_PROOF_POLICY = 9
# Policy 10 = policy 9 plus the V5 owner launcher in supervisor scope. The
# launcher, the owner modules and the limiter are pinned by digest; the profile
# name and the limiter path are fixed manifest constants, never caller input.
OWNER_LAUNCHER_POLICY = 10
OWNER_LAUNCHER = '/opt/posta-supervisor/lib/posta_supervisor_owner_launcher.py'
OWNER_REVISION = '/opt/posta-supervisor/lib/posta_supervisor_owner_revision.py'
OWNER_BINDING = '/opt/posta-supervisor/lib/posta_supervisor_owner_binding.py'
OWNER_DISPATCH = '/opt/posta-supervisor/lib/posta_supervisor_owner_dispatch.py'
OWNER_LIMITER = '/opt/posta-supervisor/lib/posta_owner_login_limiter.py'
OWNER_SOURCES = (OWNER_LAUNCHER, OWNER_REVISION, OWNER_BINDING, OWNER_DISPATCH, OWNER_LIMITER)
# The owner modules import each other as scripts.*; the entry binds those names
# to the captured bytes only, in dependency order, under an empty package path.
OWNER_MODULES = (
    ('scripts.posta_supervisor_owner_revision', OWNER_REVISION),
    ('scripts.posta_owner_login_limiter', OWNER_LIMITER),
    ('scripts.posta_supervisor_owner_dispatch', OWNER_DISPATCH),
    ('scripts.posta_supervisor_owner_binding', OWNER_BINDING),
    ('scripts.posta_supervisor_owner_launcher', OWNER_LAUNCHER),
)
OWNER_SESSION_PROFILE = 'owner-session-v5'
OWNER_LOGIN_LIMIT_PATH = '/var/lib/posta-owner-login-limit/owner-login-limit.sqlite3'
# Policy 11 (lab only) = policy 10 plus the owner SES sender unit and its FD34
# pair created only by the supervisor broker (lote E1), and, since lot S4b-4a,
# the REAL sender: the v11 sender measured by SupervisedOwnerSesV11ReleaseVerifier
# (FD34 plus the fd 35 handoff), the optional TLS writer unit measured by
# OwnerSesWriterReleaseVerifier, and the supervisor writer session (veto owner,
# writer broker, handoff receiver, sock_diag pair proof, FD34 relay). The inert
# launcher stays measured only so that a unit still pointing at it is refused
# at owner-ses-pair (the v11 verifier pins the v11 launcher).
OWNER_SES_POLICY = 11
OWNER_SES_PAIR = '/opt/posta-supervisor/lib/posta_supervisor_owner_ses_pair.py'
OWNER_SES_VETO = '/opt/posta-supervisor/lib/posta_supervisor_owner_ses_veto.py'
OWNER_SES_HANDOFF = '/opt/posta-supervisor/lib/posta_supervisor_owner_ses_handoff.py'
OWNER_SES_SESSION = '/opt/posta-supervisor/lib/posta_supervisor_owner_ses_session.py'
OWNER_SES_UNIX_DIAG = '/opt/posta-supervisor/lib/posta_unix_diag.py'
OWNER_SES_WRITER_VERIFIER = '/opt/posta-supervisor/lib/posta_owner_ses_writer_verifier.py'
OWNER_SES_CONFIG = '/etc/posta/intake/posta-owner-ses-config.json'
OWNER_SES_CONFIG_PIN = '/etc/posta/intake/posta-owner-ses-config-sha256'
OWNER_SES_SOURCES = (OWNER_SES_PAIR,
    '/opt/posta/libexec/posta-owner-ses-supervised-openat.py',
    '/opt/posta/libexec/posta_owner_ses_pair_peer.py',
    '/etc/posta/intake/posta-owner-ses-pair-peer-sha256',
    OWNER_SES_VETO, OWNER_SES_WRITER_VERIFIER,
    '/opt/posta/libexec/posta_owner_ses_tls_writer.py',
    '/opt/posta/libexec/posta-owner-ses-writer-openat.py',
    '/opt/posta/libexec/posta-owner-ses-v11-supervised-openat.py',
    '/opt/posta/libexec/posta_owner_ses_handoff_pair.py',
    OWNER_SES_HANDOFF, OWNER_SES_SESSION, OWNER_SES_UNIX_DIAG,
    '/etc/posta/intake/posta-owner-ses-handoff-pair-sha256',
    # Lot S4b-4b-1: the approved owner SES config and its pin, which the session
    # binds the sender's hello to. Measured like every other intake pin; the
    # session accepts them only byte-identical to these captured bytes.
    OWNER_SES_CONFIG, OWNER_SES_CONFIG_PIN)
OWNER_SES_FRAGMENTS = ('/etc/systemd/system/posta-owner-ses.service',
    '/etc/systemd/system/posta-owner-ses-writer.service')
LAUNCHER = '/opt/posta/libexec/posta-intake-coordinator-openat.py'
APPLICATION_LAUNCHER = '/opt/posta/libexec/posta-operational-application-openat.py'
LEDGER = '/opt/posta-supervisor/lib/posta_generation_ledger.py'
MANIFEST = '/opt/posta-supervisor/lib/posta-supervisor-v2-integrity.json'
POLICY = '/opt/posta-supervisor/lib/posta-role-policy-v2.json'
RECOVERY_REQUEST = '/etc/posta/intake/posta-supervisor-recovery.json'
RECOVERY_PROTOCOL = 'POSTA_SUPERVISOR_V2_RECOVERY_V1'
RECOVERY_V3_PROTOCOL = 'POSTA_SUPERVISOR_V3_RECOVERY_V1'
MIGRATION_DIRECTORY = '/var/lib/posta-main-checkpoint-migration'
NORMAL_MANIFEST = MIGRATION_DIRECTORY + '/normal-supervisor-manifest.json'
CHECKPOINT_SELECTION = MIGRATION_DIRECTORY + '/selection.json'
SUCCESSION_PROTOCOL = 'POSTA_SUPERVISOR_V3_SUCCESSION_V1'
PREAUTHORIZATION = '/opt/posta-supervisor/lib/posta_main_checkpoint_preauthorization.py'
PREAUTHORIZATION_ENTRY = '/opt/posta-supervisor/lib/posta-main-checkpoint-preauthorize.py'
PREAUTHORIZATION_FRAGMENT = '/etc/systemd/system/posta-main-checkpoint-preauthorize.service'
ADMINISTRATIVE_RELEASE = '/etc/posta/intake/posta-main-checkpoint-admin-release.json'
SOURCES = (
    ENTRY, BOOTSTRAP, PROFILE, RELEASE, SCOPE, CLOCK, LEDGER, LAUNCHER,
    APPLICATION_LAUNCHER,
    '/opt/posta/libexec/posta-intake-peer.py',
    '/opt/posta/libexec/posta_operational_domain_peer.py',
    "/opt/posta/libexec/posta-authority-v2-dispatch-unix-service.py",
    "/opt/posta/libexec/posta-authority-v2-dispatch-openat.py",
    "/etc/posta/intake/posta-node22-runtime-trust.json",
    '/opt/posta/libexec/posta-authority-v2-dispatch-unix-peer.py',
    '/opt/posta/libexec/posta-witness-observe-peer.py',
    '/opt/posta/libexec/posta-witness-observe-unix.py',
    '/opt/posta/libexec/posta-witness-observe-service.py',
    '/opt/posta/libexec/posta-witness-egress-dialer.py',
    '/opt/posta/libexec/posta-witness-egress-guard.py',
)
FRAGMENTS = tuple('/etc/systemd/system/' + name for name in (
    'posta-coordinator-supervisor.service', 'system-posta.slice',
    'posta-intake-coordinator.service',
    'posta-application.service',
    'posta-witness-observe.service', 'posta-witness-observe.socket',
    'posta-witness-egress-main.service', 'posta-witness-egress-main.socket',
    'posta-witness-egress-dlq.service', 'posta-witness-egress-dlq.socket',
    'posta-authority-v2-dispatch.service', 'posta-authority-v2-dispatch.socket',
    'posta-authority-egress-v2-main-guard.service',
    'posta-authority-egress-v2-dlq-guard.service',
))
DIAGNOSTIC_SOURCES = (
    '/opt/posta/libexec/posta-provider-diagnostics-openat.py',
    '/opt/posta/libexec/posta_provider_diagnostics_peer.py',
    '/etc/posta/intake/posta-provider-diagnostics-config.json',
    '/etc/posta/intake/posta-provider-diagnostics-config-sha256',
)
DIAGNOSTIC_FRAGMENTS = ('/etc/systemd/system/posta-provider-diagnostics.service',)
INGRESS_SOURCES = (INGRESS_PAIR, RECEIVER_RELEASE,
    '/opt/posta/libexec/posta_ingress_pair_peer.py',
    '/opt/posta/libexec/posta-operational-receiver-openat.py',
    '/etc/posta/intake/posta-ingress-pair-peer-sha256',
    '/etc/posta/intake/posta-receiver-socket-sha256')
INGRESS_FRAGMENTS = ('/etc/systemd/system/posta-receiver.service', '/etc/systemd/system/posta-receiver.socket')

CERTIFICATE_SOURCES = (CERTIFICATE_PAIR, CERTIFICATE_RELEASE,
    '/opt/posta/libexec/posta_sns_certificate_pair_peer.py',
    '/opt/posta/libexec/posta_sns_certificate_transport.py',
    '/opt/posta/libexec/posta-sns-certificate-service.py',
    '/etc/posta/intake/posta-sns-certificate-config.json',
    '/etc/posta/intake/posta-sns-certificate-config-sha256',
    '/etc/posta/intake/posta-sns-certificate-service-sha256',
    '/etc/posta/intake/posta-sns-certificate-transport-sha256',
    '/etc/posta/intake/posta-sns-certificate-pair-sha256')
CERTIFICATE_FRAGMENTS = ('/etc/systemd/system/posta-sns-certificate.service',)


def sources_for_policy(version, *, succession=False):
    if version == OWNER_SES_POLICY:
        return sources_for_policy(OWNER_LAUNCHER_POLICY, succession=succession) + OWNER_SES_SOURCES
    if version == OWNER_LAUNCHER_POLICY:
        return sources_for_policy(INGRESS_PROOF_POLICY, succession=succession) + OWNER_SOURCES
    if version == INGRESS_PROOF_POLICY:
        return sources_for_policy(8, succession=succession) + (INGRESS_PROOF,)
    return SOURCES + (DIAGNOSTIC_SOURCES if version in (6, 7, 8) else ()) + (INGRESS_SOURCES if version in (7, 8) else ()) + (CERTIFICATE_SOURCES if version == 8 else ()) + ((PREAUTHORIZATION, PREAUTHORIZATION_ENTRY, ADMINISTRATIVE_RELEASE) if succession else ())


def fragments_for_policy(version, *, succession=False):
    if version == OWNER_SES_POLICY:
        return fragments_for_policy(OWNER_LAUNCHER_POLICY, succession=succession) + OWNER_SES_FRAGMENTS
    if version == OWNER_LAUNCHER_POLICY:
        return fragments_for_policy(INGRESS_PROOF_POLICY, succession=succession)
    if version == INGRESS_PROOF_POLICY:
        return fragments_for_policy(8, succession=succession)
    return FRAGMENTS + (DIAGNOSTIC_FRAGMENTS if version in (6, 7, 8) else ()) + (INGRESS_FRAGMENTS if version in (7, 8) else ()) + (CERTIFICATE_FRAGMENTS if version == 8 else ()) + ((PREAUTHORIZATION_FRAGMENT,) if succession else ())


def _witness_key(value):
    # Format only; the pinned peer verifies signatures with this key.
    if (not isinstance(value, dict) or set(value) != {'publicKeyEd25519'} or
            not isinstance(value['publicKeyEd25519'], str) or
            not re.fullmatch(r'[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]', value['publicKeyEd25519'])):
        _fail()


_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
_LIMIT = 64 * 1024 * 1024
_FIELDS = ('st_dev', 'st_ino', 'st_uid', 'st_gid', 'st_mode', 'st_nlink',
           'st_size', 'st_mtime_ns', 'st_ctime_ns')


def _fail():
    raise RuntimeError('supervisor V2 unavailable')


def _path(path):
    if (not isinstance(path, str) or not path.startswith('/') or
            os.path.normpath(path) != path or
            any(not re.fullmatch(r'[A-Za-z0-9._-]+', p) for p in path[1:].split('/'))):
        _fail()
    return path


def _protected(info, directory=False):
    if (not (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)) or
            info.st_uid != 0 or info.st_gid != 0 or info.st_mode & 0o022 or
            (not directory and info.st_nlink != 1)):
        _fail()


def _identity(info):
    return tuple(getattr(info, key) for key in _FIELDS)


def _read_fd(fd, limit, *, capture=True):
    before = os.fstat(fd)
    _protected(before)
    if not 0 < before.st_size <= limit:
        _fail()
    # Refreshes compare a previously hashed artifact's full stat identity.
    # Check the protected descriptor and the file boundary again without
    # copying the executable. Initial and live process hashes still read it all.
    if not capture:
        if (len(os.pread(fd, 2, before.st_size - 1)) != 1
                or _identity(before) != _identity(os.fstat(fd))):
            _fail()
        return None, _identity(before)
    chunks, size = [], 0
    # The installed Node executable is rechecked many times per watchdog
    # cycle. Read the measured length directly, avoiding a second full-sized
    # copy on the common single-read path. Still require exact length and EOF.
    while size < before.st_size:
        chunk = os.read(fd, min(128 * 1024 * 1024, before.st_size - size))
        if not chunk:
            _fail()
        chunks.append(chunk)
        size += len(chunk)
    if size != before.st_size or os.read(fd, 1) or _identity(before) != _identity(os.fstat(fd)):
        _fail()
    return (chunks[0] if len(chunks) == 1 else b''.join(chunks)), _identity(before)


def read_protected(path, limit=_LIMIT, *, capture=True):
    parts = _path(path)[1:].split('/')
    directory = os.open('/', _DIR_FLAGS)
    fd = None
    try:
        _protected(os.fstat(directory), directory=True)
        for part in parts[:-1]:
            child = os.open(part, _DIR_FLAGS, dir_fd=directory)
            os.close(directory)
            directory = child
            _protected(os.fstat(directory), directory=True)
        fd = os.open(parts[-1], _FILE_FLAGS, dir_fd=directory)
        raw, identity = _read_fd(fd, limit, capture=capture)
        if _identity(os.stat(parts[-1], dir_fd=directory, follow_symlinks=False)) != identity:
            _fail()
        return raw, identity
    finally:
        if fd is not None:
            os.close(fd)
        os.close(directory)


def read_recovery_material(path, limit=262144):
    """Read only the two compiled V3 administrative references, never a caller path."""
    if path not in (NORMAL_MANIFEST, CHECKPOINT_SELECTION):
        _fail()
    gid = pwd.getpwnam('posta-intake-coordinator').pw_gid
    directory = os.open('/', _DIR_FLAGS)
    fd = None
    try:
        _protected(os.fstat(directory), directory=True)
        parts = path[1:].split('/')
        for index, part in enumerate(parts[:-1]):
            child = os.open(part, _DIR_FLAGS, dir_fd=directory)
            os.close(directory)
            directory = child
            info = os.fstat(directory)
            if index == len(parts) - 2:
                if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_gid != gid or stat.S_IMODE(info.st_mode) != 0o550:
                    _fail()
            else:
                _protected(info, directory=True)
        fd = os.open(parts[-1], _FILE_FLAGS, dir_fd=directory)
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_gid != gid or stat.S_IMODE(before.st_mode) != 0o444 or before.st_nlink != 1 or not 0 < before.st_size <= limit:
            _fail()
        raw = os.pread(fd, limit + 1, 0)
        identity = _identity(before)
        if len(raw) != before.st_size or _identity(os.fstat(fd)) != identity or _identity(os.stat(parts[-1], dir_fd=directory, follow_symlinks=False)) != identity:
            _fail()
        return raw, identity
    finally:
        if fd is not None:
            os.close(fd)
        os.close(directory)


def _strict_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            _fail()
        result[key] = value
    return result


def parse_json(raw):
    try:
        return json.loads(raw.decode('ascii'), object_pairs_hook=_strict_pairs,
                          parse_constant=lambda _: _fail())
    except (ValueError, UnicodeError, TypeError):
        _fail()


def _digest(value):
    if not isinstance(value, str) or not re.fullmatch(r'[0-9a-f]{64}', value) or value == '0' * 64:
        _fail()


def validate_manifest(payload):
    fields = {'version', 'profile', 'policyVersion', 'interpreter', 'sources', 'fragments', 'rolePolicy'}
    if isinstance(payload, dict) and payload.get('protocol') == RECOVERY_PROTOCOL:
        fields |= {'protocol', 'recoveryRequest'}
        request = payload.get('recoveryRequest')
        if not isinstance(request, dict) or set(request) != {'path', 'sha256'} or request['path'] != RECOVERY_REQUEST:
            _fail()
        _digest(request['sha256'])
    v3_recovery = isinstance(payload, dict) and payload.get('protocol') == RECOVERY_V3_PROTOCOL
    if v3_recovery:
        fields |= {'protocol', 'normalManifestSha256', 'selectionSha256', 'recoveryRequestSha256'}
        for name in ('normalManifestSha256', 'selectionSha256', 'recoveryRequestSha256'):
            _digest(payload.get(name))
    succession = isinstance(payload, dict) and payload.get('protocol') in (SUCCESSION_PROTOCOL, RECOVERY_V3_PROTOCOL)
    if succession:
        fields |= {'protocol'}
        if payload.get('policyVersion') not in (6, 7, 8, INGRESS_PROOF_POLICY, OWNER_LAUNCHER_POLICY, OWNER_SES_POLICY):
            _fail()
    if isinstance(payload, dict) and payload.get('policyVersion') in (INGRESS_PROOF_POLICY, OWNER_LAUNCHER_POLICY, OWNER_SES_POLICY):
        if not succession:
            _fail()
        fields |= {'ingressWitness'}
        _witness_key(payload.get('ingressWitness'))
    if isinstance(payload, dict) and payload.get('policyVersion') in (OWNER_LAUNCHER_POLICY, OWNER_SES_POLICY):
        # V5 only: no V4 profile name and no caller-chosen limiter path.
        fields |= {'ownerSessionProfile', 'ownerLoginLimitPath'}
        if (payload.get('ownerSessionProfile') != OWNER_SESSION_PROFILE or
                payload.get('ownerLoginLimitPath') != OWNER_LOGIN_LIMIT_PATH):
            _fail()
    if (not isinstance(payload, dict) or set(payload) !=
            fields or
            type(payload['version']) is not int or payload['version'] != 1 or
            payload['profile'] != 'RoleProfileV2' or type(payload['policyVersion']) is not int or
            payload['policyVersion'] not in (4, 5, 6, 7, 8, INGRESS_PROOF_POLICY, OWNER_LAUNCHER_POLICY, OWNER_SES_POLICY)):
        _fail()
    for name in ('interpreter', 'rolePolicy'):
        value = payload[name]
        if not isinstance(value, dict) or set(value) != {'path', 'sha256'}:
            _fail()
        _path(value['path'])
        _digest(value['sha256'])
    if payload['rolePolicy']['path'] != POLICY:
        _fail()
    for name, expected in (('sources', sources_for_policy(payload['policyVersion'], succession=succession)), ('fragments', fragments_for_policy(payload['policyVersion'], succession=succession))):
        if not isinstance(payload[name], dict) or set(payload[name]) != set(expected):
            _fail()
        for digest in payload[name].values():
            _digest(digest)
    interpreter = payload['interpreter']['path']
    if interpreter in (*SOURCES, *FRAGMENTS, POLICY, MANIFEST):
        _fail()
    return payload


def validate_recovery_delta(manifest, normal_raw, selection_raw):
    if manifest.get('protocol') != RECOVERY_V3_PROTOCOL:
        _fail()
    normal = validate_manifest(parse_json(normal_raw))
    selection = parse_json(selection_raw)
    if (normal.get('protocol') != SUCCESSION_PROTOCOL or
            hashlib.sha256(normal_raw).hexdigest() != manifest['normalManifestSha256'] or
            hashlib.sha256(selection_raw).hexdigest() != manifest['selectionSha256'] or
            not isinstance(selection, dict) or
            selection.get('protocol') != 'POSTA_MAIN_CHECKPOINT_ADMINISTRATIVE_SELECTION_V1' or
            selection.get('supervisorManifestSha256') != manifest['normalManifestSha256']):
        _fail()
    expected = {**normal, 'protocol': RECOVERY_V3_PROTOCOL,
                **{key: manifest[key] for key in ('normalManifestSha256', 'selectionSha256', 'recoveryRequestSha256')}}
    if manifest != expected:
        _fail()
    return normal


def capture_chain():
    raw_manifest, manifest_identity = read_protected(MANIFEST, 262144)
    manifest = validate_manifest(parse_json(raw_manifest))
    expected = dict(manifest['sources'])
    expected.update(manifest['fragments'])
    expected[POLICY] = manifest['rolePolicy']['sha256']
    expected[manifest['interpreter']['path']] = manifest['interpreter']['sha256']
    if manifest.get('protocol') == RECOVERY_PROTOCOL:
        expected[RECOVERY_REQUEST] = manifest['recoveryRequest']['sha256']
    if manifest.get('protocol') == RECOVERY_V3_PROTOCOL:
        expected[RECOVERY_REQUEST] = manifest['recoveryRequestSha256']
        expected[NORMAL_MANIFEST] = manifest['normalManifestSha256']
        expected[CHECKPOINT_SELECTION] = manifest['selectionSha256']
    captured, identities = {}, {}
    for path, digest in expected.items():
        reader = read_recovery_material if path in (NORMAL_MANIFEST, CHECKPOINT_SELECTION) else read_protected
        raw, identity = reader(path)
        if hashlib.sha256(raw).hexdigest() != digest:
            _fail()
        captured[path], identities[path] = raw, identity
    if manifest.get('protocol') == RECOVERY_V3_PROTOCOL:
        validate_recovery_delta(manifest, captured[NORMAL_MANIFEST], captured[CHECKPOINT_SELECTION])
    running_fd = os.open('/proc/self/exe', os.O_RDONLY | os.O_CLOEXEC)
    try:
        raw, identity = _read_fd(running_fd, _LIMIT)
        if (identity[:2] != identities[manifest['interpreter']['path']][:2] or
                hashlib.sha256(raw).hexdigest() != manifest['interpreter']['sha256']):
            _fail()
    finally:
        os.close(running_fd)
    # Revalidate fixed names after the complete capture, before executing any byte.
    for path, expected_identity in identities.items():
        reader = read_recovery_material if path in (NORMAL_MANIFEST, CHECKPOINT_SELECTION) else read_protected
        current, identity = reader(path)
        if identity != expected_identity or current != captured[path]:
            _fail()
    current, identity = read_protected(MANIFEST, 262144)
    if identity != manifest_identity or current != raw_manifest:
        _fail()
    return manifest, captured


def verify_chain():
    return capture_chain()[0]


def _module(name, path, raw):
    module = types.ModuleType(name)
    module.__file__ = path
    exec(compile(raw, path, 'exec'), module.__dict__)
    return module


def load_owner_launcher(captured):
    """Execute the captured owner modules; no loader may reach a pathname."""
    if 'scripts' in sys.modules or any(name in sys.modules for name, _path in OWNER_MODULES):
        _fail()
    package = types.ModuleType('scripts')
    package.__path__ = []
    sys.modules['scripts'] = package
    loaded = []
    try:
        for name, path in OWNER_MODULES:
            raw = captured.get(path)
            if not isinstance(raw, bytes):
                _fail()
            module = types.ModuleType(name)
            module.__file__ = path
            sys.modules[name] = module
            loaded.append(name)
            exec(compile(raw, path, 'exec'), module.__dict__)
            setattr(package, name.split('.', 1)[1], module)
    except BaseException:
        for name in ('scripts', *loaded):
            sys.modules.pop(name, None)
        raise
    return sys.modules['scripts.posta_supervisor_owner_launcher']


def load_runtime():
    manifest, captured = capture_chain()
    recovery_pins = {}
    if manifest.get('protocol') == RECOVERY_V3_PROTOCOL:
        for path in (NORMAL_MANIFEST, CHECKPOINT_SELECTION):
            value = read_recovery_material(path)
            if value[0] != captured[path]:
                _fail()
            recovery_pins[path] = value
    # All dependencies are captured before the first module executes. No import
    # loader reopens a pathname or a .pyc after its hash has been checked.
    ledger = _module('posta_v2_generation_ledger', LEDGER, captured[LEDGER])
    bootstrap = _module('posta_v2_supervisor_bootstrap', BOOTSTRAP, captured[BOOTSTRAP])
    profile_module = _module('posta_supervisor_role_profile_v2', PROFILE, captured[PROFILE])
    launcher = _module('posta_selected_coordinator_launcher', LAUNCHER, captured[LAUNCHER])
    release_module = _module('posta_supervisor_release_v2', RELEASE, captured[RELEASE])
    scope_module = _module('posta_supervisor_operation_scope', SCOPE, captured[SCOPE])
    clock_module = _module('posta_supervisor_clock', CLOCK, captured[CLOCK])
    baseline = json.dumps(manifest, sort_keys=True, separators=(',', ':'))
    def bound_chain():
        current, files = capture_chain()
        if json.dumps(current, sort_keys=True, separators=(',', ':')) != baseline:
            _fail()
        for path, expected in recovery_pins.items():
            if read_recovery_material(path) != expected:
                _fail()
        return current, files
    release_verifier = release_module.ReleaseVerifier(
        launcher=launcher, read_protected=read_protected, manifest=manifest, captured=captured)
    closers = []
    try:
        profile = profile_module.RoleProfileV2(
            chain_verifier=bound_chain, ledger=ledger, release_verifier=release_verifier)
        profile.operation_scope_server_class = scope_module.OperationScopeServer
        profile.clock_sampler_class = clock_module.KernelClock
        if manifest['policyVersion'] in (5, 6, 7, 8, INGRESS_PROOF_POLICY, OWNER_LAUNCHER_POLICY, OWNER_SES_POLICY):
            application = release_module.ApplicationReleaseVerifier(
                read_protected=read_protected, manifest=manifest, captured=captured)
            profile.enable_application(application)
        if manifest['policyVersion'] in (6, 7, 8, INGRESS_PROOF_POLICY, OWNER_LAUNCHER_POLICY, OWNER_SES_POLICY):
            diagnostics = release_module.ProviderDiagnosticsReleaseVerifier(
                read_protected=read_protected, manifest=manifest, captured=captured)
            profile.enable_diagnostics(diagnostics)
        if manifest['policyVersion'] in (7, 8, INGRESS_PROOF_POLICY, OWNER_LAUNCHER_POLICY, OWNER_SES_POLICY):
            receiver_module = _module('posta_supervisor_receiver_release', RECEIVER_RELEASE, captured[RECEIVER_RELEASE])
            receiver = receiver_module.ReceiverReleaseVerifier(read_protected=read_protected,
                manifest=manifest, captured=captured, base_release_module=release_module)
            profile.enable_ingress(receiver)
            ingress_module = _module('posta_supervisor_ingress_pair', INGRESS_PAIR, captured[INGRESS_PAIR])
            profile.ingress_pair_class = ingress_module.SupervisorIngressPair
        if manifest['policyVersion'] in (8, INGRESS_PROOF_POLICY, OWNER_LAUNCHER_POLICY, OWNER_SES_POLICY):
            certificate_module = _module('posta_supervisor_certificate_release', CERTIFICATE_RELEASE, captured[CERTIFICATE_RELEASE])
            certificate = certificate_module.CertificateReleaseVerifier(read_protected=read_protected,
                manifest=manifest, captured=captured, base_release_module=release_module)
            profile.enable_certificate(certificate)
            pair_module = _module('posta_supervisor_sns_certificate_pair', CERTIFICATE_PAIR, captured[CERTIFICATE_PAIR])
            profile.certificate_pair_class = pair_module.SupervisorCertificatePair
        if manifest['policyVersion'] in (INGRESS_PROOF_POLICY, OWNER_LAUNCHER_POLICY, OWNER_SES_POLICY):
            profile.ingress_proof = _module('posta_ingress_proof', INGRESS_PROOF, captured[INGRESS_PROOF])
            profile.ingress_witness = dict(manifest['ingressWitness'])
        if manifest['policyVersion'] in (OWNER_LAUNCHER_POLICY, OWNER_SES_POLICY):
            profile.enable_owner_launcher(load_owner_launcher(captured),
                session_profile=manifest['ownerSessionProfile'], limit_path=manifest['ownerLoginLimitPath'])
        if manifest['policyVersion'] == OWNER_SES_POLICY:
            # Measures the selected sender release now: a swapped launcher, a
            # helper pin or an unmeasured release fails here, before READY.
            sender = release_module.SupervisedOwnerSesV11ReleaseVerifier(
                read_protected=read_protected, manifest=manifest, captured=captured)
            profile.enable_owner_ses(sender)
            sender_pair = _module('posta_supervisor_owner_ses_pair', OWNER_SES_PAIR, captured[OWNER_SES_PAIR])
            profile.owner_ses_pair_class = sender_pair.SupervisorOwnerSesPair
            # The writer is measured now too; the veto owner and its broker are
            # built per generation by the session, next to the FD34 broker.
            writer_module = _module('posta_owner_ses_writer_verifier', OWNER_SES_WRITER_VERIFIER,
                                    captured[OWNER_SES_WRITER_VERIFIER])
            writer = writer_module.OwnerSesWriterReleaseVerifier(read_protected=read_protected, manifest=manifest,
                captured=captured, python_sha256=manifest['interpreter']['sha256'])
            closers.append(writer.close)
            veto_module = _module('posta_supervisor_owner_ses_veto', OWNER_SES_VETO, captured[OWNER_SES_VETO])
            handoff_module = _module('posta_supervisor_owner_ses_handoff', OWNER_SES_HANDOFF,
                                     captured[OWNER_SES_HANDOFF])
            diag_module = _module('posta_unix_diag', OWNER_SES_UNIX_DIAG, captured[OWNER_SES_UNIX_DIAG])
            session_module = _module('posta_supervisor_owner_ses_session', OWNER_SES_SESSION,
                                     captured[OWNER_SES_SESSION])
            profile.enable_owner_ses_writer(writer, veto_module=veto_module, handoff_module=handoff_module,
                                            unix_diag=diag_module, session_class=session_module.OwnerSesWriterSession)
        if manifest.get('protocol') == SUCCESSION_PROTOCOL:
            profile.succession_adapter = _module('posta_main_checkpoint_preauthorization', PREAUTHORIZATION, captured[PREAUTHORIZATION])
            profile.succession_manifest = manifest
        if manifest.get('protocol') in (RECOVERY_PROTOCOL, RECOVERY_V3_PROTOCOL):
            profile.recovery_request_bytes = captured[RECOVERY_REQUEST]
            profile.recovery_request_sha256 = (manifest['recoveryRequestSha256'] if manifest.get('protocol') == RECOVERY_V3_PROTOCOL else manifest['recoveryRequest']['sha256'])
            profile.enable_recovery()
    except BaseException:
        for close in closers:
            close()
        release_verifier.close()
        raise
    return bootstrap, profile, manifest


class StopSignal:
    def __init__(self):
        self.requested = False
    def set(self, *_args):
        self.requested = True
    def is_set(self):
        return self.requested
    def wait(self, seconds):
        if not self.requested:
            time.sleep(seconds)
        return self.requested


def notifier():
    address = os.environ.get('NOTIFY_SOCKET', '')
    if not address.startswith(('/', '@')) or len(address) > 107:
        _fail()
    target = '\0' + address[1:] if address.startswith('@') else address
    def notify(message):
        if message not in ('READY=1\nSTATUS=authority and application admission remain closed', 'WATCHDOG=1'):
            _fail()
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as channel:
            channel.settimeout(1)
            channel.connect(target)
            return channel.send(message.encode('ascii')) == len(message)
    return notify


def main():
    if sys.platform != 'linux' or os.geteuid() != 0 or os.getegid() != 0 or len(sys.argv) != 1:
        _fail()
    stop = StopSignal()
    signal.signal(signal.SIGTERM, stop.set)
    signal.signal(signal.SIGINT, stop.set)
    bootstrap, profile, _manifest = load_runtime()
    try:
        if stop.is_set():
            _fail()
        supervise = (bootstrap.supervise_recovery_allowlisted
                     if _manifest.get('protocol') in (RECOVERY_PROTOCOL, RECOVERY_V3_PROTOCOL)
                     else bootstrap.supervise_allowlisted)
        result = supervise(stop, notifier(), profile=profile)
    finally:
        if getattr(profile, 'owner_ses_writer_verifier', None) is not None:
            profile.owner_ses_writer_verifier.close()
        profile.release_verifier.close()
    if result != {'stopped': True, 'admission': False, 'ack': False, 'send': False}:
        _fail()


if __name__ == '__main__':
    try:
        main()
    except BaseException as error:
        locations = []
        current = error
        for _ in range(4):
            if current is None:
                break
            frames = [
                {"file": os.path.basename(frame.filename), "function": frame.name, "line": frame.lineno}
                for frame in traceback.extract_tb(current.__traceback__)
                if frame.filename in SOURCES or frame.filename in OWNER_SOURCES or frame.filename in OWNER_SES_SOURCES
            ]
            locations.append({"errorType": type(current).__name__, "frames": frames})
            current = current.__cause__ or current.__context__
        sys.stderr.write(json.dumps({"failureLocations": locations}, sort_keys=True) + "\n")
        sys.stderr.write('supervisor V2 unavailable admission=false ack=false send=false\n')
        sys.exit(1)
