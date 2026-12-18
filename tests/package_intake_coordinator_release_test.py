import hashlib
import importlib.util
import inspect
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
PACKAGER_PATH = ROOT / "scripts/package-intake-coordinator-release.py"
INSTALLER_PATH = ROOT / "scripts/install-intake-coordinator-release.py"
UNIT = ROOT / "infra/aws/candidates/paired/posta-intake-coordinator.service"
LAUNCHER_SOURCE = ROOT / "scripts/posta_intake_coordinator_openat.py"


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PACKAGER = load("posta_intake_packager_test", PACKAGER_PATH)
INSTALLER = load("posta_intake_installer_test", INSTALLER_PATH)


class IntakeReleaseTest(unittest.TestCase):
    def setUp(self):
        self.previous = (os.environ.get("NODE_ENV"), os.environ.get("POSTA_TEST_SLICE"))
        os.environ["NODE_ENV"] = "test"
        os.environ["POSTA_TEST_SLICE"] = "1"
        self.root = Path(tempfile.mkdtemp(prefix="posta-intake-package-")).resolve()
        self.output = self.root / "candidate-releases"
        self.output.mkdir(mode=0o700)
        self.node = self.root / "node"
        self.bundle = self.root / "bundle.mjs"
        self.trust = self.root / "trust.json"
        self.launcher = self.root / "launcher.py"
        self.unit = self.root / "intake.service"
        self.python = self.root / "python3"
        self._write(self.node, b"synthetic-node-22\n", 0o555)
        self._write(self.bundle, b"globalThis.__POSTA_CLOSED__ = true;\n", 0o444)
        self._write(self.launcher, LAUNCHER_SOURCE.read_bytes(), 0o555)
        self._write(self.unit, UNIT.read_bytes(), 0o644)
        self._write(self.python, b"synthetic-python\n", 0o555)
        trust = {"version": 1, "protocol": PACKAGER.TRUST_PROTOCOL, "major": 22, "sha256": [self._hash(self.node)]}
        self._write(self.trust, PACKAGER._canonical(trust), 0o444)

    def tearDown(self):
        for name, value in zip(("NODE_ENV", "POSTA_TEST_SLICE"), self.previous):
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value
        for path in sorted(self.root.rglob("*"), key=lambda item: len(item.parts), reverse=True):
            try:
                if path.is_dir() and not path.is_symlink():
                    os.chmod(path, 0o700)
                elif not path.is_symlink():
                    os.chmod(path, 0o600)
            except OSError:
                pass
        shutil.rmtree(self.root)

    @staticmethod
    def _write(path, value, mode):
        if path.exists() and not path.is_symlink():
            os.chmod(path, 0o600)
        path.write_bytes(value)
        os.chmod(path, mode)

    @staticmethod
    def _hash(path):
        return hashlib.sha256(path.read_bytes()).hexdigest()

    def _build(self, boundary=lambda _name: None):
        return PACKAGER.build_candidate_test_fixture(
            self.output, self.node, self.bundle, self.trust, os.geteuid(), boundary
        )

    def _layout(self, name="installed"):
        base = self.root / name
        for path in (
            base / "releases",
            base / "libexec",
            base / "systemd",
            base / "etc",
        ):
            path.mkdir(parents=True, exist_ok=True, mode=0o700)
        return INSTALLER._layout(
            releases_root=base / "releases",
            launcher=base / "libexec/posta-intake-coordinator-openat.py",
            unit=base / "systemd/posta-intake-coordinator.service",
            selection=base / "etc/selection.json",
            python=self.python,
        )

    def test_fixture_build_is_content_addressed_private_and_idempotent(self):
        first = self._build()
        second = self._build()
        self.assertEqual(first, second)
        release = Path(first["releaseDir"])
        self.assertEqual(release.name, "sha256-" + first["manifestSha256"])
        manifest = PACKAGER._strict_manifest((release / PACKAGER.MANIFEST).read_bytes(), True)
        self.assertEqual(manifest["protocol"], PACKAGER.LAUNCHER.FIXTURE_RELEASE_PROTOCOL)

    def test_actual_coordinator_entry_bundles_under_unchanged_restricted_policy(self):
        entry = self.root / "actual-entry.mjs"
        source = ROOT / "scripts/posta-intake-coordinator-context.mjs"
        self._write(entry, ("import " + json.dumps(str(source)) + ";\n").encode(), 0o444)
        workspace = self.root / "actual-build"
        workspace.mkdir(mode=0o700)
        bundle, loader = PACKAGER._bundle_entry(entry, os.geteuid(), workspace)
        _, builtins = PACKAGER._strict_esbuild_metafile((workspace / "bundle-metafile.json").read_bytes())
        self.assertEqual(PACKAGER.ALLOWED_BUILTINS, frozenset((
            "node:crypto", "node:fs", "node:path", "node:sqlite", "node:util",
        )))
        self.assertTrue(set(builtins).issubset(PACKAGER.ALLOWED_BUILTINS))
        self.assertIn(b"loadOperationalWritableCoordinatorContext", bundle)
        self.assertIn(b"loadOperationalV2DispatchChannel", bundle)
        self.assertNotIn(b"DynamoDBClient", bundle)
        self.assertNotIn(b"SQSClient", bundle)
        self.assertNotIn(b"SESv2Client", bundle)
        self.assertEqual(loader, PACKAGER._loader_source(builtins))

    def test_owner_login_review_and_recovery_bundle_under_the_same_restricted_policy(self):
        # The selected entry is not imported by the ordinary launcher yet.
        # Retain its exports explicitly so tree shaking cannot hide a failure.
        entry = self.root / "owner-entry.mjs"
        modules = {
            "owner-revision-runtime": ("runOwnerLoginRuntime", "runOwnerReviewRuntime", "runOwnerInspectionRuntime",
                                       "runOwnerLogoutRuntime"),
            "owner-revision-coordinator": ("runPinnedOwnerLogin", "runPinnedOwnerSessionLogin",
                                           "runPinnedOwnerRevisionRequests", "runPinnedOwnerRevisionWrite",
                                           "runPinnedOwnerSessionRevisionWriteOnce", "runPinnedOwnerSessionLogoutOnce"),
            "owner-session-profile": ("openOwnerSessionProfile", "closeOwnerSessionProfile"),
            "owner-session-domain": ("prepareOwnerLogin", "applyOwnerLogin", "applyOwnerLogout", "requireOwnerSession",
                                     "discardPreparedOwnerLogin", "inspectPreparedOwnerLogin", "inspectOwnerLogout", "ownerSessionExpiry"),
            "owner-revision-pinned": ("verifyPinnedOwnerSessionLive", "loginPinnedOwnerSession", "logoutPinnedOwnerSession",
                                      "writePinnedOwnerSessionRevision", "reconcilePinnedOwnerSession",
                                      "observePinnedOwnerSessionTerminal", "cancelPinnedOwnerSessionLogin", "cancelPinnedOwnerSessionLogout",
                                      "reconcilePinnedOwnerSessionRevision", "observePinnedOwnerSessionRevisionTerminal",
                                      "reconcilePinnedOwnerRevision", "observePinnedOwnerRevisionTerminal",
                                      "reconcilePinnedOwnerLogin", "observePinnedOwnerLoginTerminal",
                                      "cancelPinnedOwnerLogin"),
        }
        source = "".join("export { " + ", ".join(names) + " } from "
                         + json.dumps(str(ROOT / "server/intake" / (module + ".mjs"))) + ";\n"
                         for module, names in modules.items())
        self._write(entry, source.encode(), 0o444)
        workspace = self.root / "owner-build"
        workspace.mkdir(mode=0o700)
        bundle, loader = PACKAGER._bundle_entry(entry, os.geteuid(), workspace)
        _, builtins = PACKAGER._strict_esbuild_metafile((workspace / "bundle-metafile.json").read_bytes())
        self.assertTrue(set(builtins).issubset(PACKAGER.ALLOWED_BUILTINS))
        for names in modules.values():
            for name in names:
                self.assertIn(name.encode(), bundle)
        for client in (b"DynamoDBClient", b"SQSClient", b"SESv2Client"):
            self.assertNotIn(client, bundle)
        self.assertEqual(loader, PACKAGER._loader_source(builtins))

    def test_process_binding_remains_forbidden_by_source_policy(self):
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            PACKAGER._strict_source_policy(b'process.binding("fs");\n')

    def test_witness_channel_and_signature_verifier_keep_the_restricted_bundle_policy(self):
        entry = self.root / "witness-entry.mjs"
        channel = ROOT / "server/intake/operational-v2-witness-channel.mjs"
        verifier = ROOT / "server/intake/operational-v2-witness-observation.mjs"
        source = (
            "export { loadOperationalV2WitnessChannel, observeOperationalV2WitnessChannel, closeOperationalV2WitnessChannel } from "
            + json.dumps(str(channel)) + ";\n"
            + "export { verifyOperationalV2WitnessObservation } from "
            + json.dumps(str(verifier)) + ";\n"
        )
        self._write(entry, source.encode(), 0o444)
        workspace = self.root / "witness-build"
        workspace.mkdir(mode=0o700)
        bundle, loader = PACKAGER._bundle_entry(entry, os.geteuid(), workspace)
        _, builtins = PACKAGER._strict_esbuild_metafile((workspace / "bundle-metafile.json").read_bytes())
        self.assertTrue(set(builtins).issubset(PACKAGER.ALLOWED_BUILTINS))
        self.assertIn(b"loadOperationalV2WitnessChannel", bundle)
        self.assertIn(b"verifyOperationalV2WitnessObservation", bundle)
        for client in (b"DynamoDBClient", b"SQSClient", b"SESv2Client"):
            self.assertNotIn(client, bundle)
        self.assertEqual(loader, PACKAGER._loader_source(builtins))

    def test_fixed_witness_artifact_loader_keeps_the_restricted_bundle_policy(self):
        entry = self.root / "artifact-entry.mjs"
        source = ROOT / "server/intake/operational-v2-coordinator-artifact-loader.mjs"
        self._write(entry, ("export { loadOperationalV2CoordinatorArtifacts } from " + json.dumps(str(source)) + ";\n").encode(), 0o444)
        workspace = self.root / "artifact-build"
        workspace.mkdir(mode=0o700)
        bundle, loader = PACKAGER._bundle_entry(entry, os.geteuid(), workspace)
        _, builtins = PACKAGER._strict_esbuild_metafile((workspace / "bundle-metafile.json").read_bytes())
        self.assertTrue(set(builtins).issubset(PACKAGER.ALLOWED_BUILTINS))
        self.assertIn(b"loadOperationalV2CoordinatorArtifacts", bundle)
        for forbidden in (b"DynamoDBClient", b"SQSClient", b"SESv2Client", b"resolveOperationalV2UnifiedWitnessBindings"):
            self.assertNotIn(forbidden, bundle)
        self.assertEqual(loader, PACKAGER._loader_source(builtins))

    def test_candidate_rejects_symlink_descendant_substitution_and_writable_chain(self):
        fact = self._build()
        release = Path(fact["releaseDir"])
        identity = {"uid": os.geteuid(), "gid": os.getegid()}
        wrong_name = self.output / ("sha256-" + "1" * 64)
        shutil.copytree(release, wrong_name)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            PACKAGER.verify_candidate(wrong_name, os.geteuid(), True, identity)
        alias = self.output / ("sha256-" + "0" * 64)
        alias.symlink_to(release, target_is_directory=True)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            PACKAGER.verify_candidate(alias, os.geteuid(), True, identity)
        alias.unlink()
        saved_app = release / "saved-app"
        os.chmod(release, 0o755)
        (release / "app").rename(saved_app)
        (release / "app").symlink_to(saved_app, target_is_directory=True)
        os.chmod(release, 0o555)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            PACKAGER.verify_candidate(release, os.geteuid(), True, identity)
        os.chmod(release, 0o755)
        (release / "app").unlink()
        saved_app.rename(release / "app")
        os.chmod(release, 0o555)
        os.chmod(self.output, 0o770)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            PACKAGER.verify_candidate(release, os.geteuid(), True, identity)
        os.chmod(self.output, 0o700)

    def test_malicious_node_bundle_and_trust_fail_without_release(self):
        self._write(self.bundle, b'import "../escape.mjs";\n', 0o444)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self._build()
        self._write(self.bundle, b"globalThis.closed=true;\n", 0o444)
        self._write(self.node, b"different-node\n", 0o555)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self._build()
        malicious_trust = {
            "version": 1,
            "protocol": PACKAGER.TRUST_PROTOCOL,
            "major": 22,
            "sha256": [self._hash(self.node)],
            "override": True,
        }
        self._write(self.trust, PACKAGER._canonical(malicious_trust), 0o444)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self._build()
        self.assertEqual(tuple(self.output.iterdir()), ())

    def test_dynamic_template_create_require_and_concatenated_loader_fail(self):
        attacks = (
            b'const name="escape"; await import(`./${name}.mjs`);\n',
            b'import {createRequire} from "node:module"; createRequire(import.meta.url)("./escape.cjs");\n',
            b'const loader=globalThis["requ"+"ire"]; loader("./escape.cjs");\n',
            b'Function(String.fromCharCode(105,109,112,111,114,116)+"(\\\"/tmp/x.mjs\\\")")();\n',
            b'eval("globalThis.compromised=true");\n',
            b'import vm from "node:vm"; vm.runInThisContext("1");\n',
            b'process.getBuiltinModule("module").createRequire(import.meta.url)("/tmp/x.cjs");\n',
            b'import("data:text/javascript,export default 1");\n',
            b'import("file:///tmp/x.mjs");\n',
            b'const alias=process; alias["dlo"+"pen"](null,"/tmp/x.node");\n',
            b'import {DatabaseSync} from "node:sqlite"; const db=new DatabaseSync(":memory:",{allowExtension:true}); db.loadExtension("/tmp/x");\n',
        )
        for index, attack in enumerate(attacks):
            with self.subTest(index=index):
                self._write(self.bundle, attack, 0o444)
                with self.assertRaisesRegex(RuntimeError, "unavailable"):
                    self._build()
                self.assertEqual(tuple(self.output.iterdir()), ())

    def test_node22_semantic_validation_checks_version_abi_syntax_and_closed_execution(self):
        shim = self.root / "node22-shim"
        closed = self.root / "closed.mjs"
        probe_line = (
            b'if [ -n "$POSTA_INTAKE_LOADER_PROBE_FD" ]; then '
            b'printf "POSTA_INTAKE_BUNDLE_LOADED_V1\\n" >&"$POSTA_INTAKE_LOADER_PROBE_FD"; fi\n'
        )
        self._write(
            shim,
            b'#!/bin/bash\n'
            b'if [ "$1" = "--version" ]; then printf "v22.9.1\\n"; exit 0; fi\n'
            b'if [ "$1" = "--input-type=module" ]; then printf \'{"modules":"127","node":"22.9.1"}\\n\'; exit 0; fi\n'
            b'if [ "$1" = "--check" ]; then exit 0; fi\n'
            + probe_line
            + b'exit 1\n',
            0o555,
        )
        self._write(closed, b"process.exit(1);\n", 0o444)
        loader = self.root / "loader.mjs"
        bootstrap = self.root / "bootstrap.mjs"
        self._write(loader, PACKAGER._loader_source(()), 0o444)
        self._write(bootstrap, PACKAGER._bootstrap_source(), 0o444)
        PACKAGER._validate_node22_runtime(
            shim, shim.read_bytes(), closed, closed.read_bytes(), loader, loader.read_bytes(), bootstrap, bootstrap.read_bytes()
        )
        missing_marker = shim.read_bytes().replace(probe_line, b"")
        self._write(shim, missing_marker, 0o555)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            PACKAGER._validate_node22_runtime(
                shim, shim.read_bytes(), closed, closed.read_bytes(), loader, loader.read_bytes(), bootstrap, bootstrap.read_bytes()
            )
        self._write(shim, missing_marker.replace(b"v22.9.1", b"v21.9.1", 1), 0o555)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            PACKAGER._validate_node22_runtime(
                shim, shim.read_bytes(), closed, closed.read_bytes(), loader, loader.read_bytes(), bootstrap, bootstrap.read_bytes()
            )

    def test_loader_denies_external_file_data_vm_and_unlisted_builtins(self):
        loader = self.root / "runtime-loader.mjs"
        self._write(loader, PACKAGER._loader_source(("node:fs",)), 0o444)
        program = (
            "import{resolve}from" + json.dumps(loader.as_uri()) + ";"
            "const bad=['external-package','file:///tmp/x.mjs','data:text/javascript,1','node:vm'];"
            "for(const specifier of bad){let denied=false;try{await resolve(specifier,{parentURL:'posta:intake-entry'},()=>({url:specifier}))}catch{denied=true}if(!denied)process.exit(2)}"
            "const ok=await resolve('node:fs',{parentURL:'posta:intake-entry'},(url)=>({url}));if(ok.url!=='node:fs')process.exit(3);"
        )
        result = subprocess.run(
            [shutil.which("node"), "--input-type=module", "--eval", program],
            cwd=ROOT, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            timeout=15, env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "TZ": "UTC"},
        )
        self.assertEqual(result.returncode, 0, result.stderr.decode("utf-8", "replace"))
        loader_text = loader.read_text("ascii")
        self.assertIn("allowExtension:false", loader_text)
        self.assertIn("loadExtension(){throw", loader_text)
        bootstrap_text = PACKAGER._bootstrap_source().decode("ascii")
        for name in ("dlopen", "getBuiltinModule", "binding", "_linkedBinding"):
            self.assertIn(name, bootstrap_text)

        node_runtime = shutil.which("node")
        version = subprocess.run(
            [node_runtime, "--version"], check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            timeout=5,
        ).stdout
        if re.fullmatch(rb"v(?:2[2-9]|[3-9][0-9])\.[0-9]+\.[0-9]+\n", version):
            runtime_bundle = self.root / "runtime-closed.mjs"
            runtime_loader = self.root / "runtime-sqlite-loader.mjs"
            runtime_bootstrap = self.root / "runtime-bootstrap.mjs"
            self._write(
                runtime_bundle,
                b'import{DatabaseSync}from"node:sqlite";let denied=false;try{DatabaseSync.prototype.loadExtension.call({})}catch{denied=true}if(!denied)process.exit(2);process.exit(1);\n',
                0o444,
            )
            self._write(runtime_loader, PACKAGER._loader_source(("node:sqlite",)), 0o444)
            self._write(runtime_bootstrap, PACKAGER._bootstrap_source(), 0o444)
            PACKAGER._run_closed_fd_runtime(
                Path(node_runtime), runtime_bundle, runtime_loader, runtime_bootstrap
            )

    def test_root_installer_context_fails_before_anchor_io(self):
        with mock.patch.object(INSTALLER.sys, "platform", "linux"), \
             mock.patch.object(INSTALLER.os, "getuid", return_value=0), \
             mock.patch.object(INSTALLER.os, "geteuid", return_value=0), \
             mock.patch.object(INSTALLER.os, "getgid", return_value=1000), \
             mock.patch.object(INSTALLER.os, "getegid", return_value=1000), \
             mock.patch.object(INSTALLER.PACKAGER, "_read_fixed_root_owned") as read_anchor:
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                INSTALLER.install()
            read_anchor.assert_not_called()
        source = INSTALLER_PATH.read_text("utf-8")
        self.assertLess(source.index("if __name__ == \"__main__\" and not _root_linux_context()"), source.index("SPEC.loader.exec_module(PACKAGER)"))

    def test_linux_builder_status_binds_ids_groups_capabilities_and_nnp(self):
        identity = {"uid": 1000, "gid": 1000, "groups": [1000, 1001]}
        status = (
            b"Uid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\n"
            b"Groups:\t1001 1000\nNoNewPrivs:\t1\nCapInh:\t0000000000000000\n"
            b"CapPrm:\t0000000000000000\nCapEff:\t0000000000000000\n"
            b"CapBnd:\t0000000000000000\nCapAmb:\t0000000000000000\n"
        )
        PACKAGER._validate_linux_build_status(status, identity)
        for changed in (
            status.replace(b"1000\t1000\t1000\t1000", b"1000\t1000\t1001\t1000", 1),
            status.replace(b"CapEff:\t0000000000000000", b"CapEff:\t0000000000000001"),
            status.replace(b"NoNewPrivs:\t1", b"NoNewPrivs:\t0"),
        ):
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                PACKAGER._validate_linux_build_status(changed, identity)

    def test_production_helpers_have_no_protocol_or_trust_bypass(self):
        self.assertEqual(tuple(inspect.signature(PACKAGER.build_candidate).parameters), ())
        self.assertFalse(hasattr(PACKAGER, "_materialize"))
        self.assertEqual(tuple(inspect.signature(INSTALLER.install).parameters), ())
        self.assertEqual(INSTALLER.EXPECTED_UNIT_SHA256, self._hash(UNIT))
        self.assertEqual(INSTALLER.EXPECTED_LAUNCHER_SHA256, self._hash(LAUNCHER_SOURCE))
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            INSTALLER._assert_production_control_plane(
                self.launcher.read_bytes(), self.unit.read_bytes() + b"malicious-unit\n"
            )
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            INSTALLER._assert_production_control_plane(
                self.launcher.read_bytes() + b"malicious-launcher\n", self.unit.read_bytes()
            )

    def test_policy_9_unit_digest_is_pinned_and_rejected_by_the_production_installer(self):
        candidate = ROOT / "infra/aws/candidates/ingress-proof/posta-intake-coordinator.service"
        self.assertEqual(INSTALLER.FIXTURE_ONLY_INGRESS_PROOF_UNIT_SHA256, self._hash(candidate))
        self.assertFalse(hasattr(INSTALLER, "EXPECTED_INGRESS_PROOF_UNIT_SHA256"))
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            INSTALLER._assert_production_control_plane(self.launcher.read_bytes(), candidate.read_bytes())
        with mock.patch.object(INSTALLER, "_ingress_proof_fixture_marker", return_value=False):
            self.assertFalse(INSTALLER._ingress_proof_fixture_marker())
        INSTALLER._assert_production_control_plane(self.launcher.read_bytes(), candidate.read_bytes(), True)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            INSTALLER._assert_production_control_plane(self.launcher.read_bytes(), candidate.read_bytes() + b"x", True)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            INSTALLER._assert_production_control_plane(self.launcher.read_bytes(), candidate.read_bytes(), "yes")
        self.assertFalse(INSTALLER._ingress_proof_fixture_marker())

    def test_packager_crash_boundaries_are_recoverable(self):
        for boundary in ("artifacts-fsynced", "release-fsynced"):
            with self.subTest(boundary=boundary):
                output = self.root / f"package-crash-{boundary}"
                output.mkdir(mode=0o700)

                def fail(name):
                    if name == boundary:
                        raise RuntimeError("crash")

                with self.assertRaisesRegex(RuntimeError, "crash"):
                    PACKAGER.build_candidate_test_fixture(
                        output, self.node, self.bundle, self.trust, os.geteuid(), fail
                    )
                self.assertEqual(tuple(output.iterdir()), ())

        output = self.root / "package-late-crash"
        output.mkdir(mode=0o700)

        def late(name):
            if name == "release-renamed-before-directory-fsync":
                raise RuntimeError("late crash")

        with self.assertRaisesRegex(RuntimeError, "late crash"):
            PACKAGER.build_candidate_test_fixture(
                output, self.node, self.bundle, self.trust, os.geteuid(), late
            )
        releases = tuple(output.iterdir())
        self.assertEqual(len(releases), 1)
        result = PACKAGER.build_candidate_test_fixture(
            output, self.node, self.bundle, self.trust, os.geteuid()
        )
        self.assertEqual(Path(result["releaseDir"]), releases[0])

    def test_installed_root_matches_launchers_read_only_directory_contract(self):
        fact = self._build()
        layout = self._layout()
        INSTALLER.install_candidate_test_fixture(fact["releaseDir"], self.launcher, self.unit, layout)
        self.assertEqual(layout["releases_root"].stat().st_mode & 0o777, 0o555)
        os.chmod(layout["releases_root"], 0o755)
        with self.assertRaises(RuntimeError):
            INSTALLER.install_candidate_test_fixture(fact["releaseDir"], self.launcher, self.unit, layout)

    def test_installer_is_idempotent_and_selection_is_published_last(self):
        fact = self._build()
        layout = self._layout()
        seen = []
        first = INSTALLER.install_candidate_test_fixture(
            fact["releaseDir"], self.launcher, self.unit, layout, seen.append
        )
        second = INSTALLER.install_candidate_test_fixture(
            fact["releaseDir"], self.launcher, self.unit, layout
        )
        self.assertEqual(first, second)
        self.assertEqual(seen[-1], "selection-published")
        self.assertLess(seen.index("unit-fsynced"), seen.index("selection-fsynced"))
        self.assertFalse(any("current" in str(path) for path in self.root.rglob("*")))

    def test_fixture_release_and_selection_cannot_promote(self):
        fact = self._build()
        layout = self._layout()
        INSTALLER.install_candidate_test_fixture(fact["releaseDir"], self.launcher, self.unit, layout)
        selection = layout["selection"].read_bytes()
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            PACKAGER.LAUNCHER._strict_selection(selection, str(layout["releases_root"]), False)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            PACKAGER._strict_manifest((Path(fact["releaseDir"]) / PACKAGER.MANIFEST).read_bytes(), False)

    def test_partial_or_existing_target_fails_without_overwrite(self):
        fact = self._build()
        layout = self._layout()
        self._write(layout["launcher"], b"existing\n", 0o555)
        before = layout["launcher"].read_bytes()
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            INSTALLER.install_candidate_test_fixture(fact["releaseDir"], self.launcher, self.unit, layout)
        self.assertEqual(layout["launcher"].read_bytes(), before)
        self.assertFalse(layout["selection"].exists())

    def test_safe_partial_files_and_release_are_rolled_back_then_completed(self):
        fact = self._build()
        release = Path(fact["releaseDir"])
        layout = self._layout("partial-resume")
        destination = layout["releases_root"] / release.name
        pending_release = layout["releases_root"] / f".{release.name}.pending"
        (pending_release / "bin").mkdir(parents=True, mode=0o700)
        (pending_release / "app").mkdir(mode=0o700)
        os.chmod(pending_release, 0o700)
        node = (release / "bin/node").read_bytes()
        self._write(pending_release / "bin/node", node[: max(1, len(node) // 2)], 0o600)
        self._write(layout["launcher"], self.launcher.read_bytes()[:64], 0o600)
        result = INSTALLER.install_candidate_test_fixture(
            fact["releaseDir"], self.launcher, self.unit, layout
        )
        self.assertTrue(layout["selection"].exists())
        self.assertEqual(result["releaseDir"], str(destination))

        fact = self._build()
        layout = self._layout("partial-selection")

        def stop_before_selection(name):
            if name == "before-selection":
                raise RuntimeError("power loss")

        with self.assertRaisesRegex(RuntimeError, "power loss"):
            INSTALLER.install_candidate_test_fixture(
                fact["releaseDir"], self.launcher, self.unit, layout, stop_before_selection
            )
        destination = layout["releases_root"] / Path(fact["releaseDir"]).name
        selection = INSTALLER._selection(
            destination, self.launcher.read_bytes(), self.python.read_bytes(), self.unit.read_bytes(), True
        )
        pending = layout["selection"].parent / f".{layout['selection'].name}.pending"
        self._write(pending, selection[: max(1, len(selection) // 2)], 0o600)
        INSTALLER.install_candidate_test_fixture(
            fact["releaseDir"], self.launcher, self.unit, layout
        )
        self.assertEqual(layout["selection"].read_bytes(), selection)

    def test_crashes_before_selection_leave_no_selection_and_after_rename_reconcile(self):
        boundaries = ("release-root-sealed", "release-files-fsynced", "release-renamed-before-directory-fsync", "launcher-fsynced", "unit-fsynced", "before-selection", "selection-fsynced")
        for boundary in boundaries:
            with self.subTest(boundary=boundary):
                fact = self._build()
                layout = self._layout(f"crash-{boundary}")
                def fail(name):
                    if name == boundary:
                        raise RuntimeError("crash")
                with self.assertRaisesRegex(RuntimeError, "crash"):
                    INSTALLER.install_candidate_test_fixture(fact["releaseDir"], self.launcher, self.unit, layout, fail)
                self.assertFalse(layout["selection"].exists())
                recovered = INSTALLER.install_candidate_test_fixture(
                    fact["releaseDir"], self.launcher, self.unit, layout
                )
                self.assertTrue(layout["selection"].exists())
                self.assertTrue(recovered["fixtureOnly"])
        fact = self._build()
        layout = self._layout("late-crash")
        def late(name):
            if name == "selection-renamed-before-directory-fsync":
                raise RuntimeError("late crash")
        with self.assertRaisesRegex(RuntimeError, "late crash"):
            INSTALLER.install_candidate_test_fixture(fact["releaseDir"], self.launcher, self.unit, layout, late)
        self.assertTrue(layout["selection"].exists())
        INSTALLER.install_candidate_test_fixture(fact["releaseDir"], self.launcher, self.unit, layout)


if __name__ == "__main__":
    unittest.main()
