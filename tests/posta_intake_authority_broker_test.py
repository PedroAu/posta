import importlib.util
import os
from pathlib import Path
import shutil
import socket
import stat
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace


ROOT = Path(__file__).resolve().parents[1]
BROKER_SOURCE = ROOT / "scripts" / "posta_intake_authority_broker.py"
AUTHORITY_SOURCE = ROOT / "scripts" / "posta_intake_authority_unix.py"


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


BROKER = load("posta_intake_authority_broker_test", BROKER_SOURCE)
AUTHORITY = load("posta_intake_authority_unix_broker_test", AUTHORITY_SOURCE)


class IntakeAuthorityBrokerTest(unittest.TestCase):
    def setUp(self):
        self.temporary = Path(tempfile.mkdtemp(prefix="posta-authority-broker-")).resolve()
        self.ledger_directory = self.temporary / "ledger"
        self.ledger_directory.mkdir(mode=0o700)
        self.ledger_path = self.ledger_directory / "pending-ledger.json"
        self.database = self.temporary / "authority.sqlite"
        self.writer_socket = self.temporary / "writer.sock"
        self.broker_socket = self.temporary / "broker.sock"
        self.broker_key = b"b" * 32
        self.ledger_key = b"l" * 32
        self.writer_key = b"w" * 32
        self.coordinator_uid = 21001
        self.broker_uid = 21002
        self.writer_uid = 21003
        self.writer_anchor = {
            "protocol": AUTHORITY.PROTOCOL,
            "installationId": "installation-a",
            "storeId": "store-a",
            "generationId": "generation-a",
            "epochId": "epoch-a",
            "headPosition": "0",
            "headCommitment": "a" * 64,
            "clientUid": self.broker_uid,
            "serverUid": self.writer_uid,
            "databasePath": AUTHORITY.DATABASE_PATH,
            "socketPath": AUTHORITY.SOCKET_PATH,
        }
        self.broker_anchor = {
            "protocol": BROKER.PROTOCOL,
            "installationId": "installation-a",
            "storeId": "store-a",
            "generationId": "generation-a",
            "epochId": "epoch-a",
            "coordinatorUid": self.coordinator_uid,
            "brokerUid": self.broker_uid,
            "writerUid": self.writer_uid,
            "brokerSocketPath": BROKER.BROKER_SOCKET_PATH,
            "writerSocketPath": BROKER.WRITER_SOCKET_PATH,
        }
        self.previous = {name: os.environ.get(name) for name in ("NODE_ENV", "POSTA_TEST_SLICE")}
        os.environ["NODE_ENV"] = "test"
        os.environ["POSTA_TEST_SLICE"] = "1"
        self.engine = AUTHORITY.AuthorityEngine(self.database, self.writer_anchor, self.writer_key)

    def tearDown(self):
        try:
            self.engine.close()
        except BaseException:
            pass
        for name, value in self.previous.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value
        shutil.rmtree(self.temporary)

    def writer_client(self, timeout=0.4, server_uid=None):
        return AUTHORITY.UnixAuthorityClient(
            self.writer_anchor, self.writer_key, str(self.writer_socket), timeout,
            self.writer_uid if server_uid is None else server_uid,
        )

    def broker(self, timeout=0.4, server_uid=None):
        ledger = BROKER.DurableBrokerLedger(
            self.ledger_path, self.broker_anchor, self.ledger_key
        )
        return BROKER.AuthorityBroker(
            self.broker_anchor, self.broker_key, self.writer_anchor,
            self.writer_key, AUTHORITY, ledger,
            client_factory=lambda: self.writer_client(timeout, server_uid),
        )

    def serve_writer(self, count, delay=0):
        self.writer_socket.unlink(missing_ok=True)
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(self.writer_socket))
        listener.listen(8)
        errors = []

        def run():
            try:
                for _ in range(count):
                    connection, _ = listener.accept()
                    try:
                        AUTHORITY.handle_connection(
                            connection, self.engine, self.writer_key,
                            self.broker_uid, delay=delay, peer_uid=self.broker_uid,
                        )
                    except (BrokenPipeError, RuntimeError, OSError) as error:
                        errors.append(error)
                    finally:
                        connection.close()
            finally:
                listener.close()
                self.writer_socket.unlink(missing_ok=True)

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        return thread, errors

    def serve_broker(self, broker, count):
        self.broker_socket.unlink(missing_ok=True)
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(self.broker_socket))
        listener.listen(8)
        errors = []

        def run():
            try:
                for _ in range(count):
                    connection, _ = listener.accept()
                    try:
                        BROKER.handle_connection(
                            connection, broker, self.coordinator_uid,
                            peer_uid=self.coordinator_uid,
                        )
                    except (BrokenPipeError, RuntimeError, OSError) as error:
                        errors.append(error)
                    finally:
                        connection.close()
            finally:
                listener.close()
                self.broker_socket.unlink(missing_ok=True)

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        return thread, errors

    def client(self, timeout=0.5, key=None, peer_uid=None):
        return BROKER.BrokerFixtureClient(
            key or self.broker_key, self.broker_socket, self.broker_uid,
            timeout_seconds=timeout,
            peer_uid=self.broker_uid if peer_uid is None else peer_uid,
        )

    def assert_closed(self, result):
        for field in BROKER._FALSE_GATES:
            self.assertIs(result[field], False, field)

    def request(self, operation="reserve", operation_id="operation-a", position="0", commitment=None, next_position=None, next_commitment=None):
        return {
            "protocol": BROKER.PROTOCOL,
            "requestId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            "operation": operation,
            "operationId": operation_id,
            "expectedPosition": position,
            "expectedCommitment": commitment or "a" * 64,
            "nextPosition": next_position,
            "nextCommitment": next_commitment,
        }

    def test_two_authenticated_edges_are_idempotent_and_always_closed(self):
        broker = self.broker()
        writer_thread, writer_errors = self.serve_writer(2)
        broker_thread, broker_errors = self.serve_broker(broker, 6)
        client = self.client()
        reserve = client.call("reserve", "operation-a", "0", "a" * 64)
        reserve_again = client.call("reserve", "operation-a", "0", "a" * 64)
        observed_reserve = client.call("observe-reserve", "operation-a", "0", "a" * 64)
        confirmed = client.call("confirm", "operation-a", "0", "a" * 64, "1", "b" * 64)
        confirmed_again = client.call("confirm", "operation-a", "0", "a" * 64, "1", "b" * 64)
        observed_confirm = client.call("observe-confirm", "operation-a", "0", "a" * 64, "1", "b" * 64)
        writer_thread.join(2)
        broker_thread.join(2)
        self.assertEqual(writer_errors, [])
        self.assertEqual(broker_errors, [])
        self.assertEqual(reserve["remoteState"], "RESERVED")
        self.assertEqual(reserve_again["remoteState"], "RESERVED")
        self.assertEqual(observed_reserve["remoteState"], "RESERVED")
        self.assertEqual(confirmed["remoteState"], "CONFIRMED")
        self.assertEqual(confirmed_again["remoteState"], "CONFIRMED")
        self.assertEqual(observed_confirm["remoteState"], "CONFIRMED")
        for result in (reserve, reserve_again, observed_reserve, confirmed, confirmed_again, observed_confirm):
            self.assert_closed(result)
        broker.close()

    def test_lost_response_survives_cold_restart_and_requires_observation(self):
        broker = self.broker(timeout=0.03)
        writer_thread, _ = self.serve_writer(1, delay=0.12)
        broker_thread, _ = self.serve_broker(broker, 1)
        result = self.client().call("reserve", "operation-lost", "0", "a" * 64)
        self.assertEqual(result["remoteState"], "UNCERTAIN")
        self.assert_closed(result)
        writer_thread.join(2)
        broker_thread.join(2)
        broker.close()
        self.assertEqual(self.engine.connection.execute("SELECT state FROM operations WHERE operation_id='operation-lost'").fetchone(), ("RESERVED",))

        restarted = self.broker()
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            restarted.apply(self.request(operation_id="different-operation"))
        writer_thread, writer_errors = self.serve_writer(1)
        broker_thread, broker_errors = self.serve_broker(restarted, 1)
        observed = self.client().call("observe-reserve", "operation-lost", "0", "a" * 64)
        writer_thread.join(2)
        broker_thread.join(2)
        self.assertEqual(writer_errors, [])
        self.assertEqual(broker_errors, [])
        self.assertEqual(observed["remoteState"], "RESERVED")
        self.assert_closed(observed)
        restarted.close()

    def test_absent_after_unknown_stays_latched_and_blocks_new_mutation(self):
        broker = self.broker(timeout=0.03)
        with self.assertRaises((RuntimeError, OSError)):
            broker.apply(self.request(operation_id="operation-never-sent"))
        broker.close()
        restarted = self.broker()
        writer_thread, writer_errors = self.serve_writer(1)
        observed_request = self.request(operation="observe-reserve", operation_id="operation-never-sent")
        observed = restarted.apply(observed_request)
        writer_thread.join(2)
        self.assertEqual(writer_errors, [])
        self.assertEqual(observed["remoteState"], "ABSENT")
        self.assertEqual(observed["reason"], "OPERATION_ABSENT")
        self.assert_closed(observed)
        restarted.close()
        still_latched = self.broker()
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            still_latched.apply(self.request(operation_id="new-operation"))
        still_latched.close()

    def test_reserved_observation_does_not_resolve_uncertain_confirm(self):
        broker = self.broker()
        writer_thread, _ = self.serve_writer(1)
        reserved = broker.apply(self.request(operation_id="operation-confirm-unknown"))
        writer_thread.join(2)
        self.assertEqual(reserved["remoteState"], "RESERVED")
        broker.close()

        # Record a confirm as uncertain before it reaches the writer.
        restarted = self.broker(timeout=0.03)
        confirm = self.request(
            operation="confirm", operation_id="operation-confirm-unknown",
            next_position="1", next_commitment="b" * 64,
        )
        with self.assertRaises((RuntimeError, OSError)):
            restarted.apply(confirm)
        restarted.close()
        observer = self.broker()
        writer_thread, _ = self.serve_writer(1)
        observed = observer.apply(self.request(
            operation="observe-confirm", operation_id="operation-confirm-unknown",
            next_position="1", next_commitment="b" * 64,
        ))
        writer_thread.join(2)
        self.assertEqual(observed["remoteState"], "RESERVED")
        observer.close()
        latched = self.broker()
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            latched.apply(self.request(operation_id="blocked-after-reserved"))
        latched.close()

    def test_wrong_coordinator_and_writer_peers_fail_before_payload(self):
        broker = self.broker()
        left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                BROKER.handle_connection(left, broker, self.coordinator_uid, peer_uid=self.coordinator_uid + 1)
        finally:
            left.close()
            right.close()
        self.assertFalse(self.writer_socket.exists())
        broker.close()

        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(self.writer_socket))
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
        wrong = self.broker(server_uid=self.writer_uid + 1)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            wrong.apply(self.request(operation_id="operation-wrong-peer"))
        thread.join(1)
        self.assertEqual(observed, [b""])
        wrong.close()

    def test_ledger_tamper_alias_and_key_or_identity_drift_fail_closed(self):
        broker = self.broker()
        writer_thread, _ = self.serve_writer(1)
        broker.apply(self.request())
        writer_thread.join(2)
        broker.close()
        data = bytearray(self.ledger_path.read_bytes())
        data[len(data) // 2] ^= 1
        self.ledger_path.write_bytes(data)
        os.chmod(self.ledger_path, 0o600)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self.broker()

        # A valid ledger is also bound to its independent integrity key.
        self.ledger_path.unlink()
        clean = self.broker()
        writer_thread, _ = self.serve_writer(1)
        clean.apply(self.request(operation_id="key-bound-operation"))
        writer_thread.join(2)
        clean.close()
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            BROKER.DurableBrokerLedger(
                self.ledger_path, self.broker_anchor, b"x" * 32
            )

        self.ledger_path.unlink()
        alias = self.ledger_directory / "alias"
        alias.symlink_to(self.ledger_path)
        original = self.ledger_path
        self.ledger_path = alias
        with self.assertRaises((RuntimeError, FileNotFoundError)):
            self.broker()
        self.ledger_path = original

        ledger = BROKER.DurableBrokerLedger(
            self.ledger_path, self.broker_anchor, self.ledger_key
        )
        try:
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                BROKER.AuthorityBroker(
                    self.broker_anchor, self.writer_key, self.writer_anchor,
                    self.writer_key, AUTHORITY, ledger,
                )
        finally:
            ledger.close()

    def test_ledger_is_write_ahead_copy_on_write_and_exclusive(self):
        ledger = BROKER.DurableBrokerLedger(
            self.ledger_path, self.broker_anchor, self.ledger_key
        )
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            BROKER.DurableBrokerLedger(
                self.ledger_path, self.broker_anchor, self.ledger_key
            )
        broker = BROKER.AuthorityBroker(
            self.broker_anchor, self.broker_key, self.writer_anchor,
            self.writer_key, AUTHORITY, ledger,
            client_factory=lambda: self.fail("outbound client created before durable prepare"),
        )
        before = list(ledger.entries)
        with patch.object(ledger, "_persist", side_effect=OSError("synthetic fsync failure")):
            with self.assertRaises(OSError):
                broker.apply(self.request(operation_id="write-ahead-failure"))
        self.assertEqual(ledger.entries, before)
        broker.close()

    def test_prepared_crash_reopens_uncertain_and_never_redispatches(self):
        ledger = BROKER.DurableBrokerLedger(
            self.ledger_path, self.broker_anchor, self.ledger_key
        )
        request = BROKER._request(self.request(operation_id="prepared-crash"))
        ledger.prepare(request)
        ledger.close()
        reopened = BROKER.DurableBrokerLedger(
            self.ledger_path, self.broker_anchor, self.ledger_key
        )
        self.assertEqual(reopened.entries[0]["phase"], "UNCERTAIN")
        called = []
        broker = BROKER.AuthorityBroker(
            self.broker_anchor, self.broker_key, self.writer_anchor,
            self.writer_key, AUTHORITY, reopened,
            client_factory=lambda: called.append(True),
        )
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            broker.apply(self.request(operation_id="prepared-crash"))
        self.assertEqual(called, [])
        broker.close()

    def test_idle_shutdown_is_bounded(self):
        broker = self.broker()
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(self.broker_socket))
        listener.listen(1)
        stopped = threading.Event()
        thread = threading.Thread(target=BROKER.serve_listener, args=(listener, broker, self.coordinator_uid, stopped, self.coordinator_uid), daemon=True)
        started = time.monotonic()
        thread.start()
        stopped.set()
        thread.join(0.5)
        self.assertFalse(thread.is_alive())
        self.assertLess(time.monotonic() - started, 0.5)
        listener.close()
        broker.close()

    def test_source_pin_binds_scripts_and_loaded_units_before_runtime(self):
        names = (
            "brokerSource", "brokerEntrypoint", "authoritySource",
            "authorityEntrypoint", "brokerService", "writerService",
            "brokerSocket", "writerSocket",
        )
        paths = {}
        for index, name in enumerate(names):
            path = self.temporary / f"source-{index}"
            path.write_bytes(f"pinned-{name}\n".encode("ascii"))
            os.chmod(path, 0o400)
            paths[name] = path
        value = {
            "protocol": BROKER.SOURCE_PIN_PROTOCOL,
            "brokerSourceSha256": BROKER._hash_fixed(paths["brokerSource"], os.geteuid()),
            "brokerEntrypointSha256": BROKER._hash_fixed(paths["brokerEntrypoint"], os.geteuid()),
            "authoritySourceSha256": BROKER._hash_fixed(paths["authoritySource"], os.geteuid()),
            "authorityEntrypointSha256": BROKER._hash_fixed(paths["authorityEntrypoint"], os.geteuid()),
            "brokerServiceSha256": BROKER._hash_fixed(paths["brokerService"], os.geteuid()),
            "writerServiceSha256": BROKER._hash_fixed(paths["writerService"], os.geteuid()),
            "brokerSocketSha256": BROKER._hash_fixed(paths["brokerSocket"], os.geteuid()),
            "writerSocketSha256": BROKER._hash_fixed(paths["writerSocket"], os.geteuid()),
        }
        pin = BROKER._canonical(value)
        self.assertEqual(
            BROKER._validate_source_pin(pin, paths, os.geteuid()), value
        )
        paths["brokerSource"].chmod(0o620)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            BROKER._validate_source_pin(pin, paths, os.geteuid())
        paths["brokerSource"].chmod(0o600)
        paths["brokerSource"].write_bytes(b"changed\n")
        paths["brokerSource"].chmod(0o400)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            BROKER._validate_source_pin(pin, paths, os.geteuid())

    def test_secret_reader_requires_exact_service_owned_0400_copy(self):
        secret = self.temporary / "secret"
        secret.write_bytes(b"s" * 32)
        os.chmod(secret, 0o400)
        self.assertEqual(BROKER._read_secret(secret), b"s" * 32)
        os.chmod(secret, 0o444)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            BROKER._read_secret(secret)

    def test_secret_reader_accepts_root_group_but_rejects_other_identity_edges(self):
        secret = self.temporary / "secret-root-group"
        secret.write_bytes(b"s" * 32)
        os.chmod(secret, 0o400)
        uid = os.geteuid()

        def edge(*, owner=uid, group=0, mode=0o400, links=1):
            return SimpleNamespace(
                st_dev=1,
                st_ino=2,
                st_mode=stat.S_IFREG | mode,
                st_uid=owner,
                st_gid=group,
                st_nlink=links,
                st_size=32,
                st_mtime_ns=3,
                st_ctime_ns=4,
            )

        root_group = edge()
        with patch.object(BROKER.os, "fstat", return_value=root_group), patch.object(BROKER.os, "lstat", return_value=root_group):
            self.assertEqual(BROKER._read_secret(secret), b"s" * 32)

        for name, metadata in (
            ("wrong-owner", edge(owner=uid + 1)),
            ("group-readable", edge(mode=0o440)),
            ("third-group", edge(group=os.getegid() + 1)),
            ("multiple-links", edge(links=2)),
        ):
            with self.subTest(name=name):
                with patch.object(BROKER.os, "fstat", return_value=metadata), patch.object(BROKER.os, "lstat", return_value=metadata):
                    with self.assertRaisesRegex(RuntimeError, "unavailable"):
                        BROKER._read_secret(secret)
        os.chmod(secret, 0o600)
        secret.write_bytes(b"s" * 31)
        os.chmod(secret, 0o400)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            BROKER._read_secret(secret)

    @unittest.skipUnless(sys.platform == "linux", "requires Linux AF_UNIX listener metadata")
    def test_listener_requires_exact_fd3_edge(self):
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            os.chmod(self.temporary, 0o755)
            listener.bind(str(self.broker_socket))
            os.chmod(self.broker_socket, 0o660)
            listener.listen(1)
            anchor = dict(self.broker_anchor, brokerSocketPath=str(self.broker_socket))
            # The runtime anchor itself refuses a configurable production path;
            # the fixed path cannot be replaced by a test fixture.
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                BROKER._broker_anchor(anchor)
        finally:
            listener.close()

    def test_units_make_broker_the_only_writer_client_and_remain_closed(self):
        service = (ROOT / "infra/aws/candidates/paired/posta-intake-authority-broker.service").read_text()
        socket_unit = (ROOT / "infra/aws/candidates/paired/posta-intake-authority-broker.socket").read_text()
        legacy_writer_socket = (ROOT / "infra/aws/candidates/paired/posta-intake-authority.socket").read_text()
        writer_socket = (ROOT / "infra/aws/candidates/paired/posta-intake-authority-broker-writer.socket").read_text()
        writer_service = (ROOT / "infra/aws/candidates/paired/posta-intake-authority-broker-writer.service").read_text()
        self.assertIn("User=posta-intake-authority-broker", service)
        self.assertIn("PrivateNetwork=yes", service)
        self.assertIn("RestrictAddressFamilies=AF_UNIX", service)
        self.assertIn("StateDirectory=posta-intake-authority-broker", service)
        self.assertIn("ReadWritePaths=/var/lib/posta-intake-authority-broker", service)
        self.assertIn("InaccessiblePaths=-/opt/posta/data", service)
        self.assertIn("Restart=no", service)
        self.assertIn("TimeoutStopSec=5s", service)
        self.assertIn("LoadCredential=posta-intake-authority-broker-source-pin:", service)
        self.assertIn("ExecStartPre=/usr/bin/sha256sum --check --strict", service)
        self.assertNotIn("[Install]", service.replace("# Intentionally no [Install]", ""))
        self.assertIn("FileDescriptorName=posta-intake-authority-broker", socket_unit)
        self.assertIn("SocketUser=posta-intake-authority-broker", writer_socket)
        self.assertIn("Service=posta-intake-authority-broker-writer.service", writer_socket)
        self.assertIn("Conflicts=posta-intake-authority.socket posta-intake-authority.service", service)
        self.assertIn("Conflicts=posta-intake-authority.socket posta-intake-authority.service", writer_socket)
        self.assertIn("Conflicts=posta-intake-authority.socket posta-intake-authority.service", writer_service)
        self.assertIn("User=posta-intake-authority", writer_service)
        self.assertIn("KillMode=control-group", writer_service)
        self.assertNotIn("KillMode=process", writer_service)
        self.assertIn("SocketUser=posta-intake-coordinator", legacy_writer_socket)
        entrypoint = (ROOT / "scripts/posta-intake-authority-broker-service.py").read_text()
        self.assertLess(entrypoint.index("validate_before_import()"), entrypoint.index("spec.loader.exec_module(module)"))
        source = BROKER_SOURCE.read_text()
        self.assertNotIn("AuthorityEngine(", source)
        for forbidden in ("ReceiveMessage", "DeleteMessage", "SendEmail", "main.sqlite", "spool.sqlite", "boto3", "botocore"):
            self.assertNotIn(forbidden, source)


if __name__ == "__main__":
    unittest.main()
