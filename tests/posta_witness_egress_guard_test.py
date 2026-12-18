import ast
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import stat
import tempfile
import types
import unittest
from unittest.mock import MagicMock, call, patch


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "posta_witness_egress_guard",
    ROOT / "scripts/posta-witness-egress-guard.py",
)
GUARD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GUARD)


def config(kind="main"):
    return {
        "elementTtlSeconds": 30,
        "fqdn": f"{kind}-witness.example.com",
        "port": 443,
        "refreshSeconds": 10,
        "version": 1,
    }


def nft_document(kind="main", uid=123, ttl=30):
    table = f"posta_witness_egress_{kind}"
    uid_match = {"match": {"op": "==", "left": {"meta": {"key": "skuid"}}, "right": uid}}
    port_match = {"match": {"op": "==", "left": {"payload": {"protocol": "tcp", "field": "dport"}}, "right": 443}}
    def address_match(protocol, name):
        return {"match": {"op": "==", "left": {"payload": {"protocol": protocol, "field": "daddr"}}, "right": f"@{name}"}}
    return {"nftables": [
        {"metainfo": {"version": "1", "release_name": "fixture", "json_schema_version": 1}},
        {"table": {"family": "inet", "name": table, "handle": 1}},
        {"set": {"family": "inet", "name": "allowed_v4", "table": table, "type": "ipv4_addr", "handle": 1, "flags": ["timeout"], "elem": [{"elem": {"val": "8.8.8.8", "timeout": ttl, "expires": ttl - 1}}]}},
        {"set": {"family": "inet", "name": "allowed_v6", "table": table, "type": "ipv6_addr", "handle": 2, "flags": ["timeout"], "elem": [{"elem": {"val": "2606:4700:4700::1111", "timeout": ttl, "expires": ttl - 1}}]}},
        {"chain": {"family": "inet", "table": table, "name": "output", "handle": 3, "type": "filter", "hook": "output", "prio": -150, "policy": "accept"}},
        {"rule": {"family": "inet", "table": table, "chain": "output", "handle": 4, "expr": [uid_match, port_match, address_match("ip", "allowed_v4"), {"accept": None}]}},
        {"rule": {"family": "inet", "table": table, "chain": "output", "handle": 5, "expr": [uid_match, port_match, address_match("ip6", "allowed_v6"), {"accept": None}]}},
        {"rule": {"family": "inet", "table": table, "chain": "output", "handle": 6, "expr": [uid_match, {"drop": None}]}},
    ]}


