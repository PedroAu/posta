#!/usr/bin/python3
"""Inert installer functions for the policy 11 v11 owner SES sender bundle (lab only).

Not a command: there is no ``main``, no catalog entry and no policy path reaches this
module (S4b-4 decides whether to switch the owner-ses catalog entry to v11 or to add a
blocked gap). ``install`` needs an explicit ``root`` so nothing can default to the host.

Order, and nothing is written before the last gate passes:
  1. the bundle manifest digest equals the approved one passed by the caller;
  2. the bundle holds exactly the eight pinned files (no extra entry, no link, no other type), the
     manifest is the canonical manifest of those bytes, and the v11 release verifier's own
     pin check (digest, mode, type, link count; ownership taken as root, since the installer makes it so)
     accepts them;
  3. the unit is byte-identical to the repo candidate except for the one E4 placeholder, which must be
     replaced by a single plain file name (the candidate fixes the directory, so the path is absolute and
     normalized by construction); any other difference, any ``@`` left, or a second substitution is refused.
     (Chosen over an expected-unit-sha256 argument: the candidate is already reviewed in the repo, so no
     second digest has to travel with the manifest digest.)
  4. every target is inspected before the first write (existing identical is fine, a different one refuses),
     the directory chain is walked from ``root`` one component at a time with O_NOFOLLOW (owner and mode
     checked at each step), and files are created relative to the final directory fd.
Then each file is written (an existing different file is never replaced), followed by the ``posta-owner-ses-handoff-pair-sha256`` credential: the sha256 of the
handoff pair client bytes the unit loads, as the pair peer digest is produced by the inert installer.
Never starts, enables or restarts a unit.
"""
import hashlib
import importlib.util
import ipaddress
import json
import os
from pathlib import Path
import re
import stat

SCRIPTS = Path(__file__).resolve().parent
HANDOFF_PAIR = '/opt/posta/libexec/posta_owner_ses_handoff_pair.py'
HANDOFF_PAIR_DIGEST = '/etc/posta/intake/posta-owner-ses-handoff-pair-sha256'
SUPERVISOR_LIB = '/opt/posta-supervisor/lib/'
SUPERVISOR_LIB_MODE = 0o444
WRITER_UNIT = '/etc/systemd/system/posta-owner-ses-writer.service'
WRITER_CONFIG = '/etc/posta/intake/posta-owner-ses-writer-config.json'
WRITER_CONFIG_LIMIT = 16384
WRITER_PLACEHOLDER = b'IPAddressAllow=@POSTA_OWNER_SES_PINNED_ADDRESSES@'
WRITER_CANDIDATE = SCRIPTS.parent.joinpath('infra', 'aws', 'candidates', 'owner-ses-writer',
                                           'posta-owner-ses-writer.service')
LEDGER_PARENT = '/var/lib/posta-supervisor'
LEDGER_NAME = 'owner-ses-attempts'
LEDGER_MODE = 0o700
# Durable proof, outside the ledger and outside /var/lib/posta-supervisor, that a ledger was created here.
LEDGER_GENESIS = '/etc/posta/intake/posta-owner-ses-ledger-genesis'
GENESIS_CONTENT = b'POSTA_OWNER_SES_LEDGER_GENESIS_V1\n'
LAUNCHER = '/opt/posta/libexec/posta-owner-ses-v11-supervised-openat.py'
UNIT = '/etc/systemd/system/posta-owner-ses.service'
UNIT_MODE = 0o644
UNIT_LIMIT = 64 * 1024
PLACEHOLDER = b'@POSTA_OWNER_SES_CREDENTIAL_SOURCE@'
SOURCE_NAME = re.compile(rb'[A-Za-z0-9][A-Za-z0-9._-]{0,127}')
# Built from parts: the unselected candidate is read by path here and named by no other script.
CANDIDATE = SCRIPTS.parent.joinpath('infra', 'aws', 'candidates', 'owner-ses-v11', 'posta-owner-ses.service')


def _module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PACKAGER = _module('posta_owner_ses_v11_bundle_packager', SCRIPTS / 'package-owner-ses-v11-release.py')
_require = PACKAGER._require


