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
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "scripts" / "package-generation-genesis-cold-release.py"
SPEC = importlib.util.spec_from_file_location(
    "package_generation_genesis_cold_release", SOURCE
)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
LAUNCHER = ROOT / "scripts" / "posta-generation-genesis-cold-openat.py"
UNIT = (
    ROOT
    / "infra/aws/candidates/paired/posta-coordinator-recovery-generation-genesis-cold-v2.service"
)


def node22_runtime():
    active = Path(
        subprocess.check_output(["node", "-p", "process.execPath"], text=True).strip()
    ).resolve()
    candidates = [active, *Path.home().glob(".nvm/versions/node/v22.*/bin/node")]
    for candidate in candidates:
        try:
            if subprocess.check_output(
                [candidate, "--version"], text=True, timeout=5
            ).startswith("v22."):
                return candidate.resolve()
        except (OSError, subprocess.SubprocessError):
            pass
    raise RuntimeError("Node 22 test runtime unavailable")


NODE22 = node22_runtime()


class PackageGenerationGenesisColdReleaseTest(unittest.TestCase):
    def setUp(self):
        self.temporary = Path(
            tempfile.mkdtemp(prefix="posta-cold-release-test-")
        ).resolve()
        self.first = self.temporary / "first"
        self.second = self.temporary / "second"
        self.invalid = self.temporary / "invalid"
        self.first.mkdir()
        self.second.mkdir()
        self.invalid.mkdir()
        self.swap = self.temporary / "swap"
        self.swap.mkdir()
        self.runtime_trust = self.temporary / "node22-trust.json"
        trust = {
            "version": 1,
            "protocol": MODULE.RUNTIME_TRUST_PROTOCOL,
            "major": 22,
            "sha256": [hashlib.sha256(NODE22.read_bytes()).hexdigest()],
        }
        self.runtime_trust.write_bytes(MODULE._canonical(trust))
        os.chmod(self.runtime_trust, 0o444)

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

    def _build(self, parent=None):
        return MODULE.build_candidate_test_fixture(
            parent or self.first,
            NODE22,
            LAUNCHER,
            self.runtime_trust,
            os.geteuid(),
            "linux",
            "x86_64",
        )

    def _root(self, parent=None):
        entries = list((parent or self.first).iterdir())
        self.assertEqual(len(entries), 1)
        return entries[0]

    @staticmethod
    def _remove_release(root):
        for path in (root / "app", root / "bin", root / "scripts", root):
            if path.exists():
                os.chmod(path, 0o700)
        shutil.rmtree(root)

    def test_build_is_deterministic_canonical_and_content_addressed(self):
        first = self._build(self.first)
        second = self._build(self.second)
        self.assertEqual(first["releaseId"], second["releaseId"])
        first_root = self._root(self.first)
        second_root = self._root(self.second)
        first_manifest = (first_root / MODULE.MANIFEST).read_bytes()
        second_manifest = (second_root / MODULE.MANIFEST).read_bytes()
        self.assertEqual(first_manifest, second_manifest)
        self.assertEqual(
            first_root.name,
            "sha256-" + hashlib.sha256(first_manifest).hexdigest(),
        )
        parsed = json.loads(first_manifest)
        self.assertEqual(parsed["protocol"], MODULE.FIXTURE_PROTOCOL)
        self.assertTrue(first["fixtureOnly"])
        self.assertEqual(parsed["builderUid"], os.geteuid())
        self.assertEqual(parsed["builderGid"], os.getegid())
        self.assertEqual(set(parsed["artifacts"]), set(MODULE.ARTIFACTS))
        self.assertEqual(parsed["requiredOwnerUid"], 0)
        self.assertEqual(first["productionReady"], False)
        self.assertEqual(first["send"], False)
        self.assertEqual(first["ack"], False)
        self.assertEqual(first["runtimeTrustExternallyValidated"], False)
        self.assertEqual(first["effectiveUnitPropertiesObserved"], False)
        self.assertEqual(first["supervisorObserved"], False)

    def test_repeated_build_reuses_only_an_exact_verified_candidate(self):
        first = self._build()
        second = self._build()
        self.assertEqual(first["releaseId"], second["releaseId"])
        self.assertEqual(len(list(self.first.iterdir())), 1)
        root = self._root()
        bundle = root / "app" / "cold-reopen.mjs"
        os.chmod(bundle, 0o644)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self._build()

    def test_packager_rejects_a_non_node_executable_runtime(self):
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.build_candidate_test_fixture(
                self.invalid,
                Path("/usr/bin/true"),
                LAUNCHER,
                self.runtime_trust,
                os.geteuid(),
                "linux",
                "x86_64",
            )
        self.assertEqual(list(self.invalid.iterdir()), [])

        marker = self.temporary / "fake-runtime-executed"
        fake = self.temporary / "fake-node22"
        fake.write_text(f"#!/bin/sh\ntouch '{marker}'\nexit 0\n")
        os.chmod(fake, 0o755)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.build_candidate_test_fixture(
                self.invalid,
                fake,
                LAUNCHER,
                self.runtime_trust,
                os.geteuid(),
                "linux",
                "x86_64",
            )
        self.assertFalse(marker.exists())
        self.assertEqual(
            MODULE.RUNTIME_TRUST,
            Path("/etc/posta/recovery/posta-node22-runtime-trust.json"),
        )
        production_parameters = MODULE.build_candidate.__code__.co_varnames[
            : MODULE.build_candidate.__code__.co_argcount
        ]
        self.assertNotIn("runtime_trust_path", production_parameters)

        os.chmod(self.runtime_trust, 0o600)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.build_candidate_test_fixture(
                self.invalid,
                NODE22,
                LAUNCHER,
                self.runtime_trust,
                os.geteuid(),
                "linux",
                "x86_64",
            )

    def test_production_build_refuses_root_before_reading_trust(self):
        with mock.patch.object(MODULE.os, "geteuid", return_value=0), mock.patch.object(
            MODULE, "_read_current_builder_identity",
            return_value=(b"", {"uid": 1000, "gid": 1000}),
        ), mock.patch.object(MODULE, "_read_production_runtime_trust") as read_trust:
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                MODULE.build_candidate(
                    self.invalid, NODE22, LAUNCHER, "linux", "x86_64"
                )
        read_trust.assert_not_called()

    def test_linux_build_status_requires_unprivileged_ids_caps_and_no_new_privileges(self):
        identity = {
            "uid": 1000,
            "gid": 1000,
            "groups": (1000,),
        }
        status = (
            b"Uid:\t1000\t1000\t1000\t1000\n"
            b"Gid:\t1000\t1000\t1000\t1000\n"
            b"Groups:\t1000\n"
            b"CapInh:\t0000000000000000\n"
            b"CapPrm:\t0000000000000000\n"
            b"CapEff:\t0000000000000000\n"
            b"CapBnd:\t0000000000000000\n"
            b"CapAmb:\t0000000000000000\n"
            b"NoNewPrivs:\t1\n"
        )
        self.assertIsNone(MODULE._validate_linux_build_status(status, identity))
        for altered in (
            status.replace(b"1000\t1000\t1000\t1000", b"0\t1000\t1000\t1000", 1),
            status.replace(b"Groups:\t1000", b"Groups:\t27 1000"),
            status.replace(b"CapEff:\t0000000000000000", b"CapEff:\t0000000000000001"),
            status.replace(b"CapBnd:\t0000000000000000", b"CapBnd:\t0000000000000001"),
            status.replace(b"NoNewPrivs:\t1", b"NoNewPrivs:\t0"),
        ):
            with self.subTest(altered=altered):
                with self.assertRaisesRegex(RuntimeError, "unavailable"):
                    MODULE._validate_linux_build_status(altered, identity)

        different_identity = {"uid": 1001, "gid": 1000, "groups": (1000,)}
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE._validate_linux_build_status(status, different_identity)

    def test_source_runtime_swap_cannot_change_executed_or_packaged_inode(self):
        source_runtime = self.temporary / "source-node22"
        original_bytes = NODE22.read_bytes()
        source_runtime.write_bytes(original_bytes)
        os.chmod(source_runtime, 0o755)
        marker = self.temporary / "swapped-runtime-executed"
        original_validate = MODULE._validate_node22_runtime

        def swap_then_validate(runtime_copy, node_bytes, bundle_path, bundle_bytes):
            self.assertNotEqual(runtime_copy, source_runtime)
            source_runtime.unlink()
            source_runtime.write_text(f"#!/bin/sh\ntouch '{marker}'\nexit 0\n")
            os.chmod(source_runtime, 0o755)
            return original_validate(
                runtime_copy, node_bytes, bundle_path, bundle_bytes
            )

        with mock.patch.object(
            MODULE, "_validate_node22_runtime", side_effect=swap_then_validate
        ):
            fact = MODULE.build_candidate_test_fixture(
                self.swap,
                source_runtime,
                LAUNCHER,
                self.runtime_trust,
                os.geteuid(),
                "linux",
                "x86_64",
            )
        self.assertFalse(marker.exists())
        packaged = self.swap / fact["releaseId"] / "bin" / "node"
        self.assertEqual(packaged.read_bytes(), original_bytes)

    def test_no_introspectable_token_or_generic_writer_can_emit_production(self):
        self.assertFalse(hasattr(MODULE, "_build_candidate"))
        self.assertFalse(hasattr(MODULE, "_create_selection"))
        self.assertFalse(hasattr(MODULE, "_PRODUCTION_BUILD_CONTEXT"))
        self.assertFalse(hasattr(MODULE, "_TEST_BUILD_CONTEXT"))
        fixture_source = SOURCE.read_text().split(
            "def _materialize_fixture_candidate", 1
        )[1].split("def build_candidate", 1)[0]
        preparation_source = SOURCE.read_text().split(
            "def _prepare_candidate_artifacts", 1
        )[1].split("def _materialize_fixture_candidate", 1)[0]
        self.assertNotIn('"protocol": PROTOCOL', fixture_source)
        self.assertNotIn("PROTOCOL", preparation_source)

        with mock.patch.object(
            MODULE,
            "_read_current_builder_identity",
            return_value=(b"", {"uid": 1000, "gid": 1000}),
        ), mock.patch.object(
            MODULE,
            "_assert_production_build_context",
            side_effect=RuntimeError("generation genesis cold release candidate unavailable"),
        ), mock.patch.object(MODULE, "_prepare_candidate_artifacts") as prepare:
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                MODULE.build_candidate(
                    self.invalid, NODE22, LAUNCHER, "linux", "x86_64"
                )
        prepare.assert_not_called()

        fixture = self._build(self.second)
        manifest = json.loads(
            (self.second / fixture["releaseId"] / MODULE.MANIFEST).read_bytes()
        )
        self.assertEqual(manifest["protocol"], MODULE.FIXTURE_PROTOCOL)

    def test_verifier_rejects_content_mode_link_extra_and_address_drift(self):
        self._build()
        root = self._root()
        bundle = root / "app" / "cold-reopen.mjs"
        value = bundle.read_bytes()
        os.chmod(bundle, 0o644)
        bundle.write_bytes(value[:-1] + bytes([value[-1] ^ 1]))
        os.chmod(bundle, 0o444)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.verify_candidate(root, os.geteuid(), True)

        self._remove_release(root)
        self._build()
        root = self._root()
        runtime = root / "bin" / "node"
        os.chmod(root / "bin", 0o755)
        os.chmod(runtime, 0o755)
        outside = self.temporary / "outside"
        outside.write_bytes(runtime.read_bytes())
        os.chmod(root / "bin", 0o700)
        runtime.unlink()
        os.link(outside, runtime)
        os.chmod(runtime, 0o555)
        os.chmod(root / "bin", 0o555)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.verify_candidate(root, os.geteuid(), True)

        os.chmod(root / "bin", 0o700)
        runtime.unlink()
        outside.unlink()
        self._remove_release(root)
        self._build()
        root = self._root()
        os.chmod(root, 0o755)
        (root / "extra").write_bytes(b"x")
        os.chmod(root, 0o555)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.verify_candidate(root, os.geteuid(), True)

        os.chmod(root, 0o755)
        (root / "extra").unlink()
        moved = root.with_name("sha256-" + "0" * 64)
        root.rename(moved)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.verify_candidate(moved, os.geteuid(), True)

    def test_manifest_and_bundle_pin_runtime_launcher_and_closed_entrypoint(self):
        fact = self._build()
        root = self._root()
        manifest = json.loads((root / MODULE.MANIFEST).read_bytes())
        for relative, artifact in manifest["artifacts"].items():
            value = (root / relative).read_bytes()
            self.assertEqual(hashlib.sha256(value).hexdigest(), artifact["sha256"])
            self.assertEqual(len(value), artifact["size"])
            self.assertEqual(
                stat.S_IMODE((root / relative).stat().st_mode),
                int(artifact["mode"], 8),
            )
        bundle = (root / "app" / "cold-reopen.mjs").read_text()
        self.assertIn("OPERATIONAL_RECOVERY_GENERATION_GENESIS_COLD_REOPENED_CLOSED_V2", bundle)
        self.assertIn("generationPackageBound", bundle)
        self.assertNotIn("from \"../server/", bundle)
        self.assertIsNone(MODULE.LOCAL_IMPORT.search(bundle.encode()))
        self.assertEqual(fact["rootOwnershipValidated"], os.geteuid() == 0)

    def test_selection_canonically_pins_release_manifest_launcher_and_python(self):
        self._build()
        root = self._root()
        launcher = self.temporary / "fixed-launcher.py"
        launcher.write_bytes(LAUNCHER.read_bytes())
        os.chmod(launcher, 0o555)
        python = self.temporary / "python3"
        python.write_bytes(Path(sys.executable).resolve().read_bytes())
        os.chmod(python, 0o755)
        value = MODULE.create_selection_test_fixture(
            root,
            launcher,
            python,
            UNIT,
            self.runtime_trust,
            os.geteuid(),
        )
        selection = json.loads(value)
        self.assertEqual(value, MODULE._canonical(selection))
        self.assertEqual(selection["protocol"], MODULE.FIXTURE_SELECTION_PROTOCOL)
        self.assertEqual(selection["releaseDir"], str(root))
        self.assertEqual(
            selection["manifestSha256"],
            hashlib.sha256((root / MODULE.MANIFEST).read_bytes()).hexdigest(),
        )
        self.assertEqual(
            selection["launcherSha256"],
            hashlib.sha256(launcher.read_bytes()).hexdigest(),
        )
        self.assertEqual(
            selection["pythonSha256"], hashlib.sha256(python.read_bytes()).hexdigest()
        )
        self.assertEqual(
            selection["unitSha256"], hashlib.sha256(UNIT.read_bytes()).hexdigest()
        )

        different = self.temporary / "different-launcher.py"
        different.write_bytes(LAUNCHER.read_bytes() + b"\n")
        os.chmod(different, 0o555)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.create_selection_test_fixture(
                root,
                different,
                python,
                UNIT,
                self.runtime_trust,
                os.geteuid(),
            )

        arbitrary = self.temporary / "selection.json"
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.write_production_selection(value, arbitrary)
        self.assertFalse(arbitrary.exists())
        source = SOURCE.read_text()
        self.assertIn(str(MODULE.SELECTION_DESTINATION), source)
        self.assertIn("_open_root_owned_parent(path)", source)
        self.assertIn("os.O_EXCL", source)
        self.assertNotIn('selection.add_argument("--destination"', source)

    @unittest.skipIf(os.geteuid() == 0, "test requires a non-root owner")
    def test_production_verifier_refuses_a_non_root_owned_candidate(self):
        self._build()
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.verify_candidate(self._root(), 0, True)


if __name__ == "__main__":
    unittest.main()
