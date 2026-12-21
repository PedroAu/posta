import ast
import hashlib
import importlib.util
import json
import os
import re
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
        "pty", "asyncio", "concurrent", "runpy", "code", "pdb", "posix",
    }
    DENIED_REFERENCES = {
        "exec", "eval", "compile", "__import__", "globals", "locals", "vars", "getattr",
        "setattr", "delattr", "__builtins__", "builtins",
    }
    IMPORTLIB_ALLOWED = {"spec_from_loader", "module_from_spec"}
    FORBIDDEN_OS = {"fork", "forkpty", "system", "popen", "register_at_fork"}

    def forbidden_os(self, name):
        return name in self.FORBIDDEN_OS or name.startswith(("spawn", "posix_spawn", "exec"))

    def spawning_calls(self, path, allow_exec_in=None):
        tree = ast.parse(Path(path).read_text())
        found = []
        os_names = set()
        sys_names = set()
        builtins_names = set()
        importlib_names = set()
        util_names = set()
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
                    if root == "importlib":
                        if not (allow_exec_in and alias.name == "importlib.util"):
                            found.append(f"import {alias.name}")
                        if alias.name == "importlib.util" and alias.asname:
                            util_names.add(alias.asname)
                        else:
                            importlib_names.add(bound)
                    if root == "builtins":
                        found.append(f"import {alias.name}")
                    if root == "sys":
                        sys_names.add(bound)
                    if root == "builtins":
                        builtins_names.add(bound)
            elif isinstance(node, ast.ImportFrom):
                root = (node.module or "").split(".")[0]
                if root in self.FORBIDDEN_MODULES:
                    found.append(f"from {node.module} import")
                elif root == "os":
                    found += [f"from os import {a.name}" for a in node.names
                              if self.forbidden_os(a.name) or a.name == "*"]
                elif root == "importlib":
                    found.append(f"from importlib import {', '.join(a.name for a in node.names)}")
                elif root == "sys":
                    found += [f"from sys import {a.name}" for a in node.names
                              if a.name in {"modules", "*"}]
                elif root == "builtins":
                    found += [f"from builtins import {a.name}" for a in node.names
                              if a.name in {"exec", "eval", "compile", "__import__", "*"}]
        parents = {child: parent for parent in ast.walk(tree) for child in ast.iter_child_nodes(parent)}
        dangerous_names = os_names | set(module_names)
        exec_calls = []
        for node in ast.walk(tree):
            if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
                base = node.value.id
                if base in os_names and self.forbidden_os(node.attr):
                    found.append(f"os.{node.attr}")
                if base in dangerous_names and node.attr == "__dict__":
                    found.append("os.__dict__")
                if base in builtins_names and node.attr in {"exec", "eval", "compile", "__import__"}:
                    found.append(f"builtins.{node.attr}")
                if base in sys_names and node.attr == "modules":
                    found.append("sys.modules")
            elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
                name = node.func.id
                if name in {"__import__", "eval"}:
                    found.append(f"{name}()")
                elif name == "vars":
                    found.append("vars()")
                elif name == "exec":
                    exec_calls.append(node)
                elif name == "getattr" and node.args and isinstance(node.args[0], ast.Name) \
                        and node.args[0].id in dangerous_names:
                    found.append("getattr(os-or-forbidden-module)")
        # importlib is limited to building an empty module for the pinned exec;
        # nothing may load, execute or import through it, under any alias.
        for _ in range(4):
            for node in ast.walk(tree):
                if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                        and isinstance(node.targets[0], ast.Name):
                    value, target = node.value, node.targets[0].id
                    if isinstance(value, ast.Name) and value.id in importlib_names:
                        importlib_names.add(target)
                    elif isinstance(value, ast.Name) and value.id in util_names:
                        util_names.add(target)
                    elif isinstance(value, ast.Attribute) and isinstance(value.value, ast.Name) \
                            and value.value.id in importlib_names and value.attr == "util":
                        util_names.add(target)
        for node in ast.walk(tree):
            if isinstance(node, ast.Attribute):
                inner = node.value
                is_util = (isinstance(inner, ast.Name) and inner.id in util_names) or (
                    isinstance(inner, ast.Attribute) and isinstance(inner.value, ast.Name)
                    and inner.value.id in importlib_names and inner.attr == "util")
                if isinstance(inner, ast.Name) and inner.id in importlib_names and node.attr != "util":
                    found.append(f"importlib.{node.attr}")
                elif is_util and node.attr not in self.IMPORTLIB_ALLOWED:
                    found.append(f"importlib.util.{node.attr}")
                elif node.attr in {"exec_module", "load_module", "import_module"}:
                    found.append(f"{node.attr}")
                if isinstance(inner, ast.Name) and inner.id in importlib_names and node.attr == "util":
                    parent = parents.get(node)
                    if not (isinstance(parent, ast.Attribute) and parent.value is node) \
                            and not (isinstance(parent, ast.Assign) and parent.value is node):
                        found.append("importlib reference util")
            elif isinstance(node, ast.Name) and node.id in importlib_names | util_names \
                    and isinstance(node.ctx, ast.Load):
                parent = parents.get(node)
                if not (isinstance(parent, ast.Attribute) and parent.value is node) \
                        and not (isinstance(parent, ast.Assign) and parent.value is node):
                    found.append(f"importlib reference {node.id}")
        # Deny by reference: no name that reaches exec/eval/compile/import machinery
        # or the namespaces may appear outside the exact pinned call and the exact
        # getattr(<name>, <name>) / getattr(socket, "<const>", -1) sites.
        permitted = set()
        for call in exec_calls:
            if allow_exec_in and self.is_pinned_exec(call, parents, allow_exec_in):
                permitted.add(call.func)
                permitted.add(call.args[0].func)
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) \
                    and node.func.id == "getattr" and self.is_plain_getattr(node, dangerous_names):
                permitted.add(node.func)
        for node in ast.walk(tree):
            if isinstance(node, ast.Name) and node.id in self.DENIED_REFERENCES and node not in permitted:
                label = {"exec": "exec()", "eval": "eval()", "compile": "compile()",
                         "__import__": "__import__()", "vars": "vars()"}.get(node.id)
                found.append(label or f"reference {node.id}")
        allowed = []
        for call in exec_calls:
            if allow_exec_in and self.is_pinned_exec(call, parents, allow_exec_in):
                allowed.append(call)
            else:
                found.append("exec()")
        if allow_exec_in and len(allowed) != 1:
            found.append("pinned exec count")
        allowed_compiles = {call.args[0] for call in allowed}
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) \
                    and node.func.id == "compile" and node not in allowed_compiles:
                found.append("compile()")
        return found

    @staticmethod
    def is_plain_getattr(call, dangerous_names):
        args = call.args
        if call.keywords or len(args) not in (2, 3) or not isinstance(args[0], ast.Name) \
                or args[0].id in dangerous_names:
            return False
        if len(args) == 2:
            return isinstance(args[1], ast.Name)
        return (args[0].id == "socket" and isinstance(args[1], ast.Constant)
                and isinstance(args[1].value, str) and isinstance(args[2], ast.UnaryOp)
                and isinstance(args[2].op, ast.USub) and isinstance(args[2].operand, ast.Constant))

    @staticmethod
    def is_pinned_exec(call, parents, function_name):
        """Exactly exec(compile(source, CORE_PATH, "exec"), <namespace>) in function_name."""
        inner = call.args[0] if len(call.args) == 2 and not call.keywords else None
        if not (isinstance(inner, ast.Call) and isinstance(inner.func, ast.Name)
                and inner.func.id == "compile" and not inner.keywords and len(inner.args) == 3):
            return False
        source, path, mode = inner.args
        if not (isinstance(source, ast.Name) and source.id == "source"
                and isinstance(path, ast.Name) and path.id == "CORE_PATH"
                and isinstance(mode, ast.Constant) and mode.value == "exec"):
            return False
        namespace = call.args[1]
        if not (isinstance(namespace, ast.Attribute) and namespace.attr == "__dict__"
                and isinstance(namespace.value, ast.Name) and namespace.value.id == "module"):
            return False
        node = call
        while node in parents:
            node = parents[node]
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                return node.name == function_name
        return False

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
        targets = {
            "posta-witness-observe-service.py": "load_core",
            "posta-witness-observe-unix.py": None,
            "posta-witness-egress-dialer.py": None,
            "posta-authority-egress-dialer.py": None,
        }
        for name, allowed_function in targets.items():
            with self.subTest(name=name):
                self.assertEqual(self.spawning_calls(scripts / name, allowed_function), [])

    SPAWNING_IDENTITY = "_scope_supervisor_identity"
    PEER_IDENTITY = "_supervisor_identity"
    PEERS = ("posta_owner_ses_pair_peer.py", "posta_ingress_pair_peer.py", "posta_sns_certificate_pair_peer.py")

    def identity_references(self, source):
        """References to the spawning supervisor identity helper (by name or attribute)."""
        return [node for node in ast.walk(ast.parse(source))
                if (isinstance(node, ast.Attribute) and node.attr == self.SPAWNING_IDENTITY)
                or (isinstance(node, ast.Name) and node.id == self.SPAWNING_IDENTITY)]

    def reachable_spawns(self, source, entry):
        """Spawn-capable references reachable from entry through module-level functions."""
        tree = ast.parse(source)
        functions = {node.name: node for node in tree.body if isinstance(node, ast.FunctionDef)}
        pending, seen, found = [entry], set(), []
        while pending:
            name = pending.pop()
            if name in seen or name not in functions:
                continue
            seen.add(name)
            for node in ast.walk(functions[name]):
                if isinstance(node, ast.Name):
                    if node.id in self.FORBIDDEN_MODULES:
                        found.append(f"{name}: {node.id}")
                    if node.id in functions:
                        pending.append(node.id)
                elif isinstance(node, ast.Attribute) and self.forbidden_os(node.attr):
                    found.append(f"{name}: .{node.attr}")
        return found

    def test_owner_ses_and_pair_peers_never_spawn_even_through_the_identity_helper(self):
        scripts = ROOT / "scripts"
        base = (scripts / "posta_intake_coordinator_openat.py").read_text()
        # The coordinator launcher helper spawns systemctl; the peers must never reach it.
        self.assertIn(f"{self.SPAWNING_IDENTITY}: subprocess",
                      self.reachable_spawns(base, self.SPAWNING_IDENTITY))
        for name in self.PEERS:
            with self.subTest(name=name):
                source = (scripts / name).read_text()
                self.assertEqual(self.spawning_calls(scripts / name), [])
                self.assertEqual(self.identity_references(source), [])
                self.assertEqual(self.reachable_spawns(source, "acquire_" + (
                    "sender" if "owner_ses" in name else "ingress" if "ingress" in name else "certificate") + "_descriptor"), [])
                self.assertEqual(self.reachable_spawns(source, self.PEER_IDENTITY), [])
                calls = [node for node in ast.walk(ast.parse(source)) if isinstance(node, ast.Call)
                         and isinstance(node.func, ast.Name) and node.func.id == self.PEER_IDENTITY]
                self.assertEqual(len(calls), 2)
        with self.subTest(name="posta-owner-ses-supervised-openat.py"):
            launcher = scripts / "posta-owner-ses-supervised-openat.py"
            # The launcher only reads and hashes files, then replaces itself with node
            # (one execve) and loads two pinned helpers with the compile/exec pair.
            self.assertLessEqual(set(self.spawning_calls(launcher)), {"os.execve", "exec()", "compile()"})
            self.assertEqual(self.identity_references(launcher.read_text()), [])
            self.assertEqual(self.reachable_spawns(launcher.read_text(), "main"), ["_run: .execve"])

    def test_identity_guard_fails_on_the_pre_fix_pattern(self):
        scripts = ROOT / "scripts"
        for name in self.PEERS:
            with self.subTest(name=name):
                old = re.sub(rf"(?<!def ){self.PEER_IDENTITY}\(\)", f"base.{self.SPAWNING_IDENTITY}()",
                             (scripts / name).read_text())
                self.assertEqual(len(self.identity_references(old)), 2)
        with self.subTest(name="transitive"):
            sample = ("import subprocess\n"
                      "def helper():\n    return subprocess.run(['x'])\n"
                      "def identity():\n    return helper()\n")
            self.assertEqual(self.reachable_spawns(sample, "identity"), ["helper: subprocess"])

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
            "import posix\nposix.fork()": "import posix",
            "from posix import fork": "from posix import",
            "import sys\nsys.modules['subprocess']": "sys.modules",
            "from sys import modules": "from sys import modules",
            "import os\nvars(os)['fork']()": "vars()",
            "import os\nos.__dict__['fork']()": "os.__dict__",
            "import posix\nposix.__dict__": "os.__dict__",
            "import builtins\nbuiltins.exec('1')": "builtins.exec",
            "import builtins as b\nb.eval('1')": "builtins.eval",
            "import importlib.util\nimportlib.util.spec_from_file_location('x', 'y')": "importlib.util.spec_from_file_location",
            "import importlib\nm.exec_module(x)": "exec_module",
            "import importlib.util\nm = importlib.util.module_from_spec(s)\nm.exec_module(m)": "exec_module",
            "from importlib import util": "from importlib import util",
            "import importlib\nimportlib.import_module('x')": "import importlib",
            "x = compile('1', 'f', 'exec')": "compile()",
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

    PINNED = (
        "CORE_PATH = 'x'\n"
        "def load_core():\n"
        "    source = b''\n"
        "    module = object()\n"
        "    exec(compile(source, CORE_PATH, \"exec\"), module.__dict__)\n"
    )

    def scan(self, source, allowed="load_core"):
        with tempfile.TemporaryDirectory() as directory:
            sample = Path(directory) / "x.py"
            sample.write_text(source)
            return self.spawning_calls(sample, allowed)

    def test_pinned_exec_is_accepted_only_as_exact_ast_call(self):
        self.assertEqual(self.scan(self.PINNED), [])
        # The real observer carries the same shape.
        self.assertEqual(set(self.scan(self.PINNED, None)), {"exec()", "compile()"})

    def test_comment_or_string_cannot_bypass_the_exec_guard(self):
        for decoy in (
            "# exec(compile(source, CORE_PATH, \"exec\")\nexec(\"import subprocess\")\n",
            "'exec(compile(source, CORE_PATH, \"exec\")'\nexec('import subprocess')\n",
        ):
            with self.subTest(decoy=decoy):
                self.assertIn("exec()", self.scan(decoy))
                self.assertIn("pinned exec count", self.scan(decoy))
        # A comment alongside the legitimate exec does not add an allowance.
        self.assertIn("exec()", self.scan(
            self.PINNED + "# exec(compile(source, CORE_PATH, \"exec\")\nexec('1')\n"))

    def test_second_or_misplaced_or_altered_exec_is_refused(self):
        self.assertIn("exec()", self.scan(self.PINNED + "def other():\n    exec('1')\n"))
        self.assertIn("exec()", self.scan(
            self.PINNED + "def other(source, module):\n"
            "    exec(compile(source, CORE_PATH, \"exec\"), module.__dict__)\n"))
        for altered in (
            "exec(compile(other, CORE_PATH, \"exec\"), module.__dict__)",
            "exec(compile(source, 'x', \"exec\"), module.__dict__)",
            "exec(compile(source, CORE_PATH, \"eval\"), module.__dict__)",
            "exec(compile(source, CORE_PATH, \"exec\"), globals())",
            "exec(compile(source, CORE_PATH, \"exec\"))",
        ):
            with self.subTest(altered=altered):
                source = self.PINNED.replace(
                    "exec(compile(source, CORE_PATH, \"exec\"), module.__dict__)", altered)
                self.assertTrue(self.scan(source))
        self.assertIn("eval()", self.scan(self.PINNED + "eval('1')\n"))
        self.assertIn("compile()", self.scan(self.PINNED + "compile('1', 'f', 'exec')\n"))

    def test_reference_and_alias_bypasses_are_refused(self):
        cases = {
            "alias": "e = exec\ne('import os')\n",
            "alias_in_function": "def f(s):\n    g = exec\n    g(s)\n",
            "getattr_builtins": "import builtins\ngetattr(builtins,'exec')('1')\n",
            "builtins_alias": "import builtins\nb=builtins\nb.exec('1')\n",
            "dunder_subscript": "__builtins__['exec']('1')\n",
            "dunder_attr": "__builtins__.exec('1')\n",
            "globals_concat": "globals()['ev'+'al']('1')\n",
            "locals_subscript": "locals()['exec']('1')\n",
            "setattr": "import os\nsetattr(os, 'x', 1)\n",
            "getattr_string": "x = getattr\nx(object, 'y')\n",
            "getattr_constant": "getattr(object, 'exec')\n",
            "eval_alias": "f = eval\nf('1')\n",
            "import_alias": "f = __import__\nf('subprocess')\n",
            "compile_alias": "c = compile\n",
            "from_builtins": "from builtins import exec as e\ne('1')\n",
            "util_alias_find_spec": "import importlib.util as u\nu.find_spec('subprocess')\n",
            "util_alias_resolve": "import importlib.util as u\nu.resolve_name('x', None)\n",
            "importlib_alias": "import importlib as i\ni.import_module('subprocess')\n",
            "util_via_assign": "import importlib.util\nu = importlib.util\nu.find_spec('x')\n",
            "importlib_via_assign": "import importlib\ni = importlib\ni.util.find_spec('x')\n",
            "util_passed_out": "import importlib.util\nhelper(importlib.util)\n",
        }
        for name, extra in cases.items():
            with self.subTest(name=name):
                self.assertTrue(self.scan(self.PINNED + extra), name)
        # Allowed use through an alias stays accepted for the pinned file only.
        ok = self.PINNED.replace("CORE_PATH = 'x'", "import importlib.util as u\nCORE_PATH = 'x'") + \
            "m = u.module_from_spec(u.spec_from_loader('n', loader=None))\n"
        self.assertEqual(self.scan(ok), [])
        self.assertTrue(self.scan(ok, None))

    def test_real_observer_exec_is_the_single_pinned_call(self):
        tree = ast.parse((ROOT / "scripts/posta-witness-observe-service.py").read_text())
        calls = [n for n in ast.walk(tree) if isinstance(n, ast.Call)
                 and isinstance(n.func, ast.Name) and n.func.id == "exec"]
        self.assertEqual(len(calls), 1)


