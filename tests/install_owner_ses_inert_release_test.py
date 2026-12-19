"""Lote S1: the inert owner SES sender installer pins its own supervised launcher, unit and FD34 peer."""
import hashlib
import importlib.util
import os
from pathlib import Path
import shutil
import stat
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
LAUNCHER = ROOT / 'scripts/posta-owner-ses-supervised-openat.py'
UNIT = ROOT / 'infra/aws/candidates/owner-ses-inert/posta-owner-ses.service'
PEER = ROOT / 'scripts/posta_owner_ses_pair_peer.py'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


WRAPPER = load('s1_inert_installer', ROOT / 'scripts/install-owner-ses-inert-release.py')
INSTALL = WRAPPER.INSTALL


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


class PinsTest(unittest.TestCase):
    def test_pins_are_the_digests_of_the_files_in_the_repository(self):
        self.assertEqual(INSTALL.EXPECTED_LAUNCHER_SHA256, sha(LAUNCHER))
        self.assertEqual(INSTALL.EXPECTED_UNIT_SHA256, sha(UNIT))
        self.assertEqual(INSTALL.EXPECTED_PEER_SHA256, sha(PEER))

    def test_the_check_is_a_strict_own_pins_function_with_the_shared_arity(self):
        check = INSTALL._assert_production_control_plane
        self.assertIs(check, WRAPPER._assert_inert_control_plane)
        self.assertNotEqual(check.__module__, INSTALL.__name__)
        for flag in (False, True):
            check(LAUNCHER.read_bytes(), UNIT.read_bytes(), flag)
        check(LAUNCHER.read_bytes(), UNIT.read_bytes())

    def test_unsupervised_launcher_and_every_foreign_unit_or_launcher_are_refused(self):
        check = INSTALL._assert_production_control_plane
        launcher, unit = LAUNCHER.read_bytes(), UNIT.read_bytes()
        launchers = [path for path in (ROOT / 'scripts').glob('*.py')
                     if path != LAUNCHER and ('openat' in path.name)]
        units = [path for path in (ROOT / 'infra').rglob('*.service') if path != UNIT]
        self.assertTrue(any(path.name == 'posta-owner-ses-openat.py' for path in launchers))
        self.assertTrue(any(path.parent.name == 'owner-ses' for path in units))
        for flag in (False, True):
            for path in launchers:
                with self.subTest(launcher=path.name, flag=flag), self.assertRaises(RuntimeError):
                    check(path.read_bytes(), unit, flag)
            for path in units:
                with self.subTest(unit=str(path.relative_to(ROOT)), flag=flag), self.assertRaises(RuntimeError):
                    check(launcher, path.read_bytes(), flag)
            with self.assertRaises(RuntimeError):
                check(unit, launcher, flag)
            with self.assertRaises(RuntimeError):
                check(launcher + b'\n', unit, flag)
            with self.assertRaises(RuntimeError):
                check(launcher, unit + b'\n', flag)
        # The shared installer's own fixture-only digest never widens this installer.
        fixture = INSTALL.FIXTURE_ONLY_INGRESS_PROOF_UNIT_SHA256
        self.assertNotEqual(fixture, INSTALL.EXPECTED_UNIT_SHA256)

    def test_installer_is_bound_to_the_supervised_service_paths_and_selection(self):
        self.assertEqual(INSTALL.FIXED_LAUNCHER, Path('/opt/posta/libexec/posta-owner-ses-supervised-openat.py'))
        self.assertEqual(INSTALL.FIXED_UNIT, Path('/etc/systemd/system/posta-owner-ses.service'))
        self.assertEqual(INSTALL.RELEASES_ROOT, Path('/opt/posta/releases/operational-owner-ses'))
        self.assertEqual(INSTALL.SELECTION, Path('/etc/posta/intake/posta-owner-ses-release-selection.json'))
        self.assertEqual(INSTALL.CANDIDATE_LAUNCHER.name, 'posta-owner-ses-supervised-openat.py')
        self.assertEqual(INSTALL.CANDIDATE_UNIT.name, 'posta-owner-ses.service')
        self.assertEqual(WRAPPER.PEER, Path('/opt/posta/libexec/posta_owner_ses_pair_peer.py'))
        self.assertEqual(WRAPPER.PEER_DIGEST, Path('/etc/posta/intake/posta-owner-ses-pair-peer-sha256'))
        self.assertEqual(INSTALL.LAUNCHER.SELECTION_PROTOCOL, 'POSTA_OWNER_SES_RELEASE_SELECTION_V1')
        self.assertEqual(INSTALL.LAUNCHER.RELEASE_PROTOCOL, 'POSTA_OWNER_SES_RELEASE_V1')
        self.assertEqual(INSTALL.CANDIDATE_RELEASES, WRAPPER.INERT.BUILD.OUTPUT_ROOT)

    def test_the_real_sender_installer_is_untouched_by_this_one(self):
        sender = load('s1_sender_installer', ROOT / 'scripts/install-owner-ses-release.py').INSTALL
        self.assertNotEqual(sender.EXPECTED_LAUNCHER_SHA256, INSTALL.EXPECTED_LAUNCHER_SHA256)
        self.assertNotEqual(sender.EXPECTED_UNIT_SHA256, INSTALL.EXPECTED_UNIT_SHA256)
        with self.assertRaises(RuntimeError):
            sender._assert_production_control_plane(LAUNCHER.read_bytes(), UNIT.read_bytes(), False)