def _strict_json(raw):
    def pairs(items):
        out = {}
        for key, value in items:
            _require(key not in out)
            out[key] = value
        return out
    try:
        return json.loads(raw.decode('ascii'), object_pairs_hook=pairs)
    except (UnicodeDecodeError, ValueError) as error:
        raise PACKAGER.PackageError('refused') from error


def _bundle_files(bundle):
    """Walk the bundle without following links: exactly manifest.json and the eight pinned files."""
    bundle = Path(bundle)
    _require(stat.S_ISDIR(os.lstat(bundle).st_mode))
    _require(set(os.listdir(bundle)) == {PACKAGER.MANIFEST, PACKAGER.FILES})
    wanted = {path.lstrip('/') for path, _ in PACKAGER.pins()}
    directories = {''} | {'/'.join(item.split('/')[:index]) for item in wanted for index in range(1, item.count('/') + 1)}
    found = {}
    root = bundle / PACKAGER.FILES
    _require(stat.S_ISDIR(os.lstat(root).st_mode))
    stack = [(root, '')]
    while stack:
        directory, prefix = stack.pop()
        for name in sorted(os.listdir(directory)):
            relative = prefix + name
            info = os.lstat(directory / name)
            if stat.S_ISDIR(info.st_mode):
                _require(relative in directories)
                stack.append((directory / name, relative + '/'))
            else:
                _require(stat.S_ISREG(info.st_mode) and relative in wanted)
                found['/' + relative] = directory / name
    _require(set(found) == {'/' + item for item in wanted})
    return found


def verify_bundle(bundle, expected_manifest_sha256):
    """Return {installed path: bytes} of a bundle the v11 verifier accepts, or raise."""
    _require(isinstance(expected_manifest_sha256, str) and re.fullmatch(r'[0-9a-f]{64}', expected_manifest_sha256))
    paths = _bundle_files(bundle)
    manifest_raw = PACKAGER.read_regular(Path(bundle) / PACKAGER.MANIFEST)
    _require(hashlib.sha256(manifest_raw).hexdigest() == expected_manifest_sha256)
    contents = {path: PACKAGER.read_regular(target) for path, target in paths.items()}
    manifest = _strict_json(manifest_raw)
    _require(manifest_raw == PACKAGER.canonical(manifest) and manifest == PACKAGER.manifest_for(contents))
    verifier_class = PACKAGER._load_verifier()

    def reader(path, limit, capture=True):
        _require(capture and path in paths)
        info = os.lstat(paths[path])
        raw = PACKAGER.read_regular(paths[path])
        # Ownership is root by construction of the install; every other field is the file's own.
        return raw, (info.st_dev, info.st_ino, 0, 0, info.st_mode, info.st_nlink, len(raw), 0, 0)

    verifier = verifier_class.__new__(verifier_class)
    verifier.captured = dict(contents)
    verifier.manifest = {'sources': dict(manifest['sources'])}
    verifier._closed = False
    verifier.read_protected = reader
    verifier._load_helper_contracts()
    return contents


def check_unit(unit, candidate=None):
    """The unit must be the candidate with only the E4 placeholder replaced by one plain file name."""
    _require(isinstance(unit, bytes) and 0 < len(unit) <= UNIT_LIMIT)
    expected = PACKAGER.read_regular(CANDIDATE) if candidate is None else candidate
    _require(isinstance(expected, bytes) and expected.count(PLACEHOLDER) == 1)
    before, after = expected.split(PLACEHOLDER)
    _require(b'@' not in before + after and len(unit) > len(before) + len(after)
             and unit.startswith(before) and unit.endswith(after))
    name = unit[len(before):len(unit) - len(after)]
    _require(SOURCE_NAME.fullmatch(name) is not None and b'..' not in name and b'@' not in unit)
    return unit


def credential_for(handoff_pair_bytes):
    return (hashlib.sha256(handoff_pair_bytes).hexdigest() + '\n').encode('ascii')


DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


def _gid(directory, owner):
    """The group a file created in ``directory`` ends up in: the owner's own (root:root on the host, set by
    fchown); without root, the directory's (BSD, or a setgid directory), as the kernel assigns it."""
    return owner if os.geteuid() == 0 else os.fstat(directory).st_gid


def _check_dir(descriptor, owner):
    info = os.fstat(descriptor)
    _require(stat.S_ISDIR(info.st_mode) and info.st_uid == owner and not info.st_mode & 0o022)