class OwnerSesCustodyDoesNotSpawnTest(unittest.TestCase):
    """Lot S4b-3a: the fd 35-38 custody pieces never spawn, never run systemctl and open only the documented sockets."""

    ANALYSIS = SupervisedExecutablesDoNotSpawnTest("spawning_calls")
    SCRIPTS = ROOT / "scripts"

    def test_the_writer_launcher_only_replaces_itself_with_the_writer(self):
        launcher = self.SCRIPTS / "posta-owner-ses-writer-openat.py"
        self.assertEqual(self.ANALYSIS.spawning_calls(launcher), ["os.execve"])
        self.assertEqual(self.ANALYSIS.reachable_spawns(launcher.read_text(), "run"), ["run: .execve"])
        self.assertEqual(self.ANALYSIS.identity_references(launcher.read_text()), [])
        self.assertEqual(launcher.read_text().count("os.execve("), 1)

    def test_the_v11_sender_launcher_has_the_inert_launchers_spawn_surface_and_no_more(self):
        inert = self.ANALYSIS.spawning_calls(self.SCRIPTS / "posta-owner-ses-supervised-openat.py")
        v11 = self.SCRIPTS / "posta-owner-ses-v11-supervised-openat.py"
        self.assertEqual(sorted(self.ANALYSIS.spawning_calls(v11)), sorted(inert))
        self.assertLessEqual(set(self.ANALYSIS.spawning_calls(v11)), {"os.execve", "exec()", "compile()"})
        self.assertEqual(self.ANALYSIS.reachable_spawns(v11.read_text(), "main"), ["_run: .execve"])
        self.assertEqual(self.ANALYSIS.identity_references(v11.read_text()), [])

    def test_handoff_pair_receiver_and_broker_never_spawn(self):
        self.assertEqual(self.ANALYSIS.spawning_calls(self.SCRIPTS / "posta_owner_ses_handoff_pair.py"), [])
        self.assertEqual(self.ANALYSIS.spawning_calls(self.SCRIPTS / "posta_supervisor_owner_ses_handoff.py"), [])
        # S4b-4a: the writer session starts the writer only through a bootstrap function.
        self.assertLessEqual(set(self.ANALYSIS.spawning_calls(self.SCRIPTS / "posta_supervisor_owner_ses_session.py")),
                             {"reference getattr"})
        # The veto module predates S4b-3a and already carries one getattr; nothing spawn-capable.
        self.assertLessEqual(set(self.ANALYSIS.spawning_calls(self.SCRIPTS / "posta_supervisor_owner_ses_veto.py")),
                             {"reference getattr"})

    def test_no_systemctl_and_no_subprocess_in_the_custody_modules(self):
        for name in ("posta-owner-ses-writer-openat.py", "posta-owner-ses-v11-supervised-openat.py",
                     "posta_owner_ses_handoff_pair.py", "posta_supervisor_owner_ses_handoff.py",
                     "posta_supervisor_owner_ses_veto.py", "posta_supervisor_owner_ses_session.py"):
            tree = ast.parse((self.SCRIPTS / name).read_text())
            code = ast.unparse(ast.Module(body=tree.body[1:], type_ignores=[]))
            for word in ("systemctl", "subprocess", "busctl", "Popen"):
                self.assertNotIn(word, code, (name, word))

    def test_only_the_documented_sockets_are_touched(self):
        # Every connect/bind target is a named constant or the caller-supplied path of the same module.
        allowed = {
            "posta-owner-ses-writer-openat.py": {"broker"},
            "posta_owner_ses_handoff_pair.py": {"path"},
            "posta_supervisor_owner_ses_handoff.py": {"path"},
            "posta_supervisor_owner_ses_veto.py": {"path"},
        }
        for name, targets in allowed.items():
            tree = ast.parse((self.SCRIPTS / name).read_text())
            seen = 0
            for node in ast.walk(tree):
                if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                        and node.func.attr in ("connect", "bind", "sendto", "create_connection", "connect_ex")):
                    seen += 1
                    self.assertIn(ast.unparse(node.args[0]), targets, (name, ast.unparse(node)))
            self.assertGreaterEqual(seen, 1, name)
        # INET names appear only in the sender launcher's refusal probe.
        for name in ("posta-owner-ses-writer-openat.py", "posta_owner_ses_handoff_pair.py",
                     "posta_supervisor_owner_ses_handoff.py", "posta_supervisor_owner_ses_veto.py",
                     "posta_supervisor_owner_ses_session.py"):
            self.assertNotRegex((self.SCRIPTS / name).read_text(), r"AF_INET")
        # The session binds and connects nothing itself: the receiver and the broker own their sockets.
        tree = ast.parse((self.SCRIPTS / "posta_supervisor_owner_ses_session.py").read_text())
        self.assertEqual([ast.unparse(node) for node in ast.walk(tree) if isinstance(node, ast.Call)
                          and isinstance(node.func, ast.Attribute)
                          and node.func.attr in ("connect", "bind", "sendto", "create_connection", "connect_ex",
                                                 "socket", "socketpair")], [])
        tree = ast.parse((self.SCRIPTS / "posta-owner-ses-v11-supervised-openat.py").read_text())
        code = ast.unparse(ast.Module(body=tree.body[1:], type_ignores=[]))
        self.assertEqual(code.count("AF_INET"), 2)
        self.assertEqual(code.count("for family in (socket.AF_INET, socket.AF_INET6):"), 1)

    @staticmethod
    def v11_verifier_source(extra=""):
        text = (ROOT / "scripts/posta_supervisor_release_v2.py").read_text()
        tree = ast.parse(text)
        node = next(item for item in tree.body
                    if isinstance(item, ast.ClassDef) and item.name == "SupervisedOwnerSesV11ReleaseVerifier")
        return "import os\nimport re\nimport stat\nimport hashlib\n" + ast.get_source_segment(text, node) + extra

    def test_the_v11_release_verifier_never_spawns_and_never_runs_systemctl(self):
        with tempfile.TemporaryDirectory() as directory:
            sample = Path(directory) / "verifier.py"
            sample.write_text(self.v11_verifier_source())
            self.assertEqual(self.ANALYSIS.spawning_calls(sample), [])
            self.assertEqual(self.ANALYSIS.identity_references(sample.read_text()), [])
            for word in ("systemctl", "subprocess", "busctl", "Popen", "os.system", "socket.socket", "connect("):
                self.assertNotIn(word, sample.read_text(), word)
            sample.write_text(self.v11_verifier_source("\nimport subprocess\nsubprocess.run(['systemctl'])\n"))
            self.assertIn("import subprocess", self.ANALYSIS.spawning_calls(sample))

    def test_the_v11_sender_unit_runs_only_the_launcher_and_names_no_spawn_or_network_family(self):
        unit = ROOT / "infra/aws/candidates/owner-ses-v11/posta-owner-ses.service"
        lines = [line for line in unit.read_text().splitlines() if line and not line.startswith("#")]
        executables = [line for line in lines if line.startswith(("ExecStart", "ExecStop", "ExecReload", "ExecCondition"))]
        self.assertEqual(executables,
                         ["ExecStart=/usr/bin/python3 -I -B /opt/posta/libexec/posta-owner-ses-v11-supervised-openat.py"])
        launcher = executables[0].rsplit("/", 1)[1]
        self.assertEqual(launcher, "posta-owner-ses-v11-supervised-openat.py")
        self.assertEqual(self.ANALYSIS.reachable_spawns((self.SCRIPTS / launcher).read_text(), "main"), ["_run: .execve"])
        code = "\n".join(lines)
        for word in ("systemctl", "AF_INET", "IPAddressAllow", "Restart=on", "Restart=always"):
            self.assertNotIn(word, code, word)
        self.assertIn("PrivateNetwork=yes", lines)
        self.assertIn("RestrictAddressFamilies=AF_UNIX", lines)
        self.assertIn("Restart=no", lines)

    def test_the_v11_bundle_packager_and_installer_never_spawn(self):
        for name in ("package-owner-ses-v11-release.py", "install-owner-ses-v11-bundle.py"):
            text = (self.SCRIPTS / name).read_text()
            # Build-side scripts load sibling modules by path; that is all the guard may find.
            self.assertLessEqual(set(self.ANALYSIS.spawning_calls(self.SCRIPTS / name)),
                                 {"import importlib.util", "importlib.util.spec_from_file_location", "exec_module",
                                  "import ctypes", "reference getattr"}, name)  # ctypes: renameat2 only
            for word in ("subprocess", "os.system", "Popen", "systemctl", "daemon-reload", "AF_INET", "socket"):
                self.assertNotIn(word, text, (name, word))
            self.assertEqual(self.ctypes_use(text), {"installer": [], "packager": self.RENAMEAT2_ONLY}[
                "packager" if name.startswith("package") else "installer"], name)

    # The only ctypes in the v11 build scripts: one CDLL(None, use_errno=True), one
    # getattr(..., 'renameat2', None) and ctypes.get_errno(). Anything else (another
    # CDLL, another getattr, any other ctypes attribute) is a way to call libc.
    RENAMEAT2_ONLY = ["CDLL(None, use_errno=True)", "get_errno", "getattr(_, 'renameat2', None)"]

    @staticmethod
    def ctypes_use(text):
        import ast
        tree = ast.parse(text)
        allowed = set()  # the getattr Name of the one allowed call form
        found = []
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "getattr" \
                    and len(node.args) == 3 and not node.keywords \
                    and isinstance(node.args[1], ast.Constant) and node.args[1].value == "renameat2" \
                    and isinstance(node.args[2], ast.Constant) and node.args[2].value is None:
                allowed.add(node.func)
                found.append("getattr(_, 'renameat2', None)")
            elif isinstance(node, ast.Call) and ast.unparse(node.func) == "ctypes.CDLL":
                found.append("CDLL(" + ", ".join([ast.unparse(a) for a in node.args]
                                                 + [f"{k.arg}={ast.unparse(k.value)}" for k in node.keywords]) + ")")
        for node in ast.walk(tree):
            if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == "ctypes" \
                    and node.attr != "CDLL":
                found.append(node.attr)
            elif isinstance(node, ast.Name) and node.id == "getattr" and node not in allowed:
                found.append("getattr")
        return sorted(found)

    def test_the_ctypes_allowance_refuses_any_other_libc_call(self):
        text = (self.SCRIPTS / "package-owner-ses-v11-release.py").read_text()
        self.assertEqual(self.ctypes_use(text), self.RENAMEAT2_ONLY)
        for extra in ("\nctypes.CDLL(None).system(b'true')\n", "\ngetattr(ctypes.CDLL(None), 'fork')()\n",
                      "\nctypes.cdll.LoadLibrary(None)\n", "\nf = getattr\n", "\nctypes.pythonapi\n"):
            with self.subTest(extra=extra):
                self.assertNotEqual(self.ctypes_use(text + extra), self.RENAMEAT2_ONLY)

    def test_the_guard_notices_a_spawn_added_to_a_custody_module(self):
        for module in ("posta-owner-ses-writer-openat.py", "posta_owner_ses_handoff_pair.py"):
            with tempfile.TemporaryDirectory() as directory:
                sample = Path(directory) / module
                sample.write_text((self.SCRIPTS / module).read_text() + "\nimport subprocess\nsubprocess.run(['x'])\n")
                self.assertIn("import subprocess", self.ANALYSIS.spawning_calls(sample))


if __name__ == "__main__":
    unittest.main()
