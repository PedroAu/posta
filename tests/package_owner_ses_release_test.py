import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    'owner_ses_package_test', ROOT / 'scripts/package-owner-ses-release.py'
)
PACKAGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PACKAGE)


class OwnerSesReleaseTest(unittest.TestCase):
    def test_sender_runtime_is_separate_from_diagnostics_application_and_coordinator(self):
        with tempfile.TemporaryDirectory() as directory:
            bundle, loader = PACKAGE.BUILD._bundle_entry(
                ROOT / 'scripts/posta-operational-owner-ses.mjs', os.geteuid(), Path(directory)
            )
        for marker in (b'runOwnerSesRuntime', b'runOwnerSesServiceLoop', b'GetCallerIdentityCommand',
                       b'SendEmailCommand', b'posta-owner-ses-credentials', b'createOwnerSesFirstWriteHandler'):
            self.assertIn(marker, bundle, marker)
        for marker in (b'posta-provider-diagnostics-credentials', b'createOperationalApplication',
                       b'runOperationalDomainRequests', b'createOperationalProviderDiagnostics'):
            self.assertNotIn(marker, bundle, marker)
        self.assertNotIn(b"specifier==='node:sqlite'", loader)
        self.assertEqual(PACKAGE.BUILD.LAUNCHER.RELEASE_PROTOCOL, 'POSTA_OWNER_SES_RELEASE_V1')
        self.assertNotEqual(PACKAGE.BUILD_ROOT, PACKAGE.SDK.BUILD_ROOT)

    def test_sender_manifest_refuses_wrong_role_and_polluted_inputs(self):
        def meta(names):
            return json.dumps({'inputs': {name: {'imports': []} for name in names},
                               'outputs': {'bundle.mjs': {'imports': []}}}).encode()

        required = ['server/delivery-core.mjs', 'server/intake/operational-owner-ses-channel.mjs',
                    'server/intake/operational-owner-ses-first-write.mjs',
                    'server/intake/operational-owner-ses-material.mjs', 'scripts/owner-ses-runtime.mjs']
        self.assertEqual(PACKAGE._external_imports(meta(required)), ())
        for names in (required[:-1], required[:2] + required[3:], required + ['tests/fixtures.mjs'],
                      required + ['server/intake/operational-domain-coordinator.mjs'],
                      required + ['server/operational-provider-diagnostics.mjs']):
            with self.subTest(names=names), self.assertRaises(RuntimeError):
                PACKAGE._external_imports(meta(names))
