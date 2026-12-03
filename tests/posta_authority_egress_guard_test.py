import importlib.util
import copy
import json
import os
from pathlib import Path
import types
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "posta_authority_egress_guard",
    ROOT / "scripts/posta-authority-egress-guard.py",
)
GUARD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GUARD)


def nft_document(uid=123, ttl=30):
    table = "posta_authority_egress"
    match_uid = {"match": {"op": "==", "left": {"meta": {"key": "skuid"}}, "right": uid}}
    match_port = {
        "match": {
            "op": "==",
            "left": {"payload": {"protocol": "tcp", "field": "dport"}},
            "right": 443,
        }
    }
    return {
        "nftables": [
            {
                "metainfo": {
                    "version": "1.0.6",
                    "release_name": "fixture",
                    "json_schema_version": 1,
                }
            },
            {"table": {"family": "inet", "name": table, "handle": 1}},
            {
                "set": {
                    "family": "inet",
                    "name": "allowed_v4",
                    "table": table,
                    "type": "ipv4_addr",
                    "handle": 1,
                    "flags": ["timeout"],
                    "elem": [
                        {
                            "elem": {
                                "val": "8.8.8.8",
                                "timeout": ttl,
                                "expires": ttl - 1,
                            }
                        }
                    ],
                }
            },
            {
                "set": {
                    "family": "inet",
                    "name": "allowed_v6",
                    "table": table,
                    "type": "ipv6_addr",
                    "handle": 2,
                    "flags": ["timeout"],
                    "elem": [
                        {
                            "elem": {
                                "val": "2606:4700:4700::1111",
                                "timeout": ttl,
                                "expires": ttl - 1,
                            }
                        }
                    ],
                }
            },
            {
                "chain": {
                    "family": "inet",
                    "table": table,
                    "name": "output",
                    "handle": 3,
                    "type": "filter",
                    "hook": "output",
                    "prio": -150,
                    "policy": "accept",
                }
            },
            {
                "rule": {
                    "family": "inet",
                    "table": table,
                    "chain": "output",
                    "handle": 4,
                    "expr": [
                        match_uid,
                        match_port,
                        {
                            "match": {
                                "op": "==",
                                "left": {
                                    "payload": {"protocol": "ip", "field": "daddr"}
                                },
                                "right": "@allowed_v4",
                            }
                        },
                        {"accept": None},
                    ],
                }
            },
            {
                "rule": {
                    "family": "inet",
                    "table": table,
                    "chain": "output",
                    "handle": 5,
                    "expr": [
                        match_uid,
                        match_port,
                        {
                            "match": {
                                "op": "==",
                                "left": {
                                    "payload": {"protocol": "ip6", "field": "daddr"}
                                },
                                "right": "@allowed_v6",
                            }
                        },
                        {"accept": None},
                    ],
                }
            },
            {
                "rule": {
                    "family": "inet",
                    "table": table,
                    "chain": "output",
                    "handle": 6,
                    "expr": [match_uid, {"drop": None}],
                }
            },
        ]
    }