def _open_chain(root, parts, owner):
    """Open root, then each component with O_NOFOLLOW|O_DIRECTORY relative to the previous fd."""
    current = os.open(root, DIR_FLAGS)
    try:
        _check_dir(current, owner)
        for part in parts:
            following = os.open(part, DIR_FLAGS, dir_fd=current)
            os.close(current)
            current = following
            _check_dir(current, owner)
        return current
    except BaseException:
        os.close(current)
        raise


def _plan(directory, name, value, mode, owner):
    """'same' when an identical file is in place, 'write' when absent; anything else refuses."""
    try:
        descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory)
    except FileNotFoundError:
        return 'write'
    try:
        info = os.fstat(descriptor)
        _require(stat.S_ISREG(info.st_mode) and info.st_uid == owner and info.st_gid == _gid(directory, owner)
                 and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == mode and info.st_size == len(value))
        _require(os.read(descriptor, len(value) + 1) == value)
        return 'same'
    finally:
        os.close(descriptor)


def _write(directory, name, value, mode, owner):
    descriptor = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600,
                         dir_fd=directory)
    try:
        offset = 0
        while offset < len(value):
            count = os.write(descriptor, value[offset:])
            _require(count > 0)
            offset += count
        if os.geteuid() == 0:
            os.fchown(descriptor, owner, owner)
        os.fchmod(descriptor, mode)
        os.fsync(descriptor)
        info = os.fstat(descriptor)
        _require(stat.S_ISREG(info.st_mode) and info.st_uid == owner and info.st_gid == _gid(directory, owner)
                 and info.st_nlink == 1 and info.st_size == len(value) and stat.S_IMODE(info.st_mode) == mode)
    finally:
        os.close(descriptor)
    os.fsync(directory)


def install(bundle, expected_manifest_sha256, unit, *, root, owner=0):
    """Install the verified bundle files, the credential and the unit under ``root``. Returns the paths."""
    contents = verify_bundle(bundle, expected_manifest_sha256)
    unit = check_unit(unit)  # always against the reviewed repo candidate, never a caller's
    modes = dict(PACKAGER.pins())
    plan = [(path, contents[path], modes[path]) for path in sorted(contents)]
    plan.append((HANDOFF_PAIR_DIGEST, credential_for(contents[HANDOFF_PAIR]), 0o400))
    plan.append((UNIT, unit, UNIT_MODE))
    opened = {}
    try:
        steps = []
        for path, value, mode in plan:
            parts = path.lstrip('/').split('/')
            key = tuple(parts[:-1])
            if key not in opened:
                opened[key] = _open_chain(str(root), key, owner)
            steps.append((opened[key], parts[-1], value, mode, _plan(opened[key], parts[-1], value, mode, owner)))
        for directory, name, value, mode, action in steps:
            if action == 'write':
                _write(directory, name, value, mode, owner)
    finally:
        for descriptor in opened.values():
            os.close(descriptor)
    return [str(Path(root) / path.lstrip('/')) for path, _value, _mode in plan]


