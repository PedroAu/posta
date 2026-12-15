import hashlib
import importlib.util
import json
import multiprocessing
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "scripts" / "posta-authority-v2-dispatch-openat.py"
SPEC = importlib.util.spec_from_file_location("posta_authority_v2_dispatch", SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)

ZERO = "0" * 64
ONE = "1" * 64
TWO = "2" * 64


def identity():
    return {
        "installationId": "posta-rhcursos",
        "storeId": "main",
        "generationId": "generation-2",
        "epochId": "epoch-2",
        "rootVersion": "2",
        "generationRecordSha256": ZERO,
    }


def anchor():
    return {
        "protocol": MODULE.ANCHOR_PROTOCOL,
        **identity(),
        "tableId": "11111111-1111-1111-1111-111111111111",
        "handoverDigest": ONE,
        "mainWitnessDigest": TWO,
        "dlqWitnessDigest": "3" * 64,
        "certificateSha256": "4" * 64,
        "transportSha256": "5" * 64,
        "nodeRuntimeSha256": "6" * 64,
    }


def payload(operation_id="op-1", operation_type="intent"):
    return {
        "operationId": operation_id,
        "operationType": operation_type,
        "expectedVersion": "7",
        "previousCommitment": ZERO,
        "previousPosition": "9",
    }


def request(method, value, request_id):
    captured = {
        "protocol": MODULE.RPC_PROTOCOL,
        "requestId": request_id,
        "identity": identity(),
        "payload": value,
    }
    return json.dumps(captured, separators=(",", ":")).encode("ascii")


CHILD_SOURCE = r'''
import hashlib, json, os, sys, time
frame = json.loads(sys.stdin.readline())
started = os.environ.get("STARTED")
if started:
    open(started, "w", encoding="ascii").write("started")
if os.environ.get("SLEEP"):
    time.sleep(float(os.environ["SLEEP"]))
ledger = os.environ.get("LEDGER")
if ledger:
    disk = json.loads(open(ledger, encoding="ascii").read())
    assert disk["body"]["entries"][-1]["phase"] == "PREPARED"
marker = os.environ.get("MARKER")
if marker:
    open(marker, "w", encoding="ascii").write("called")
req = json.loads(frame["body"])
state = os.environ.get("STATE", "UNCERTAIN")
transport = os.environ.get("TRANSPORT", "RESPONSE_RECEIVED")
result = {
  "transport": transport,
  "remoteState": state,
  "clean": False,
  "admission": False,
  "ack": False,
}
if os.environ.get("OPERATION"):
    result["operation"] = json.loads(os.environ["OPERATION"])
response = {
  "protocol": "POSTA_AUTHORITY_RPC_V2",
  "requestId": req["requestId"],
  "requestDigest": hashlib.sha256(frame["body"].encode()).hexdigest(),
  "identity": req["identity"],
  "result": result,
}
sys.stdout.write(json.dumps(response, separators=(",", ":")) + "\n")
'''


