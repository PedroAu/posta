"""Lote E7: source commit stamp, host-side commit verifier and bundle step."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


STAMP = load('e7_stamp_test', 'scripts/posta_source_stamp.py')
VERIFY = load('e7_verify_test', 'scripts/verify-release-commits.py')
BUNDLE = load('e7_bundle_test', 'scripts/build-release-bundle.py')
PACKAGER = load('e7_packager_test', 'scripts/package-intake-coordinator-release.py')
CATALOG = VERIFY.CATALOG

COMMIT_A, TREE_A = 'a' * 40, 'b' * 40
COMMIT_B, TREE_B = 'c' * 40, 'd' * 40


def sha(value):
    return hashlib.sha256(value).hexdigest()


def git(directory, *arguments):
    environment = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM='1')
    return subprocess.run(['git', '-C', str(directory), '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
                           *arguments], check=True, stdout=subprocess.PIPE, env=environment).stdout.decode().strip()


def make_repo(directory):
    git(directory, 'init', '-q')
    (Path(directory) / 'file.txt').write_text('one\n')
    git(directory, 'add', '.')
    git(directory, 'commit', '-q', '-m', 'one')


class StampFormatTest(unittest.TestCase):
    def test_round_trip_and_unstamped(self):
        base = b'const a=1;\n'
        stamped = STAMP.stamp_bootstrap(base, {'commit': COMMIT_A, 'tree': TREE_A})
        self.assertEqual(stamped, base + b'// POSTA_SOURCE_STAMP_V1 commit=' + COMMIT_A.encode() + b' tree=' + TREE_A.encode() + b'\n')
        self.assertEqual(STAMP.extract(stamped), {'commit': COMMIT_A, 'tree': TREE_A})
        self.assertIsNone(STAMP.extract(base))

    def test_malformed_duplicate_or_misplaced_stamps_are_never_read_as_unstamped(self):
        good = STAMP.render(COMMIT_A, TREE_A)
        for value in (
            good + good,                                   # duplicate
            good + b'const a=1;\n',                        # not the final line
            b'// POSTA_SOURCE_STAMP_V1 commit=zz tree=yy\n',  # malformed
            good[:-1],                                     # no newline
            b'a\x0b' + good,                               # splitlines() would see a line break here
            b'a\x0c' + good,
            good.strip(),                                  # nothing before the stamp
            b'x=1;// POSTA_SOURCE_STAMP_V1 commit=' + COMMIT_A.encode() + b' tree=' + TREE_A.encode() + b'\n',
        ):
            with self.subTest(value=value), self.assertRaises(STAMP.StampError):
                STAMP.extract(value)
        with self.assertRaises(STAMP.StampError):
            STAMP.stamp_bootstrap(good, {'commit': COMMIT_A, 'tree': TREE_A})
        with self.assertRaises(STAMP.StampError):
            STAMP.render('short', TREE_A)


class GitStateTest(unittest.TestCase):
    def test_clean_state_matches_git_and_dirty_trees_refuse(self):
        with tempfile.TemporaryDirectory() as raw:
            make_repo(raw)
            state = STAMP.source_state(raw)
            self.assertEqual(state, {'commit': git(raw, 'rev-parse', 'HEAD'), 'tree': git(raw, 'rev-parse', 'HEAD^{tree}')})
            (Path(raw) / 'file.txt').write_text('changed\n')
            with self.assertRaises(STAMP.StampError):
                STAMP.source_state(raw)
            git(raw, 'checkout', '--', 'file.txt')
            (Path(raw) / 'stray.txt').write_text('x\n')
            with self.assertRaises(STAMP.StampError):
                STAMP.source_state(raw)
            self.assertEqual(STAMP.source_state(raw, require_clean=False)['commit'], state['commit'])

    def test_non_git_directory_refuses(self):
        with tempfile.TemporaryDirectory() as raw, self.assertRaises(STAMP.StampError):
            STAMP.source_state(raw)


class FixturePackagerTest(unittest.TestCase):
    """The real fixture packager, with and without a stamp."""

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='posta-e7-pkg-')).resolve()
        self.patch = mock.patch.dict(os.environ, {'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'})
        self.patch.start()
        node = self.root / 'node'
        node.write_bytes(b'synthetic-node-22\n')
        os.chmod(node, 0o555)
        bundle = self.root / 'bundle.mjs'
        bundle.write_text('globalThis.__POSTA_CLOSED__ = true;\n')
        os.chmod(bundle, 0o444)
        trust = self.root / 'trust.json'
        trust.write_bytes(PACKAGER._canonical({'version': 1, 'protocol': PACKAGER.TRUST_PROTOCOL, 'major': 22, 'sha256': [sha(node.read_bytes())]}))
        os.chmod(trust, 0o444)
        self.node, self.bundle, self.trust = node, bundle, trust

    def tearDown(self):
        self.patch.stop()
        BUNDLE._force_remove(self.root)

    def build(self, name, stamp):
        out = self.root / name
        out.mkdir(mode=0o700)
        return PACKAGER.build_candidate_test_fixture(out, self.node, self.bundle, self.trust, os.geteuid(), source_stamp=stamp)

    def test_stamp_changes_digest_and_is_read_back_through_the_manifest(self):
        plain = self.build('plain', None)
        stamped = self.build('stamped', {'commit': COMMIT_A, 'tree': TREE_A})
        other = self.build('other', {'commit': COMMIT_B, 'tree': TREE_A})
        self.assertEqual(len({plain['releaseId'], stamped['releaseId'], other['releaseId']}), 3)
        found = VERIFY.inspect_release(Path(stamped['releaseDir']).parent, (Path(stamped['releaseDir']).name,), os.geteuid())
        self.assertEqual((found['commit'], found['tree'], found['fixtureOnly']), (COMMIT_A, TREE_A, True))
        with self.assertRaises(VERIFY.Refusal) as caught:
            VERIFY.inspect_release(Path(plain['releaseDir']).parent, (Path(plain['releaseDir']).name,), os.geteuid())
        self.assertEqual(str(caught.exception), 'unstamped-release')

    def test_unstamped_fixture_is_byte_identical_to_the_legacy_bootstrap(self):
        plain = self.build('plain', None)
        release = Path(plain['releaseDir'])
        self.assertEqual((release / 'app/intake-bootstrap.mjs').read_bytes(), PACKAGER._bootstrap_source())

    def test_same_commit_twice_gives_identical_release_ids(self):
        state = {'commit': COMMIT_A, 'tree': TREE_A}
        self.assertEqual(self.build('one', state)['releaseId'], self.build('two', state)['releaseId'])

    def test_tampered_bootstrap_after_install_is_refused(self):
        built = self.build('stamped', {'commit': COMMIT_A, 'tree': TREE_A})
        target = Path(built['releaseDir']) / 'app/intake-bootstrap.mjs'
        os.chmod(target.parent, 0o700)
        os.chmod(target, 0o600)
        target.write_bytes(STAMP.render(COMMIT_B, TREE_B))
        os.chmod(target, 0o444)
        with self.assertRaises(VERIFY.Refusal) as caught:
            VERIFY.inspect_release(Path(built['releaseDir']).parent, (Path(built['releaseDir']).name,), os.geteuid())
        self.assertEqual(str(caught.exception), 'bootstrap-digest-mismatch')

    def test_production_build_refuses_without_a_clean_git_tree(self):
        with mock.patch.object(PACKAGER.SOURCE_STAMP, 'source_state', side_effect=PACKAGER.SOURCE_STAMP.StampError('x')), \
                mock.patch.object(PACKAGER, '_assert_production_build_context'), \
                mock.patch.object(PACKAGER, '_read_regular', return_value=b'n'), \
                mock.patch.object(PACKAGER, '_strict_trust', create=True), \
                mock.patch.object(PACKAGER, 'OUTPUT_ROOT', self.root), \
                mock.patch.object(PACKAGER, '_bundle_entry', return_value=(b'b', b'l')):
            # _read_fixed_root_owned is also used for trust; make the trust hash match the node bytes.
            def reader(path, *_):
                return b'', ({'uid': 1, 'gid': 1} if 'identity' in str(path) else {'sha256': [sha(b'n')]})
            with mock.patch.object(PACKAGER, '_read_fixed_root_owned', side_effect=reader):
                with self.assertRaises(RuntimeError) as caught:
                    PACKAGER.build_candidate()
        self.assertEqual(str(caught.exception), 'intake coordinator release unavailable')


def synthetic_release(directory, commit, tree, *, protocol='POSTA_INTAKE_RELEASE_V1', stamped=True):
    bootstrap = b'const a=1;\n' + (STAMP.render(commit, tree) if stamped else b'')
    manifest = {'artifacts': {'app/intake-bootstrap.mjs': {'mode': '0444', 'sha256': sha(bootstrap), 'size': len(bootstrap)}},
                'protocol': protocol, 'version': 1}
    raw = (json.dumps(manifest, sort_keys=True, separators=(',', ':')) + '\n').encode()
    release = Path(directory) / ('sha256-' + sha(raw))
    (release / 'app').mkdir(parents=True, exist_ok=True)
    (release / 'release-manifest.json').write_bytes(raw)
    (release / 'app/intake-bootstrap.mjs').write_bytes(bootstrap)
    return release, sha(raw)


class InertSenderCatalogTest(unittest.TestCase):
    """Lote S1: policy 11 selects the INERT sender, built by its own strict packager."""

    def test_catalog_points_at_the_inert_packager_launcher_unit_and_peer(self):
        record = CATALOG.CATALOG['owner-ses']
        self.assertEqual(record['packager'], 'scripts/package-owner-ses-inert-release.py')
        self.assertEqual(record['entry'], 'scripts/posta-operational-owner-ses-inert.mjs')
        self.assertEqual(sorted(record['control'].values()), [
            '/etc/systemd/system/posta-owner-ses.service',
            '/opt/posta/libexec/posta-owner-ses-supervised-openat.py',
            '/opt/posta/libexec/posta_owner_ses_pair_peer.py'])
        for name, item in CATALOG.CATALOG.items():
            for relative in (item['packager'], item['entry'], *item['control']):
                self.assertTrue((ROOT / relative).is_file(), name + ':' + relative)

    def test_fixture_release_carries_the_inert_entry_and_the_stamp(self):
        root = Path(tempfile.mkdtemp(prefix='posta-s1-pkg-')).resolve()
        self.addCleanup(BUNDLE._force_remove, root)
        patch = mock.patch.dict(os.environ, {'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'})
        patch.start()
        self.addCleanup(patch.stop)
        packager = load('s1_inert_packager', 'scripts/package-owner-ses-inert-release.py').BUILD
        node = root / 'node'
        node.write_bytes(b'synthetic-node-22\n')
        os.chmod(node, 0o555)
        entry = root / 'entry.mjs'
        shutil.copyfile(ROOT / CATALOG.CATALOG['owner-ses']['entry'], entry)
        os.chmod(entry, 0o444)
        trust = root / 'trust.json'
        trust.write_bytes(packager._canonical({'version': 1, 'protocol': packager.TRUST_PROTOCOL, 'major': 22,
                                               'sha256': [sha(node.read_bytes())]}))
        os.chmod(trust, 0o444)
        out = root / 'out'
        out.mkdir(mode=0o700)
        built = packager.build_candidate_test_fixture(out, node, entry, trust, os.geteuid(),
                                                      source_stamp={'commit': COMMIT_A, 'tree': TREE_A})
        release = Path(built['releaseDir'])
        self.assertIn(b'"ownerSes":"inert"', (release / 'app/intake-coordinator-context.mjs').read_bytes())
        self.assertEqual((release / 'app/intake-loader.mjs').read_bytes(), packager._loader_source(()))
        self.assertEqual(json.loads((release / 'release-manifest.json').read_bytes())['protocol'],
                         'POSTA_OWNER_SES_RELEASE_FIXTURE_V1')
        found = VERIFY.inspect_release(release.parent, (release.name,), os.geteuid())
        self.assertEqual((found['commit'], found['tree']), (COMMIT_A, TREE_A))


class HostVerifierTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='posta-e7-host-')).resolve()
        self.owner = os.geteuid()

    def tearDown(self):
        BUNDLE._force_remove(self.root)

    def install(self, name, commit, tree, **options):
        entry = CATALOG.CATALOG[name]
        parent = Path(str(self.root) + entry['releasesRoot'])
        parent.mkdir(parents=True, exist_ok=True)
        _release, digest = synthetic_release(parent, commit, tree, **options)
        selection = Path(str(self.root) + entry['selection'])
        selection.parent.mkdir(parents=True, exist_ok=True)
        selection.write_text(json.dumps({'manifestSha256': digest, 'releaseDir': entry['releasesRoot'] + '/sha256-' + digest}))
        return digest

    def install_all(self, **options):
        for name in CATALOG.CATALOG:
            self.install(name, COMMIT_A, TREE_A, **options)

    def verify(self, **options):
        return VERIFY.verify_installed(str(self.root), self.owner, **options)

    def refusal(self, **options):
        with self.assertRaises(VERIFY.Refusal) as caught:
            self.verify(**options)
        return str(caught.exception)

    def test_consistent_install_reports_the_commit_of_every_release(self):
        self.install_all()
        report = self.verify(expect_commit=COMMIT_A)
        self.assertEqual((report['ok'], report['commit'], report['tree']), (True, COMMIT_A, TREE_A))
        self.assertEqual(set(report['releases']), set(CATALOG.CATALOG))
        self.assertTrue(all(item['commit'] == COMMIT_A for item in report['releases'].values()))

    def test_refuses_mismatch_between_releases_and_against_expected(self):
        self.install_all()
        self.install('receiver', COMMIT_B, TREE_B)
        self.assertEqual(self.refusal(), 'commit-mismatch-between-releases')
        self.install_all()
        self.assertEqual(self.refusal(expect_commit=COMMIT_B), 'commit-differs-from-expected')

    def test_refuses_tree_mismatch_with_same_commit(self):
        self.install_all()
        self.install('owner-ses', COMMIT_A, TREE_B)
        self.assertEqual(self.refusal(), 'commit-mismatch-between-releases')

    def test_refuses_unstamped_release_missing_selection_and_wrong_release_dir(self):
        self.install_all()
        self.install('application', COMMIT_A, TREE_A, stamped=False)
        self.assertEqual(self.refusal(), 'unstamped-release')
        self.install_all()
        Path(str(self.root) + CATALOG.CATALOG['diagnostics']['selection']).unlink()
        self.assertTrue(self.refusal().startswith('unreadable:'))
        self.install_all()
        selection = Path(str(self.root) + CATALOG.CATALOG['coordinator']['selection'])
        value = json.loads(selection.read_text())
        value['releaseDir'] = '/elsewhere'
        selection.write_text(json.dumps(value))
        self.assertEqual(self.refusal(), 'selection-release-dir')

    def test_fixture_releases_are_refused_unless_allowed(self):
        self.install_all(protocol='POSTA_INTAKE_RELEASE_FIXTURE_V1')
        self.assertEqual(self.refusal(), 'fixture-release-refused')
        self.assertTrue(self.verify(allow_fixture=True)['ok'])

    def test_world_writable_manifest_is_refused(self):
        self.install_all()
        selection = Path(str(self.root) + CATALOG.CATALOG['receiver']['selection'])
        os.chmod(selection, 0o666)
        self.assertTrue(self.refusal().startswith('unprotected:'))

    def test_cli_exit_codes_and_no_path_leak(self):
        self.install_all()
        script = str(ROOT / 'scripts/verify-release-commits.py')
        ok = subprocess.run(['python3', '-B', script, '--prefix', str(self.root), '--owner-uid', str(self.owner), '--expect-commit', COMMIT_A],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual((ok.returncode, json.loads(ok.stdout)['commit']), (0, COMMIT_A))
        bad = subprocess.run(['python3', '-B', script, '--prefix', str(self.root), '--owner-uid', str(self.owner), '--expect-commit', COMMIT_B],
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual((bad.returncode, json.loads(bad.stdout)), (1, {'ok': False, 'reason': 'commit-differs-from-expected'}))
        usage = subprocess.run(['python3', '-B', script, '--bogus'], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual((usage.returncode, json.loads(usage.stdout)['reason']), (1, 'usage'))


    def test_approved_bundle_manifest_binds_installed_releases(self):
        self.install_all()
        manifest = {'protocol': CATALOG.BUNDLE_PROTOCOL, 'source': {'commit': COMMIT_A, 'tree': TREE_A}, 'releases': {}}
        for name in CATALOG.CATALOG:
            selection = json.loads(Path(str(self.root) + CATALOG.CATALOG[name]['selection']).read_text())
            manifest['releases'][name] = {'manifestSha256': selection['manifestSha256']}
        raw = json.dumps(manifest, sort_keys=True).encode()
        self.assertTrue(self.verify(approved=(raw, sha(raw)))['ok'])
        with self.assertRaises(VERIFY.Refusal) as caught:
            self.verify(approved=(raw, '0' * 64))
        self.assertEqual(str(caught.exception), 'approved-manifest-digest-mismatch')
        manifest['releases']['receiver'] = {'manifestSha256': '1' * 64}
        raw = json.dumps(manifest, sort_keys=True).encode()
        with self.assertRaises(VERIFY.Refusal) as caught:
            self.verify(approved=(raw, sha(raw)))
        self.assertEqual(str(caught.exception), 'release-differs-from-approved-bundle:receiver')

    def test_release_id_must_be_a_sha256_name(self):
        for bad in ('sha256-' + 'A' * 64, 'sha256-short', '..'):
            with self.subTest(bad=bad), self.assertRaises(VERIFY.Refusal) as caught:
                VERIFY.inspect_release(self.root, (bad,), None)
            self.assertEqual(str(caught.exception), 'release-id-malformed')

    def test_symlinked_intermediate_directory_is_refused(self):
        self.install_all()
        real = Path(str(self.root) + '/opt/posta/releases/operational-receiver')
        moved = real.with_name('moved')
        real.rename(moved)
        real.symlink_to(moved)
        self.assertTrue(self.refusal().startswith('unreadable:'))

    def test_writable_directory_below_root_is_refused(self):
        self.install_all()
        os.chmod(Path(str(self.root) + '/etc/posta/intake'), 0o777)
        self.assertTrue(self.refusal().startswith('unprotected-directory:'))



class BundleStepTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='posta-e7-bundle-')).resolve()
        self.repo = self.root / 'repo'
        self.repo.mkdir()
        make_repo(self.repo)
        (self.root / 'nm/esbuild/bin').mkdir(parents=True)
        (self.root / 'nm/esbuild/bin/esbuild').write_text('#!/bin/sh\n')
        pkg = {'version': '1.0.0', 'resolved': 'https://example.invalid/e.tgz', 'integrity': 'sha512-x'}
        (self.root / 'nm/.package-lock.json').write_text(json.dumps({'packages': {'node_modules/esbuild': pkg}}))
        (self.repo / 'package-lock.json').write_text(json.dumps({'packages': {'': {}, 'node_modules/esbuild': pkg}}))
        for record in CATALOG.CATALOG.values():
            (self.repo / record['entry']).parent.mkdir(parents=True, exist_ok=True)
            (self.repo / record['entry']).write_text('// entry\n')
        git(self.repo, 'add', '.')
        git(self.repo, 'commit', '-q', '-m', 'entries')

    def tearDown(self):
        BUNDLE._force_remove(self.root)

    def build(self, ref, **options):
        return BUNDLE.build_bundle(self.repo, ref, self.root / 'out', self.root / 'nm', node=self.root / 'nope', **options)

    def test_dirty_tree_is_refused_before_anything_is_written(self):
        (self.repo / 'file.txt').write_text('dirty\n')
        with self.assertRaises(BUNDLE.BundleError) as caught:
            self.build('HEAD')
        self.assertEqual(str(caught.exception), 'dirty-source-tree')
        self.assertFalse((self.root / 'out').exists())
        git(self.repo, 'checkout', '--', 'file.txt')
        (self.repo / 'untracked.txt').write_text('x\n')
        with self.assertRaises(BUNDLE.BundleError):
            self.build('HEAD')

    def test_existing_output_unknown_commit_and_missing_esbuild_are_refused(self):
        (self.root / 'out').mkdir()
        with self.assertRaises(BUNDLE.BundleError):
            self.build('HEAD')
        (self.root / 'out').rmdir()
        with self.assertRaises(BUNDLE.STAMP.StampError):
            self.build('f' * 40)
        shutil.rmtree(self.root / 'nm/esbuild')
        with self.assertRaises(BUNDLE.BundleError) as caught:
            self.build('HEAD')
        self.assertEqual(str(caught.exception), 'node-modules-without-esbuild')

    def test_clone_exact_checks_out_the_requested_commit_only(self):
        first = git(self.repo, 'rev-parse', 'HEAD')
        (self.repo / 'file.txt').write_text('two\n')
        git(self.repo, 'commit', '-qam', 'two')
        state = BUNDLE.clone_exact(self.repo, first, self.root / 'clone')
        self.assertEqual(state['commit'], first)
        self.assertEqual((self.root / 'clone/file.txt').read_text(), 'one\n')
        self.assertEqual(state['tree'], git(self.repo, 'rev-parse', first + '^{tree}'))

    def test_failure_after_clone_leaves_no_output(self):
        with mock.patch.object(BUNDLE, '_build_release', side_effect=BUNDLE.BundleError('boom')), \
                mock.patch.object(BUNDLE, '_fixture_inputs', return_value=(None, None)):
            with self.assertRaises(BUNDLE.BundleError) as caught:
                self.build('HEAD', mode='fixture')
        self.assertEqual(str(caught.exception), 'boom')
        self.assertFalse((self.root / 'out').exists())

    def test_commit_without_a_catalog_entry_is_refused(self):
        git(self.repo, 'rm', '-q', CATALOG.CATALOG['receiver']['entry'])
        git(self.repo, 'commit', '-q', '-m', 'drop entry')
        with self.assertRaises(BUNDLE.BundleError) as caught:
            self.build('HEAD', mode='fixture')
        self.assertTrue(str(caught.exception).startswith('entry-missing:'))
        self.assertFalse((self.root / 'out').exists())

    def test_tar_digest_does_not_depend_on_umask(self):
        digests = set()
        old = os.umask(0o022)
        try:
            for index, mask in enumerate((0o022, 0o002, 0o077, 0o027)):
                os.umask(mask)
                source = self.root / ('tree%d' % index)
                (source / 'releases/x').mkdir(parents=True)
                (source / 'releases/x/f').write_text('x')
                (source / 'run.py').write_text('y')
                os.chmod(source / 'run.py', 0o755 if index % 2 else 0o555)  # exec bit kept, exact bits ignored
                digests.add(BUNDLE.write_tar(source, self.root / ('t%d.tar' % index)))
        finally:
            os.umask(old)
        self.assertEqual(len(digests), 1)

    def test_check_inputs_accepts_only_tracked_clone_files_and_pinned_node_modules(self):
        clone = self.root / 'clone'
        BUNDLE.clone_exact(self.repo, git(self.repo, 'rev-parse', 'HEAD'), clone)
        (clone / 'node_modules').symlink_to(self.root / 'nm')
        (self.root / 'nm/dep.js').write_text('dep')
        used = BUNDLE.check_inputs({'inputs': {'file.txt': {}, 'node_modules/dep.js': {}}}, clone, self.root / 'nm')
        self.assertEqual(used, {'dep.js': sha(b'dep')})
        (clone / 'stray.mjs').write_text('x')
        outside = self.root / 'outside.mjs'
        outside.write_text('x')
        for name in ('stray.mjs', '../outside.mjs', str(outside), 'data:text/javascript,1'):
            with self.subTest(name=name), self.assertRaises(BUNDLE.BundleError):
                BUNDLE.check_inputs({'inputs': {name: {}}}, clone, self.root / 'nm')

    def test_lock_must_exist_and_match_the_commit(self):
        clone = self.root / 'clone2'
        BUNDLE.clone_exact(self.repo, git(self.repo, 'rev-parse', 'HEAD'), clone)
        self.assertEqual(len(BUNDLE.check_lock(clone, self.root / 'nm')), 64)
        installed = json.loads((self.root / 'nm/.package-lock.json').read_text())
        installed['packages']['node_modules/esbuild']['version'] = '9.9.9'
        (self.root / 'nm/.package-lock.json').write_text(json.dumps(installed))
        with self.assertRaises(BUNDLE.BundleError) as caught:
            BUNDLE.check_lock(clone, self.root / 'nm')
        self.assertTrue(str(caught.exception).startswith('node-modules-differs-from-commit-lock'))
        (self.root / 'nm/.package-lock.json').unlink()
        with self.assertRaises(BUNDLE.BundleError) as caught:
            BUNDLE.check_lock(clone, self.root / 'nm')
        self.assertEqual(str(caught.exception), 'node-modules-lock-missing')

    def test_tar_is_deterministic_and_order_independent_of_mtime(self):
        source = self.root / 'tree'
        (source / 'b').mkdir(parents=True)
        (source / 'b/f').write_text('x')
        (source / 'a').write_text('y')
        os.chmod(source / 'a', 0o444)
        first = BUNDLE.write_tar(source, self.root / '1.tar')
        os.utime(source / 'a', (1, 1))
        os.utime(source / 'b/f', (99999, 99999))
        second = BUNDLE.write_tar(source, self.root / '2.tar')
        self.assertEqual(first, second)
        with self.assertRaises(BUNDLE.BundleError):
            BUNDLE.write_tar(source, self.root / '2.tar')


if __name__ == '__main__':
    unittest.main()
