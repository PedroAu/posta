#!/usr/bin/python3
"""Report which source commit each installed or bundled release was built from (lote E7).

Read-only. Starts nothing, writes nothing, needs no network. For every policy 11
release it reads the selection (host) or the bundle manifest (staging), checks
the release manifest digest, reads the stamped bootstrap artifact through the
manifest digest and extracts the commit SHA and tree hash. It exits 0 only when
every release is stamped and all stamps are identical (and equal to
--expect-commit when given). Any disagreement, missing stamp or malformed
input is a refusal. It does not replace the launcher/supervisor release checks;
it adds the missing answer to "which commit is this".
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import sys

ROOT = Path(__file__).resolve().parents[1]


def _load(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


STAMP = _load('posta_source_stamp_verify', 'scripts/posta_source_stamp.py')
CATALOG = _load('posta_release_catalog_verify', 'scripts/posta_release_catalog.py')
_HEX64 = re.compile(r'[0-9a-f]{64}')
_OID = re.compile(r'[0-9a-f]{40}')


class Refusal(RuntimeError):
    """Carries a fixed reason code; never echoes file contents."""


def _refuse(reason):
    raise Refusal(reason)


def _pairs(items):
    result = {}
    for key, value in items:
        if key in result:
            _refuse('duplicate-json-key')
        result[key] = value
    return result


_DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_PART = re.compile(r'[A-Za-z0-9._-]+')
_RELEASE_ID = re.compile(r'sha256-[0-9a-f]{64}')


def _read(root, parts, limit, owner):
    """Read root/parts[0]/.../parts[-1], opening every component with O_NOFOLLOW.

    ``root`` is the operator-supplied start ('/' on the host, the prefix or the
    bundle directory in the lab) and is opened normally. Each directory below it
    must be owned by ``owner`` (when given) and not group/world writable.
    """
    if not parts or any(not isinstance(part, str) or part in ('.', '..') or not _PART.fullmatch(part) for part in parts):
        _refuse('bad-path')
    label = parts[-1]
    try:
        fd = os.open(str(root) or '/', _DIR)
    except OSError:
        try:
            fd = os.open(str(root), os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        except OSError:
            _refuse('unreadable:' + label)
    try:
        for part in parts[:-1]:
            try:
                child = os.open(part, _DIR, dir_fd=fd)
            except OSError:
                _refuse('unreadable:' + label)
            os.close(fd)
            fd = child
            info = os.fstat(fd)
            if (owner is not None and info.st_uid != owner) or info.st_mode & 0o022:
                _refuse('unprotected-directory:' + part)
        try:
            leaf = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=fd)
        except OSError:
            _refuse('unreadable:' + label)
    finally:
        os.close(fd)
    try:
        info = os.fstat(leaf)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit
                or (owner is not None and info.st_uid != owner) or info.st_mode & 0o022):
            _refuse('unprotected:' + label)
        value = b''
        while len(value) < info.st_size:
            chunk = os.read(leaf, info.st_size - len(value))
            if not chunk:
                _refuse('short-read')
            value += chunk
        return value
    finally:
        os.close(leaf)


def _json(raw):
    try:
        value = json.loads(raw.decode('ascii'), object_pairs_hook=_pairs)
    except Refusal:
        raise
    except Exception:
        _refuse('malformed-json')
    if not isinstance(value, dict):
        _refuse('malformed-json')
    return value


def inspect_release(root, parts, owner):
    """Return the stamp bound by the release directory root/parts (last part = release id)."""
    parts = tuple(parts)
    if not parts or not _RELEASE_ID.fullmatch(parts[-1]):
        _refuse('release-id-malformed')
    manifest_raw = _read(root, parts + (CATALOG.MANIFEST,), 65536, owner)
    manifest_sha = hashlib.sha256(manifest_raw).hexdigest()
    if parts[-1] != 'sha256-' + manifest_sha:
        _refuse('release-id-mismatch')
    manifest = _json(manifest_raw)
    artifacts = manifest.get('artifacts')
    record = artifacts.get(CATALOG.STAMPED_ARTIFACT) if isinstance(artifacts, dict) else None
    if not isinstance(record, dict) or not isinstance(record.get('sha256'), str) or not _HEX64.fullmatch(record['sha256']):
        _refuse('manifest-without-bootstrap')
    bootstrap = _read(root, parts + tuple(CATALOG.STAMPED_ARTIFACT.split('/')), 65536, owner)
    if hashlib.sha256(bootstrap).hexdigest() != record['sha256'] or len(bootstrap) != record.get('size'):
        _refuse('bootstrap-digest-mismatch')
    try:
        stamp = STAMP.extract(bootstrap)
    except STAMP.StampError:
        _refuse('malformed-stamp')
    if stamp is None:
        _refuse('unstamped-release')
    protocol = manifest.get('protocol')
    return {'releaseId': parts[-1], 'manifestSha256': manifest_sha,
            'fixtureOnly': isinstance(protocol, str) and protocol.endswith('_FIXTURE_V1'),
            'commit': stamp['commit'], 'tree': stamp['tree']}


def _split(path):
    if not isinstance(path, str) or not path.startswith('/'):
        _refuse('bad-path')
    return tuple(path[1:].split('/'))


def inspect_selected(name, prefix, owner):
    entry = CATALOG.CATALOG[name]
    root = prefix or '/'
    selection = _json(_read(root, _split(entry['selection']), 4096, owner))
    digest = selection.get('manifestSha256')
    if not isinstance(digest, str) or not _HEX64.fullmatch(digest):
        _refuse('selection-malformed')
    if selection.get('releaseDir') != entry['releasesRoot'] + '/sha256-' + digest:
        _refuse('selection-release-dir')
    found = inspect_release(root, _split(selection['releaseDir']), owner)
    if found['manifestSha256'] != digest:
        _refuse('selection-manifest-mismatch')
    return found


def _combine(found, expect_commit, allow_fixture=False):
    if not allow_fixture and any(item['fixtureOnly'] for item in found.values()):
        _refuse('fixture-release-refused')
    commits = {item['commit'] for item in found.values()}
    trees = {item['tree'] for item in found.values()}
    if len(commits) != 1 or len(trees) != 1:
        _refuse('commit-mismatch-between-releases')
    commit, tree = commits.pop(), trees.pop()
    if expect_commit is not None and commit != expect_commit:
        _refuse('commit-differs-from-expected')
    return {'ok': True, 'commit': commit, 'tree': tree, 'policy': CATALOG.POLICY, 'releases': found}


def _approved(raw, digest):
    """Parse the CI-approved bundle manifest, bound to the digest the operator approved."""
    if hashlib.sha256(raw).hexdigest() != digest:
        _refuse('approved-manifest-digest-mismatch')
    manifest = _json(raw)
    releases, source = manifest.get('releases'), manifest.get('source')
    if (manifest.get('protocol') != CATALOG.BUNDLE_PROTOCOL or not isinstance(releases, dict)
            or tuple(sorted(releases)) != tuple(sorted(CATALOG.CATALOG)) or not isinstance(source, dict)):
        _refuse('bundle-manifest-malformed')
    return manifest


def _check_approved(found, approved):
    source = approved['source']
    for name, item in found.items():
        record = approved['releases'][name]
        if not isinstance(record, dict) or item['manifestSha256'] != record.get('manifestSha256'):
            _refuse('release-differs-from-approved-bundle:' + name)
        if (item['commit'], item['tree']) != (source.get('commit'), source.get('tree')):
            _refuse('stamp-differs-from-approved-bundle:' + name)


def verify_installed(prefix='', owner=0, expect_commit=None, allow_fixture=False, approved=None):
    """``approved`` = (raw bundle manifest bytes, expected sha256). Without it the
    stamps are only self-consistent, not bound to what CI approved."""
    found = {name: inspect_selected(name, prefix, owner) for name in CATALOG.CATALOG}
    if approved is not None:
        _check_approved(found, _approved(*approved))
    return _combine(found, expect_commit, allow_fixture)


def verify_bundle(bundle_dir, owner=None, expect_commit=None, allow_fixture=False, expect_manifest_sha256=None):
    bundle_dir = Path(bundle_dir)
    raw = _read(bundle_dir, ('bundle-manifest.json',), 1024 * 1024, owner)
    if expect_manifest_sha256 is not None and hashlib.sha256(raw).hexdigest() != expect_manifest_sha256:
        _refuse('approved-manifest-digest-mismatch')
    manifest = _json(raw)
    if (manifest.get('protocol') != CATALOG.BUNDLE_PROTOCOL or manifest.get('policy') != CATALOG.POLICY
            or not isinstance(manifest.get('releases'), dict)
            or tuple(sorted(manifest['releases'])) != tuple(sorted(CATALOG.CATALOG))):
        _refuse('bundle-manifest-malformed')
    source = manifest.get('source')
    if (not isinstance(source, dict) or set(source) != {'commit', 'tree'}
            or not all(isinstance(source[key], str) and _OID.fullmatch(source[key]) for key in source)):
        _refuse('bundle-manifest-malformed')
    found = {}
    for name, record in manifest['releases'].items():
        if not isinstance(record, dict) or not isinstance(record.get('releaseId'), str):
            _refuse('bundle-manifest-malformed')
        found[name] = inspect_release(bundle_dir, ('releases', name, record['releaseId']), owner)
        if found[name]['manifestSha256'] != record.get('manifestSha256'):
            _refuse('bundle-release-digest-mismatch')
        if (found[name]['commit'], found[name]['tree']) != (source['commit'], source['tree']):
            _refuse('bundle-stamp-differs-from-manifest')
    if manifest.get('mode') not in ('production', 'fixture') or (manifest['mode'] == 'fixture') != any(
            item['fixtureOnly'] for item in found.values()):
        _refuse('bundle-mode-mismatch')
    result = _combine(found, expect_commit, allow_fixture)
    result['bundleManifestSha256'] = hashlib.sha256(raw).hexdigest()
    return result


def _arguments(argv):
    options = {'prefix': '', 'owner': 0, 'expect': None, 'bundle': None, 'fixture': False,
              'manifest': None, 'manifest_sha': None}
    index = 0
    while index < len(argv):
        flag = argv[index]
        if flag == '--allow-fixture':
            options['fixture'] = True
            index += 1
            continue
        if flag not in ('--prefix', '--owner-uid', '--expect-commit', '--bundle', '--bundle-manifest',
                        '--expect-bundle-manifest-sha256') or index + 1 >= len(argv):
            _refuse('usage')
        value = argv[index + 1]
        if flag == '--prefix':
            options['prefix'] = value
        elif flag == '--owner-uid':
            if not value.isdigit():
                _refuse('usage')
            options['owner'] = int(value)
        elif flag == '--expect-commit':
            if not _OID.fullmatch(value):
                _refuse('usage')
            options['expect'] = value
        elif flag == '--bundle-manifest':
            options['manifest'] = value
        elif flag == '--expect-bundle-manifest-sha256':
            if not _HEX64.fullmatch(value):
                _refuse('usage')
            options['manifest_sha'] = value
        else:
            options['bundle'] = value
        index += 2
    return options


def main(argv):
    try:
        options = _arguments(argv)
        if options['bundle'] is not None:
            owner = options['owner'] if '--owner-uid' in argv else None
            result = verify_bundle(options['bundle'], owner, options['expect'], options['fixture'], options['manifest_sha'])
        else:
            approved = None
            if options['manifest'] is not None or options['manifest_sha'] is not None:
                if options['manifest'] is None or options['manifest_sha'] is None:
                    _refuse('usage')
                manifest_path = Path(options['manifest']).resolve()
                approved = (_read(manifest_path.parent, (manifest_path.name,), 1024 * 1024, None), options['manifest_sha'])
            result = verify_installed(options['prefix'], options['owner'], options['expect'], options['fixture'], approved)
        code = 0
    except Refusal as error:
        result, code = {'ok': False, 'reason': str(error)}, 1
    except BaseException:
        result, code = {'ok': False, 'reason': 'unexpected'}, 1
    sys.stdout.write(json.dumps(result, sort_keys=True, separators=(',', ':')) + '\n')
    return code


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