class AuthorityEgressGuardTest(unittest.TestCase):
    def test_config_is_canonical_fixed_https_destination(self):
        value = {
            "elementTtlSeconds": 30,
            "fqdn": "autoridade-posta.rhcursos.com.br",
            "port": 443,
            "refreshSeconds": 10,
            "version": 1,
        }
        raw = (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()
        with patch.object(
            GUARD,
            "read_root_file",
            return_value=(raw, types.SimpleNamespace()),
        ):
            observed, digest, _ = GUARD.load_config(Path("/fixed.json"))
        self.assertEqual(observed, value)
        self.assertRegex(digest, r"^[0-9a-f]{64}$")
        for mutation in (
            {**value, "port": 8443},
            {**value, "fqdn": "127.0.0.1"},
            {**value, "refreshSeconds": 20},
            {**value, "elementTtlSeconds": 121},
            {**value, "url": "https://other.invalid"},
        ):
            candidate = (
                json.dumps(mutation, sort_keys=True, separators=(",", ":")) + "\n"
            ).encode()
            with self.subTest(mutation=mutation), patch.object(
                GUARD,
                "read_root_file",
                return_value=(candidate, types.SimpleNamespace()),
            ), self.assertRaisesRegex(RuntimeError, "unavailable"):
                GUARD.load_config(Path("/fixed.json"))

    def test_resolver_accepts_only_bounded_global_canonical_addresses(self):
        fqdn = "autoridade-posta.rhcursos.com.br"
        raw = (
            b"autoridade-posta.rhcursos.com.br IN A 8.8.8.8\n"
            b"autoridade-posta.rhcursos.com.br. IN A 8.8.8.8\n"
        )
        self.assertEqual(
            GUARD.parse_resolved_records(raw, fqdn, 1),
            ("8.8.8.8",),
        )
        self.assertEqual(
            GUARD.parse_resolved_records(
                b"autoridade-posta.rhcursos.com.br IN AAAA 2606:4700:4700::1111\n",
                fqdn,
                28,
            ),
            ("2606:4700:4700::1111",),
        )
        for value, record_type in (
            (b"autoridade-posta.rhcursos.com.br IN A 127.0.0.1\n", 1),
            (b"autoridade-posta.rhcursos.com.br IN A 10.0.0.1\n", 1),
            (b"autoridade-posta.rhcursos.com.br IN AAAA ::1\n", 28),
            (b"autoridade-posta.rhcursos.com.br IN AAAA fe80::1\n", 28),
            (b"autoridade-posta.rhcursos.com.br IN A 8.8.8.8 extra\n", 1),
            (b"autoridade-posta.rhcursos.com.br  IN A 8.8.8.8\n", 1),
            (b"other.example IN A 8.8.8.8\n", 1),
            (b"autoridade-posta.rhcursos.com.br IN AAAA 2606:4700:4700:0:0:0:0:1111\n", 28),
            (b"autoridade-posta.rhcursos.com.br IN A 8.8.8.8\r\n", 1),
            (b'{"key":{"class":1,"type":1},"address":[8,8,8,8]}\n', 1),
        ):
            with self.subTest(value=value), self.assertRaisesRegex(
                RuntimeError, "unavailable"
            ):
                GUARD.parse_resolved_records(value, fqdn, record_type)

    def test_resolver_uses_exact_legend_free_rr_commands(self):
        fqdn = "autoridade-posta.rhcursos.com.br"
        results = (
            types.SimpleNamespace(
                returncode=0,
                stdout=f"{fqdn} IN A 8.8.8.8\n".encode(),
                stderr=b"",
            ),
            types.SimpleNamespace(returncode=1, stdout=b"", stderr=b"not found\n"),
        )
        with patch.object(GUARD.subprocess, "run", side_effect=results) as run:
            self.assertEqual(GUARD.resolve(fqdn), ("8.8.8.8",))
        self.assertEqual(
            [call.args[0] for call in run.call_args_list],
            [
                [
                    "/usr/bin/resolvectl",
                    "query",
                    "--legend=no",
                    "--type=A",
                    fqdn,
                ],
                [
                    "/usr/bin/resolvectl",
                    "query",
                    "--legend=no",
                    "--type=AAAA",
                    fqdn,
                ],
            ],
        )

    def test_nft_contract_is_uid_port_and_expiring_address_set_only(self):
        install = GUARD.install_batch(123)
        self.assertIn("meta skuid 123 tcp dport 443 ip daddr @allowed_v4 accept", install)
        self.assertIn("meta skuid 123 tcp dport 443 ip6 daddr @allowed_v6 accept", install)
        self.assertIn("meta skuid 123 drop", install)
        self.assertNotIn("policy drop", install)
        refresh = GUARD.refresh_batch(
            ("8.8.8.8", "2606:4700:4700::1111"), 30
        )
        self.assertIn("8.8.8.8 timeout 30s", refresh)
        self.assertIn("2606:4700:4700::1111 timeout 30s", refresh)
        self.assertTrue(refresh.startswith("flush set"))
        self.assertEqual(
            GUARD.deny_all_batch().count("flush set inet posta_authority_egress"),
            2,
        )

    def test_live_nft_parser_accepts_only_exact_rules_sets_and_timeouts(self):
        addresses = ("8.8.8.8", "2606:4700:4700::1111")
        valid = nft_document()
        self.assertTrue(
            GUARD.parse_nft_ruleset(json.dumps(valid).encode(), 123, addresses, 30)
        )

        mutations = []
        wrong_policy = copy.deepcopy(valid)
        wrong_policy["nftables"][4]["chain"]["policy"] = "drop"
        mutations.append(wrong_policy)
        wrong_uid = copy.deepcopy(valid)
        wrong_uid["nftables"][5]["rule"]["expr"][0]["match"]["right"] = 124
        mutations.append(wrong_uid)
        wrong_port = copy.deepcopy(valid)
        wrong_port["nftables"][5]["rule"]["expr"][1]["match"]["right"] = 8443
        mutations.append(wrong_port)
        wrong_set = copy.deepcopy(valid)
        wrong_set["nftables"][5]["rule"]["expr"][2]["match"]["right"] = "@other"
        mutations.append(wrong_set)
        wrong_address = copy.deepcopy(valid)
        wrong_address["nftables"][2]["set"]["elem"][0]["elem"]["val"] = "1.1.1.1"
        mutations.append(wrong_address)
        wrong_timeout = copy.deepcopy(valid)
        wrong_timeout["nftables"][2]["set"]["elem"][0]["elem"]["timeout"] = 29
        mutations.append(wrong_timeout)
        missing_drop = copy.deepcopy(valid)
        missing_drop["nftables"].pop()
        mutations.append(missing_drop)
        extra_rule_field = copy.deepcopy(valid)
        extra_rule_field["nftables"][5]["rule"]["comment"] = "unexpected"
        mutations.append(extra_rule_field)

        for mutation in mutations:
            with self.subTest(mutation=mutation), self.assertRaisesRegex(
                RuntimeError, "unavailable"
            ):
                GUARD.parse_nft_ruleset(
                    json.dumps(mutation).encode(), 123, addresses, 30
                )

    def test_empty_verified_table_is_deny_all(self):
        value = nft_document()
        for index in (2, 3):
            value["nftables"][index]["set"].pop("elem")
        self.assertTrue(GUARD.parse_nft_ruleset(json.dumps(value).encode(), 123, (), 15))

    def test_watchdog_environment_is_pid_bound_and_bounded(self):
        current = str(os.getpid())
        with patch.dict(
            os.environ,
            {"WATCHDOG_USEC": "30000000", "WATCHDOG_PID": current},
            clear=True,
        ):
            self.assertEqual(GUARD.watchdog_environment(), 10.0)
        with patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(GUARD.watchdog_environment())
        for environment in (
            {"WATCHDOG_USEC": "999999"},
            {"WATCHDOG_USEC": "60000001"},
            {"WATCHDOG_USEC": "30000000", "WATCHDOG_PID": str(os.getpid() + 1)},
        ):
            with self.subTest(environment=environment), patch.dict(
                os.environ, environment, clear=True
            ), self.assertRaisesRegex(RuntimeError, "unavailable"):
                GUARD.watchdog_environment()

    def test_refresh_verifies_live_rules_and_published_state_before_return(self):
        config = {
            "version": 1,
            "fqdn": "autoridade-posta.rhcursos.com.br",
            "port": 443,
            "refreshSeconds": 10,
            "elementTtlSeconds": 30,
        }
        with patch.object(GUARD, "resolve", return_value=("8.8.8.8",)), patch.object(
            GUARD, "run_nft"
        ), patch.object(GUARD, "state_payload", return_value={"addresses": ["8.8.8.8"]}), patch.object(
            GUARD, "publish_state"
        ) as publish, patch.object(GUARD, "verify_live", return_value=True) as verify:
            value = GUARD.refresh_once(config, "a" * 64, 123)
        self.assertEqual(value, {"addresses": ["8.8.8.8"]})
        publish.assert_called_once_with(value)
        verify.assert_called_once_with(value, 123)

    def test_existing_table_is_atomically_replaced_before_refresh(self):
        with patch.object(GUARD, "table_exists", return_value=True), patch.object(
            GUARD, "run_nft"
        ) as apply:
            GUARD.ensure_table(77)
        batch = apply.call_args.args[0]
        self.assertTrue(batch.startswith("delete table inet posta_authority_egress\n"))
        self.assertIn("add table inet posta_authority_egress", batch)
        self.assertIn("meta skuid 77 drop", batch)

    def test_force_deny_all_rebuilds_and_verifies_empty_sets(self):
        with patch.object(GUARD, "ensure_table") as rebuild, patch.object(
            GUARD, "observe_ruleset", return_value=True
        ) as observe:
            GUARD.force_deny_all(77)
        rebuild.assert_called_once_with(77)
        observe.assert_called_once_with(77, (), GUARD.MIN_TTL_SECONDS)

    def test_state_binds_boot_config_uid_addresses_and_monotonic_expiry(self):
        config = {
            "version": 1,
            "fqdn": "autoridade-posta.rhcursos.com.br",
            "port": 443,
            "refreshSeconds": 10,
            "elementTtlSeconds": 30,
        }
        with patch.object(
            GUARD, "_boot_id", return_value="11111111-1111-4111-8111-111111111111"
        ):
            state = GUARD.state_payload(
                config,
                "a" * 64,
                123,
                ("8.8.8.8",),
                1_700_000_000,
                9_000_000_000,
            )
        self.assertEqual(state["port"], 443)
        self.assertEqual(state["dialerUid"], 123)
        self.assertEqual(state["expiresMonotonicNs"], 39_000_000_000)
        self.assertRegex(state["rulesetDigest"], r"^[0-9a-f]{64}$")


if __name__ == "__main__":
    unittest.main()
