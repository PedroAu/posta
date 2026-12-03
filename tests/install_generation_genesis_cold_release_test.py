import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PACKAGER = load("cold_release_packager_for_installer", ROOT / "scripts" / "package-generation-genesis-cold-release.py")
INSTALLER = load("cold_release_installer", ROOT / "scripts" / "install-generation-genesis-cold-release.py")
LAUNCHER = ROOT / "scripts" / "posta-generation-genesis-cold-openat.py"
UNIT = ROOT / "infra/aws/candidates/paired/posta-coordinator-recovery-generation-genesis-cold-v2.service"


def node22_runtime():
    active = Path(subprocess.check_output(["node", "-p", "process.execPath"], text=True).strip()).resolve()
    for candidate in (active, *Path.home().glob(".nvm/versions/node/v22.*/bin/node")):
        try:
            if subprocess.check_output([candidate, "--version"], text=True, timeout=5).startswith("v22."):
                return candidate.resolve()
        except (OSError, subprocess.SubprocessError):
            pass
    raise RuntimeError("Node 22 test runtime unavailable")


NODE22 = node22_runtime()


class InstallGenerationGenesisColdReleaseTest(unittest.TestCase):
    def setUp(self):
        self.temporary = Path(tempfile.mkdtemp(prefix="posta-cold-installer-test-")).resolve()
        self.owner = os.geteuid()
        self.source = self.temporary / "source"
        self.source.mkdir(mode=0o755)
        self.releases = self.temporary / "installed-releases"
        self.libexec = self.temporary / "libexec"
        self.systemd = self.temporary / "systemd"
        self.recovery = self.temporary / "recovery"
        self.runtime_dir = self.temporary / "runtime"
        for directory in (self.releases, self.libexec, self.systemd, self.recovery, self.runtime_dir):
            directory.mkdir(mode=0o755)
        self.python_runtime = self.runtime_dir / "python3"
        self.python_runtime.write_bytes(Path(sys.executable).resolve().read_bytes())
        os.chmod(self.python_runtime, 0o755)
        self.trust = self.source / "runtime-trust.json"
        self.trust.write_bytes(PACKAGER._canonical({
            "version": 1,
            "protocol": PACKAGER.RUNTIME_TRUST_PROTOCOL,
            "major": 22,
            "sha256": [hashlib.sha256(NODE22.read_bytes()).hexdigest()],
        }))
        os.chmod(self.trust, 0o444)
        self.identity = self.source / "builder-identity.json"
        self.identity.write_bytes(PACKAGER._canonical({
            "version": 1,
            "protocol": PACKAGER.BUILDER_IDENTITY_PROTOCOL,
            "uid": self.owner,
            "gid": os.getegid(),
        }))
        os.chmod(self.identity, 0o444)
        self.source_launcher = self.source / "launcher.py"
        self.source_launcher.write_bytes(LAUNCHER.read_bytes())
        os.chmod(self.source_launcher, 0o555)
        self.source_unit = self.source / "cold.service"
        self.source_unit.write_bytes(UNIT.read_bytes())
        os.chmod(self.source_unit, 0o644)
        self.package_root = self.source / "packages"
        self.package_root.mkdir(mode=0o755)
        fact = PACKAGER.build_candidate_test_fixture(
            self.package_root, NODE22, self.source_launcher, self.trust,
            self.owner, "linux", "x86_64",
        )
        self.release = self.package_root / fact["releaseId"]
        self.layout = INSTALLER._layout(
            releases_root=self.releases,
            launcher=self.libexec / "launcher.py",
            unit=self.systemd / "cold.service",
            runtime_trust=self.recovery / "runtime-trust.json",
            builder_identity=self.recovery / "builder-identity.json",
            selection=self.recovery / "selection.json",
            python_runtime=self.python_runtime,
        )

    def tearDown(self):
        for path in self.temporary.rglob("*"):
            try:
                if path.is_dir() and not path.is_symlink():
                    os.chmod(path, 0o700)
                elif not path.is_symlink():
                    os.chmod(path, 0o600)
            except OSError:
                pass
        shutil.rmtree(self.temporary)

    def arguments(self):
        return {
            "source_release": self.release,
            "source_trust": self.trust,
            "source_identity": self.identity,
            "source_launcher": self.source_launcher,
            "source_unit": self.source_unit,
            "layout": self.layout,
            "source_owner": self.owner,
            "target_owner": self.owner,
        }

    def targets(self):
        release = self.releases / self.release.name
        return (
            self.layout["runtime_trust"], self.layout["builder_identity"], release,
            self.layout["launcher"], self.layout["unit"], self.layout["selection"],
        )

    def test_plan_is_read_only_and_install_publishes_selection_last(self):
        plan = INSTALLER.plan_candidate_test_fixture(**self.arguments())
        self.assertEqual(plan["existing"], [])
        self.assertTrue(plan["wouldPublishSelectionLast"])
        self.assertFalse(any(path.exists() for path in self.targets()))
        seen = []
        fact = INSTALLER.install_candidate_test_fixture(
            **self.arguments(), crash_hook=seen.append
        )
        self.assertEqual(seen[-1], "selection-published")
        self.assertLess(seen.index("after-unit-fsync"), seen.index("selection-written-before-publication"))
        self.assertTrue(all(path.exists() for path in self.targets()))
        self.assertFalse(fact["productionReady"])
        self.assertFalse(fact["send"])
        self.assertFalse(fact["ack"])
        selection = json.loads(self.layout["selection"].read_bytes())
        self.assertEqual(selection["protocol"], PACKAGER.FIXTURE_SELECTION_PROTOCOL)
        self.assertEqual(selection["releaseDir"], str(self.releases / self.release.name))

    def test_idempotent_only_after_exact_complete_install(self):
        first = INSTALLER.install_candidate_test_fixture(**self.arguments())
        second = INSTALLER.install_candidate_test_fixture(**self.arguments())
        self.assertFalse(first["alreadyInstalled"])
        self.assertTrue(second["alreadyInstalled"])
        self.assertEqual(first["selectionSha256"], second["selectionSha256"])

    def test_all_prepublication_crashes_rollback_only_new_artifacts(self):
        boundaries = (
            "after-trust-fsync", "after-builder-identity-fsync", "after-release-fsync",
            "release-renamed-before-directory-fsync",
            "after-launcher-fsync", "after-unit-fsync", "selection-written-before-publication",
        )
        for boundary in boundaries:
            with self.subTest(boundary=boundary):
                def crash(name):
                    if name == boundary:
                        raise RuntimeError("synthetic crash")
                with self.assertRaisesRegex(RuntimeError, "synthetic crash"):
                    INSTALLER.install_candidate_test_fixture(**self.arguments(), crash_hook=crash)
                self.assertFalse(any(path.exists() or path.is_symlink() for path in self.targets()))

    def test_postpublication_uncertainty_is_left_closed_for_verify(self):
        def crash(name):
            if name == "selection-renamed-before-directory-fsync":
                raise RuntimeError("synthetic uncertain publication")
        with self.assertRaisesRegex(RuntimeError, "uncertain publication"):
            INSTALLER.install_candidate_test_fixture(**self.arguments(), crash_hook=crash)
        self.assertTrue(all(path.exists() for path in self.targets()))
        verified = INSTALLER.install_candidate_test_fixture(**self.arguments())
        self.assertTrue(verified["alreadyInstalled"])

    def test_existing_or_partial_target_fails_without_mutation(self):
        partial = self.layout["runtime_trust"]
        partial.write_bytes(b"preexisting")
        os.chmod(partial, 0o444)
        before = partial.read_bytes()
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            INSTALLER.install_candidate_test_fixture(**self.arguments())
        self.assertEqual(partial.read_bytes(), before)
        self.assertFalse(self.layout["selection"].exists())

    def test_rejects_symlink_hardlink_wrong_mode_and_wrong_identity(self):
        original = self.trust
        symlink = self.source / "trust-link"
        symlink.symlink_to(original)
        arguments = self.arguments()
        arguments["source_trust"] = symlink
        with self.assertRaises((OSError, RuntimeError)):
            INSTALLER.install_candidate_test_fixture(**arguments)

        hardlink = self.source / "trust-hardlink"
        os.link(original, hardlink)
        arguments["source_trust"] = hardlink
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            INSTALLER.install_candidate_test_fixture(**arguments)
        hardlink.unlink()

        os.chmod(original, 0o644)
        arguments["source_trust"] = original
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            INSTALLER.install_candidate_test_fixture(**arguments)
        os.chmod(original, 0o444)

        identity_value = json.loads(self.identity.read_bytes())
        identity_value["uid"] += 1
        os.chmod(self.identity, 0o600)
        self.identity.write_bytes(PACKAGER._canonical(identity_value))
        os.chmod(self.identity, 0o444)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            INSTALLER.install_candidate_test_fixture(**self.arguments())

    def test_selection_is_never_present_when_release_or_unit_validation_fails(self):
        os.chmod(self.source_unit, 0o600)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            INSTALLER.install_candidate_test_fixture(**self.arguments())
        self.assertFalse(self.layout["selection"].exists())
        self.assertFalse(any(path.exists() for path in self.targets()))

    def test_canonical_unit_provenance_rejects_execstart_and_hardening_drift_before_write(self):
        canonical = UNIT.read_bytes()
        self.assertEqual(
            hashlib.sha256(canonical).hexdigest(),
            INSTALLER.EXPECTED_UNIT_SHA256,
        )
        mutations = (
            canonical.replace(
                b"ExecStart=/usr/bin/python3 -I -B /opt/posta/libexec/posta-generation-genesis-cold-openat.py",
                b"ExecStart=/bin/true",
            ),
            canonical.replace(b"NoNewPrivileges=yes\n", b"NoNewPrivileges=no\n"),
            canonical.replace(b"PrivateNetwork=yes\n", b"PrivateNetwork=no\n"),
            canonical.replace(b"LoadCredential=posta-recovery-generation-genesis-release-selection:", b"LoadCredential=forged-selection:"),
        )
        for value in mutations:
            with self.subTest(sha256=hashlib.sha256(value).hexdigest()):
                os.chmod(self.source_unit, 0o600)
                self.source_unit.write_bytes(value)
                os.chmod(self.source_unit, 0o644)
                with self.assertRaisesRegex(RuntimeError, "unavailable"):
                    INSTALLER.install_candidate_test_fixture(**self.arguments())
                self.assertFalse(any(path.exists() for path in self.targets()))

    def test_no_generic_production_emitter_or_nonroot_layout_bypass_exists(self):
        self.assertFalse(hasattr(INSTALLER, "_selection_bytes"))
        self.assertFalse(hasattr(INSTALLER, "_install"))
        source = (ROOT / "scripts" / "install-generation-genesis-cold-release.py").read_text()
        fixture_source = source.split("def install_candidate_test_fixture", 1)[1].split("def install_candidate", 1)[0]
        self.assertNotIn('"protocol": PACKAGER.SELECTION_PROTOCOL,', fixture_source)
        production_parameters = INSTALLER.install_candidate.__code__.co_varnames[
            : INSTALLER.install_candidate.__code__.co_argcount
        ]
        self.assertNotIn("layout", production_parameters)
        self.assertNotIn("fixture_only", production_parameters)
        from unittest import mock
        with mock.patch.object(INSTALLER.sys, "platform", "linux"), mock.patch.object(
            INSTALLER.os, "geteuid", return_value=1000
        ), mock.patch.object(INSTALLER.os, "getuid", return_value=1000), mock.patch.object(
            INSTALLER, "_prepare"
        ) as prepare:
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                INSTALLER.install_candidate(
                    self.release,
                    self.trust,
                    self.identity,
                    self.source_launcher,
                    self.source_unit,
                )
        prepare.assert_not_called()

    def test_drift_after_staging_is_detected_before_selection_and_rolled_back(self):
        def drift(name):
            if name == "after-unit-fsync":
                os.chmod(self.layout["launcher"], 0o700)
                self.layout["launcher"].write_bytes(b"substituted")
                os.chmod(self.layout["launcher"], 0o555)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            INSTALLER.install_candidate_test_fixture(
                **self.arguments(), crash_hook=drift
            )
        self.assertFalse(self.layout["selection"].exists())
        self.assertFalse(any(path.exists() for path in self.targets()))

    def test_production_entrypoint_is_fixed_root_linux_and_never_starts_systemd(self):
        source = (ROOT / "scripts" / "install-generation-genesis-cold-release.py").read_text()
        self.assertIn('sys.platform == "linux"', source)
        self.assertIn("os.geteuid() == 0", source)
        self.assertIn(str(INSTALLER.SELECTION), source)
        self.assertIn("RENAME_NOREPLACE", source)
        self.assertNotIn("systemctl", source)
        self.assertNotIn("enable --now", source)
        self.assertNotIn("/current", source)
        self.assertNotIn("os.symlink", source)


if __name__ == "__main__":
    unittest.main()
