"""Closed FD6 oracles against the current main V4 profile and spool codec.

These tests do not construct a spool supervisor, authority, or grant.
"""

import importlib.util
import json
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


scope_tests = load("qa_021_existing_scope_tests", "tests/posta_supervisor_operation_scope_test.py")
role_tests = load("qa_021_existing_role_tests", "tests/posta_supervisor_role_profile_v2_test.py")
spool = load("qa_021_spool_codec", "scripts/posta_spool_scope_protocol.py")
main = scope_tests.MODULE


def spool_begin(kind="spool-persist"):
    return dict(protocol=spool.PROTOCOL, op="begin", requestId="a" * 32,
                operationId="b" * 64, operationKind=kind)


class Story021ClosedOracles(unittest.TestCase):
    def test_main_v4_mode_cannot_negotiate_spool_and_main_begin_still_works(self):
        server = scope_tests.server()
        server.profile = type("Profile", (), {
            "recovery_request_sha256": None,
            "diagnostics_verifier": object(),
            "receiver_verifier": object(),
            "certificate_verifier": object(),
        })()
        server._check.return_value = {"storeId": "main", "mainDev": "1", "mainIno": "2"}
        mode = dict(protocol=main.PROTOCOL, op="mode", phase="runtime", requestId="1" * 32)
        server._request(main._canonical(mode))
        response = json.loads(server.channel.send.call_args.args[0])
        self.assertEqual(response["protocol"], "POSTA_SUPERVISOR_OPERATION_SCOPE_V4")
        self.assertEqual(response["identity"]["storeId"], "main")
        self.assertNotIn("spoolDev", response["identity"])
        self.assertIsNone(server.scope)

        with self.assertRaises(RuntimeError):
            server._request(spool.canonical(spool_begin()))
        self.assertIsNone(server.scope)
        self.assertEqual(server.channel.send.call_count, 1)

        request = scope_tests.begin("2" * 32)
        server._request(main._canonical(request))
        self.assertEqual(server.active_kind, "consent-grant")
        self.assertEqual(server.channel.send.call_count, 2)

    def test_main_profile_rejects_spool_alias_and_caller_selected_identity(self):
        variants = [
            dict(scope_tests.begin(), operationKind="spool-recovery-barrier"),
            dict(scope_tests.begin(), storeId="spool"),
            dict(scope_tests.begin(), spoolDev="1", spoolIno="2"),
        ]
        for request in variants:
            with self.subTest(request=request):
                server = scope_tests.server()
                with self.assertRaises(RuntimeError):
                    server._request(main._canonical(request))
                server.channel.send.assert_not_called()
                self.assertIsNone(server.scope)

    def test_spool_codec_recovery_refuses_persist_and_sourcecut_alias(self):
        for kind in spool.KINDS:
            frame = spool.canonical(spool_begin(kind))
            self.assertEqual(spool.parse_request(frame)["operationKind"], kind)
            if kind == "spool-persist":
                with self.assertRaises(RuntimeError):
                    spool.parse_request(frame, recovery_only=True)
            else:
                self.assertEqual(spool.parse_request(frame, recovery_only=True)["operationKind"], kind)
        for request in (spool_begin("source-cut"),
                        dict(spool_begin(), storeId="spool"),
                        dict(spool_begin(), authority="main")):
            with self.assertRaises(RuntimeError):
                spool.parse_request(spool.canonical(request))

    def test_current_role_policy_rejects_unallocated_or_missing_helper_fds(self):
        mutations = (
            lambda policy: policy["helpers"]["authority"]["fdSet"].append(29),
            lambda policy: policy["helpers"]["authority"]["fdSet"].remove(24),
            lambda policy: policy["helpers"]["witness"]["fdSet"].append(25),
        )
        for mutate in mutations:
            policy = role_tests.policy_fixture()
            mutate(policy)
            profile, _ = role_tests.RoleProfileV2Test().make_profile(policy)
            with self.assertRaises(RuntimeError):
                profile.load_policy()

    def test_main_scope_close_revokes_and_blocks_further_poll(self):
        server = scope_tests.server()
        server._request(main._canonical(scope_tests.begin()))
        self.assertIsNotNone(server.scope)
        server.close()
        self.assertTrue(server.closed)
        self.assertEqual(json.loads(server.channel.send.call_args.args[0])["op"], "revoke")
        with self.assertRaises(RuntimeError):
            server.poll(converged=True)
        self.assertEqual(server.channel.send.call_count, 2)


if __name__ == "__main__":
    unittest.main()
