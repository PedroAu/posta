import hashlib
import importlib.util
import json
from pathlib import Path
import unittest


SPEC = importlib.util.spec_from_file_location(
    "closed_pair_fixture_tested",
    Path(__file__).resolve().parents[1] / "scripts/posta_main_receipt_closed_pair_fixture.py",
)
PAIR = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PAIR)


def encode(value, *, sorted_keys=True):
    return (json.dumps(value, sort_keys=sorted_keys, separators=(",", ":")) + "\n").encode("ascii")


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def pin(raw):
    return encode({"protocol": PAIR.DECLARATION_PIN, "version": 1, "declarationSha256": digest(raw)})


def projection_pin(value):
    return encode({"protocol": PAIR.PROJECTION_PIN, "version": 1, "projectionSha256": value}, sorted_keys=False)


class ClosedPairFixtureTest(unittest.TestCase):
    def setUp(self):
        python_path = "/usr/bin/python3"
        python_sha = "1" * 64
        policy = {"profile": "RoleProfileV2", "version": 5, "helpers": {"authority": {}, "witness": {}},
                  "units": {unit: {} for unit in ("posta-witness-observe.service", "posta-witness-egress-main.service",
                                                 "posta-witness-egress-dlq.service")},
                  "artifacts": {}, "fragments": {}}
        integrity = {"profile": "RoleProfileV2", "version": 1, "policyVersion": 5, "sources": {}, "fragments": {},
                     "interpreter": {"path": "/usr/bin/python3.11", "sha256": python_sha}}
        self.declaration = {"protocol": PAIR.DECLARATION, "version": 1, "mode": "CLOSED", "projectionSha256": "2" * 64}
        self.inputs = {"projection_pin": projection_pin("2" * 64)}
        for role, protocol, service, launcher_name, root, marker in (
            ("application", "POSTA_APPLICATION", "posta-application", "posta-operational-application-openat.py",
             "operational-application", "a"),
            ("coordinator", "POSTA_INTAKE_COORDINATOR", "posta-intake-coordinator", "posta-intake-coordinator-openat.py",
             "operational-intake-coordinator", "c"),
        ):
            launcher = "/opt/posta/libexec/" + launcher_name
            unit = service + ".service"
            unit_sha = digest(unit.encode())
            policy["artifacts"][launcher] = integrity["sources"][launcher] = digest(launcher.encode())
            policy["fragments"][unit] = integrity["fragments"]["/etc/systemd/system/" + unit] = unit_sha
            policy["units"][unit] = {name: [] for name in ("ExecStart", "ExecCondition", "ExecStartPre", "ExecStartPost",
                                                            "ExecReload", "ExecStop", "ExecStopPost")}
            policy["units"][unit]["ExecStart"] = [{"path": python_path, "argv": [python_path, "-I", "-B", launcher],
                                                  "ignoreFailure": False}]
            manifest = encode({"artifacts": {name: {"mode": "0555" if name == "bin/node" else "0444",
                                                     "sha256": marker * 64, "size": 123}
                                            for name in ("bin/node", "app/intake-coordinator-context.mjs",
                                                         "app/intake-bootstrap.mjs", "app/intake-loader.mjs")},
                               "builderGid": 23001, "builderUid": 23001, "protocol": protocol + "_RELEASE_V1",
                               "requiredOwnerUid": 0, "runtimeArchitecture": "aarch64", "runtimePlatform": "linux", "version": 1})
            selection = encode({"launcherSha256": policy["artifacts"][launcher], "manifestSha256": digest(manifest),
                                "protocol": protocol + "_RELEASE_SELECTION_V1", "pythonSha256": python_sha,
                                "releaseDir": f"/opt/posta/releases/{root}/sha256-{digest(manifest)}",
                                "unitSha256": unit_sha, "version": 1})
            self.declaration[role] = {"selectionSha256": digest(selection), "manifestSha256": digest(manifest)}
            self.inputs[f"{role}_selection"] = selection
            self.inputs[f"{role}_manifest"] = manifest
        self.policy, self.integrity = policy, integrity
        self._rebind_policy()
        self.original = encode(self.declaration)
        self.trusted_pin = pin(self.original)

    def _rebind_policy(self):
        self.inputs["role_policy"] = encode(self.policy)
        sha = digest(self.inputs["role_policy"])
        self.integrity["rolePolicy"] = {"path": "/opt/posta-supervisor/lib/posta-role-policy-v2.json", "sha256": sha}
        self.inputs["integrity_manifest"] = encode(self.integrity)
        self.declaration["policy"] = {"profile": "RoleProfileV2", "version": self.policy["version"], "rolePolicySha256": sha,
                                      "integrityManifestSha256": digest(self.inputs["integrity_manifest"])}

    def verify(self, raw=None, *, repin=False):
        if raw is None:
            raw = encode(self.declaration)
        return PAIR.verify_closed_e2_pair_fixture(raw, declaration_pin=pin(raw) if repin else self.trusted_pin, **self.inputs)

    def _replace_application_manifest(self, mutate):
        manifest = json.loads(self.inputs["application_manifest"])
        mutate(manifest)
        raw = self.inputs["application_manifest"] = encode(manifest)
        selection = json.loads(self.inputs["application_selection"])
        selection["manifestSha256"] = digest(raw)
        selection["releaseDir"] = f"/opt/posta/releases/operational-application/sha256-{digest(raw)}"
        selected = self.inputs["application_selection"] = encode(selection)
        self.declaration["application"] = {"selectionSha256": digest(selected), "manifestSha256": digest(raw)}

    def test_verified_declaration_has_only_closed_fixture_observations(self):
        result = self.verify()
        self.assertEqual(result["declarationSha256"], digest(self.original))
        self.assertEqual(result["projectionSha256"], "2" * 64)
        self.assertIs(result["fixtureOnly"], True)
        self.assertEqual((result["profile"], result["policyVersion"], result["mode"]), ("RoleProfileV2", 5, "CLOSED"))
        for key in ("selectionActive", "authorityCurrent", "admission", "send", "productionReady"):
            self.assertIs(result[key], False)

    def test_independently_valid_replacement_pair_cannot_override_trusted_pin(self):
        self._replace_application_manifest(lambda manifest: manifest["artifacts"]["bin/node"].update(sha256="e" * 64))
        with self.assertRaises(ValueError):
            self.verify()
        self.assertEqual(self.verify(repin=True)["declarationSha256"], digest(encode(self.declaration)))

    def test_repinning_swapped_role_bytes_does_not_validate_them(self):
        self.declaration["application"], self.declaration["coordinator"] = self.declaration["coordinator"], self.declaration["application"]
        for suffix in ("selection", "manifest"):
            app, main = f"application_{suffix}", f"coordinator_{suffix}"
            self.inputs[app], self.inputs[main] = self.inputs[main], self.inputs[app]
        with self.assertRaises(ValueError):
            self.verify(repin=True)

    def test_projection_pin_cannot_be_substituted_or_reinterpreted(self):
        self.inputs["projection_pin"] = projection_pin("3" * 64)
        with self.assertRaises(ValueError):
            self.verify()
        self.inputs["projection_pin"] = encode({"protocol": PAIR.PROJECTION_PIN, "version": 1, "projectionSha256": "2" * 64})
        with self.assertRaises(ValueError):
            self.verify()

    def test_downgrade_or_wrong_companion_policy_fails_even_when_repinned(self):
        for version in (4, 6, True):
            with self.subTest(version=version):
                self.policy["version"] = self.integrity["policyVersion"] = version
                self._rebind_policy()
                with self.assertRaises(ValueError):
                    self.verify(repin=True)
        self.policy["version"] = self.integrity["policyVersion"] = 5
        self.policy["units"]["posta-intake-coordinator.service"]["ExecStart"][0]["argv"][-1] = "/tmp/wrong.py"
        self._rebind_policy()
        with self.assertRaises(ValueError):
            self.verify(repin=True)

    def test_requires_canonical_exact_fields_despite_matching_outer_hash(self):
        for raw in (
            self.original.replace(b'"mode":"CLOSED"', b'"mode":"CLOSED","mode":"CLOSED"'),
            self.original.replace(b'"version":1', b'"version":true'),
            self.original.replace(b'"version":1', b'"version":1.0'),
            self.original.replace(b'"version":1', b'"version":1,"selectionActive":false'),
            self.original.rstrip(b"\n"), b" " + self.original, b"a" * 4097,
            encode({**self.declaration, "projectionSha256": "F" * 64}),
            encode({**self.declaration, "protocol": "POSTA_MAIN_CHECKPOINT_ADMINISTRATIVE_SELECTION_V1"}),
        ):
            with self.subTest(raw=raw[:90]), self.assertRaises(ValueError):
                self.verify(raw, repin=True)

    def test_release_protocol_and_artifact_fields_are_semantically_strict(self):
        for name, patch in (
            ("fixture protocol", lambda manifest: manifest.update(protocol="POSTA_APPLICATION_RELEASE_FIXTURE_V1")),
            ("owner bool", lambda manifest: manifest.update(requiredOwnerUid=False)),
            ("artifact size bool", lambda manifest: manifest["artifacts"]["bin/node"].update(size=True)),
            ("artifact size overflow", lambda manifest: manifest["artifacts"]["bin/node"].update(size=2**60)),
            ("artifact digest", lambda manifest: manifest["artifacts"]["bin/node"].update(sha256="bad")),
        ):
            with self.subTest(name=name), self.assertRaises(ValueError):
                original = self.inputs.copy(), self.declaration["application"]
                try:
                    self._replace_application_manifest(patch)
                    self.verify(repin=True)
                finally:
                    self.inputs, self.declaration["application"] = original

    def test_actual_release_and_policy_bytes_are_checked_against_declared_hashes(self):
        for entry in ("application_selection", "coordinator_manifest", "role_policy", "integrity_manifest"):
            original = self.inputs[entry]
            replacement = json.loads(original)
            replacement["version"] += 1
            self.inputs[entry] = encode(replacement)
            try:
                with self.subTest(entry=entry), self.assertRaises(ValueError):
                    self.verify()
            finally:
                self.inputs[entry] = original
