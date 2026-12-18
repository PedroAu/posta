#!/usr/bin/python3
"""Build every policy 11 release from a clean checkout of one exact commit (lote E7).

Usage:
  build-release-bundle.py --commit SHA|REF --output NEWDIR --node-modules DIR
        [--repo DIR] [--mode fixture|production] [--node FILE] [--tar FILE] [--work-root DIR]

* Refuses a dirty working tree in --repo, clones the commit into a private
  directory, verifies the clone is clean at exactly that commit and runs the
  checkout's own packagers there, so each release records the commit and tree
  hash (posta_source_stamp) inside its measured bootstrap artifact.
* mode=fixture (lab only) uses the packagers' test builders and needs --node;
  its releases carry the *_FIXTURE_V1 protocol and are refused by the host
  verifier. mode=production calls the real build_candidate() and therefore must
  run as the builder on a Linux builder host with the fixed inputs staged.
* Output is deterministic: no timestamps, no host paths. The bundle manifest
  digest (and the optional tar digest) is the single value CI approves.
Starts no service, uses no network, never pushes.
"""
import contextlib
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import stat
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = Path(__file__).resolve().parent


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


STAMP = _load('posta_source_stamp_bundle', SCRIPTS / 'posta_source_stamp.py')
CATALOG = _load('posta_release_catalog_bundle', SCRIPTS / 'posta_release_catalog.py')
VERIFY = _load('posta_verify_release_commits_bundle', SCRIPTS / 'verify-release-commits.py')


class BundleError(RuntimeError):
    pass


def _fail(reason):
    raise BundleError(reason)