class WitnessEgressGuardTest(unittest.TestCase):
    def test_kind_selects_disjoint_fixed_resources(self):
        main = GUARD.selected_kind({GUARD.KIND_ENV: "main"})
        dlq = GUARD.selected_kind({GUARD.KIND_ENV: "dlq"})
        self.assertEqual(main["table"], "posta_witness_egress_main")
        self.assertEqual(dlq["table"], "posta_witness_egress_dlq")
        self.assertEqual(main["state"], Path("/run/posta-authority-egress-v2/main-allowlist.json"))
        self.assertEqual(dlq["state"], Path("/run/posta-authority-egress-v2/dlq-allowlist.json"))
        self.assertNotEqual(main["dialerUser"], dlq["dialerUser"])
        self.assertNotEqual(main["config"], dlq["config"])
        for environment in ({}, {GUARD.KIND_ENV: "MAIN"}, {GUARD.KIND_ENV: "other"}):
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                GUARD.selected_kind(environment)

    def test_config_path_is_fixed_and_ttl_bounded_by_base_contract(self):
        selected = GUARD.KINDS["main"]
        value = config()
        raw = (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")
        info = types.SimpleNamespace()
        with patch.object(GUARD, "read_root_file", return_value=(raw, info)) as read:
            observed, digest, observed_info = GUARD.load_config(selected)
        read.assert_called_once_with(selected["config"], GUARD.MAX_CONFIG_BYTES)
        self.assertEqual(observed, value)
        self.assertEqual(observed_info, info)
        self.assertEqual(digest, hashlib.sha256(raw).hexdigest())
        self.assertEqual(GUARD.MIN_TTL_SECONDS, 15)
        self.assertEqual(GUARD.MAX_TTL_SECONDS, 120)
        invalid = {**value, "fqdn": "127.0.0.1"}
        invalid_raw = (
            json.dumps(invalid, sort_keys=True, separators=(",", ":")) + "\n"
        ).encode("ascii")
        with patch.object(GUARD, "read_root_file", return_value=(invalid_raw, info)), self.assertRaisesRegex(
            RuntimeError, "unavailable"
        ):
            GUARD.load_config(selected)

    def test_nft_tables_uid_rules_and_batches_are_kind_isolated(self):
        for kind in ("main", "dlq"):
            selected = GUARD.KINDS[kind]
            install = GUARD.install_batch(selected, 100 if kind == "main" else 101)
            self.assertIn(f"add table inet posta_witness_egress_{kind}", install)
            self.assertIn(f"meta skuid {100 if kind == 'main' else 101} drop", install)
            other = "dlq" if kind == "main" else "main"
            self.assertNotIn(f"posta_witness_egress_{other}", install)
            refresh = GUARD.refresh_batch(selected, ("8.8.8.8",), 30)
            self.assertIn(f"inet posta_witness_egress_{kind} allowed_v4", refresh)

    def test_observed_ruleset_is_exact_and_cross_kind_rejected(self):
        selected = GUARD.KINDS["main"]
        addresses = ("8.8.8.8", "2606:4700:4700::1111")
        raw = json.dumps(nft_document()).encode("ascii")
        self.assertTrue(GUARD.parse_nft_ruleset(selected, raw, 123, addresses, 30))
        for mutation in (
            nft_document("dlq"),
            nft_document(uid=124),
            nft_document(ttl=31),
        ):
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                GUARD.parse_nft_ruleset(
                    selected, json.dumps(mutation).encode("ascii"), 123, addresses, 30
                )

    def test_resolver_uses_fixed_resolvectl_commands(self):
        fqdn = "main-witness.example.com"
        results = (
            types.SimpleNamespace(
                returncode=0,
                stdout=f"{fqdn} IN A 8.8.8.8\n".encode("ascii"),
                stderr=b"",
            ),
            types.SimpleNamespace(returncode=1, stdout=b"", stderr=b"not found"),
        )
        with patch.object(GUARD.subprocess, "run", side_effect=results) as run:
            self.assertEqual(GUARD.resolve(fqdn), ("8.8.8.8",))
        self.assertEqual(run.call_args_list[0].args[0][:4], [GUARD.RESOLVECTL, "query", "--legend=no", "--type=A"])
        self.assertEqual(run.call_args_list[1].args[0][:4], [GUARD.RESOLVECTL, "query", "--legend=no", "--type=AAAA"])

    def test_state_schema_binds_kind_and_digest(self):
        selected = GUARD.KINDS["main"]
        with patch.object(
            GUARD, "_boot_id", return_value="11111111-1111-4111-8111-111111111111"
        ):
            value = GUARD.state_payload(
                selected, config(), "a" * 64, 123, ("8.8.8.8",), 1_700_000_000, 9_000_000_000
            )
        self.assertEqual(value["kind"], "main")
        self.assertEqual(value["expiresMonotonicNs"], 39_000_000_000)
        unsigned = {key: item for key, item in value.items() if key != "rulesetDigest"}
        expected = hashlib.sha256(
            json.dumps(unsigned, sort_keys=True, separators=(",", ":")).encode("ascii")
        ).hexdigest()
        self.assertEqual(value["rulesetDigest"], expected)

    def test_refresh_observes_kernel_before_publishing_state(self):
        selected = GUARD.KINDS["main"]
        events = []
        with patch.object(GUARD, "resolve", return_value=("8.8.8.8",)), patch.object(
            GUARD, "run_nft", side_effect=lambda *_: events.append("apply")
        ), patch.object(
            GUARD, "observe_ruleset", side_effect=lambda *_: events.append("observe") or True
        ), patch.object(
            GUARD, "state_payload", return_value={"kind": "main", "addresses": ["8.8.8.8"], "elementTtlSeconds": 30}
        ), patch.object(
            GUARD, "publish_state", side_effect=lambda *_, **__: events.append("publish")
        ), patch.object(
            GUARD, "verify_live", side_effect=lambda *_: events.append("verify") or True
        ):
            GUARD.refresh_once(selected, config(), "a" * 64, 123)
        self.assertEqual(events, ["apply", "observe", "publish", "verify"])

    def test_failed_kernel_observation_never_publishes(self):
        selected = GUARD.KINDS["main"]
        with patch.object(GUARD, "resolve", return_value=("8.8.8.8",)), patch.object(
            GUARD, "run_nft"
        ), patch.object(
            GUARD, "observe_ruleset", side_effect=RuntimeError("unavailable")
        ), patch.object(GUARD, "publish_state") as publish, self.assertRaisesRegex(
            RuntimeError, "unavailable"
        ):
            GUARD.refresh_once(selected, config(), "a" * 64, 123)
        publish.assert_not_called()

    def test_stop_at_each_refresh_boundary_prevents_ready_state(self):
        selected = GUARD.KINDS["main"]
        for boundary in ("resolve", "apply", "observe", "publish"):
            stopped = [False]
            published = []

            def cross(name, result=None):
                if boundary == name:
                    stopped[0] = True
                return result

            def publish(*_args, guard, **_kwargs):
                published.append(True)
                cross("publish")
                guard()

            with self.subTest(boundary=boundary), patch.object(
                GUARD, "resolve", side_effect=lambda *_: cross("resolve", ("8.8.8.8",))
            ), patch.object(
                GUARD, "run_nft", side_effect=lambda *_: cross("apply")
            ), patch.object(
                GUARD, "observe_ruleset", side_effect=lambda *_: cross("observe", True)
            ), patch.object(
                GUARD, "state_payload", return_value={"kind": "main"}
            ), patch.object(
                GUARD, "publish_state", side_effect=publish
            ), patch.object(GUARD, "verify_live") as verify, self.assertRaisesRegex(
                RuntimeError, "unavailable"
            ):
                GUARD.refresh_once(
                    selected, config(), "a" * 64, 123, stopped=lambda: stopped[0]
                )
            if boundary != "publish":
                self.assertEqual(published, [])
            verify.assert_not_called()

    def test_state_expiry_starts_before_nft_installation(self):
        selected = GUARD.KINDS["main"]
        captured = []
        with patch.object(GUARD.time, "time", return_value=1_700_000_000), patch.object(
            GUARD.time, "monotonic", side_effect=[100.0] + [105.0] * 20
        ), patch.object(
            GUARD.time, "monotonic_ns", return_value=100_000_000_000
        ), patch.object(
            GUARD, "_boot_id", return_value="11111111-1111-4111-8111-111111111111"
        ), patch.object(
            GUARD, "resolve", return_value=("8.8.8.8",)
        ), patch.object(GUARD, "run_nft"), patch.object(
            GUARD, "observe_ruleset", return_value=True
        ), patch.object(
            GUARD,
            "publish_state",
            side_effect=lambda _selected, value, guard: captured.append(value) or guard(),
        ), patch.object(GUARD, "verify_live", return_value=True):
            GUARD.refresh_once(selected, config(), "a" * 64, 123)
        self.assertEqual(captured[0]["refreshedMonotonicNs"], 100_000_000_000)
        self.assertEqual(captured[0]["expiresMonotonicNs"], 130_000_000_000)

    def test_atomic_publish_targets_only_selected_state(self):
        selected = GUARD.KINDS["main"]
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            os.chmod(directory, 0o755)
            target = directory / "main-allowlist.json"
            other = directory / "dlq-allowlist.json"
            other.write_text("preserve", encoding="ascii")
            custom = {**selected, "state": target}
            original_directory = GUARD.STATE_DIRECTORY
            GUARD.STATE_DIRECTORY = directory
            try:
                with patch.dict(GUARD.KINDS, {"main": custom}), patch.object(
                    GUARD, "_directory_identity", return_value=(1, 2, 3, 0, 0)
                ):
                    GUARD.publish_state(custom, {"kind": "main"})
            finally:
                GUARD.STATE_DIRECTORY = original_directory
            self.assertEqual(json.loads(target.read_text(encoding="ascii")), {"kind": "main"})
            self.assertEqual(other.read_text(encoding="ascii"), "preserve")
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o444)

    def test_invalidate_and_cleanup_never_touch_other_kind(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            os.chmod(directory, 0o755)
            main_path = directory / "main-allowlist.json"
            dlq_path = directory / "dlq-allowlist.json"
            main_path.write_text("main", encoding="ascii")
            dlq_path.write_text("dlq", encoding="ascii")
            selected = {**GUARD.KINDS["main"], "state": main_path}
            original_directory = GUARD.STATE_DIRECTORY
            GUARD.STATE_DIRECTORY = directory
            try:
                with patch.dict(GUARD.KINDS, {"main": selected}), patch.object(
                    GUARD, "_directory_identity", return_value=(1, 2, 3, 0, 0)
                ):
                    GUARD.invalidate_state(selected)
            finally:
                GUARD.STATE_DIRECTORY = original_directory
            self.assertFalse(main_path.exists())
            self.assertEqual(dlq_path.read_text(encoding="ascii"), "dlq")

    def test_force_deny_all_is_scoped_to_selected_table(self):
        selected = GUARD.KINDS["dlq"]
        with patch.object(GUARD, "ensure_table") as ensure, patch.object(
            GUARD, "observe_ruleset", return_value=True
        ) as observe:
            GUARD.force_deny_all(selected, 444)
        ensure.assert_called_once_with(selected, 444)
        observe.assert_called_once_with(selected, 444, (), GUARD.MIN_TTL_SECONDS)

    def test_failure_deny_invalidates_before_rebuilding_empty_policy(self):
        selected = GUARD.KINDS["main"]
        events = []
        with patch.object(
            GUARD, "invalidate_state", side_effect=lambda *_: events.append("invalidate")
        ), patch.object(
            GUARD, "force_deny_all", side_effect=lambda *_: events.append("deny")
        ):
            GUARD._deny(selected, 123)
        self.assertEqual(events, ["invalidate", "deny"])

    def test_startup_seals_kind_before_loading_config(self):
        selected = GUARD.KINDS["main"]
        events = []
        account = types.SimpleNamespace(pw_uid=123)
        environment = {"NODE_ENV": "production", GUARD.KIND_ENV: "main"}
        with patch.object(GUARD.sys, "platform", "linux"), patch.object(
            GUARD.sys, "argv", ["guard"]
        ), patch.dict(GUARD.os.environ, environment, clear=True), patch.object(
            GUARD.os, "geteuid", return_value=0
        ), patch.object(
            GUARD.pwd, "getpwnam", return_value=account
        ), patch.object(
            GUARD, "_directory_identity", return_value=(1, 2, 3, 0, 0)
        ), patch.object(
            GUARD, "_deny", side_effect=lambda *_: events.append("deny")
        ), patch.object(
            GUARD,
            "load_config",
            side_effect=lambda *_: events.append("load") or (_ for _ in ()).throw(RuntimeError("unavailable")),
        ), self.assertRaisesRegex(RuntimeError, "unavailable"):
            GUARD.main()
        self.assertEqual(events, ["deny", "load"])

    def test_zero_argv_fixed_kind_and_no_provider_or_secret_surface(self):
        source = (ROOT / "scripts/posta-witness-egress-guard.py").read_text(encoding="utf-8")
        self.assertIn("sys.argv[1:] in ([], [\"--cleanup\"])", source)
        self.assertIn("POSTA_WITNESS_EGRESS_KIND", source)
        self.assertNotRegex(source, r"SendEmail|ReceiveMessage|DeleteMessage|clientSecret|privateKey")
        self.assertNotIn("posta-authority-egress-guard.py", source)

    def test_candidate_units_are_kind_fixed_and_cleanup_fail_closed(self):
        directory = ROOT / "infra/aws/candidates/paired"
        units = {
            kind: (directory / f"posta-authority-egress-v2-{kind}-guard.service").read_text(
                encoding="utf-8"
            )
            for kind in ("main", "dlq")
        }
        for kind, unit in units.items():
            self.assertIn(f"Environment=POSTA_WITNESS_EGRESS_KIND={kind}", unit)
            self.assertIn(
                "ExecStopPost=/usr/bin/python3 -I -B /opt/posta/libexec/posta-witness-egress-guard.py --cleanup",
                unit,
            )
            self.assertIn(f"posta-witness-egress-{kind}.json", unit)
            self.assertIn("RuntimeDirectory=posta-authority-egress-v2", unit)
            self.assertIn("RuntimeDirectoryPreserve=yes", unit)
            self.assertIn("RestrictAddressFamilies=AF_UNIX AF_NETLINK", unit)
            self.assertIn("CapabilityBoundingSet=CAP_NET_ADMIN", unit)
            self.assertNotRegex(unit, r"(?m)^\[Install\]$")
        self.assertNotIn("posta-witness-egress-dlq.json", units["main"])
        self.assertNotIn("posta-witness-egress-main.json", units["dlq"])


class SupervisedExecutablesDoNotSpawnTest(unittest.TestCase):
    """Every process in a supervised cgroup is counted by role inspection."""

    FORBIDDEN_MODULES = {
        "subprocess", "_posixsubprocess", "multiprocessing", "ctypes", "_ctypes",
        "pty", "asyncio", "concurrent", "runpy", "code", "pdb",
    }
    FORBIDDEN_OS = {"fork", "forkpty", "system", "popen", "register_at_fork"}

    def forbidden_os(self, name):
        return name in self.FORBIDDEN_OS or name.startswith(("spawn", "posix_spawn", "exec"))

    def spawning_calls(self, path, allow_exec=0):
        tree = ast.parse(Path(path).read_text())
        found = []
        os_names = set()
        module_names = {}
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    root = alias.name.split(".")[0]
                    bound = alias.asname or root
                    if root in self.FORBIDDEN_MODULES:
                        found.append(f"import {alias.name}")
                        module_names[bound] = root
                    if root == "os":
                        os_names.add(bound)
            elif isinstance(node, ast.ImportFrom):
                root = (node.module or "").split(".")[0]
                if root in self.FORBIDDEN_MODULES:
                    found.append(f"from {node.module} import")
                elif root == "os":
                    found += [f"from os import {a.name}" for a in node.names
                              if self.forbidden_os(a.name) or a.name == "*"]
                elif root == "importlib":
                    found += [f"from importlib import {a.name}" for a in node.names
                              if a.name in {"import_module", "*"}]
        exec_calls = 0
        for node in ast.walk(tree):
            if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
                if node.value.id in os_names and self.forbidden_os(node.attr):
                    found.append(f"os.{node.attr}")
                if node.value.id == "importlib" and node.attr == "import_module":
                    found.append("importlib.import_module")
            elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
                name = node.func.id
                if name in {"__import__", "eval"}:
                    found.append(f"{name}()")
                elif name == "exec":
                    exec_calls += 1
                elif name == "getattr" and node.args and isinstance(node.args[0], ast.Name) \
                        and node.args[0].id in os_names | set(module_names):
                    found.append("getattr(os-or-forbidden-module)")
        if exec_calls > allow_exec:
            found.append("exec()")
        return found

    def test_unit_executables_except_coordinator_launcher_do_not_spawn(self):
        units = ROOT / "infra/aws/candidates/paired"
        executables = set()
        for unit in ("posta-witness-observe", "posta-witness-egress-main", "posta-witness-egress-dlq"):
            text = (units / f"{unit}.service").read_text()
            executables |= set(
                line.rsplit("/", 1)[1].strip()
                for line in text.splitlines()
                if line.startswith("ExecStart=")
            )
        self.assertEqual(
            executables, {"posta-witness-observe-service.py", "posta-witness-egress-dialer.py"})
        scripts = ROOT / "scripts"
        # The observer executes the pinned core from captured bytes (one exec);
        # that core runs in the same cgroup, so it is scanned as well.
        self.assertIn("exec(compile(source, CORE_PATH", (scripts / "posta-witness-observe-service.py").read_text())
        targets = {
            "posta-witness-observe-service.py": 1,
            "posta-witness-observe-unix.py": 0,
            "posta-witness-egress-dialer.py": 0,
            "posta-authority-egress-dialer.py": 0,
        }
        for name, allowed_exec in targets.items():
            with self.subTest(name=name):
                self.assertEqual(self.spawning_calls(scripts / name, allowed_exec), [])

    def test_guard_detects_spawn_variants(self):
        samples = {
            "import subprocess\nsubprocess.run(['x'])": "import subprocess",
            "import os as o\no.fork()": "os.fork",
            "from os import fork": "from os import fork",
            "from os import posix_spawn as p": "from os import posix_spawn",
            "import os\nos.execv('/x', [])": "os.execv",
            "import os\nos.spawnl(0, 'x')": "os.spawnl",
            "import os\ngetattr(os, 'fork')()": "getattr(os-or-forbidden-module)",
            "import _posixsubprocess": "import _posixsubprocess",
            "import ctypes": "import ctypes",
            "import multiprocessing as m": "import multiprocessing",
            "import asyncio\nasyncio.create_subprocess_exec('x')": "import asyncio",
            "from concurrent.futures import ProcessPoolExecutor": "from concurrent.futures import",
            "__import__('subprocess')": "__import__()",
            "import importlib\nimportlib.import_module('subprocess')": "importlib.import_module",
            "exec('1')": "exec()",
        }
        with tempfile.TemporaryDirectory() as directory:
            for source, expected in samples.items():
                with self.subTest(source=source):
                    sample = Path(directory) / "x.py"
                    sample.write_text(source + "\n")
                    self.assertIn(expected, self.spawning_calls(sample))
            sample = Path(directory) / "clean.py"
            sample.write_text("import os\nos.getpid()\n")
            self.assertEqual(self.spawning_calls(sample), [])


if __name__ == "__main__":
    unittest.main()