def install_ledger(*, root, owner=0):
    """Create the owner SES attempt ledger directory once. Returns (path, created).

    The ledger is the durable record of every send attempt (``ledger-has-send``, ``job-claimed``): an empty
    replacement of a lost one would let a job go out twice, and the supervisor would re-pin it silently. So
    this is a separate operator step, not part of ``install``, and it leaves a durable genesis marker outside
    the ledger (LEDGER_GENESIS, root 0444, in the credential directory). A missing ledger is created only
    when the marker is absent too; a marker without a ledger means the ledger was lost, and this refuses:
    starting a new ledger after a loss is a decision of the operator, taken by removing the marker by hand
    after confirming against the SES sending record that no job can be sent twice.

    The parent must already exist (owner, not group/other writable, no symlink on the way). An existing
    ledger directory is left exactly as it is, and refused unless it is a real directory of ``owner`` with
    mode 0700: it is never replaced, emptied or repaired here."""
    marker_parts = LEDGER_GENESIS.lstrip('/').split('/')
    marker_dir = _open_chain(str(root), marker_parts[:-1], owner)
    try:
        parts = LEDGER_PARENT.lstrip('/').split('/')
        parent = _open_chain(str(root), parts, owner)
        try:
            marker = _marker_state(marker_dir, marker_parts[-1], owner)
            created = False
            try:
                info = os.lstat(LEDGER_NAME, dir_fd=parent)
                exists = True
            except FileNotFoundError:
                exists = False
            if not exists:
                _require(marker == 'absent')  # a marker without a ledger: the ledger was lost
                os.mkdir(LEDGER_NAME, LEDGER_MODE, dir_fd=parent)
                created = True
            descriptor = os.open(LEDGER_NAME, DIR_FLAGS, dir_fd=parent)
            try:
                if created:
                    if os.geteuid() == 0:
                        os.fchown(descriptor, owner, owner)
                    os.fchmod(descriptor, LEDGER_MODE)  # mkdir obeys the umask
                    os.fsync(descriptor)
                info = os.fstat(descriptor)
                _require(stat.S_ISDIR(info.st_mode) and info.st_uid == owner
                         and stat.S_IMODE(info.st_mode) == LEDGER_MODE)
            finally:
                os.close(descriptor)
            if created:
                os.fsync(parent)
                _write(marker_dir, marker_parts[-1], GENESIS_CONTENT, 0o444, owner)
        finally:
            os.close(parent)
    finally:
        os.close(marker_dir)
    return str(Path(root) / LEDGER_PARENT.lstrip('/') / LEDGER_NAME), created


def _marker_state(directory, name, owner):
    """'absent', or 'present' for exactly the genesis marker; anything else refuses."""
    try:
        return 'present' if _plan(directory, name, GENESIS_CONTENT, 0o444, owner) == 'same' else 'absent'
    except FileNotFoundError:
        return 'absent'


def supervisor_libs():
    """{installed path: repo source} of the owner SES libraries the supervisor loads in policy 11.

    Derived from the supervisor entry's own measured list (OWNER_SES_SOURCES), so a library added there
    without being shipped here is a test failure, not a host that cannot start. Each is the repo script of
    the same name. The entry and these libraries must come from the same checkout (same commit): the list is
    read from this checkout's entry, and a library from another revision could disagree with it on an API only
    at run time. The entry itself and the other supervisor libraries have no installer in this repository yet."""
    entry = _module('posta_supervisor_operational_v2_for_libs', SCRIPTS / 'posta-supervisor-operational-v2.py')
    libs = {}
    for path in entry.OWNER_SES_SOURCES:
        if path.startswith(SUPERVISOR_LIB):
            name = path[len(SUPERVISOR_LIB):]
            _require(re.fullmatch(r'[A-Za-z0-9_]+\.py', name) is not None)
            libs[path] = SCRIPTS / name
    return libs


def install_supervisor_libs(*, root, owner=0):
    """Install the owner SES supervisor libraries, byte for byte from this checkout. Returns the paths.

    Same discipline as ``install``: the directory chain is walked from ``root`` with O_NOFOLLOW and owner
    checks, every target is inspected before the first write (an identical file is fine, a different one
    refuses and nothing is written), files are created root-owned 0444 and never replaced, and no unit is
    started or enabled. The measured manifest is made later, by prepare-supervisor-integrity, over these
    bytes."""
    libs = supervisor_libs()
    _require(len(libs) > 0)
    plan = [(path, PACKAGER.read_regular(source), SUPERVISOR_LIB_MODE) for path, source in sorted(libs.items())]
    opened = {}
    try:
        steps = []
        for path, value, mode in plan:
            parts = path.lstrip('/').split('/')
            key = tuple(parts[:-1])
            if key not in opened:
                opened[key] = _open_chain(str(root), key, owner)
            steps.append((opened[key], parts[-1], value, mode, _plan(opened[key], parts[-1], value, mode, owner)))
        for directory, name, value, mode, action in steps:
            if action == 'write':
                _write(directory, name, value, mode, owner)
    finally:
        for descriptor in opened.values():
            os.close(descriptor)
    return [str(Path(root) / path.lstrip('/')) for path, _value, _mode in plan]


def _pinnable(address):
    """The writer's production rule (posta_owner_ses_tls_writer._pinnable): global unicast only."""
    return (address.is_global and not (address.is_loopback or address.is_private or address.is_link_local
                                       or address.is_unspecified or address.is_multicast or address.is_reserved))