def _sha256_file(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def _canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')


def _force_remove(path):
    path = Path(path)
    if not path.exists() and not path.is_symlink():
        return
    for directory, subdirs, files in os.walk(path):
        if not os.path.islink(directory):
            os.chmod(directory, 0o700)
    shutil.rmtree(path, ignore_errors=True)


@contextlib.contextmanager
def _environment(values):
    saved = {key: os.environ.get(key) for key in values}
    os.environ.update(values)
    try:
        yield
    finally:
        for key, value in saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


def clone_exact(repo, commit, destination):
    """Clone ``repo`` and detach at ``commit``; return the verified state."""
    destination = Path(destination)
    parent = destination.parent
    STAMP.git(parent, 'clone', '--quiet', '--no-local', '--no-checkout', str(repo), str(destination),
              safe=(parent, repo))
    STAMP.git(destination, 'checkout', '--quiet', '--detach', commit)
    state = STAMP.source_state(destination)
    if state['commit'] != commit:
        _fail('clone-not-at-requested-commit')
    return state


def _fixture_inputs(work, node_source):
    node = work / 'node'
    shutil.copyfile(node_source, node)
    os.chmod(node, 0o555)
    trust = work / 'trust.json'
    trust.write_bytes(_canonical({'major': 22, 'protocol': 'POSTA_INTAKE_NODE22_RUNTIME_TRUST_V1',
                                  'sha256': [_sha256_file(node)], 'version': 1}))
    os.chmod(trust, 0o444)
    return node, trust


def check_inputs(meta, clone, node_modules):
    """Every esbuild input must be a file of the clone or of the pinned node_modules.

    Inside the clone the later clean-tree check proves it equals the commit. Anything else
    (for example a stale ../server on the builder) refuses. Returns {path: sha256} for the
    node_modules files that were bundled.
    """
    if not isinstance(meta, dict) or not isinstance(meta.get('inputs'), dict):
        _fail('metafile-malformed')
    clone, node_modules = Path(clone).resolve(), Path(node_modules).resolve()
    used = {}
    tracked = set(STAMP.git(clone, 'ls-files', '-z').decode('utf8').split('\0'))
    for name in meta['inputs']:
        if not isinstance(name, str) or ':' in name:
            _fail('input-not-a-file:' + str(name))
        path = Path(os.path.realpath(clone / name))
        if node_modules in path.parents:
            used[path.relative_to(node_modules).as_posix()] = _sha256_file(path)
        elif clone in path.parents and (clone / '.git') not in path.parents:
            if path.relative_to(clone).as_posix() not in tracked:
                _fail('input-not-tracked:' + name)
        else:
            _fail('input-outside-commit:' + name)
    return used


def _guard_inputs(builder, clone, node_modules, used):
    original = builder._bundle_entry

    def guarded(entry, expected_owner, workspace):
        result = original(entry, expected_owner, workspace)
        meta = json.loads((Path(workspace) / 'bundle-metafile.json').read_bytes().decode('utf8'))
        used.update(check_inputs(meta, clone, node_modules))
        return result

    builder._bundle_entry = guarded


def _build_release(name, clone, state, mode, work, fixture, node_modules, used):
    record = CATALOG.CATALOG[name]
    module = _load('posta_bundle_packager_' + name.replace('-', '_'), clone / record['packager'])
    builder = getattr(module, 'BUILD', module)
    entry = clone / record['entry']
    if not entry.is_file():
        _fail('entry-missing:' + name)
    _guard_inputs(builder, clone, node_modules, used)
    if mode == 'fixture':
        out = work / 'build' / name
        out.mkdir(parents=True, mode=0o700)
        with _environment({'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'}):
            result = builder.build_candidate_test_fixture(
                out, fixture[0], entry, fixture[1], os.geteuid(), source_stamp=state)
    else:
        # Bundle from the clone itself: esbuild resolves ../server from the entry's directory,
        # so nothing staged on the builder is ever read.
        builder.SOURCE_BUNDLE = entry
        result = builder.build_candidate()
    return Path(result['releaseDir']), result


def check_lock(clone, node_modules):
    """node_modules/.package-lock.json must be a subset of the commit's package-lock.json."""
    hidden = Path(node_modules) / '.package-lock.json'
    if not hidden.is_file():
        _fail('node-modules-lock-missing')
    try:
        installed = json.loads(hidden.read_bytes())['packages']
        committed = json.loads((Path(clone) / 'package-lock.json').read_bytes())['packages']
    except (KeyError, ValueError, OSError):
        _fail('lock-unreadable')
    for key, record in installed.items():
        wanted = committed.get(key)
        if not isinstance(wanted, dict) or any(wanted.get(field) != record.get(field)
                                               for field in ('version', 'resolved', 'integrity')):
            _fail('node-modules-differs-from-commit-lock:' + key)
    return _sha256_file(hidden)


def build_bundle(repo, ref, output, node_modules, mode='fixture', node=None, tar_path=None, work_root=None):
    # The packagers accept only 0600/0644 esbuild outputs: pin the umask so the caller's cannot matter.
    previous = os.umask(0o022)
    try:
        return _build_bundle(repo, ref, output, node_modules, mode, node, tar_path, work_root)
    finally:
        os.umask(previous)


def _build_bundle(repo, ref, output, node_modules, mode, node, tar_path, work_root):
    repo, output, node_modules = Path(repo).resolve(), Path(output), Path(node_modules).resolve()
    if mode not in ('fixture', 'production') or (mode == 'fixture' and node is None):
        _fail('usage')
    if output.exists():
        _fail('output-exists')
    if not STAMP.tree_is_clean(repo):
        _fail('dirty-source-tree')
    commit = STAMP.git(repo, 'rev-parse', '--verify', ref + '^{commit}').decode('ascii').strip()
    if len(ref) == 40 and ref != commit:
        _fail('commit-mismatch')
    if not (node_modules / 'esbuild/bin/esbuild').is_file():
        _fail('node-modules-without-esbuild')
    # The packagers refuse any group/world-writable ancestor (e.g. /tmp): pass a private --work-root there.
    work = Path(tempfile.mkdtemp(prefix='posta-release-bundle-', dir=work_root))
    try:
        os.chmod(work, 0o700)
        clone = work / 'src'
        state = clone_exact(repo, commit, clone)
        lock_sha = check_lock(clone, node_modules)
        (clone / 'node_modules').symlink_to(node_modules)
        (clone / '.git/info/exclude').write_text('node_modules\n')
        for name, record in CATALOG.CATALOG.items():
            if not (clone / record['entry']).is_file():
                _fail('entry-missing:' + name)
            os.chmod(clone / record['entry'], 0o444)
            # git tracks only the exec bit, so 0444 is not a modification; check it directly.
            tracked = STAMP.git(clone, 'ls-files', '-s', '--', record['entry']).split(b' ', 1)[0]
            if tracked != b'100644' or stat.S_IMODE((clone / record['entry']).stat().st_mode) != 0o444:
                _fail('entry-mode:' + name)
        fixture = _fixture_inputs(work, node) if mode == 'fixture' else None
        staged, releases, used = {}, {}, {}
        for name in CATALOG.CATALOG:
            release_dir, _result = _build_release(name, clone, state, mode, work, fixture, node_modules, used)
            found = VERIFY.inspect_release(release_dir.parent, (release_dir.name,), os.geteuid())
            if (found['commit'], found['tree']) != (state['commit'], state['tree']):
                _fail('release-stamp-differs-from-commit:' + name)
            staged[name] = release_dir
            releases[name] = {'releaseId': found['releaseId'], 'manifestSha256': found['manifestSha256']}
        if not STAMP.tree_is_clean(clone) or STAMP.source_state(clone, require_clean=False) != state:
            _fail('checkout-changed-during-build')
        control = {}
        for name, record in CATALOG.CATALOG.items():
            for relative, host in sorted(record['control'].items()):
                control[relative] = {'hostPath': host, 'release': name,
                                     'sha256': _sha256_file(clone / relative)}
        output.mkdir()
        os.chmod(output, 0o755)
        # The host verifier ships inside the approved tar, never from /opt/posta/app (legacy).
        tools = {}
        for relative in ('scripts/verify-release-commits.py', 'scripts/posta_source_stamp.py', 'scripts/posta_release_catalog.py'):
            target = output / 'tools' / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(clone / relative, target)
            os.chmod(target, 0o555)
            tools[relative] = _sha256_file(target)
        for name, release_dir in staged.items():
            target = output / 'releases' / name
            target.mkdir(parents=True)
            shutil.copytree(release_dir, target / release_dir.name, symlinks=False)
        for relative in control:
            target = output / 'control' / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(clone / relative, target)
            os.chmod(target, 0o555 if relative.endswith('.py') else 0o644)
        manifest = {
            'protocol': CATALOG.BUNDLE_PROTOCOL, 'version': 1, 'policy': CATALOG.POLICY, 'mode': mode,
            'source': state, 'nodeModulesLockSha256': lock_sha,
            'nodeModulesInputs': dict(sorted(used.items())),
            'releases': releases, 'control': control, 'tools': tools,
        }
        manifest_path = output / 'bundle-manifest.json'
        manifest_path.write_bytes(_canonical(manifest))
        os.chmod(manifest_path, 0o444)
        verified = VERIFY.verify_bundle(output, None, state['commit'], allow_fixture=(mode == 'fixture'))
        summary = {'bundleManifestSha256': verified['bundleManifestSha256'], 'commit': state['commit'],
                   'tree': state['tree'], 'mode': mode, 'releases': {k: v['manifestSha256'] for k, v in releases.items()}}
        if tar_path is not None:
            summary['tarSha256'] = write_tar(output, tar_path)
        return summary
    except BaseException:
        _force_remove(output)
        raise
    finally:
        _force_remove(work)


def write_tar(source, tar_path):
    """Deterministic tar: sorted, mtime 0, uid/gid 0, no names, GNU format, modes normalized (umask independent)."""
    source, tar_path = Path(source), Path(tar_path)
    if tar_path.exists():
        _fail('tar-exists')
    entries = []
    for directory, subdirs, files in os.walk(source):
        subdirs.sort()
        for item in sorted(subdirs) + sorted(files):
            entries.append(Path(directory) / item)
    with tarfile.open(tar_path, 'w', format=tarfile.GNU_FORMAT) as archive:
        archive.pax_headers = {}
        for path in sorted(entries, key=lambda item: item.relative_to(source).as_posix()):
            info = path.lstat()
            member = tarfile.TarInfo(path.relative_to(source).as_posix())
            member.mtime, member.uid, member.gid, member.uname, member.gname = 0, 0, 0, '', ''
            # Modes are normalized so the digest never depends on the builder's umask.
            if stat.S_ISDIR(info.st_mode):
                member.mode = 0o755 if info.st_mode & 0o200 else 0o555
                member.type = tarfile.DIRTYPE
                archive.addfile(member)
            elif stat.S_ISREG(info.st_mode):
                member.mode = 0o555 if info.st_mode & 0o111 else 0o444
                member.size = info.st_size
                with open(path, 'rb') as handle:
                    archive.addfile(member, handle)
            else:
                _fail('unexpected-file-type')
    return _sha256_file(tar_path)


def main(argv):
    options = {'repo': str(ROOT), 'mode': 'fixture'}
    flags = {'--commit': 'commit', '--output': 'output', '--node-modules': 'node_modules', '--repo': 'repo',
             '--mode': 'mode', '--node': 'node', '--tar': 'tar', '--work-root': 'work_root'}
    index = 0
    try:
        while index < len(argv):
            if argv[index] not in flags or index + 1 >= len(argv):
                _fail('usage')
            options[flags[argv[index]]] = argv[index + 1]
            index += 2
        if not {'commit', 'output', 'node_modules'} <= set(options):
            _fail('usage')
        result = build_bundle(options['repo'], options['commit'], options['output'], options['node_modules'],
                              options['mode'], options.get('node'), options.get('tar'), options.get('work_root'))
        code = 0
    except (BundleError, STAMP.StampError, VERIFY.Refusal) as error:
        result, code = {'ok': False, 'reason': str(error)}, 1
    except BaseException:
        if os.environ.get('POSTA_BUNDLE_DEBUG') == '1':
            import traceback
            traceback.print_exc()
        result, code = {'ok': False, 'reason': 'unexpected'}, 1
    sys.stdout.write(json.dumps(result, sort_keys=True, separators=(',', ':')) + '\n')
    return code


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