class PeerInstallTest(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp(prefix='s1-peer-'))
        self.addCleanup(shutil.rmtree, self.directory)
        self.peer = self.directory / 'posta_owner_ses_pair_peer.py'
        self.digest = self.directory / 'posta-owner-ses-pair-peer-sha256'
        self.owner = os.geteuid()

    def install(self, value=None):
        WRAPPER._install_peer(PEER.read_bytes() if value is None else value, self.peer, self.digest, self.owner)

    def test_installs_the_peer_read_only_and_its_digest_credential(self):
        self.install()
        self.assertEqual(self.peer.read_bytes(), PEER.read_bytes())
        self.assertEqual(stat.S_IMODE(self.peer.stat().st_mode), 0o444)
        self.assertEqual(self.digest.read_bytes(), (sha(PEER) + '\n').encode())
        self.assertEqual(stat.S_IMODE(self.digest.stat().st_mode), 0o400)

    def test_is_idempotent(self):
        self.install()
        before = (self.peer.stat().st_ino, self.digest.stat().st_ino)
        self.install()
        self.assertEqual(before, (self.peer.stat().st_ino, self.digest.stat().st_ino))

    def test_an_unpinned_peer_is_refused_before_anything_is_written(self):
        with self.assertRaises(RuntimeError):
            self.install(PEER.read_bytes() + b'# changed\n')
        self.assertEqual(os.listdir(self.directory), [])

    def test_a_different_installed_peer_or_digest_is_never_overwritten(self):
        self.peer.write_bytes(b'other')
        os.chmod(self.peer, 0o444)
        with self.assertRaises(RuntimeError):
            self.install()
        self.assertEqual(self.peer.read_bytes(), b'other')
        self.assertFalse(self.digest.exists())
        self.peer.unlink()
        self.install()
        os.chmod(self.digest, 0o600)
        self.digest.write_bytes(b'0' * 64 + b'\n')
        os.chmod(self.digest, 0o400)
        with self.assertRaises(RuntimeError):
            self.install()
        self.assertEqual(self.digest.read_bytes(), b'0' * 64 + b'\n')

    def test_install_refuses_outside_a_root_linux_context(self):
        if INSTALL._root_linux_context():
            self.skipTest('running as root on linux')
        with self.assertRaises(RuntimeError):
            WRAPPER.install()


if __name__ == '__main__':
    unittest.main()
