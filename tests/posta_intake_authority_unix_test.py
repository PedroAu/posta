import hashlib
import importlib.util
import json
import multiprocessing
import os
from pathlib import Path
import shutil
import socket
import struct
import sys
import tempfile
import threading
import time
import unittest


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "scripts" / "posta_intake_authority_unix.py"
SPEC = importlib.util.spec_from_file_location("posta_intake_authority_unix", SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def concurrent_reserve_worker(source, database, anchor, key, request, barrier, queue):
    spec = importlib.util.spec_from_file_location(
        f"posta_intake_authority_worker_{request['operationId']}", source
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    engine = module.AuthorityEngine(database, anchor, key)
    try:
        barrier.wait(5)
        queue.put(engine.apply(request))
    except BaseException as error:
        queue.put({"error": type(error).__name__})
    finally:
        engine.close()


class IntakeAuthorityUnixTest(unittest.TestCase):
    def setUp(self):
        self.temporary = Path(
            tempfile.mkdtemp(prefix="posta-intake-authority-")
        ).resolve()
        self.database = self.temporary / "authority.sqlite"
        self.socket_path = self.temporary / "authority.sock"
        self.key = b"k" * 32
        self.anchor = {
            "protocol": MODULE.PROTOCOL,
            "installationId": "installation-a",
            "storeId": "store-a",
            "generationId": "generation-a",
            "epochId": "epoch-a",
            "headPosition": "0",
            "headCommitment": "a" * 64,
            "clientUid": os.geteuid(),
            "serverUid": os.geteuid(),
            "databasePath": MODULE.DATABASE_PATH,
            "socketPath": MODULE.SOCKET_PATH,
        }
        self.previous_environment = {
            name: os.environ.get(name) for name in ("NODE_ENV", "POSTA_TEST_SLICE")
        }
        os.environ["NODE_ENV"] = "test"
        os.environ["POSTA_TEST_SLICE"] = "1"

    def tearDown(self):
        for name, value in self.previous_environment.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value
        shutil.rmtree(self.temporary)

    def engine(self, anchor=None):
        return MODULE.AuthorityEngine(self.database, anchor or self.anchor, self.key)

    def test_production_writer_opens_private_directory_and_rejects_public_modes(self):
        previous_mask = os.umask(0o077)
        try:
            engine = MODULE.AuthorityEngine(self.database, self.anchor, self.key, production=True)
            try:
                self.assertEqual(engine.connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            finally:
                engine.close()
            reopened = MODULE.AuthorityEngine(self.database, self.anchor, self.key, production=True)
            reopened.close()
            os.chmod(self.database, 0o644)
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                MODULE.AuthorityEngine(self.database, self.anchor, self.key, production=True)
            os.chmod(self.database, 0o600)
            os.chmod(self.temporary, 0o755)
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                MODULE.AuthorityEngine(self.database, self.anchor, self.key, production=True)
        finally:
            os.umask(previous_mask)
            os.chmod(self.temporary, 0o700)

    def serve(self, engine, count, *, key=None, delay=0):
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(self.socket_path))
        listener.listen(8)
        errors = []

        def run():
            try:
                for _ in range(count):
                    connection, _ = listener.accept()
                    try:
                        MODULE.handle_connection(
                            connection,
                            engine,
                            key or self.key,
                            os.geteuid(),
                            delay=delay,
                            peer_uid=None if hasattr(socket, "SO_PASSCRED") else os.geteuid(),
                        )
                    except (BrokenPipeError, RuntimeError, OSError) as error:
                        errors.append(error)
                    finally:
                        connection.close()
            finally:
                listener.close()

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        return thread, errors

    def client(self, timeout=0.5, key=None):
        capability = MODULE.issue_client_fixture(
            self.anchor, key or self.key, self.socket_path, timeout
        )
        return MODULE.consume_client_capability(capability), capability

    def request(self, operation_id, position="0", commitment=None):
        return {
            "protocol": MODULE.PROTOCOL,
            "requestId": str(__import__("uuid").uuid4()),
            "operation": "reserve",
            "operationId": operation_id,
            "operationType": "intake",
            "installationId": self.anchor["installationId"],
            "storeId": self.anchor["storeId"],
            "generationId": self.anchor["generationId"],
            "epochId": self.anchor["epochId"],
            "expectedPosition": position,
            "expectedCommitment": commitment or "a" * 64,
            "nextPosition": None,
            "nextCommitment": None,
        }

    def observe_request(
        self,
        operation,
        operation_id,
        position="0",
        commitment=None,
        next_position=None,
        next_commitment=None,
    ):
        return {
            **self.request(operation_id, position, commitment),
            "requestId": str(__import__("uuid").uuid4()),
            "operation": f"observe-{operation}",
            "nextPosition": next_position,
            "nextCommitment": next_commitment,
        }

    def test_reserve_confirm_cancel_are_durable_idempotent_and_closed(self):
        engine = self.engine()
        thread, errors = self.serve(engine, 8)
        client, _ = self.client()
        first = client.reserve("operation-a", "0", "a" * 64)
        replay = client.reserve("operation-a", "0", "a" * 64)
        confirmed = client.confirm("operation-a", "0", "a" * 64, "1", "b" * 64)
        confirmed_again = client.confirm("operation-a", "0", "a" * 64, "1", "b" * 64)
        confirmed_reserve_replay = client.reserve("operation-a", "0", "a" * 64)
        second = client.reserve("operation-b", "1", "b" * 64)
        cancelled = client.cancel("operation-b", "1", "b" * 64)
        cancelled_again = client.cancel("operation-b", "1", "b" * 64)
        thread.join(2)
        self.assertEqual(errors, [])
        self.assertEqual(first["remoteState"], "RESERVED")
        self.assertEqual(replay["remoteState"], "RESERVED")
        self.assertEqual(confirmed["remoteState"], "CONFIRMED")
        self.assertEqual(confirmed_again["remoteState"], "CONFIRMED")
        self.assertEqual(confirmed_reserve_replay["remoteState"], "CONFIRMED")
        self.assertEqual(confirmed_reserve_replay["headPosition"], "1")
        self.assertEqual(confirmed_reserve_replay["headCommitment"], "b" * 64)
        self.assertEqual(cancelled["remoteState"], "CANCELLED")
        self.assertEqual(cancelled_again["remoteState"], "CANCELLED")
        for result in (first, replay, confirmed, confirmed_again, confirmed_reserve_replay, second, cancelled, cancelled_again):
            self.assertFalse(result["clean"])
            self.assertFalse(result["admission"])
            self.assertFalse(result["ack"])
            self.assertFalse(result["send"])
            self.assertFalse(result["productionReady"])
        engine.close()

        restarted = self.engine()
        row = restarted.connection.execute(
            "SELECT state FROM operations WHERE operation_id='operation-a'"
        ).fetchone()
        self.assertEqual(row, ("CONFIRMED",))
        self.assertEqual(
            restarted.connection.execute(
                "SELECT value FROM meta WHERE name='headPosition'"
            ).fetchone(),
            ("1",),
        )
        restarted.close()

    def test_uncommitted_crash_boundary_rolls_back_before_restart(self):
        engine = self.engine()
        engine.connection.execute("BEGIN IMMEDIATE")
        engine.connection.execute(
            "UPDATE meta SET value='99' WHERE name='headPosition'"
        )
        engine.connection.close()
        restarted = self.engine()
        self.assertEqual(
            restarted.connection.execute(
                "SELECT value FROM meta WHERE name='headPosition'"
            ).fetchone(),
            ("0",),
        )
        restarted.close()

    def test_observe_is_read_only_exact_idempotent_and_never_opens_gates(self):
        engine = self.engine()
        absent = self.observe_request("reserve", "operation-observe")
        first_absent = engine.apply(absent)
        replay_absent = engine.apply(
            dict(absent, requestId=str(__import__("uuid").uuid4()))
        )
        self.assertEqual(first_absent["remoteState"], "ABSENT")
        self.assertEqual(first_absent["reason"], "OPERATION_ABSENT")
        self.assertEqual(
            {name: value for name, value in first_absent.items() if name != "requestId"},
            {name: value for name, value in replay_absent.items() if name != "requestId"},
        )
        self.assertEqual(
            engine.connection.execute("SELECT COUNT(*) FROM operations").fetchone(),
            (0,),
        )

        reserve = self.request("operation-observe")
        self.assertEqual(engine.apply(reserve)["remoteState"], "RESERVED")
        reserved = engine.apply(
            self.observe_request("reserve", "operation-observe")
        )
        self.assertEqual(reserved["remoteState"], "RESERVED")
        confirm = dict(
            reserve,
            requestId=str(__import__("uuid").uuid4()),
            operation="confirm",
            nextPosition="1",
            nextCommitment="b" * 64,
        )
        self.assertEqual(engine.apply(confirm)["remoteState"], "CONFIRMED")
        confirmed = engine.apply(
            self.observe_request(
                "confirm",
                "operation-observe",
                next_position="1",
                next_commitment="b" * 64,
            )
        )
        self.assertEqual(confirmed["remoteState"], "CONFIRMED")
        self.assertEqual(
            engine.connection.execute("SELECT COUNT(*) FROM operations").fetchone(),
            (1,),
        )
        for result in (first_absent, reserved, confirmed):
            for gate in ("clean", "admission", "ack", "send", "productionReady"):
                self.assertFalse(result[gate])
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            engine.apply(
                self.observe_request(
                    "confirm",
                    "operation-observe",
                    next_position="1",
                    next_commitment="c" * 64,
                )
            )
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            engine.apply(
                self.observe_request(
                    "reserve", "operation-observe", commitment="c" * 64
                )
            )
        engine.close()

    def test_lost_reserve_and_confirm_responses_reconcile_without_redispatch(self):
        engine = self.engine()
        client, _ = self.client(timeout=0.03)

        thread, _errors = self.serve(engine, 1, delay=0.12)
        lost_reserve = client.reserve("operation-lost", "0", "a" * 64)
        self.assertEqual(lost_reserve["remoteState"], "UNCERTAIN")
        thread.join(1)
        self.socket_path.unlink()
        client.timeout = 0.5
        observe_thread, observe_errors = self.serve(engine, 1)
        reconciled_reserve = client.reconcile()
        observe_thread.join(1)
        self.assertEqual(observe_errors, [])
        self.assertEqual(reconciled_reserve["remoteState"], "RESERVED")
        self.assertFalse(client.uncertain)

        client.timeout = 0.03
        self.socket_path.unlink()
        confirm_thread, _confirm_errors = self.serve(engine, 1, delay=0.12)
        lost_confirm = client.confirm(
            "operation-lost", "0", "a" * 64, "1", "b" * 64
        )
        self.assertEqual(lost_confirm["remoteState"], "UNCERTAIN")
        confirm_thread.join(1)
        self.socket_path.unlink()
        client.timeout = 0.5
        reconcile_thread, reconcile_errors = self.serve(engine, 1)
        reconciled_confirm = client.reconcile()
        reconcile_thread.join(1)
        self.assertEqual(reconcile_errors, [])
        self.assertEqual(reconciled_confirm["remoteState"], "CONFIRMED")
        self.assertEqual(reconciled_confirm["headPosition"], "1")
        self.assertEqual(reconciled_confirm["headCommitment"], "b" * 64)
        self.assertFalse(client.uncertain)
        self.assertEqual(
            engine.connection.execute(
                "SELECT state,COUNT(*) FROM operations GROUP BY state"
            ).fetchall(),
            [("CONFIRMED", 1)],
        )
        engine.close()

    def test_reconcile_absent_mutations_stay_uncertain_and_block_redispatch(self):
        engine = self.engine()

        def lose_without_apply():
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            listener.bind(str(self.socket_path))
            listener.listen(1)

            def run():
                connection, _ = listener.accept()
                try:
                    data = b""
                    while not data.endswith(b"\n"):
                        data += connection.recv(65_536)
                    time.sleep(0.08)
                finally:
                    connection.close()
                    listener.close()

            thread = threading.Thread(target=run, daemon=True)
            thread.start()
            return thread

        client, _ = self.client(timeout=0.02)
        lost_thread = lose_without_apply()
        self.assertEqual(
            client.reserve("operation-absent", "0", "a" * 64)["remoteState"],
            "UNCERTAIN",
        )
        lost_thread.join(1)
        self.socket_path.unlink()
        client.timeout = 0.5
        observe_thread, observe_errors = self.serve(engine, 1)
        absent = client.reconcile()
        observe_thread.join(1)
        self.assertEqual(observe_errors, [])
        self.assertEqual(absent["remoteState"], "ABSENT")
        self.assertTrue(client.uncertain)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            client.reserve("operation-redispatch-blocked", "0", "a" * 64)
        self.assertEqual(
            engine.connection.execute("SELECT COUNT(*) FROM operations").fetchone(),
            (0,),
        )

        second, _ = self.client(timeout=0.02)
        self.socket_path.unlink()
        lost_confirm_thread = lose_without_apply()
        self.assertEqual(
            second.confirm(
                "operation-never-reserved", "0", "a" * 64, "1", "b" * 64
            )["remoteState"],
            "UNCERTAIN",
        )
        lost_confirm_thread.join(1)
        self.socket_path.unlink()
        second.timeout = 0.5
        confirm_observe_thread, confirm_observe_errors = self.serve(engine, 1)
        absent_confirm = second.reconcile()
        confirm_observe_thread.join(1)
        self.assertEqual(confirm_observe_errors, [])
        self.assertEqual(absent_confirm["remoteState"], "ABSENT")
        self.assertTrue(second.uncertain)
        engine.close()

    def test_reserved_observation_after_lost_confirm_or_cancel_keeps_latch_closed(self):
        engine = self.engine()
        reserve = self.request("operation-terminal-latch")
        self.assertEqual(engine.apply(reserve)["remoteState"], "RESERVED")

        def lose_without_apply(client_call):
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            listener.bind(str(self.socket_path))
            listener.listen(1)

            def run():
                connection, _ = listener.accept()
                try:
                    data = b""
                    while not data.endswith(b"\n"):
                        data += connection.recv(65_536)
                    time.sleep(0.08)
                finally:
                    connection.close()
                    listener.close()

            thread = threading.Thread(target=run, daemon=True)
            thread.start()
            result = client_call()
            self.assertEqual(result["remoteState"], "UNCERTAIN")
            thread.join(1)
            self.socket_path.unlink()

        for operation in ("confirm", "cancel"):
            client, _ = self.client(timeout=0.02)
            if operation == "confirm":
                lose_without_apply(
                    lambda: client.confirm(
                        "operation-terminal-latch",
                        "0",
                        "a" * 64,
                        "1",
                        "b" * 64,
                    )
                )
            else:
                lose_without_apply(
                    lambda: client.cancel(
                        "operation-terminal-latch", "0", "a" * 64
                    )
                )
            client.timeout = 0.5
            observe_thread, observe_errors = self.serve(engine, 1)
            observed = client.reconcile()
            observe_thread.join(1)
            self.assertEqual(observe_errors, [])
            self.assertEqual(observed["remoteState"], "RESERVED")
            self.assertTrue(client.uncertain)
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                client.reserve("operation-forbidden", "0", "a" * 64)
            if self.socket_path.exists():
                self.socket_path.unlink()
        engine.close()

    def test_reconcile_timeout_keeps_original_mutation_uncertain_until_observed(self):
        engine = self.engine()
        client, _ = self.client(timeout=0.02)
        mutation_thread, _mutation_errors = self.serve(engine, 1, delay=0.08)
        self.assertEqual(
            client.reserve("operation-reconcile-timeout", "0", "a" * 64)[
                "remoteState"
            ],
            "UNCERTAIN",
        )
        mutation_thread.join(1)
        self.socket_path.unlink()

        observe_thread, _observe_errors = self.serve(engine, 1, delay=0.08)
        first_observation = client.reconcile()
        self.assertEqual(first_observation["remoteState"], "UNCERTAIN")
        self.assertTrue(client.uncertain)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            client.reserve("operation-forbidden", "0", "a" * 64)
        observe_thread.join(1)
        self.socket_path.unlink()

        client.timeout = 0.5
        retry_thread, retry_errors = self.serve(engine, 1)
        observed = client.reconcile()
        retry_thread.join(1)
        self.assertEqual(retry_errors, [])
        self.assertEqual(observed["remoteState"], "RESERVED")
        self.assertFalse(client.uncertain)
        self.assertEqual(
            engine.connection.execute(
                "SELECT state,COUNT(*) FROM operations GROUP BY state"
            ).fetchall(),
            [("RESERVED", 1)],
        )
        engine.close()

    def test_rejected_decision_is_atomic_durable_idempotent_and_conflict_safe(self):
        engine = self.engine()
        rejected = self.request("operation-rejected", "1", "c" * 64)
        first = engine.apply(rejected)
        replay = engine.apply(dict(rejected, requestId=str(__import__("uuid").uuid4())))
        self.assertEqual(first, {**replay, "requestId": first["requestId"]})
        self.assertEqual(first["remoteState"], "REJECTED")
        self.assertEqual(first["reason"], "HEAD_MISMATCH")
        self.assertEqual((first["headPosition"], first["headCommitment"]), ("0", "a" * 64))
        row = engine.connection.execute(
            "SELECT state,reason,decision_head_position,decision_head_commitment FROM operations WHERE operation_id='operation-rejected'"
        ).fetchone()
        self.assertEqual(row, ("REJECTED", "HEAD_MISMATCH", "0", "a" * 64))
        conflict = dict(rejected, requestId=str(__import__("uuid").uuid4()), expectedCommitment="d" * 64)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            engine.apply(conflict)
        engine.close()
        restarted = self.engine()
        after = restarted.apply(dict(rejected, requestId=str(__import__("uuid").uuid4())))
        self.assertEqual(after["remoteState"], "REJECTED")
        self.assertEqual(after["reason"], "HEAD_MISMATCH")
        restarted.close()

    def test_two_processes_compete_for_one_reserved_head_and_loser_is_durable(self):
        initialized = self.engine()
        initialized.close()
        context = multiprocessing.get_context("fork")
        barrier = context.Barrier(2)
        queue = context.Queue()
        requests = (
            self.request("operation-process-a"),
            self.request("operation-process-b"),
        )
        processes = [
            context.Process(
                target=concurrent_reserve_worker,
                args=(str(SOURCE), str(self.database), self.anchor, self.key, request, barrier, queue),
            )
            for request in requests
        ]
        for process in processes:
            process.start()
        results = [queue.get(timeout=8), queue.get(timeout=8)]
        for process in processes:
            process.join(8)
            self.assertEqual(process.exitcode, 0)
        self.assertEqual(
            sorted(result["remoteState"] for result in results),
            ["REJECTED", "RESERVED"],
        )
        loser = next(result for result in results if result["remoteState"] == "REJECTED")
        self.assertEqual(loser["reason"], "HEAD_RESERVED")
        reopened = self.engine()
        self.assertEqual(
            reopened.connection.execute(
                "SELECT state,COUNT(*) FROM operations GROUP BY state ORDER BY state"
            ).fetchall(),
            [("REJECTED", 1), ("RESERVED", 1)],
        )
        loser_request = next(
            request for request in requests if request["operationId"] == loser["operationId"]
        )
        replay = reopened.apply(
            dict(loser_request, requestId=str(__import__("uuid").uuid4()))
        )
        self.assertEqual(replay["remoteState"], "REJECTED")
        self.assertEqual(replay["reason"], "HEAD_RESERVED")
        winner_request = next(
            request
            for request in requests
            if request["operationId"]
            == next(
                result["operationId"]
                for result in results
                if result["remoteState"] == "RESERVED"
            )
        )
        cancelled = reopened.apply(
            dict(
                winner_request,
                requestId=str(__import__("uuid").uuid4()),
                operation="cancel",
            )
        )
        self.assertEqual(cancelled["remoteState"], "CANCELLED")
        replacement = self.request("operation-process-replacement")
        self.assertEqual(reopened.apply(replacement)["remoteState"], "RESERVED")
        confirmed = reopened.apply(
            dict(
                replacement,
                requestId=str(__import__("uuid").uuid4()),
                operation="confirm",
                nextPosition="1",
                nextCommitment="b" * 64,
            )
        )
        self.assertEqual(confirmed["remoteState"], "CONFIRMED")
        reopened.close()

    def test_operation_state_matrix_rejects_cross_state_transitions(self):
        engine = self.engine()
        reserved_cancel = self.request("operation-cancelled")
        self.assertEqual(engine.apply(reserved_cancel)["remoteState"], "RESERVED")
        cancel = dict(
            reserved_cancel,
            requestId=str(__import__("uuid").uuid4()),
            operation="cancel",
        )
        self.assertEqual(engine.apply(cancel)["remoteState"], "CANCELLED")
        confirm_cancelled = dict(
            cancel,
            requestId=str(__import__("uuid").uuid4()),
            operation="confirm",
            nextPosition="1",
            nextCommitment="b" * 64,
        )
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            engine.apply(confirm_cancelled)
        self.assertEqual(
            engine.apply(
                dict(reserved_cancel, requestId=str(__import__("uuid").uuid4()))
            )["remoteState"],
            "CANCELLED",
        )

        reserved_confirm = self.request("operation-confirmed")
        self.assertEqual(engine.apply(reserved_confirm)["remoteState"], "RESERVED")
        confirm = dict(
            reserved_confirm,
            requestId=str(__import__("uuid").uuid4()),
            operation="confirm",
            nextPosition="1",
            nextCommitment="b" * 64,
        )
        self.assertEqual(engine.apply(confirm)["remoteState"], "CONFIRMED")
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            engine.apply(
                dict(
                    reserved_confirm,
                    requestId=str(__import__("uuid").uuid4()),
                    operation="cancel",
                )
            )
        self.assertEqual(
            engine.apply(
                dict(confirm, requestId=str(__import__("uuid").uuid4()))
            )["remoteState"],
            "CONFIRMED",
        )

        rejected = self.request("operation-rejected-matrix", "0", "c" * 64)
        self.assertEqual(engine.apply(rejected)["remoteState"], "REJECTED")
        for operation in ("confirm", "cancel"):
            value = dict(rejected, requestId=str(__import__("uuid").uuid4()), operation=operation)
            if operation == "confirm":
                value.update(nextPosition="1", nextCommitment="d" * 64)
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                engine.apply(value)
        engine.close()

    def test_schema_catalog_metadata_pragmas_and_empty_migration_are_exact(self):
        engine = self.engine()
        self.assertEqual(engine.connection.execute("PRAGMA user_version").fetchone(), (MODULE.SCHEMA_VERSION,))
        self.assertEqual(engine.connection.execute("PRAGMA application_id").fetchone(), (MODULE.APPLICATION_ID,))
        self.assertEqual(engine.connection.execute("PRAGMA synchronous").fetchone(), (2,))
        self.assertEqual(engine.connection.execute("PRAGMA foreign_keys").fetchone(), (1,))
        self.assertEqual(engine.connection.execute("PRAGMA trusted_schema").fetchone(), (0,))
        self.assertEqual(
            engine.connection.execute("SELECT value FROM meta WHERE name='schemaChecksum'").fetchone(),
            (MODULE.SCHEMA_CHECKSUM,),
        )
        self.assertRegex(
            engine.connection.execute(
                "SELECT value FROM meta WHERE name='schemaAuthentication'"
            ).fetchone()[0],
            r"^[a-f0-9]{64}$",
        )
        engine.close()

        for index, mutation in enumerate((
            "CREATE TABLE extra(value TEXT)",
            "CREATE TRIGGER forged AFTER INSERT ON operations BEGIN SELECT 1; END",
            "CREATE INDEX forged_index ON operations(operation_id)",
            "UPDATE meta SET value='0' WHERE name='schemaVersion'",
            "UPDATE meta SET value='0' WHERE name='schemaAuthentication'",
            "PRAGMA user_version=2",
        )):
            path = self.temporary / f"mutated-{index}.sqlite"
            created = MODULE.AuthorityEngine(path, self.anchor, self.key)
            created.connection.execute(mutation)
            created.close()
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                MODULE.AuthorityEngine(path, self.anchor, self.key)

        partial = self.temporary / "partial.sqlite"
        import sqlite3
        connection = sqlite3.connect(partial)
        connection.execute("CREATE TABLE attacker(value TEXT)")
        connection.commit()
        connection.close()
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.AuthorityEngine(partial, self.anchor, self.key)
        connection = sqlite3.connect(partial)
        self.assertEqual(
            connection.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall(),
            [("attacker",)],
        )
        connection.close()

    def test_client_rejects_wrong_server_peer_before_sending_request(self):
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(self.socket_path))
        listener.listen(1)
        observed = []

        def accept():
            connection, _ = listener.accept()
            connection.settimeout(0.2)
            try:
                observed.append(connection.recv(1))
            except socket.timeout:
                observed.append(b"timeout")
            connection.close()
            listener.close()

        thread = threading.Thread(target=accept, daemon=True)
        thread.start()
        capability = MODULE.issue_client_fixture(
            self.anchor,
            self.key,
            self.socket_path,
            0.2,
            server_uid_override=self.anchor["serverUid"] + 1,
        )
        client = MODULE.consume_client_capability(capability)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            client.reserve("operation-peer", "0", "a" * 64)
        thread.join(1)
        self.assertEqual(observed, [b""])

    @unittest.skipUnless(
        sys.platform == "linux" and hasattr(socket, "SO_PASSCRED"),
        "requires Linux SCM_CREDENTIALS",
    )
    def test_socket_activation_greeting_authenticates_effective_service(self):
        engine = self.engine()
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(self.socket_path))
        listener.listen(1)
        errors = []

        def serve_once():
            connection, _ = listener.accept()
            try:
                MODULE.handle_connection(connection, engine, self.key, os.geteuid())
            except BaseException as error:
                errors.append(error)
            finally:
                connection.close()
                listener.close()

        thread = threading.Thread(target=serve_once, daemon=True)
        thread.start()
        client, _ = self.client()
        result = client.reserve("operation-greeting", "0", "a" * 64)
        thread.join(1)
        self.assertEqual(result["remoteState"], "RESERVED")
        self.assertEqual(errors, [])
        engine.close()

    @unittest.skipUnless(
        sys.platform == "linux" and hasattr(socket, "SCM_RIGHTS"),
        "requires Linux ancillary credential handling",
    )
    def test_credential_parser_rejects_unexpected_ancillary_and_closes_rights(self):
        left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        read_fd, write_fd = os.pipe()
        try:
            ancillary = [
                (
                    socket.SOL_SOCKET,
                    socket.SCM_CREDENTIALS,
                    MODULE.CREDENTIAL_STRUCT.pack(os.getpid(), os.geteuid(), os.getegid()),
                ),
                (socket.SOL_SOCKET, socket.SCM_RIGHTS, struct.pack("i", read_fd)),
            ]
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                MODULE._credential_from_ancillary(ancillary)
            with self.assertRaises(OSError):
                os.fstat(read_fd)
        finally:
            left.close()
            right.close()
            os.close(write_fd)

    def test_absolute_deadline_rejects_slowloris_response(self):
        engine = self.engine()
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(self.socket_path))
        listener.listen(1)

        def slow():
            connection, _ = listener.accept()
            data = b""
            while not data.endswith(b"\n"):
                data += connection.recv(65_536)
            request = MODULE._verified(MODULE._strict_json(data), self.key)
            response = MODULE._canonical(MODULE._signed(engine.apply(request), self.key))
            for byte in response:
                try:
                    connection.send(bytes((byte,)))
                except OSError:
                    break
                time.sleep(0.01)
            connection.close()
            listener.close()

        thread = threading.Thread(target=slow, daemon=True)
        thread.start()
        client, _ = self.client(timeout=0.04)
        started = time.monotonic()
        result = client.reserve("operation-slow", "0", "a" * 64)
        elapsed = time.monotonic() - started
        self.assertEqual(result["remoteState"], "UNCERTAIN")
        self.assertLess(elapsed, 0.12)
        thread.join(1)
        engine.close()

    def test_response_schema_types_enums_and_relations_are_exact(self):
        request = self.request("operation-response")
        valid = {
            "protocol": MODULE.PROTOCOL,
            "requestId": request["requestId"],
            "operationId": request["operationId"],
            "remoteState": "RESERVED",
            "reason": None,
            "headPosition": "0",
            "headCommitment": "a" * 64,
            "clean": False,
            "admission": False,
            "ack": False,
            "send": False,
            "productionReady": False,
        }
        self.assertEqual(MODULE._response(request, valid), valid)
        mutations = (
            {**valid, "extra": False},
            {**valid, "ack": 0},
            {**valid, "remoteState": "UNKNOWN"},
            {**valid, "headPosition": "1"},
            {**valid, "remoteState": "REJECTED", "reason": None},
        )
        for value in mutations:
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                MODULE._response(request, value)

    @unittest.skipUnless(sys.platform == "linux", "requires Linux AF_UNIX SO_ACCEPTCONN")
    def test_listener_requires_exact_path_accepting_inode_owner_mode_and_edge(self):
        original = MODULE.SOCKET_PATH
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            MODULE.SOCKET_PATH = str(self.socket_path)
            os.chmod(self.temporary, 0o755)
            listener.bind(str(self.socket_path))
            os.chmod(self.socket_path, 0o660)
            listener.listen(1)
            MODULE._validate_listener(listener, self.anchor, os.geteuid(), os.getegid())
            os.chmod(self.socket_path, 0o666)
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                MODULE._validate_listener(listener, self.anchor, os.geteuid(), os.getegid())
            os.chmod(self.socket_path, 0o660)
            MODULE.SOCKET_PATH = str(self.temporary / "different.sock")
            with self.assertRaises((FileNotFoundError, RuntimeError)):
                MODULE._validate_listener(listener, self.anchor, os.geteuid(), os.getegid())
        finally:
            MODULE.SOCKET_PATH = original
            listener.close()
        self.assertIn(
            "FileDescriptorName=posta-intake-authority",
            (ROOT / "infra/aws/candidates/paired/posta-intake-authority.socket").read_text(),
        )
        self.assertIn(
            'LISTEN_FDNAMES") != "posta-intake-authority"',
            SOURCE.read_text(),
        )

    def test_socket_directory_is_nonwritable_root_namespace_contract(self):
        directory = self.temporary / "socket-directory"
        directory.mkdir(mode=0o755)
        MODULE._validate_socket_directory(directory, os.geteuid(), os.getegid())
        os.chmod(directory, 0o775)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE._validate_socket_directory(directory, os.geteuid(), os.getegid())
        os.chmod(directory, 0o755)
        link = self.temporary / "socket-directory-link"
        link.symlink_to(directory, target_is_directory=True)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE._validate_socket_directory(link, os.geteuid(), os.getegid())
        socket_unit = (
            ROOT / "infra/aws/candidates/paired/posta-intake-authority.socket"
        ).read_text()
        self.assertIn("DirectoryMode=0755", socket_unit)
        self.assertIn("SocketMode=0660", socket_unit)

    def test_spoof_wrong_key_replay_mutation_and_peer_uid_are_rejected(self):
        engine = self.engine()
        left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.handle_connection(
                left, engine, self.key, os.geteuid(), peer_uid=os.geteuid() + 1
            )
        left.close()
        right.close()

        thread, errors = self.serve(engine, 1)
        wrong, _ = self.client(key=b"z" * 32)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            wrong.reserve("operation-wrong", "0", "a" * 64)
        thread.join(2)
        self.assertTrue(errors)

        request = {
            "protocol": MODULE.PROTOCOL,
            "requestId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            "operation": "reserve",
            "operationId": "operation-replay",
            "operationType": "intake",
            "installationId": self.anchor["installationId"],
            "storeId": self.anchor["storeId"],
            "generationId": self.anchor["generationId"],
            "epochId": self.anchor["epochId"],
            "expectedPosition": "0",
            "expectedCommitment": "a" * 64,
            "nextPosition": None,
            "nextCommitment": None,
        }
        self.assertEqual(engine.apply(request)["remoteState"], "RESERVED")
        mutated = dict(request, requestId="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", expectedCommitment="c" * 64)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            engine.apply(mutated)
        engine.close()

    def test_timeout_and_late_response_are_uncertain_and_poison_capability(self):
        engine = self.engine()
        thread, _errors = self.serve(engine, 1, delay=0.15)
        client, _ = self.client(timeout=0.03)
        result = client.reserve("operation-timeout", "0", "a" * 64)
        self.assertEqual(result["transport"], "UNKNOWN")
        self.assertEqual(result["remoteState"], "UNCERTAIN")
        self.assertFalse(result["ack"])
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            client.reserve("operation-after-timeout", "0", "a" * 64)
        thread.join(2)
        self.assertEqual(
            engine.connection.execute(
                "SELECT state FROM operations WHERE operation_id='operation-timeout'"
            ).fetchone(),
            ("RESERVED",),
        )
        engine.close()

    def test_capability_is_one_shot_and_old_generation_cannot_reopen_database(self):
        capability = MODULE.issue_client_fixture(
            self.anchor, self.key, self.socket_path, 0.1
        )
        MODULE.consume_client_capability(capability)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.consume_client_capability(capability)
        engine = self.engine()
        engine.close()
        old = dict(self.anchor, generationId="generation-old")
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self.engine(old)

    def test_units_are_af_unix_isolated_and_not_connected_to_intake(self):
        service = (
            ROOT / "infra/aws/candidates/paired/posta-intake-authority.service"
        ).read_text()
        socket_unit = (
            ROOT / "infra/aws/candidates/paired/posta-intake-authority.socket"
        ).read_text()
        self.assertIn("RestrictAddressFamilies=AF_UNIX", service)
        self.assertIn("PrivateNetwork=yes", service)
        self.assertIn("ReadWritePaths=/var/lib/posta-intake-authority", service)
        self.assertIn("InaccessiblePaths=-/opt/posta/data", service)
        self.assertNotIn("SQS_QUEUE_URL=", service)
        self.assertNotIn("[Install]", service.replace("# Intentionally no [Install]", ""))
        self.assertIn("ListenStream=/run/posta-intake-authority/fence.sock", socket_unit)
        self.assertNotIn("posta-intake-coordinator.service", service)
        source = SOURCE.read_text()
        for forbidden in ("ReceiveMessage", "DeleteMessage", "SendEmail", "main.sqlite", "spool.sqlite"):
            self.assertNotIn(forbidden, source)


if __name__ == "__main__":
    unittest.main()
