"""Offline checks for the owner-only sender's launch and installation contract."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
LAUNCHER = ROOT / 'scripts/posta-owner-ses-openat.py'
UNIT = ROOT / 'infra/aws/candidates/owner-ses/posta-owner-ses.service'


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SENDER = load(LAUNCHER)
INSTALL = load(ROOT / 'scripts/install-owner-ses-release.py').INSTALL


class OwnerLauncherTest(unittest.TestCase):
    def test_only_sender_is_accepted_and_its_paths_are_private(self):
        unit, launcher = UNIT.read_bytes(), LAUNCHER.read_bytes()
        INSTALL._assert_production_control_plane(launcher, unit)
        for other in (unit + b'\n', (ROOT / 'infra/aws/candidates/paired/posta-intake-coordinator.service').read_bytes()):
            with self.assertRaises(RuntimeError):
                INSTALL._assert_production_control_plane(launcher, other)
        with self.assertRaises(RuntimeError):
            INSTALL._assert_production_control_plane(launcher + b'\n', unit)
        self.assertEqual(INSTALL.FIXED_UNIT, Path(SENDER.UNIT_PATH))
        self.assertEqual(INSTALL.FIXED_LAUNCHER, Path(SENDER.LAUNCHER))
        self.assertEqual(INSTALL.RELEASES_ROOT, Path(SENDER.RELEASES))
        self.assertIn('/etc/systemd/system/posta-owner-.service.d', SENDER._overrides(SENDER.UNIT))
        lines = unit.decode().splitlines()
        for item in ('User=posta-owner-ses', 'Group=posta-owner-ses',
                     'SupplementaryGroups=posta-owner-ses-peer', 'Restart=no',
                     'ExecStart=/usr/bin/python3 -I -B ' + SENDER.LAUNCHER,
                     'LoadCredential=posta-owner-ses-release-selection:' + str(INSTALL.SELECTION)):
            self.assertIn(item, lines)
        self.assertEqual({line.split('=', 1)[1].split(':')[0] for line in lines
                          if line.startswith('LoadCredential=')}, {
            'posta-owner-ses-release-selection', 'posta-owner-ses-config', 'posta-owner-ses-config-sha256',
            'posta-owner-ses-credentials', 'posta-intake-peer-sha256', 'posta-owner-ses-peer-sha256',
            'posta-coordinator-launcher-sha256',
        })

    def test_sender_pin_accepts_the_shared_installer_call_shape_without_widening(self):
        unit, launcher = UNIT.read_bytes(), LAUNCHER.read_bytes()
        for flag in (False, True):
            INSTALL._assert_production_control_plane(launcher, unit, flag)
        fixture = INSTALL.FIXTURE_ONLY_INGRESS_PROOF_UNIT_SHA256
        with patch.object(INSTALL, '_sha256', side_effect=lambda data: fixture if data == unit else hashlib.sha256(data).hexdigest()):
            with self.assertRaises(RuntimeError):
                INSTALL._assert_production_control_plane(launcher, unit, True)

    def test_rejects_inherited_test_or_wrong_service_before_opening_credentials(self):
        env = dict(NODE_ENV='production', POSTA_INTAKE_ROLE='owner-ses',
                   CREDENTIALS_DIRECTORY=SENDER.CREDENTIALS, INVOCATION_ID='a' * 32)
        for overrides in ({'POSTA_TEST_SLICE': ''}, {'AWS_LAMBDA_FUNCTION_NAME': ''},
                          {'POSTA_INTAKE_ROLE': 'coordinator'}, {'NODE_ENV': 'test'},
                          {'CREDENTIALS_DIRECTORY': '/tmp'}, {'INVOCATION_ID': 'fake'}):
            with self.subTest(overrides=overrides), patch.dict(os.environ, {**env, **overrides}, clear=True), \
                    patch.object(sys, 'platform', 'linux'), patch.object(sys, 'argv', ['launcher']), \
                    patch.object(os, 'geteuid', return_value=11), patch.object(os, 'getegid', return_value=12), \
                    patch.object(os, 'getresuid', create=True, return_value=(11,) * 3), \
                    patch.object(os, 'getresgid', create=True, return_value=(12,) * 3), \
                    patch.object(os, 'open') as opened, self.assertRaises(RuntimeError):
                try:
                    SENDER.main()
                finally:
                    opened.assert_not_called()

    @patch.dict(os.environ, NODE_ENV='test', POSTA_TEST_SLICE='1')
    def test_install_fixture_is_idempotent_and_rejects_drift(self):
        build = INSTALL.PACKAGER
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()

            def material(name, value, mode):
                path = root / name
                path.write_bytes(value)
                path.chmod(mode)
                return path

            node = material('node', b'synthetic-node', 0o555)
            trust = material('trust', build._canonical({
                'version': 1, 'protocol': build.TRUST_PROTOCOL, 'major': 22,
                'sha256': [hashlib.sha256(node.read_bytes()).hexdigest()],
            }), 0o444)
            for folder in ('output', 'releases', 'bin', 'systemd', 'etc'):
                (root / folder).mkdir(mode=0o700)
            candidate = build.build_candidate_test_fixture(
                root / 'output', node, ROOT / 'scripts/posta-operational-owner-ses.mjs',
                trust, os.geteuid())
            layout = INSTALL._layout(
                releases_root=root / 'releases', launcher=root / 'bin/launcher',
                unit=root / 'systemd/sender.service', selection=root / 'etc/selection',
                python=material('python', b'synthetic-python', 0o555))
            args = (Path(candidate['releaseDir']), material('launcher', LAUNCHER.read_bytes(), 0o555),
                    material('unit', UNIT.read_bytes(), 0o644), layout)
            try:
                first = INSTALL.install_candidate_test_fixture(*args)
                self.assertTrue(first['fixtureOnly'])
                self.assertEqual(INSTALL.install_candidate_test_fixture(*args), first)
                selection = layout['selection'].read_bytes()
                self.assertEqual(json.loads(selection)['protocol'], 'POSTA_OWNER_SES_RELEASE_SELECTION_FIXTURE_V1')
                with self.assertRaises(RuntimeError):
                    INSTALL.LAUNCHER._strict_selection(selection, str(layout['releases_root']), False)
                layout['unit'].write_bytes(b'drift')
                with self.assertRaises(RuntimeError):
                    INSTALL.install_candidate_test_fixture(*args)
                self.assertEqual(layout['selection'].read_bytes(), selection)
            finally:
                for path in root.rglob('*'):
                    if path.is_dir():
                        path.chmod(0o700)

    @unittest.skipUnless(sys.platform == 'linux', 'requires Linux /proc')
    def test_only_pinned_files_and_nonblocking_fd34_survive(self):
        script = """
import os, runpy, socket, sys
isolate = runpy.run_path(sys.argv[1])['_isolate_sender']
endpoint, peer = socket.socketpair()
endpoint.setblocking(sys.argv[2] == 'blocking')
os.dup2(endpoint.fileno(), 34)
fd = os.open(sys.argv[1], os.O_RDONLY)
for target in (19, 20, 21, 22, 40):
    os.dup2(fd, target)
if sys.argv[2] == 'file':
    os.dup2(fd, 34)
if sys.argv[2] == 'cloexec':
    os.set_inheritable(34, False)
try:
    isolate()
except RuntimeError:
    assert sys.argv[2] != 'valid'
else:
    assert sys.argv[2] == 'valid'
    assert all(os.get_inheritable(i) for i in (19,20,21,22,34))
    assert not os.path.exists('/proc/self/fd/40')
"""
        for mode in ('valid', 'blocking', 'file', 'cloexec'):
            with self.subTest(mode=mode):
                subprocess.run([sys.executable, '-I', '-B', '-c', script, str(LAUNCHER), mode],
                               check=True, timeout=15)
