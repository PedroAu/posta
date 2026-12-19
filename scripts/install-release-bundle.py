#!/usr/bin/python3
"""Install-side orchestrator for the E7 release bundle, supervisor policy 11 (lote E7b).

Usage (root, Linux, host or lab container):
  install-release-bundle.py --bundle DIR --expect-commit SHA --expect-bundle-manifest-sha256 HEX
        --registration-proof FILE --expect-candidate-sha256 HEX [--stage-only] [--allow-fixture]
  (--allow-fixture is lab only: it can stage, never switch)

Order of work. Nothing live is touched before the last gate passes:
  0. the bundle is copied into a private root 0700 directory (only regular files and directories, no links,
     no setuid/setgid, modes normalized); everything below reads that copy, never the original;
  1. the manifest digest, then manifest['tools'], then every release tree (release-manifest.json, each artifact:
     sha256, size, mode, no extra file) against the approved manifest; then the verifier of THIS checkout
     (never the bundle's) runs --bundle on the copy;
  2. every control file equals the digest recorded in the approved manifest;
  3. proof that the migration executor ran `register-active` (the <attempt>.active.json record);
  4. pins: launcher/unit of each release against the install-*-release.py pins; known gaps refuse
     with their own code (blocked-*), exit 3;
  5. candidate directories and existing selections: conflict or different installed release refuses;
  6. stage: copy release, launcher, unit (and socket) into the builder candidate directories;
  7. switch: run the existing install-*-release.py in catalog order.
Never starts, enables or restarts a unit; never replaces an installed selection; re-running is a no-op
(candidates already identical, installers verify the existing selection). Exit 0 ok, 1 refusal, 2 usage, 3 blocked by a known gap.
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile

SCRIPTS = Path(__file__).resolve().parent


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CATALOG = _load('posta_release_catalog_orchestrator', SCRIPTS / 'posta_release_catalog.py')


class Refusal(RuntimeError):
    def __init__(self, code, blockers=None):
        super().__init__(code)
        self.code, self.blockers = code, blockers or []


def _refuse(code):
    raise Refusal(code)


_HEX64 = re.compile(r'[0-9a-f]{64}')
_OID = re.compile(r'[0-9a-f]{40}')
_UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')

# Per release: installer script, packager script (for the pinned build root) and builder identity file.
_FIXED = {
    'coordinator': ('install-intake-coordinator-release.py', '/var/lib/posta-intake-release-build',
                    '/etc/posta/intake/posta-intake-release-builder-identity.json'),
    'application': ('install-operational-application-release.py', '/var/lib/posta-application-release-build',
                    '/etc/posta/intake/posta-application-release-builder-identity.json'),
    'diagnostics': ('install-provider-diagnostics-release.py', '/var/lib/posta-provider-diagnostics-release-build',
                    '/etc/posta/intake/posta-provider-diagnostics-release-builder-identity.json'),
    'receiver': ('install-operational-receiver-release.py', '/var/lib/posta-receiver-release-build',
                 '/etc/posta/intake/posta-receiver-release-builder-identity.json'),
    'owner-ses': ('install-owner-ses-inert-release.py', '/var/lib/posta-owner-ses-release-build',
                  '/etc/posta/intake/posta-owner-ses-release-builder-identity.json'),
}
_RECEIVER_SOCKET = 'infra/aws/candidates/ingress/posta-receiver.socket'
_OWNER_SES_PEER = 'scripts/posta_owner_ses_pair_peer.py'


def default_layout():
    return {name: {'installer': SCRIPTS / script, 'buildRoot': Path(root), 'identity': Path(identity)}
            for name, (script, root, identity) in _FIXED.items()}


def _sha256_file(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def _json(raw):
    def pairs(items):
        out = {}
        for key, value in items:
            if key in out:
                _refuse('duplicate-json-key')
            out[key] = value
        return out
    try:
        return json.loads(raw, object_pairs_hook=pairs)
    except (ValueError, UnicodeDecodeError):
        _refuse('json-malformed')


def _read_regular(path, limit=1024 * 1024):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            _refuse('not-a-regular-file')
        return os.read(descriptor, info.st_size + 1)
    finally:
        os.close(descriptor)


# ---- gate 0: private copy ------------------------------------------------------------------

_RELEASE_ID = re.compile(r'sha256-[0-9a-f]{64}')


def _normalized(mode):
    return 0o555 if mode & 0o111 else 0o444


def safe_copy(source, destination, top_mode=0o700):
    """Copy a tree of regular files and directories only. Never follows links; refuses anything else,
    setuid/setgid/sticky bits; modes normalized (dirs 0555, files 0555 if executable else 0444)."""
    source, destination = Path(source), Path(destination)
    info = os.lstat(source)
    if not stat.S_ISDIR(info.st_mode):
        _refuse('bundle-not-a-directory')
    destination.mkdir(mode=0o700)
    dirs = []

    def walk(src, dst):
        for item in sorted(os.listdir(src)):
            path, target = src / item, dst / item
            info = os.lstat(path)
            if info.st_mode & 0o7000:
                _refuse('bundle-special-mode:' + path.relative_to(source).as_posix())
            if stat.S_ISDIR(info.st_mode):
                target.mkdir(mode=0o700)
                walk(path, target)
                dirs.append(target)
            elif stat.S_ISREG(info.st_mode):
                descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
                try:
                    opened = os.fstat(descriptor)
                    if not stat.S_ISREG(opened.st_mode) or (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino):
                        _refuse('bundle-file-changed:' + path.relative_to(source).as_posix())
                    with os.fdopen(os.dup(descriptor), 'rb') as reader, open(target, 'xb') as writer:
                        shutil.copyfileobj(reader, writer, 1 << 20)
                finally:
                    os.close(descriptor)
                os.chmod(target, _normalized(info.st_mode))
            else:
                _refuse('bundle-unsupported-file-type:' + path.relative_to(source).as_posix())
    walk(source, destination)
    for directory in dirs:
        os.chmod(directory, 0o555)
    os.chmod(destination, top_mode)


def remove_tree(path):
    path = Path(path)
    if not path.exists() and not path.is_symlink():
        return
    for directory, subdirs, _files in os.walk(path):
        if not os.path.islink(directory):
            os.chmod(directory, 0o700)
    shutil.rmtree(path, ignore_errors=True)


# ---- gate 1: manifest, tools, release trees, verifier --------------------------------------

def load_manifest(bundle, digest):
    raw = _read_regular(Path(bundle) / 'bundle-manifest.json')
    if hashlib.sha256(raw).hexdigest() != digest:
        _refuse('verification-failed:approved-manifest-digest-mismatch')
    manifest = _json(raw)
    releases = manifest.get('releases') if isinstance(manifest, dict) else None
    if (not isinstance(releases, dict) or tuple(sorted(releases)) != tuple(sorted(CATALOG.CATALOG))
            or not isinstance(manifest.get('tools'), dict) or not isinstance(manifest.get('control'), dict)):
        _refuse('bundle-manifest-malformed')
    for name, record in releases.items():
        if (not isinstance(record, dict) or not isinstance(record.get('releaseId'), str)
                or not _RELEASE_ID.fullmatch(record['releaseId'])
                or not isinstance(record.get('manifestSha256'), str) or not _HEX64.fullmatch(record['manifestSha256'])):
            _refuse('bundle-manifest-malformed')
    return manifest


def check_tools(bundle, manifest):
    expected = {'scripts/verify-release-commits.py', 'scripts/posta_source_stamp.py', 'scripts/posta_release_catalog.py'}
    tools = manifest['tools']
    if set(tools) != expected:
        _refuse('tools-set-differs')
    for relative, digest in tools.items():
        path = Path(bundle) / 'tools' / relative
        if path.is_symlink() or not path.is_file() or _sha256_file(path) != digest:
            _refuse('tools-digest-mismatch:' + relative)


def check_release_tree(release, manifest_sha256):
    """The release directory is exactly release-manifest.json plus the artifacts it lists (sha256, size, mode)."""
    release = Path(release)
    raw = _read_regular(release / 'release-manifest.json')
    if hashlib.sha256(raw).hexdigest() != manifest_sha256:
        _refuse('release-manifest-digest-mismatch')
    artifacts = _json(raw).get('artifacts') if isinstance(_json(raw), dict) else None
    if not isinstance(artifacts, dict) or not artifacts:
        _refuse('release-manifest-malformed')
    files, dirs = {'release-manifest.json': None}, set()
    for name, record in artifacts.items():
        parts = name.split('/') if isinstance(name, str) else []
        if (not parts or any(part in ('', '.', '..') for part in parts) or not isinstance(record, dict)
                or not isinstance(record.get('sha256'), str) or not isinstance(record.get('size'), int)
                or record.get('mode') not in ('0444', '0555')):
            _refuse('release-manifest-malformed')
        files[name] = record
        for index in range(1, len(parts)):
            dirs.add('/'.join(parts[:index]))
    seen_files, seen_dirs = set(), set()
    for directory, subdirs, names in os.walk(release):
        for item in subdirs:
            full = Path(directory) / item
            relative = full.relative_to(release).as_posix()
            if full.is_symlink() or relative not in dirs:
                _refuse('release-tree-unexpected:' + relative)
            seen_dirs.add(relative)
        for item in names:
            full = Path(directory) / item
            relative = full.relative_to(release).as_posix()
            record = files.get(relative)
            if relative not in files or full.is_symlink():
                _refuse('release-tree-unexpected:' + relative)
            seen_files.add(relative)
            if record is not None:
                data = full.read_bytes()
                if (hashlib.sha256(data).hexdigest() != record['sha256'] or len(data) != record['size']
                        or '%04o' % stat.S_IMODE(full.lstat().st_mode) != record['mode']):
                    _refuse('release-tree-artifact-mismatch:' + relative)
    if seen_files != set(files) or seen_dirs != dirs:
        _refuse('release-tree-incomplete')


def check_release_trees(bundle, manifest):
    for name, record in manifest['releases'].items():
        check_release_tree(Path(bundle) / 'releases' / name / record['releaseId'], record['manifestSha256'])
        if sorted(item.name for item in (Path(bundle) / 'releases' / name).iterdir()) != [record['releaseId']]:
            _refuse('release-tree-unexpected:' + name)


def verify_bundle(bundle, commit, digest, allow_fixture, runner=subprocess.run):
    """Run the verifier of this checkout (the orchestrator's own), never the copy shipped in the bundle."""
    verifier = SCRIPTS / 'verify-release-commits.py'
    command = [sys.executable, '-I', '-B', str(verifier), '--bundle', str(bundle), '--expect-commit', commit,
               '--expect-bundle-manifest-sha256', digest] + (['--allow-fixture'] if allow_fixture else [])
    done = runner(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=120)
    try:
        report = json.loads(done.stdout.decode('utf8').strip().splitlines()[-1])
    except (ValueError, IndexError, UnicodeDecodeError):
        _refuse('verification-failed:unreadable')
    if done.returncode != 0 or report.get('ok') is not True:
        reason = report.get('reason') if isinstance(report, dict) and isinstance(report.get('reason'), str) else 'unknown'
        _refuse('verification-failed:' + re.sub(r'[^A-Za-z0-9:._-]', '?', reason)[:80])
    return report


# ---- gate 2: control files ------------------------------------------------------------------

def check_control(bundle, manifest):
    control = manifest.get('control')
    if not isinstance(control, dict):
        _refuse('bundle-manifest-malformed')
    expected = {rel: (name, host) for name, record in CATALOG.CATALOG.items() for rel, host in record['control'].items()}
    if set(control) != set(expected):
        _refuse('control-set-differs-from-catalog')
    for relative, record in control.items():
        name, host = expected[relative]
        path = Path(bundle) / 'control' / relative
        if (record.get('release') != name or record.get('hostPath') != host or path.is_symlink() or not path.is_file()
                or _sha256_file(path) != record.get('sha256')):
            _refuse('control-digest-mismatch:' + relative)


# ---- gate 3: register-active proof ---------------------------------------------------------

def check_registration(path, expect_candidate_sha256):
    """The record written by `legacy-v0-migration-executor.mjs register-active`: <attempt>.active.json.

    Bound to: the file name (attempt), the candidate digest the operator approved, and the active copy itself
    (it must exist, be a regular file, and hash to candidateSha256). The bundle manifest has no field for the
    legacy active copy, so the operator-approved digest is the binding."""
    if not path:
        _refuse('registration-proof-required')
    if not isinstance(expect_candidate_sha256, str) or not _HEX64.fullmatch(expect_candidate_sha256):
        _refuse('registration-candidate-digest-required')
    try:
        raw = _read_regular(path)
    except (OSError, Refusal):
        _refuse('registration-proof-missing')
    record = _json(raw)
    active = record.get('active') if isinstance(record, dict) else None
    if (not isinstance(record, dict) or set(record) != {'protocol', 'attempt', 'state', 'active', 'candidateSha256'}
            or record['protocol'] != 'POSTA_V0_ROLLBACK_REFERENCE_V1' or record['state'] != 'ACTIVE_REGISTERED'
            or not isinstance(record['attempt'], str) or not _UUID.fullmatch(record['attempt'])
            or not isinstance(record['candidateSha256'], str) or not _HEX64.fullmatch(record['candidateSha256'])
            or not isinstance(active, dict) or not isinstance(active.get('path'), str)):
        _refuse('registration-proof-invalid')
    if Path(path).name != record['attempt'] + '.active.json':
        _refuse('registration-proof-name-mismatch')
    where = active['path']
    if (not where.startswith('/') or os.path.normpath(where) != where or '\0' in where
            or any(part == '..' for part in where.split('/'))):
        _refuse('registration-active-path-invalid')
    if record['candidateSha256'] != expect_candidate_sha256:
        _refuse('registration-candidate-differs-from-approved')
    try:
        if hashlib.sha256(_read_regular(where, 1 << 30)).hexdigest() != record['candidateSha256']:
            _refuse('registration-active-copy-divergent')
    except (OSError, Refusal) as error:
        if isinstance(error, Refusal) and error.code == 'registration-active-copy-divergent':
            raise
        _refuse('registration-active-copy-unreadable')
    return {'attempt': record['attempt'], 'candidateSha256': record['candidateSha256']}


# ---- gate 4: installer pins and known gaps -------------------------------------------------

def _pins(installer):
    """Read the pins out of the installer sources as text (importing them would need root and the packagers)."""
    text = Path(installer).read_text()
    shared = (SCRIPTS / 'install-intake-coordinator-release.py').read_text()

    def find(source, name):
        return re.findall(name + r'\s*=\s*[\'"]([0-9a-f]{64})[\'"]', source)
    own = installer if Path(installer).name != 'install-intake-coordinator-release.py' else None
    launcher = find(text, 'INSTALL.EXPECTED_LAUNCHER_SHA256') if own else find(shared, 'EXPECTED_LAUNCHER_SHA256')
    unit = find(text, 'INSTALL.EXPECTED_UNIT_SHA256') if own else []
    return launcher, unit


def check_pins(manifest, layout):
    """Return (refusals for definite mismatches, blockers for the two known E7 gaps)."""
    control, blockers, mismatches = manifest['control'], [], []
    shared = (SCRIPTS / 'install-intake-coordinator-release.py').read_text()
    for name, record in CATALOG.CATALOG.items():
        launchers = [rel for rel in record['control'] if rel.endswith('.py') and rel != _OWNER_SES_PEER]
        units = [rel for rel in record['control'] if rel.endswith('.service')]
        if len(launchers) != 1 or len(units) != 1:
            raise Refusal('catalog-ambiguous:%s' % name)
        launcher_rel, unit_rel = launchers[0], units[0]
        launcher_sha, unit_sha = control[launcher_rel]['sha256'], control[unit_rel]['sha256']
        installer = layout[name]['installer']
        if name == 'coordinator':
            launcher_pins = re.findall(r'^EXPECTED_LAUNCHER_SHA256\s*=\s*"([0-9a-f]{64})"', shared, re.M)
            unit_pins = [value for key, value in re.findall(r'^(EXPECTED_[A-Z0-9_]*UNIT_SHA256)\s*=\s*"([0-9a-f]{64})"', shared, re.M)]
            if launcher_sha not in launcher_pins:
                mismatches.append('pin-mismatch:coordinator:launcher')
            if unit_sha not in unit_pins:
                blockers.append('blocked-coordinator-unit-policies-9-11-fixture-marker-only')
        else:
            launcher_pins, unit_pins = _pins(installer)
            if name == 'receiver':
                socket_pins = re.findall(r"EXPECTED_SOCKET_SHA256 = '([0-9a-f]{64})'", Path(installer).read_text())
                if control[_RECEIVER_SOCKET]['sha256'] not in socket_pins:
                    mismatches.append('pin-mismatch:receiver:socket')
            if name == 'owner-ses':
                peer_pins = re.findall(r"INSTALL.EXPECTED_PEER_SHA256 = '([0-9a-f]{64})'", Path(installer).read_text())
                if control[_OWNER_SES_PEER]['sha256'] not in peer_pins:
                    mismatches.append('pin-mismatch:owner-ses:peer')
            if launcher_sha not in launcher_pins:
                mismatches.append('pin-mismatch:%s:launcher' % name)
            if unit_sha not in unit_pins:
                mismatches.append('pin-mismatch:%s:unit' % name)
    if mismatches:
        raise Refusal(mismatches[0], mismatches)
    return blockers


# ---- gate 5: candidate and installed state -------------------------------------------------

def _tree(path):
    path = Path(path)
    entries = []
    for directory, subdirs, files in os.walk(path):
        subdirs.sort()
        for item in sorted(subdirs) + sorted(files):
            full = Path(directory) / item
            info = full.lstat()
            kind = 'd' if stat.S_ISDIR(info.st_mode) else 'f' if stat.S_ISREG(info.st_mode) else '?'
            digest = _sha256_file(full) if kind == 'f' else ''
            entries.append((full.relative_to(path).as_posix(), kind, stat.S_IMODE(info.st_mode), digest))
    return entries


def _plan_one(name, bundle, manifest, layout):
    record, build = CATALOG.CATALOG[name], layout[name]['buildRoot']
    release_id = manifest['releases'][name]['releaseId']
    source = Path(bundle) / 'releases' / name / release_id
    files = {}
    for relative, host in record['control'].items():
        files[Path(host).name] = Path(bundle) / 'control' / relative
    digests = {Path(host).name: manifest['control'][relative]['sha256'] for relative, host in record['control'].items()}
    plan = {'digests': digests, 'name': name, 'releaseId': release_id, 'source': source, 'files': files,
            'releaseTarget': build / 'releases' / release_id, 'inputs': build / 'inputs', 'state': 'stage'}
    return plan


def check_state(name, plan, manifest, layout, selection_path):
    """Conflicts refuse; an identical candidate or the same installed release is idempotent."""
    build = layout[name]['buildRoot']
    for directory in (build / 'releases', build / 'inputs'):
        if not directory.is_dir() or directory.is_symlink():
            _refuse('candidate-root-missing:' + name)
    existing = sorted(item.name for item in (build / 'releases').iterdir())
    if existing not in ([], [plan['releaseId']]):
        _refuse('candidate-dir-conflict:' + name)
    if existing and _tree(plan['releaseTarget']) != _tree(plan['source']):
        _refuse('candidate-release-altered:' + name)
    for target_name, source in plan['files'].items():
        target = build / 'inputs' / target_name
        if (target.exists() or target.is_symlink()) and (target.is_symlink() or not target.is_file()
                                                         or _sha256_file(target) != _sha256_file(source)):
            _refuse('candidate-input-conflict:%s:%s' % (name, target_name))
    selection = Path(selection_path)
    if selection.exists() or selection.is_symlink():
        try:
            installed = _json(_read_regular(selection))
        except (OSError, Refusal):
            _refuse('installed-selection-unreadable:' + name)
        if (not isinstance(installed, dict) or installed.get('manifestSha256') != manifest['releases'][name]['manifestSha256']
                or installed.get('releaseDir') != CATALOG.CATALOG[name]['releasesRoot'] + '/' + plan['releaseId']):
            _refuse('installed-release-differs:' + name)
        plan['state'] = 'installed'
    return plan


# ---- stage and switch ----------------------------------------------------------------------

def _identity(path):
    value = _json(_read_regular(path, 4096))
    if not isinstance(value, dict) or not isinstance(value.get('uid'), int) or not isinstance(value.get('gid'), int) \
            or value['uid'] <= 0 or value['gid'] <= 0:
        _refuse('builder-identity-invalid')
    return value['uid'], value['gid']


def _chown_tree(path, uid, gid):
    for directory, subdirs, files in os.walk(path):
        for item in subdirs + files:
            os.lchown(Path(directory) / item, uid, gid)
    os.lchown(path, uid, gid)


def stage_one(plan, layout, manifest, chown=True):
    """Everything comes from the private verified copy; verify the temporary tree before it is renamed."""
    name, build = plan['name'], layout[plan['name']]['buildRoot']
    uid, gid = _identity(layout[name]['identity']) if chown else (None, None)
    if not plan['releaseTarget'].exists():
        temporary = build / ('.stage-' + plan['releaseId'])
        remove_tree(temporary)
        try:
            safe_copy(plan['source'], temporary)
            if chown:
                _chown_tree(temporary, uid, gid)
            check_release_tree(temporary, manifest['releases'][name]['manifestSha256'])
            os.rename(temporary, plan['releaseTarget'])
            os.chmod(plan['releaseTarget'], 0o555)
        finally:
            remove_tree(temporary)
    for target_name, source in plan['files'].items():
        target = plan['inputs'] / target_name
        if target.exists():
            continue
        data = _read_regular(source)
        if hashlib.sha256(data).hexdigest() != plan['digests'][target_name]:
            _refuse('staged-input-differs:%s:%s' % (name, target_name))
        temporary = plan['inputs'] / ('.stage-' + target_name)
        try:
            temporary.write_bytes(data)
            os.chmod(temporary, 0o555 if target_name.endswith('.py') else 0o644)
            if chown:
                os.chown(temporary, uid, gid)
            os.rename(temporary, target)
        finally:
            if temporary.exists():
                temporary.unlink()
    if _tree(plan['releaseTarget']) != _tree(plan['source']):
        _refuse('staged-release-differs:' + name)
    for target_name, digest in plan['digests'].items():
        if _sha256_file(plan['inputs'] / target_name) != digest:
            _refuse('staged-input-differs:%s:%s' % (name, target_name))


def switch_one(plan, layout, runner=subprocess.run):
    """The installer is the only writer of live paths; it never starts a unit."""
    done = runner([sys.executable, '-I', '-B', str(layout[plan['name']]['installer'])],
                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=300)
    if done.returncode != 0:
        _refuse('installer-failed:' + plan['name'])
    return done.stdout.decode('utf8', 'replace').strip()[-400:]


# ---- orchestration -------------------------------------------------------------------------

def run(bundle, commit, digest, registration, candidate_sha256=None, stage_only=False, allow_fixture=False, layout=None,
        selections=None, runner=subprocess.run, require_root=True, chown=True, work_root='/var/lib/posta-release-staging'):
    layout = layout or default_layout()
    selections = selections or {name: record['selection'] for name, record in CATALOG.CATALOG.items()}
    if not _OID.fullmatch(commit or '') or not _HEX64.fullmatch(digest or ''):
        _refuse('usage')
    if require_root and not (sys.platform == 'linux' and os.geteuid() == 0):
        _refuse('requires-root-linux')
    root = Path(work_root)
    if not root.exists() and require_root:
        root.mkdir(mode=0o700, parents=True)
    info = os.lstat(root)
    if (not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) & 0o077
            or (require_root and info.st_uid != 0)):
        _refuse('work-root-not-private')
    private = Path(tempfile.mkdtemp(prefix='bundle-', dir=root))
    try:
        copy = private / 'tree'
        safe_copy(bundle, copy)
        manifest = load_manifest(copy, digest)
        check_tools(copy, manifest)
        check_release_trees(copy, manifest)
        report = verify_bundle(copy, commit, digest, allow_fixture, runner)
        check_control(copy, manifest)
        proof = check_registration(registration, candidate_sha256)
        blockers = check_pins(manifest, layout)
        plans = [check_state(name, _plan_one(name, copy, manifest, layout), manifest, layout, selections[name])
                 for name in CATALOG.CATALOG]
        if blockers and not stage_only:
            raise Refusal(blockers[0], blockers)
        if allow_fixture and not stage_only:
            # Production installers refuse *_FIXTURE_V1 releases; do not even stage for a switch that cannot happen.
            _refuse('fixture-bundle-cannot-switch')
        for plan in plans:
            stage_one(plan, layout, manifest, chown)
        result = {'ok': True, 'commit': report['commit'], 'tree': report['tree'], 'staged': [p['name'] for p in plans],
                  'alreadyInstalled': [p['name'] for p in plans if p['state'] == 'installed'],
                  'registeredAttempt': proof['attempt'], 'switched': [], 'blockers': blockers}
        if stage_only:
            return result
        for plan in plans:
            switch_one(plan, layout, runner)
            result['switched'].append(plan['name'])
        return result
    finally:
        remove_tree(private)


