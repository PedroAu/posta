"""Lote E7b: orchestration logic of scripts/install-release-bundle.py (no root, no systemd)."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('e7b_orchestrator', ROOT / 'scripts/install-release-bundle.py')
ORCH = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ORCH)
CATALOG = ORCH.CATALOG
COMMIT, DIGEST = 'a' * 40, 'b' * 64
ATTEMPT = '12345678-1234-1234-1234-123456789abc'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def poke(path, text):
    os.chmod(path, 0o644)
    Path(path).write_text(text)


class Case(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='e7b-'))
        self.addCleanup(ORCH.remove_tree, self.tmp)
        self.bundle = self.tmp / 'bundle'
        self.work = self.tmp / 'work'
        self.work.mkdir(mode=0o700)
        self.layout, self.selections, self.manifest = {}, {}, {'releases': {}, 'control': {}, 'tools': {}}
        for name, record in CATALOG.CATALOG.items():
            release_id = 'sha256-' + sha(name.encode())
            release = self.bundle / 'releases' / name / release_id
            (release / 'app').mkdir(parents=True)
            body = ('x' + name).encode()
            (release / 'app/intake-bootstrap.mjs').write_bytes(body)
            os.chmod(release / 'app/intake-bootstrap.mjs', 0o444)
            rm = json.dumps({'artifacts': {'app/intake-bootstrap.mjs': {'mode': '0444', 'sha256': sha(body), 'size': len(body)}}}).encode()
            (release / 'release-manifest.json').write_bytes(rm)
            self.manifest['releases'][name] = {'releaseId': release_id, 'manifestSha256': sha(rm)}
            for relative, host in record['control'].items():
                target = self.bundle / 'control' / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text('control ' + relative)
                self.manifest['control'][relative] = {'hostPath': host, 'release': name, 'sha256': sha(target.read_bytes())}
            build = self.tmp / 'build' / name
            (build / 'releases').mkdir(parents=True)
            (build / 'inputs').mkdir()
            identity = self.tmp / ('identity-' + name)
            identity.write_text(json.dumps({'uid': 1001, 'gid': 1001}))
            self.layout[name] = {'installer': Path('/nonexistent/' + name), 'buildRoot': build, 'identity': identity}
            self.selections[name] = str(self.tmp / 'sel' / name)
        for relative in ('scripts/verify-release-commits.py', 'scripts/posta_source_stamp.py', 'scripts/posta_release_catalog.py'):
            target = self.bundle / 'tools' / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text('# tool ' + relative)
            self.manifest['tools'][relative] = sha(target.read_bytes())
        self.write_manifest()
        self.active = self.tmp / 'active.bin'
        self.active.write_bytes(b'active copy')
        self.candidate = sha(b'active copy')
        self.proof = self.tmp / (ATTEMPT + '.active.json')
        self.write_proof()
        self.calls = []

    def write_manifest(self):
        (self.bundle / 'bundle-manifest.json').write_text(json.dumps(self.manifest))

    def write_proof(self, **changes):
        record = {'protocol': 'POSTA_V0_ROLLBACK_REFERENCE_V1', 'state': 'ACTIVE_REGISTERED', 'attempt': ATTEMPT,
                  'candidateSha256': self.candidate, 'active': {'path': str(self.active), 'dev': 1, 'ino': 2}}
        record.update(changes)
        self.proof.write_text(json.dumps(record))

    def runner(self, command, **kwargs):
        self.calls.append(command)
        report = {'ok': True, 'commit': COMMIT, 'tree': 'd' * 40}
        return subprocess.CompletedProcess(command, 0, (json.dumps(report) + '\n').encode())

    def go(self, **extra):
        options = dict(stage_only=True, layout=self.layout, selections=self.selections, runner=self.runner,
                       require_root=False, chown=False, work_root=str(self.work))
        options.update(extra)
        digest = sha((self.bundle / 'bundle-manifest.json').read_bytes())
        return ORCH.run(self.bundle, COMMIT, digest, str(self.proof), self.candidate, **options)

    def refusal(self, **extra):
        with self.assertRaises(ORCH.Refusal) as caught:
            self.go(**extra)
        self.assertEqual(list(self.work.iterdir()), [], 'private copy must be removed')
        return caught.exception.code

    def release(self, name='application'):
        return self.bundle / 'releases' / name / self.manifest['releases'][name]['releaseId']


class PinsDoNotMatter(Case):
    """Neutralize the pin gate except where a test targets it."""

    def setUp(self):
        super().setUp()
        patcher = unittest.mock.patch.object(ORCH, 'check_pins', return_value=['blocked-x'])
        patcher.start()
        self.addCleanup(patcher.stop)


import unittest.mock  # noqa: E402


class VerificationTest(Case):
    def test_verifier_failure_refuses_and_stages_nothing(self):
        def failing(command, **kwargs):
            return subprocess.CompletedProcess(command, 1, b'{"ok":false,"reason":"release-differs-from-approved-bundle:x"}\n')
        self.assertEqual(self.refusal(runner=failing), 'verification-failed:release-differs-from-approved-bundle:x')
        self.assertEqual(list((self.layout['coordinator']['buildRoot'] / 'releases').iterdir()), [])

    def test_unreadable_verifier_output_refuses(self):
        self.assertEqual(self.refusal(runner=lambda c, **k: subprocess.CompletedProcess(c, 0, b'garbage')),
                         'verification-failed:unreadable')

    def test_verifier_command_uses_the_bundle_copy_with_digest(self):
        with unittest.mock.patch.object(ORCH, 'check_pins', return_value=[]):
            self.go()
        command = self.calls[0]
        self.assertEqual(command[1:3], ['-I', '-B'])
        self.assertEqual(command[3], str(ORCH.SCRIPTS / 'verify-release-commits.py'))  # this checkout's, not the bundle's
        self.assertNotEqual(command[command.index('--bundle') + 1], str(self.bundle))  # the private copy
        self.assertIn('--expect-bundle-manifest-sha256', command)
        self.assertIn(sha((self.bundle / 'bundle-manifest.json').read_bytes()), command)

    def test_wrong_manifest_digest_refuses_before_anything(self):
        with self.assertRaises(ORCH.Refusal) as caught:
            ORCH.load_manifest(self.bundle, 'e' * 64)
        self.assertEqual(caught.exception.code, 'verification-failed:approved-manifest-digest-mismatch')

    def test_bad_usage_and_root_requirement(self):
        with self.assertRaises(ORCH.Refusal) as caught:
            ORCH.run(self.bundle, 'x', DIGEST, None)
        self.assertEqual(caught.exception.code, 'usage')
        if not (sys.platform == 'linux' and os.geteuid() == 0):
            with self.assertRaises(ORCH.Refusal) as caught:
                ORCH.run(self.bundle, COMMIT, DIGEST, None)
            self.assertEqual(caught.exception.code, 'requires-root-linux')


class ControlTest(PinsDoNotMatter):
    def test_altered_control_file_refuses(self):
        relative = next(iter(self.manifest['control']))
        (self.bundle / 'control' / relative).write_text('tampered')
        self.assertEqual(self.refusal(), 'control-digest-mismatch:' + relative)

    def test_control_set_must_equal_catalog(self):
        relative = next(iter(self.manifest['control']))
        del self.manifest['control'][relative]
        self.write_manifest()
        self.assertEqual(self.refusal(), 'control-set-differs-from-catalog')


class RegistrationTest(PinsDoNotMatter):
    def test_missing_argument_missing_file_and_invalid_record(self):
        with self.assertRaises(ORCH.Refusal) as caught:
            ORCH.check_registration(None, self.candidate)
        self.assertEqual(caught.exception.code, 'registration-proof-required')
        self.proof.unlink()
        self.assertEqual(self.refusal(), 'registration-proof-missing')
        self.proof.write_text(json.dumps({'state': 'ACTIVE_REGISTERED'}))
        self.assertEqual(self.refusal(), 'registration-proof-invalid')
        self.write_proof(state='PRE')
        self.assertEqual(self.refusal(), 'registration-proof-invalid')

    def test_forged_records_refuse(self):
        self.write_proof(candidateSha256='9' * 64)
        self.assertEqual(self.refusal(), 'registration-candidate-differs-from-approved')
        self.write_proof(attempt='99999999-1234-1234-1234-123456789abc')
        self.assertEqual(self.refusal(), 'registration-proof-name-mismatch')
        for bad in ('relative/active', '/opt/posta/../etc/passwd', '/opt//posta/x', '/opt/posta/./x', '/opt/posta/x/'):
            self.write_proof(active={'path': bad})
            self.assertEqual(self.refusal(), 'registration-active-path-invalid', bad)
        self.write_proof(extra=1)
        self.assertEqual(self.refusal(), 'registration-proof-invalid')

    def test_active_copy_must_exist_and_match(self):
        self.write_proof()
        self.active.write_bytes(b'something else')
        self.assertEqual(self.refusal(), 'registration-active-copy-divergent')
        self.active.unlink()
        self.assertEqual(self.refusal(), 'registration-active-copy-unreadable')

    def test_candidate_digest_argument_is_required(self):
        with self.assertRaises(ORCH.Refusal) as caught:
            ORCH.check_registration(str(self.proof), None)
        self.assertEqual(caught.exception.code, 'registration-candidate-digest-required')

    def test_symlinked_proof_is_not_followed(self):
        link = self.tmp / (ATTEMPT + '.link')
        link.symlink_to(self.proof)
        with self.assertRaises(ORCH.Refusal):
            ORCH.check_registration(str(link), self.candidate)

    def test_valid_proof_returns_attempt(self):
        self.assertEqual(ORCH.check_registration(str(self.proof), self.candidate)['attempt'], ATTEMPT)

    def test_missing_proof_blocks_even_when_nothing_else_is_wrong(self):
        self.proof.unlink()
        self.assertEqual(self.refusal(stage_only=False), 'registration-proof-missing')
        self.assertEqual(list((self.layout['coordinator']['buildRoot'] / 'releases').iterdir()), [])


class PinsTest(Case):
    def manifest_for(self, **overrides):
        return {'control': {rel: dict(rec, sha256=overrides.get(rel, rec['sha256'])) for rel, rec in self.manifest['control'].items()}}

    def layout_real(self):
        return ORCH.default_layout()

    def test_known_gaps_are_blockers_with_their_codes(self):
        # Random control digests match no pin: the two documented gaps must still surface as blockers
        # and every other mismatch as a pin refusal.
        with self.assertRaises(ORCH.Refusal) as caught:
            ORCH.check_pins(self.manifest_for(), self.layout_real())
        self.assertTrue(caught.exception.code.startswith('pin-mismatch:'))

    def test_gaps_listed_when_other_pins_match(self):
        shared = (ROOT / 'scripts/install-intake-coordinator-release.py').read_text()
        control = {}
        import re
        launcher = re.findall(r'^EXPECTED_LAUNCHER_SHA256\s*=\s*"([0-9a-f]{64})"', shared, re.M)[0]
        for name, record in CATALOG.CATALOG.items():
            installer = (ROOT / 'scripts' / ORCH._FIXED[name][0]).read_text()
            for relative in record['control']:
                if relative.endswith('pair_peer.py'):
                    digest = re.findall(r"INSTALL.EXPECTED_PEER_SHA256 = '([0-9a-f]{64})'", installer)[0]
                elif relative.endswith('.py'):
                    digest = launcher if name == 'coordinator' else re.findall(r"INSTALL.EXPECTED_LAUNCHER_SHA256 = '([0-9a-f]{64})'", installer)[0]
                elif relative.endswith('.service'):
                    digest = 'f' * 64 if name == 'coordinator' else re.findall(r"INSTALL.EXPECTED_UNIT_SHA256 = '([0-9a-f]{64})'", installer)[0]
                else:
                    digest = re.findall(r"EXPECTED_SOCKET_SHA256 = '([0-9a-f]{64})'", installer)[0]
                control[relative] = {'sha256': digest}
        blockers = ORCH.check_pins({'control': control}, self.layout_real())
        self.assertEqual(blockers, ['blocked-coordinator-unit-policies-9-11-fixture-marker-only'])
        self.assertEqual(ORCH.CATALOG.CATALOG['owner-ses']['packager'], 'scripts/package-owner-ses-inert-release.py')
        self.assertEqual(ORCH._FIXED['owner-ses'][0], 'install-owner-ses-inert-release.py')
        self.assertIn('scripts/posta-owner-ses-supervised-openat.py', ORCH.CATALOG.CATALOG['owner-ses']['control'])
        self.assertIn('scripts/posta_owner_ses_pair_peer.py', ORCH.CATALOG.CATALOG['owner-ses']['control'])
        self.assertNotIn('scripts/posta-owner-ses-openat.py', ORCH.CATALOG.CATALOG['owner-ses']['control'])
        # The inert sender's pins are checked like every other release: a divergent digest refuses.
        for relative, kind in (('scripts/posta-owner-ses-supervised-openat.py', 'launcher'),
                               ('infra/aws/candidates/owner-ses-inert/posta-owner-ses.service', 'unit'),
                               ('scripts/posta_owner_ses_pair_peer.py', 'peer')):
            changed = {key: dict(value) for key, value in control.items()}
            changed[relative]['sha256'] = '0' * 64
            with self.assertRaises(ORCH.Refusal) as caught:
                ORCH.check_pins({'control': changed}, self.layout_real())
            self.assertEqual(caught.exception.code, 'pin-mismatch:owner-ses:' + kind)
        # A catalog record with a second launcher or unit is ambiguous and refuses.
        for extra in ('scripts/extra-openat.py', 'infra/aws/extra.service'):
            record = dict(ORCH.CATALOG.CATALOG['owner-ses'])
            record['control'] = tuple(record['control']) + (extra,)
            ambiguous = dict(control, **{extra: {'sha256': '1' * 64}})
            with unittest.mock.patch.dict(ORCH.CATALOG.CATALOG, {'owner-ses': record}):
                with self.assertRaises(ORCH.Refusal) as caught:
                    ORCH.check_pins({'control': ambiguous}, self.layout_real())
            self.assertEqual(str(caught.exception), 'catalog-ambiguous:owner-ses')

    def test_blockers_refuse_a_full_run_with_exit_code_3_and_stage_nothing(self):
        with unittest.mock.patch.object(ORCH, 'check_pins', return_value=['blocked-a', 'blocked-b']):
            with self.assertRaises(ORCH.Refusal) as caught:
                self.go(stage_only=False)
            self.assertEqual(caught.exception.blockers, ['blocked-a', 'blocked-b'])
            self.assertEqual(list((self.layout['coordinator']['buildRoot'] / 'releases').iterdir()), [])


class StageTest(PinsDoNotMatter):
    def test_stage_only_positions_everything_and_reports_blockers_without_switching(self):
        result = self.go()
        self.assertEqual(result['staged'], list(CATALOG.CATALOG))
        self.assertEqual(result['switched'], [])
        self.assertEqual(result['blockers'], ['blocked-x'])
        coordinator = self.layout['coordinator']['buildRoot']
        self.assertEqual([p.name for p in (coordinator / 'releases').iterdir()], [self.manifest['releases']['coordinator']['releaseId']])
        self.assertEqual(sorted(p.name for p in (coordinator / 'inputs').iterdir()),
                         ['posta-intake-coordinator-openat.py', 'posta-intake-coordinator.service'])
        receiver = sorted(p.name for p in (self.layout['receiver']['buildRoot'] / 'inputs').iterdir())
        self.assertEqual(receiver, ['posta-operational-receiver-openat.py', 'posta-receiver.service', 'posta-receiver.socket'])
        self.assertEqual(self.calls.__len__(), 1)  # only the verifier ran: no installer

    def test_rerun_is_idempotent(self):
        self.go()
        before = {name: ORCH._tree(self.layout[name]['buildRoot']) for name in CATALOG.CATALOG}
        self.assertEqual(self.go()['staged'], list(CATALOG.CATALOG))
        self.assertEqual(before, {name: ORCH._tree(self.layout[name]['buildRoot']) for name in CATALOG.CATALOG})

    def test_altered_candidate_release_refuses(self):
        self.go()
        release = self.layout['application']['buildRoot'] / 'releases' / self.manifest['releases']['application']['releaseId']
        os.chmod(release / 'app', 0o755)
        poke(release / 'app/intake-bootstrap.mjs', 'tampered')
        self.assertEqual(self.refusal(), 'candidate-release-altered:application')

    def test_foreign_candidate_and_input_conflict_refuse(self):
        (self.layout['diagnostics']['buildRoot'] / 'releases/sha256-other').mkdir()
        self.assertEqual(self.refusal(), 'candidate-dir-conflict:diagnostics')
        shutil.rmtree(self.layout['diagnostics']['buildRoot'] / 'releases/sha256-other')
        (self.layout['receiver']['buildRoot'] / 'inputs/posta-receiver.service').write_text('other')
        self.assertEqual(self.refusal(), 'candidate-input-conflict:receiver:posta-receiver.service')

    def test_missing_candidate_root_is_not_created(self):
        shutil.rmtree(self.layout['owner-ses']['buildRoot'] / 'inputs')
        self.assertEqual(self.refusal(), 'candidate-root-missing:owner-ses')
        self.assertFalse((self.layout['owner-ses']['buildRoot'] / 'inputs').exists())

    def test_existing_selection_of_another_release_refuses_and_is_untouched(self):
        selection = Path(self.selections['application'])
        selection.parent.mkdir(parents=True)
        original = json.dumps({'manifestSha256': 'e' * 64, 'releaseDir': '/opt/posta/releases/x/sha256-old'})
        selection.write_text(original)
        self.assertEqual(self.refusal(), 'installed-release-differs:application')
        self.assertEqual(selection.read_text(), original)

    def test_existing_selection_of_same_release_is_reported_installed(self):
        name = 'application'
        selection = Path(self.selections[name])
        selection.parent.mkdir(parents=True)
        selection.write_text(json.dumps({'manifestSha256': self.manifest['releases'][name]['manifestSha256'],
                                         'releaseDir': CATALOG.CATALOG[name]['releasesRoot'] + '/' + self.manifest['releases'][name]['releaseId']}))
        self.assertEqual(self.go()['alreadyInstalled'], [name])

    def test_release_dir_must_match_exactly_not_by_suffix(self):
        name = 'application'
        selection = Path(self.selections[name])
        selection.parent.mkdir(parents=True)
        selection.write_text(json.dumps({'manifestSha256': self.manifest['releases'][name]['manifestSha256'],
                                         'releaseDir': '/elsewhere/' + self.manifest['releases'][name]['releaseId']}))
        self.assertEqual(self.refusal(), 'installed-release-differs:application')


class SwitchTest(Case):
    def test_fixture_bundle_never_switches(self):
        with unittest.mock.patch.object(ORCH, 'check_pins', return_value=[]):
            self.assertEqual(self.refusal(stage_only=False, allow_fixture=True), 'fixture-bundle-cannot-switch')
        self.assertEqual(list((self.layout['coordinator']['buildRoot'] / 'releases').iterdir()), [])

    def test_installers_run_in_catalog_order_without_systemctl(self):
        ran = []

        def runner(command, **kwargs):
            if 'verify-release-commits.py' in command[3]:
                return self.runner(command)
            ran.append(command[3])
            return subprocess.CompletedProcess(command, 0, b'{}\n')
        for name in self.layout:
            self.layout[name]['installer'] = Path('/x/' + name)
        with unittest.mock.patch.object(ORCH, 'check_pins', return_value=[]):
            result = self.go(stage_only=False, runner=runner)
        self.assertEqual(ran, ['/x/' + name for name in CATALOG.CATALOG])
        self.assertEqual(result['switched'], list(CATALOG.CATALOG))
        self.assertFalse(any('systemctl' in part for command in self.calls + ran for part in command))

    def test_installer_failure_stops_the_chain(self):
        ran = []

        def runner(command, **kwargs):
            if 'verify-release-commits.py' in command[3]:
                return self.runner(command)
            ran.append(command[3])
            return subprocess.CompletedProcess(command, 1 if command[3].endswith('application') else 0, b'')
        for name in self.layout:
            self.layout[name]['installer'] = Path('/x/' + name)
        with unittest.mock.patch.object(ORCH, 'check_pins', return_value=[]):
            self.assertEqual(self.refusal(stage_only=False, runner=runner), 'installer-failed:application')
        self.assertEqual(ran, ['/x/coordinator', '/x/application'])


class TrustTest(PinsDoNotMatter):
    def test_lying_verifier_in_the_bundle_is_not_trusted_and_not_run(self):
        poke(self.bundle / 'tools/scripts/verify-release-commits.py', 'import sys; print(\'{"ok":true}\'); sys.exit(0)')
        self.assertEqual(self.refusal(), 'tools-digest-mismatch:scripts/verify-release-commits.py')
        self.assertEqual(self.calls, [])

    def test_tampered_release_tree_refuses_before_the_verifier(self):
        poke(self.release() / 'app/intake-bootstrap.mjs', 'tampered')
        self.assertEqual(self.refusal(), 'release-tree-artifact-mismatch:app/intake-bootstrap.mjs')
        self.assertEqual(self.calls, [])

    def test_extra_missing_and_wrong_mode_release_files_refuse(self):
        (self.release() / 'app/extra.mjs').write_text('x')
        self.assertEqual(self.refusal(), 'release-tree-unexpected:app/extra.mjs')
        (self.release() / 'app/extra.mjs').unlink()
        os.chmod(self.release() / 'app/intake-bootstrap.mjs', 0o755)
        self.assertEqual(self.refusal(), 'release-tree-artifact-mismatch:app/intake-bootstrap.mjs')

    def test_manifest_release_id_is_validated(self):
        for bad in ('sha256-xyz', '../x', 'sha256-' + 'A' * 64, 5):
            self.manifest['releases']['application']['releaseId'] = bad
            self.write_manifest()
            self.assertEqual(self.refusal(), 'bundle-manifest-malformed')

    def test_swap_after_verification_cannot_change_what_is_staged(self):
        original = (self.release() / 'app/intake-bootstrap.mjs').read_bytes()

        def swapping(command, **kwargs):
            poke(self.release() / 'app/intake-bootstrap.mjs', 'swapped after verify')
            poke(self.bundle / 'control' / next(iter(self.manifest['control'])), 'swapped control')
            return self.runner(command)
        self.go(runner=swapping)
        staged = self.layout['application']['buildRoot'] / 'releases' / self.manifest['releases']['application']['releaseId']
        self.assertEqual((staged / 'app/intake-bootstrap.mjs').read_bytes(), original)
        inputs = sorted((self.layout['coordinator']['buildRoot'] / 'inputs').iterdir())
        self.assertTrue(all(b'swapped' not in item.read_bytes() for item in inputs))

    def test_symlink_in_bundle_refuses_and_is_not_followed(self):
        outside = self.tmp / 'outside'
        outside.write_text('secret')
        (self.release() / 'app/link.mjs').symlink_to(outside)
        self.assertTrue(self.refusal().startswith('bundle-unsupported-file-type:'))

    def test_fifo_and_setuid_refuse(self):
        os.mkfifo(self.release() / 'app/fifo')
        self.assertTrue(self.refusal().startswith('bundle-unsupported-file-type:'))
        os.unlink(self.release() / 'app/fifo')
        os.chmod(self.release() / 'app/intake-bootstrap.mjs', 0o4755)
        self.assertTrue(self.refusal().startswith('bundle-special-mode:'))
        os.chmod(self.release() / 'app/intake-bootstrap.mjs', 0o2755)
        self.assertTrue(self.refusal().startswith('bundle-special-mode:'))

    def test_group_world_writable_modes_are_normalized(self):
        os.chmod(self.release() / 'app/intake-bootstrap.mjs', 0o666)
        copy = self.tmp / 'copy'
        ORCH.safe_copy(self.bundle, copy)
        info = (copy / 'releases/application' / self.manifest['releases']['application']['releaseId'] / 'app/intake-bootstrap.mjs').stat()
        self.assertEqual(info.st_mode & 0o7777, 0o444)

    def test_bad_stage_tree_is_never_renamed_into_the_candidate_dir(self):
        real = ORCH.check_release_tree

        def guard(path, digest):
            if '.stage-' in str(path):
                raise ORCH.Refusal('staged-tree-bad')
            return real(path, digest)
        with unittest.mock.patch.object(ORCH, 'check_release_tree', guard):
            self.assertEqual(self.refusal(), 'staged-tree-bad')
        build = self.layout['coordinator']['buildRoot']
        self.assertEqual(list((build / 'releases').iterdir()), [])
        self.assertEqual(list((build / 'inputs').iterdir()), [])

    def test_work_root_must_be_private(self):
        os.chmod(self.work, 0o755)
        self.assertEqual(self.refusal(), 'work-root-not-private')


class RealPinsStageTest(Case):
    """Lote S1: the bundle carries the repository's own control files, checked against the real installers."""

    def setUp(self):
        super().setUp()
        for name, record in CATALOG.CATALOG.items():
            self.layout[name]['installer'] = ORCH.default_layout()[name]['installer']
            for relative in record['control']:
                target = self.bundle / 'control' / relative
                target.write_bytes((ROOT / relative).read_bytes())
                self.manifest['control'][relative]['sha256'] = sha(target.read_bytes())
        self.write_manifest()

    def test_stage_only_stages_the_inert_sender_with_launcher_unit_and_peer(self):
        result = self.go()
        self.assertEqual(result['staged'], list(CATALOG.CATALOG))
        self.assertEqual(result['blockers'], ['blocked-coordinator-unit-policies-9-11-fixture-marker-only'])
        inputs = self.layout['owner-ses']['buildRoot'] / 'inputs'
        self.assertEqual(sorted(p.name for p in inputs.iterdir()),
                         ['posta-owner-ses-supervised-openat.py', 'posta-owner-ses.service', 'posta_owner_ses_pair_peer.py'])
        self.assertEqual(oct((inputs / 'posta_owner_ses_pair_peer.py').stat().st_mode & 0o777), '0o555')
        self.assertEqual([p.name for p in (self.layout['owner-ses']['buildRoot'] / 'releases').iterdir()],
                         [self.manifest['releases']['owner-ses']['releaseId']])

    def test_full_run_refuses_with_the_coordinator_gap_only_and_stages_nothing(self):
        with self.assertRaises(ORCH.Refusal) as caught:
            self.go(stage_only=False)
        self.assertEqual(caught.exception.blockers, ['blocked-coordinator-unit-policies-9-11-fixture-marker-only'])
        self.assertTrue(caught.exception.code.startswith('blocked-'))
        self.assertEqual(list((self.layout['owner-ses']['buildRoot'] / 'inputs').iterdir()), [])

    def test_the_unsupervised_sender_pair_is_no_longer_accepted_for_owner_ses(self):
        control = {rel: {'sha256': sha((ROOT / rel).read_bytes())}
                   for record in CATALOG.CATALOG.values() for rel in record['control']}
        for relative, source in (('scripts/posta-owner-ses-supervised-openat.py', 'scripts/posta-owner-ses-openat.py'),
                                 ('infra/aws/candidates/owner-ses-inert/posta-owner-ses.service',
                                  'infra/aws/candidates/owner-ses/posta-owner-ses.service')):
            changed = dict(control)
            changed[relative] = {'sha256': sha((ROOT / source).read_bytes())}
            with self.assertRaises(ORCH.Refusal) as caught:
                ORCH.check_pins({'control': changed}, ORCH.default_layout())
            self.assertEqual(caught.exception.code, 'pin-mismatch:owner-ses:' + ('launcher' if source.endswith('.py') else 'unit'))


class MainTest(unittest.TestCase):
    def test_exit_codes(self):
        import io
        from contextlib import redirect_stdout
        for argv, expected in ((['--bogus'], 2), ([], 2)):
            with redirect_stdout(io.StringIO()):
                self.assertEqual(ORCH.main(argv), expected)
        with redirect_stdout(io.StringIO()) as out:
            code = ORCH.main(['--bundle', '/nonexistent', '--expect-commit', COMMIT, '--expect-bundle-manifest-sha256', DIGEST])
        self.assertEqual(code, 1)
        self.assertFalse(json.loads(out.getvalue())['ok'])


if __name__ == '__main__':
    unittest.main()