def dispatch_worker(path, key, child, body, started):
    spec = importlib.util.spec_from_file_location("dispatch_worker_module", SOURCE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    ledger = module.DurableDispatchLedger(Path(path), anchor(), key)
    try:
        module.dispatch_once(
            ledger=ledger,
            method="reserve",
            request_body=body,
            child_argv=(sys.executable, child),
            child_env={"SLEEP": "0.8", "STARTED": started, "STATE": "UNCERTAIN"},
            timeout_seconds=3,
        )
    finally:
        ledger.close()


class DurableV2DispatchTest(unittest.TestCase):
    def test_normal_auth_and_schedule_operation_types_are_explicit(self):
        for kind in ('auth-session','schedule-operation','schedule-stage','schedule-publish','queue-operation','queue-resume',
                     'owner-test-prepare','owner-test-finish'):
            self.assertEqual(MODULE._base_payload(payload(operation_type=kind))['operationType'],kind)
        for kind in ('auth','login','auth-session-extra','arbitrary-sql','owner-test-send','cancel-owner-test-prepare'):
            with self.assertRaises(RuntimeError):MODULE._base_payload(payload(operation_type=kind))

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(dir=ROOT / "tests")
        self.directory = Path(self.temporary.name)
        self.directory.chmod(0o700)
        self.path = self.directory / "ledger.json"
        self.child = self.directory / "child.py"
        self.child.write_text(CHILD_SOURCE, encoding="utf-8")
        self.key = b"k" * 32
        self.ledger = MODULE.DurableDispatchLedger.provision(
            self.path, anchor(), self.key
        )

    def tearDown(self):
        self.ledger.close()
        self.temporary.cleanup()

    def env(self, **values):
        return {key: str(value) for key, value in values.items()}

    def dispatch(self, method, body, **values):
        return MODULE.dispatch_once(
            ledger=self.ledger,
            method=method,
            request_body=body,
            child_argv=(sys.executable, str(self.child)),
            child_env=self.env(**values),
            timeout_seconds=3,
        )

    def test_write_ahead_precedes_dispatch_and_observe_unlocks_exact_confirm(self):
        marker = self.directory / "called"
        base = payload()
        reserve = request(
            "reserve", base, "11111111-1111-4111-8111-111111111111"
        )
        response = self.dispatch(
            "reserve", reserve, LEDGER=self.path, MARKER=marker,
            STATE="UNCERTAIN",
        )
        self.assertTrue(marker.exists())
        self.assertEqual(json.loads(response)["result"]["remoteState"], "UNCERTAIN")
        self.assertEqual(self.ledger.entries[0]["phase"], "UNCERTAIN")

        observe = request(
            "observe", base, "22222222-2222-4222-8222-222222222222"
        )
        self.dispatch("observe", observe, STATE="PREPARED")
        self.assertEqual(self.ledger.entries[0]["phase"], "RESOLVED")
        self.assertEqual(self.ledger.entries[0]["response"]["remoteState"], "PREPARED")
        with self.assertRaises(RuntimeError):
            self.dispatch("observe", observe, STATE="PREPARED")

        confirmation = {
            **base,
            "position": "10",
            "nextCommitment": ONE,
        }
        confirm = request(
            "confirm", confirmation,
            "33333333-3333-4333-8333-333333333333",
        )
        self.dispatch("confirm", confirm, STATE="UNCERTAIN")
        self.assertEqual(self.ledger.entries[-1]["phase"], "UNCERTAIN")

        wrong = request(
            "observe", {**confirmation, "operationId": "other"},
            "44444444-4444-4444-8444-444444444444",
        )
        with self.assertRaises(RuntimeError):
            self.dispatch("observe", wrong, STATE="CONFIRMED")

    def test_full_observe_can_reconcile_base_reserve_before_confirm_dispatch(self):
        base = payload()
        reserve = request(
            "reserve", base, "11111111-1111-4111-8111-111111111111"
        )
        self.dispatch("reserve", reserve, STATE="UNCERTAIN")
        full = {**base, "position": "10", "nextCommitment": ONE}
        observe = request(
            "observe", full, "22222222-2222-4222-8222-222222222222"
        )
        self.dispatch("observe", observe, STATE="PREPARED")
        confirm = request(
            "confirm", full, "33333333-3333-4333-8333-333333333333"
        )
        self.dispatch("confirm", confirm, STATE="UNCERTAIN")
        self.assertEqual(self.ledger.entries[-1]["method"], "confirm")

    def test_uncertain_read_never_reuses_prepared_observation_after_reopen(self):
        import uuid
        base = payload()
        def call(method, value, **result):
            return self.dispatch(method, request(method, value, str(uuid.uuid4())), **result)
        call("reserve", base, STATE="UNCERTAIN")
        full = {**base, "position": "10", "nextCommitment": ONE}
        for transport in ("UNKNOWN", "RESPONSE_RECEIVED"):
            call("observe", base, STATE="PREPARED")
            call("observe", base, STATE="UNCERTAIN", TRANSPORT=transport)
            self.ledger.close()
            self.ledger = MODULE.DurableDispatchLedger(self.path, anchor(), self.key)
            with self.assertRaises(RuntimeError):
                call("confirm", full, STATE="UNCERTAIN")
        call("observe", base, STATE="PREPARED")
        call("confirm", full, STATE="UNCERTAIN")

    def test_crashed_read_requires_a_new_observation_of_the_same_request(self):
        import uuid
        base = payload()
        self.dispatch("reserve", request("reserve", base, str(uuid.uuid4())), STATE="UNCERTAIN")
        self.dispatch("observe", request("observe", base, str(uuid.uuid4())), STATE="PREPARED")
        body = request("observe", base, str(uuid.uuid4()))
        self.ledger.prepare("observe", MODULE.capture_request("observe", body), body)
        self.ledger.close()
        self.ledger = MODULE.DurableDispatchLedger(self.path, anchor(), self.key)
        full = {**base, "position": "10", "nextCommitment": ONE}
        # Another successful query does not resolve the interrupted read.
        head = {name: base[name] for name in ("expectedVersion", "previousPosition", "previousCommitment")}
        self.dispatch("observeHead", request("observeHead", head, str(uuid.uuid4())), STATE="CONFIRMED")
        with self.assertRaises(RuntimeError):
            self.dispatch("confirm", request("confirm", full, str(uuid.uuid4())), STATE="UNCERTAIN")
        self.dispatch("observe", request("observe", base, str(uuid.uuid4())), STATE="PREPARED")
        self.dispatch("confirm", request("confirm", full, str(uuid.uuid4())), STATE="UNCERTAIN")

    def test_uncertain_head_blocks_new_work_but_allows_exact_operation_recovery(self):
        import uuid
        base = payload()
        def call(method, value, **result):
            return self.dispatch(method, request(method, value, str(uuid.uuid4())), **result)
        head = {name: base[name] for name in ("expectedVersion", "previousPosition", "previousCommitment")}
        call("observeHead", head, STATE="UNCERTAIN")
        with self.assertRaises(RuntimeError):
            call("reserve", base, STATE="UNCERTAIN")
        call("observeHead", head, STATE="CONFIRMED")
        call("reserve", base, STATE="UNCERTAIN")
        call("observe", base, STATE="PREPARED")
        call("observeHead", head, STATE="UNCERTAIN")
        full = {**base, "position": "10", "nextCommitment": ONE}
        call("confirm", full, STATE="UNCERTAIN")
        call("observe", full, STATE="CONFIRMED")
        with self.assertRaises(RuntimeError):
            call("reserve", payload("next"), STATE="UNCERTAIN")

    def test_finalization_read_is_durable_readonly_and_uncertainty_blocks_new_reserve(self):
        import uuid
        base = payload()
        head = {name: base[name] for name in ("expectedVersion", "previousPosition", "previousCommitment")}
        def call(method, value, state):
            return self.dispatch(method, request(method, value, str(uuid.uuid4())), STATE=state)
        self.assertIn("observeFinalization", MODULE.READS)
        self.assertNotIn("observeFinalization", MODULE.MUTATIONS)
        call("observeFinalization", head, "UNCERTAIN")
        call("observeHead", head, "CONFIRMED")
        self.ledger.close()
        self.ledger = MODULE.DurableDispatchLedger(self.path, anchor(), self.key)
        with self.assertRaises(RuntimeError):
            call("reserve", base, "UNCERTAIN")
        call("observeFinalization", head, "CONFIRMED")
        call("reserve", base, "UNCERTAIN")
        self.assertEqual(self.ledger.entries[-1]["method"], "reserve")
        self.assertEqual(sum(e["method"] == "observeFinalization" for e in self.ledger.entries), 2)

    def test_prepared_finalization_read_blocks_new_work_until_later_confirmed_lineage(self):
        import uuid
        base = payload()
        head = {name: base[name] for name in ("expectedVersion", "previousPosition", "previousCommitment")}
        full = {**base, "position": "10", "nextCommitment": ONE}
        def call(method, value, state):
            return self.dispatch(method, request(method, value, str(uuid.uuid4())), STATE=state)
        self.assertIn("observeFinalizationPrepared", MODULE.READS)
        call("observeFinalization", head, "CONFIRMED")
        call("observeFinalizationPrepared", full, "PREPARED")
        call("observeHead", head, "CONFIRMED")
        with self.assertRaises(RuntimeError):
            call("reserve", base, "UNCERTAIN")
        call("observeFinalization", head, "CONFIRMED")
        call("reserve", base, "UNCERTAIN")

    def test_cold_prepared_becomes_uncertain_and_is_never_redispatched(self):
        body = request(
            "reserve", payload(), "11111111-1111-4111-8111-111111111111"
        )
        captured = MODULE.capture_request("reserve", body)
        self.ledger.prepare("reserve", captured, body)
        self.ledger.close()
        self.ledger = MODULE.DurableDispatchLedger(self.path, anchor(), self.key)
        self.assertEqual(self.ledger.entries[0]["phase"], "UNCERTAIN")
        self.ledger.close()
        self.ledger = MODULE.DurableDispatchLedger(self.path, anchor(), self.key)
        self.assertEqual(self.ledger.entries[0]["phase"], "UNCERTAIN")
        marker = self.directory / "must-not-run"
        with self.assertRaises(RuntimeError):
            self.dispatch("reserve", body, MARKER=marker)
        self.assertFalse(marker.exists())
        other = request(
            "reserve", payload("op-2"),
            "22222222-2222-4222-8222-222222222222",
        )
        with self.assertRaises(RuntimeError):
            self.dispatch("reserve", other, MARKER=marker)
        self.assertFalse(marker.exists())

    def test_owner_test_uncertain_prepare_cannot_be_replayed_or_replaced_by_finish(self):
        base = payload(operation_type="owner-test-prepare")
        finish = {**base, "operationType": "owner-test-finish"}
        initial = request("reserve", base, "11111111-1111-4111-8111-111111111111")
        self.dispatch("reserve", initial, STATE="UNCERTAIN")
        self.ledger.close()
        self.ledger = MODULE.DurableDispatchLedger(self.path, anchor(), self.key)
        marker = self.directory / "must-not-run"
        for method, body in (
            ("reserve", initial),
            ("reserve", request("reserve", base, "22222222-2222-4222-8222-222222222222")),
            ("reserve", request("reserve", finish, "33333333-3333-4333-8333-333333333333")),
            ("observe", request("observe", finish, "44444444-4444-4444-8444-444444444444")),
        ):
            with self.assertRaises(RuntimeError):
                self.dispatch(method, body, MARKER=marker)
        self.assertFalse(marker.exists())
        self.assertEqual(len(self.ledger.entries), 1)
        self.dispatch("observe", request("observe", base, "55555555-5555-4555-8555-555555555555"),
                      STATE="PREPARED")
        self.assertEqual(self.ledger.entries[0]["phase"], "RESOLVED")
        with self.assertRaises(RuntimeError):
            self.dispatch("claimCancellation", request("claimCancellation", finish,
                          "66666666-6666-4666-8666-666666666666"), MARKER=marker)
        self.assertFalse(marker.exists())

    def test_persist_failure_before_dispatch_never_starts_child(self):
        marker = self.directory / "must-not-run"
        original = self.ledger._persist
        self.ledger._persist = lambda _entries: (_ for _ in ()).throw(OSError())
        body = request(
            "reserve", payload(), "11111111-1111-4111-8111-111111111111"
        )
        with self.assertRaises(OSError):
            self.dispatch("reserve", body, MARKER=marker)
        self.assertFalse(marker.exists())
        self.assertEqual(self.ledger.entries, [])
        self.ledger._persist = original

    def test_failure_persisting_response_leaves_prepared_for_cold_uncertain(self):
        marker = self.directory / "called"
        original = self.ledger._persist
        calls = 0

        def fail_after_prepare(entries):
            nonlocal calls
            calls += 1
            if calls >= 2:
                raise OSError("synthetic fsync failure")
            return original(entries)

        self.ledger._persist = fail_after_prepare
        body = request(
            "reserve", payload(), "11111111-1111-4111-8111-111111111111"
        )
        with self.assertRaises(OSError):
            self.dispatch("reserve", body, MARKER=marker, STATE="UNCERTAIN")
        self.assertTrue(marker.exists())
        disk = json.loads(self.path.read_text(encoding="ascii"))
        self.assertEqual(disk["body"]["entries"][0]["phase"], "PREPARED")
        self.ledger._persist = original
        self.ledger.close()
        self.ledger = MODULE.DurableDispatchLedger(self.path, anchor(), self.key)
        self.assertEqual(self.ledger.entries[0]["phase"], "UNCERTAIN")

    def test_lock_is_exclusive_while_child_is_running(self):
        base = payload()
        body = request(
            "reserve", base, "11111111-1111-4111-8111-111111111111"
        )
        failure = []

        def run():
            try:
                self.dispatch("reserve", body, SLEEP="0.7", STATE="UNCERTAIN")
            except BaseException as error:
                failure.append(error)

        worker = threading.Thread(target=run)
        worker.start()
        time.sleep(0.15)
        with self.assertRaises(RuntimeError):
            MODULE.DurableDispatchLedger(self.path, anchor(), self.key)
        worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual(failure, [])

    def test_separate_process_holds_lock_for_full_child_call(self):
        body = request(
            "reserve", payload(), "11111111-1111-4111-8111-111111111111"
        )
        started = self.directory / "child-started"
        self.ledger.close()
        context = multiprocessing.get_context("spawn")
        worker = context.Process(
            target=dispatch_worker,
            args=(str(self.path), self.key, str(self.child), body, str(started)),
        )
        worker.start()
        deadline = time.monotonic() + 3
        while not started.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(started.exists())
        with self.assertRaises(RuntimeError):
            MODULE.DurableDispatchLedger(self.path, anchor(), self.key)
        worker.join(4)
        self.assertEqual(worker.exitcode, 0)
        self.ledger = MODULE.DurableDispatchLedger(self.path, anchor(), self.key)

    def test_timeout_kills_child_group_and_latches_uncertain(self):
        body = request(
            "reserve", payload(), "11111111-1111-4111-8111-111111111111"
        )
        started = self.directory / "started"
        with self.assertRaises(subprocess.TimeoutExpired):
            MODULE.dispatch_once(
                ledger=self.ledger,
                method="reserve",
                request_body=body,
                child_argv=(sys.executable, str(self.child)),
                child_env=self.env(SLEEP="2", STARTED=started, STATE="UNCERTAIN"),
                timeout_seconds=0.1,
            )
        self.assertTrue(started.exists())
        self.assertEqual(self.ledger.entries[0]["phase"], "UNCERTAIN")
        self.assertEqual(self.ledger.entries[0]["response"]["transport"], "UNKNOWN")

    def test_mutation_cannot_report_terminal_state_without_observe(self):
        body = request(
            "reserve", payload(), "11111111-1111-4111-8111-111111111111"
        )
        with self.assertRaises(RuntimeError):
            self.dispatch("reserve", body, STATE="PREPARED")
        self.assertEqual(self.ledger.entries[0]["phase"], "UNCERTAIN")
        self.assertEqual(self.ledger.entries[0]["response"]["transport"], "UNKNOWN")

    def test_barrier_requires_explicit_uncertain_observation_and_exact_head(self):
        base = payload()
        reserve = request(
            "reserve", base, "11111111-1111-4111-8111-111111111111"
        )
        self.dispatch("reserve", reserve, STATE="UNCERTAIN")
        barrier_payload = {
            **base,
            "operationId": "recovery-1",
            "operationType": "checkpoint",
        }
        premature = request(
            "installRecoveryBarrier", barrier_payload,
            "22222222-2222-4222-8222-222222222222",
        )
        with self.assertRaises(RuntimeError):
            self.dispatch("installRecoveryBarrier", premature, STATE="UNCERTAIN")
        observe = request(
            "observe", base, "33333333-3333-4333-8333-333333333333"
        )
        self.dispatch("observe", observe, STATE="UNCERTAIN")
        self.dispatch("installRecoveryBarrier", premature, STATE="UNCERTAIN")
        self.assertEqual(
            self.ledger.entries[-1]["recoveryOf"],
            self.ledger.entries[0]["requestDigest"],
        )

    def test_discovered_operation_is_adopted_only_for_observed_cancellation(self):
        previous = payload("previous-op")
        self.dispatch("reserve", request(
            "reserve", previous, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        ), STATE="UNCERTAIN")
        self.dispatch("observe", request(
            "observe", previous, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        ), STATE="PREPARED")
        previous_full = {**previous, "position": "10", "nextCommitment": TWO}
        self.dispatch("confirm", request(
            "confirm", previous_full, "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
        ), STATE="UNCERTAIN")
        self.dispatch("observe", request(
            "observe", previous_full, "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
        ), STATE="CONFIRMED")
        operation = payload("remote-op")
        discover = request(
            "discoverPrepared", {}, "11111111-1111-4111-8111-111111111111"
        )
        self.dispatch(
            "discoverPrepared", discover, STATE="PREPARED",
            OPERATION=json.dumps(operation, separators=(",", ":")),
        )
        confirm = request(
            "confirm", {**operation, "position": "10", "nextCommitment": ONE},
            "22222222-2222-4222-8222-222222222222",
        )
        with self.assertRaises(RuntimeError):
            self.dispatch("confirm", confirm, STATE="UNCERTAIN")
        observe = request(
            "observe", operation, "33333333-3333-4333-8333-333333333333"
        )
        self.dispatch("observe", observe, STATE="PREPARED")
        claim = request(
            "claimCancellation", operation,
            "44444444-4444-4444-8444-444444444444",
        )
        self.dispatch("claimCancellation", claim, STATE="UNCERTAIN")
        discovery_entry = next(
            entry for entry in self.ledger.entries
            if entry["method"] == "discoverPrepared"
        )
        discovery_digest = discovery_entry["requestDigest"]
        adopted = [entry for entry in self.ledger.entries if entry["adoptionOf"]]
        self.assertEqual(adopted[0]["adoptionOf"], discovery_digest)
        self.assertEqual(adopted[1]["adoptionOf"], discovery_digest)
        observe_claim = request(
            "observe", operation,
            "55555555-5555-4555-8555-555555555555",
        )
        self.dispatch("observe", observe_claim, STATE="CANCELLING")
        final_payload = {**operation, "position": "10", "nextCommitment": ONE}
        finalize = request(
            "finalizeCancellation", final_payload,
            "66666666-6666-4666-8666-666666666666",
        )
        self.dispatch("finalizeCancellation", finalize, STATE="UNCERTAIN")
        self.assertEqual(self.ledger.entries[-1]["adoptionOf"], discovery_digest)
        observe_final = request(
            "observe", final_payload,
            "77777777-7777-4777-8777-777777777777",
        )
        self.dispatch("observe", observe_final, STATE="CANCELLED")
        self.ledger.close()
        self.ledger = MODULE.DurableDispatchLedger(self.path, anchor(), self.key)
        self.assertEqual(self.ledger.entries[-1]["adoptionOf"], discovery_digest)

    def test_discovery_of_local_reserve_uses_local_reconciliation_not_adoption(self):
        operation = payload("owned-op")
        reserve = request(
            "reserve", operation, "11111111-1111-4111-8111-111111111111"
        )
        self.dispatch("reserve", reserve, STATE="UNCERTAIN")
        discover = request(
            "discoverPrepared", {}, "22222222-2222-4222-8222-222222222222"
        )
        self.dispatch(
            "discoverPrepared", discover, STATE="PREPARED",
            OPERATION=json.dumps(operation, separators=(",", ":")),
        )
        observe = request(
            "observe", operation, "33333333-3333-4333-8333-333333333333"
        )
        self.dispatch("observe", observe, STATE="PREPARED")
        self.assertIsNone(self.ledger.entries[-1]["adoptionOf"])
        claim = request(
            "claimCancellation", operation,
            "44444444-4444-4444-8444-444444444444",
        )
        self.dispatch("claimCancellation", claim, STATE="UNCERTAIN")
        self.assertIsNone(self.ledger.entries[-1]["adoptionOf"])

    def test_status_never_promotes_local_ledger(self):
        status = self.ledger.status()
        for name in (
            "authorityCurrent", "authorityHeadVerified", "recoveryValidated",
            "clean", "admission", "ack", "deletePermitted",
            "retryPermitted", "send", "productionReady",
        ):
            self.assertIs(status[name], False)

    def test_core_operation_id_and_uint64_boundaries_are_enforced(self):
        invalid_id = request(
            "reserve", payload("bad:operation"),
            "11111111-1111-4111-8111-111111111111",
        )
        with self.assertRaises(RuntimeError):
            MODULE.capture_request("reserve", invalid_id)
        too_large = request(
            "reserve", {**payload(), "expectedVersion": str(1 << 64)},
            "22222222-2222-4222-8222-222222222222",
        )
        with self.assertRaises(RuntimeError):
            MODULE.capture_request("reserve", too_large)

    def test_missing_ledger_requires_explicit_provisioning(self):
        self.ledger.close()
        other = self.directory / "other-ledger.json"
        with self.assertRaises(RuntimeError):
            MODULE.DurableDispatchLedger(other, anchor(), self.key)
        self.assertFalse(other.exists())
        explicit = MODULE.DurableDispatchLedger.provision(
            other, anchor(), self.key
        )
        explicit.close()
        self.ledger = MODULE.DurableDispatchLedger(self.path, anchor(), self.key)



@unittest.skipUnless(sys.platform == "linux" and os.geteuid() == 0,
                     "real root-owned runtime proof requires disposable Linux container")
class NodeRuntimeIntegrityTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.directory = Path(self.temporary.name)
        self.runtime = self.directory / "node"
        self.runtime.write_bytes(b"synthetic executable bytes")
        self.runtime.chmod(0o555)
        self.digest = hashlib.sha256(self.runtime.read_bytes()).hexdigest()
        self.trust = self.directory / "trust.json"
        self.write_trust([self.digest])
        self.runtime_patch = patch.object(MODULE, "NODE_PATH", str(self.runtime))
        self.trust_patch = patch.object(MODULE, "RUNTIME_TRUST_PATH", self.trust)
        self.runtime_patch.start()
        self.trust_patch.start()

    def write_trust(self, digests):
        self.trust.write_bytes(MODULE._canonical({"version": 1,
            "protocol": "POSTA_INTAKE_NODE22_RUNTIME_TRUST_V1", "major": 22, "sha256": digests}))
        self.trust.chmod(0o444)

    def tearDown(self):
        self.trust_patch.stop()
        self.runtime_patch.stop()
        self.temporary.cleanup()

    def test_exact_digest_returns_pinned_cloexec_descriptor_at_offset_zero(self):
        descriptor = MODULE._open_node_runtime(self.digest)
        try:
            self.assertFalse(os.get_inheritable(descriptor))
            self.assertEqual(os.read(descriptor, 100), b"synthetic executable bytes")
            self.assertEqual(os.fstat(descriptor).st_ino, self.runtime.stat().st_ino)
        finally:
            os.close(descriptor)

    def test_wrong_hash_or_missing_trust_is_rejected_without_leaking_fd(self):
        baseline = set(os.listdir('/proc/self/fd'))
        for expected, trusted in (("f" * 64, ["f" * 64]), (self.digest, ["e" * 64])):
            self.write_trust(trusted)
            with self.assertRaises(RuntimeError): MODULE._open_node_runtime(expected)
            self.assertEqual(set(os.listdir('/proc/self/fd')), baseline)

    def test_every_request_rehashes_and_rejects_modified_runtime(self):
        descriptor = MODULE._open_node_runtime(self.digest)
        os.close(descriptor)
        self.runtime.write_bytes(b"different executable bytes")
        with self.assertRaises(RuntimeError): MODULE._open_node_runtime(self.digest)

    def test_alias_hardlink_owner_and_permissions_are_rejected(self):
        for case in ('alias', 'hardlink', 'owner', 'mode'):
            with self.subTest(case=case):
                if case == 'alias':
                    self.runtime.rename(self.directory / 'original')
                    self.runtime.symlink_to(self.directory / 'original')
                elif case == 'hardlink': os.link(self.runtime, self.directory / 'second')
                elif case == 'owner': os.chown(self.runtime, 12345, 0)
                else: self.runtime.chmod(0o755)
                with self.assertRaises(RuntimeError): MODULE._open_node_runtime(self.digest)
                if case == 'alias':
                    self.runtime.unlink()
                    (self.directory / 'original').rename(self.runtime)
                elif case == 'hardlink': (self.directory / 'second').unlink()
                elif case == 'owner': os.chown(self.runtime, 0, 0)
                else: self.runtime.chmod(0o555)

    def test_path_replacement_during_read_closes_descriptor(self):
        original_read = os.read
        replaced = False
        baseline = set(os.listdir('/proc/self/fd'))
        inode = self.runtime.stat().st_ino
        def replace_after_read(fd, size):
            nonlocal replaced
            result = original_read(fd, size)
            if not replaced and os.fstat(fd).st_ino == inode:
                replaced = True
                self.runtime.rename(self.directory / 'original')
                self.runtime.write_bytes(b"synthetic executable bytes")
                self.runtime.chmod(0o555)
            return result
        with patch.object(MODULE.os, 'read', side_effect=replace_after_read):
            with self.assertRaises(RuntimeError): MODULE._open_node_runtime(self.digest)
        self.assertTrue(replaced)
        self.assertEqual(set(os.listdir('/proc/self/fd')), baseline)

if __name__ == "__main__":
    unittest.main()