def main(argv):
    flags = {'--bundle': 'bundle', '--expect-commit': 'commit', '--expect-bundle-manifest-sha256': 'digest',
             '--registration-proof': 'registration', '--expect-candidate-sha256': 'candidate'}
    options, stage_only, allow_fixture, index = {}, False, False, 0
    try:
        while index < len(argv):
            if argv[index] == '--stage-only':
                stage_only, index = True, index + 1
            elif argv[index] == '--allow-fixture':
                allow_fixture, index = True, index + 1
            elif argv[index] in flags and index + 1 < len(argv) and flags[argv[index]] not in options:
                options[flags[argv[index]]] = argv[index + 1]
                index += 2
            else:
                _refuse('usage')
        if not {'bundle', 'commit', 'digest'} <= set(options):
            _refuse('usage')
        result = run(options['bundle'], options['commit'], options['digest'], options.get('registration'),
                     options.get('candidate'), stage_only, allow_fixture)
        code = 0
    except Refusal as error:
        result = {'ok': False, 'reason': error.code, 'blockers': error.blockers}
        code = 2 if error.code == 'usage' else 3 if error.code.startswith('blocked-') else 1
    except BaseException:
        result, code = {'ok': False, 'reason': 'unexpected'}, 1
    sys.stdout.write(json.dumps(result, sort_keys=True, separators=(',', ':')) + '\n')
    return code


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