def _pin_literal(pin):
    """One pin as the writer, prepare and this installer all read it, or a refusal."""
    _require(isinstance(pin, str) and re.fullmatch(r'[0-9.]{7,15}', pin) is not None)
    try:
        address = ipaddress.IPv4Address(pin)
    except ValueError:
        _require(False)
    _require(str(address) == pin and _pinnable(address))
    return pin


def pinned_addresses(config_raw):
    """The pinnedAddresses of the writer config: 1..16 distinct global IPv4 literals in canonical form
    (the same rule prepare-supervisor-integrity measures the installed unit against)."""
    _require(isinstance(config_raw, bytes) and 0 < len(config_raw) <= WRITER_CONFIG_LIMIT)
    config = _strict_json(config_raw)
    _require(isinstance(config, dict) and isinstance(config.get('pinnedAddresses'), list))
    pins = config['pinnedAddresses']
    _require(1 <= len(pins) <= 16 and len(set(pins)) == len(pins))
    for pin in pins:
        _pin_literal(pin)
    return list(pins)


def render_writer_unit(pins, candidate=None):
    """The reviewed writer unit candidate with its one IPAddressAllow placeholder line replaced by one
    ``IPAddressAllow=<ip>/32`` line per pinned address. Anything else left to resolve refuses."""
    _require(isinstance(pins, list) and 1 <= len(pins) <= 16 and len(set(pins)) == len(pins))
    for pin in pins:
        _pin_literal(pin)  # public function: never trust the caller's list
    expected = PACKAGER.read_regular(WRITER_CANDIDATE) if candidate is None else candidate
    _require(isinstance(expected, bytes) and expected.count(WRITER_PLACEHOLDER) == 1)
    lines = b'\n'.join(b'IPAddressAllow=%s/32' % pin.encode('ascii') for pin in pins)
    unit = expected.replace(WRITER_PLACEHOLDER, lines)
    for line in unit.split(b'\n'):
        line = line.strip()
        # An at-sign left on a directive is an unresolved token; only syscall sets (@system-service) use it.
        _require(line.startswith((b'#', b';')) or b'@' not in line or line.startswith(b'SystemCallFilter='))
    return unit


def _read_protected_file(directory, name, owner, limit):
    descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory)
    try:
        info = os.fstat(descriptor)
        _require(stat.S_ISREG(info.st_mode) and info.st_uid == owner and info.st_gid == _gid(directory, owner)
                 and info.st_nlink == 1 and not info.st_mode & 0o022 and 0 < info.st_size <= limit)
        raw = os.read(descriptor, info.st_size + 1)
        _require(len(raw) == info.st_size)
        return raw
    finally:
        os.close(descriptor)


def install_writer_unit(*, root, owner=0):
    """Render the writer unit from the writer config provisioned on the host and install it. Returns
    (unit path, pinned addresses).

    The pins come only from ``/etc/posta/intake/posta-owner-ses-writer-config.json`` as found under ``root``
    (an owner-owned, single-link, not group/other-writable regular file reached without a symlink), never
    from the caller, so the installed IPAddressAllow lines are the config's pins by construction. Written
    root 0644, never replaced: a unit already there must be byte-identical, otherwise it refuses and
    changing the pins is a deliberate operator step: stop the writer, remove the installed unit, reinstall,
    reload the service manager, run prepare-supervisor-integrity again so the manifest measures the new
    unit, and restart the supervisor. Starts and enables nothing."""
    parts = WRITER_CONFIG.lstrip('/').split('/')
    directory = _open_chain(str(root), parts[:-1], owner)
    try:
        config = _read_protected_file(directory, parts[-1], owner, WRITER_CONFIG_LIMIT)
    finally:
        os.close(directory)
    pins = pinned_addresses(config)
    unit = render_writer_unit(pins)
    unit_parts = WRITER_UNIT.lstrip('/').split('/')
    directory = _open_chain(str(root), unit_parts[:-1], owner)
    try:
        if _plan(directory, unit_parts[-1], unit, UNIT_MODE, owner) == 'write':
            _write(directory, unit_parts[-1], unit, UNIT_MODE, owner)
    finally:
        os.close(directory)
    return str(Path(root) / WRITER_UNIT.lstrip('/')), pins
