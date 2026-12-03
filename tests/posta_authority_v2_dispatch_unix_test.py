import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import struct
import sys
import threading
import time
import unittest
from unittest.mock import Mock, patch


ROOT = Path(__file__).resolve().parents[1]
SERVICE_SOURCE = ROOT / "scripts" / "posta-authority-v2-dispatch-unix-service.py"
PEER_SOURCE = ROOT / "scripts" / "posta-authority-v2-dispatch-unix-peer.py"


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SERVICE = load("posta_authority_v2_dispatch_unix_service_test", SERVICE_SOURCE)
PEER = load("posta_authority_v2_dispatch_unix_peer_test", PEER_SOURCE)
SCM_CREDENTIALS = 0x02


class FakeConnection:
    def __init__(self, peer, chunks, ancillary):
        self.peer = peer
        self.chunks = list(chunks)
        self.ancillary = ancillary
        self.sent = []
        self.events = []
        self.closed = False

    def setsockopt(self, _level, option, value):
        self.events.append(("setsockopt", option, value))

    def settimeout(self, _value):
        self.events.append("timeout")

    def getsockopt(self, _level, option, _size):
        self.events.append(("getsockopt", option))
        return struct.pack("3i", *self.peer)

    def recvmsg(self, size, _control, _flags):
        self.events.append("recvmsg")
        if not self.chunks:
            return b"", [], 0, None
        return self.chunks.pop(0)[:size], self.ancillary, 0, None

    def sendall(self, value):
        self.events.append("sendall")
        self.sent.append(value)

    def close(self):
        self.closed = True

    def shutdown(self, direction):
        self.events.append(("shutdown", direction))


def config(coordinator=21001, dispatcher=21002):
    return {
        "protocol": SERVICE.PROTOCOL,
        "installationId": "posta-rhcursos",
        "storeId": "main",
        "generationId": "generation-2",
        "epochId": "epoch-2",
        "coordinatorUid": coordinator,
        "dispatcherUid": dispatcher,
        "socketPath": SERVICE.SOCKET_PATH,
    }


def frame(method="observe"):
    return (
        json.dumps(
            {
                "protocol": SERVICE.FRAME_PROTOCOL,
                "method": method,
                "body": "{}",
            },
            separators=(",", ":"),
        )
        + "\n"
    ).encode("ascii")


class DispatchUnixServiceTest(unittest.TestCase):
    def constants(self, module):
        return (
            patch.object(module.socket, "SO_PASSCRED", 0x4002, create=True),
            patch.object(module.socket, "SO_PEERCRED", 0x4001, create=True),
            patch.object(module.socket, "SCM_CREDENTIALS", SCM_CREDENTIALS, create=True),
            patch.object(module.socket, "MSG_CMSG_CLOEXEC", 0, create=True),
            patch.object(module.socket, "MSG_CTRUNC", 0x08, create=True),
            patch.object(module.socket, "MSG_TRUNC", 0x20, create=True),
        )

    def test_service_authenticates_so_peercred_and_each_frame_before_dispatch(self):
        cfg = config()
        peer = (321, cfg["coordinatorUid"], 21001)
        ancillary = [(socket.SOL_SOCKET, SCM_CREDENTIALS, struct.pack("3i", *peer))]
        connection = FakeConnection(peer, [frame()], ancillary)
        dispatcher = Mock(return_value=b'{"result":"closed"}\n')
        contexts = self.constants(SERVICE)
        with contexts[0], contexts[1], contexts[2], contexts[3], contexts[4], contexts[5]:
            SERVICE.serve_connection(connection, cfg, dispatcher)
        dispatcher.assert_called_once_with(frame())
        self.assertEqual(connection.sent[0], SERVICE.PEER_TAG)
        self.assertEqual(connection.sent[1], b'{"result":"closed"}\n')
        self.assertLess(connection.events.index(("getsockopt", 0x4001)), connection.events.index("recvmsg"))

    def test_wrong_coordinator_uid_never_reaches_dispatcher(self):
        cfg = config()
        wrong = (321, cfg["coordinatorUid"] + 7, 21001)
        connection = FakeConnection(wrong, [frame()], [])
        dispatcher = Mock()
        contexts = self.constants(SERVICE)
        with contexts[0], contexts[1], contexts[2], contexts[3], contexts[4], contexts[5]:
            with self.assertRaises(RuntimeError):
                SERVICE.serve_connection(connection, cfg, dispatcher)
        dispatcher.assert_not_called()
        self.assertEqual(connection.sent, [])

    def test_service_rejects_non_allowlisted_method_before_dispatch(self):
        cfg = config()
        peer = (321, cfg["coordinatorUid"], 21001)
        ancillary = [(socket.SOL_SOCKET, SCM_CREDENTIALS, struct.pack("3i", *peer))]
        connection = FakeConnection(peer, [frame("arbitrary")], ancillary)
        dispatcher = Mock()
        contexts = self.constants(SERVICE)
        with contexts[0], contexts[1], contexts[2], contexts[3], contexts[4], contexts[5]:
            with self.assertRaises(RuntimeError):
                SERVICE.serve_connection(connection, cfg, dispatcher)
        dispatcher.assert_not_called()

    def test_service_rejects_trailing_bytes_before_dispatch(self):
        cfg = config()
        peer = (321, cfg["coordinatorUid"], 21001)
        ancillary = [(socket.SOL_SOCKET, SCM_CREDENTIALS, struct.pack("3i", *peer))]
        connection = FakeConnection(peer, [frame(), b"trailing"], ancillary)
        dispatcher = Mock()
        contexts = self.constants(SERVICE)
        with contexts[0], contexts[1], contexts[2], contexts[3], contexts[4], contexts[5]:
            with self.assertRaises(RuntimeError):
                SERVICE.serve_connection(connection, cfg, dispatcher)
        dispatcher.assert_not_called()

    def test_linux_zero_credential_ancillary_is_only_accepted_as_terminal_eof(self):
        cfg = config()
        peer = (321, cfg["coordinatorUid"], 21001)
        authenticated = [(socket.SOL_SOCKET, SCM_CREDENTIALS, struct.pack("3i", *peer))]
        eof = [(socket.SOL_SOCKET, SCM_CREDENTIALS, bytes(struct.calcsize("3i")))]
        connection = FakeConnection(peer, [frame(), b""], authenticated)
        connection.recvmsg = Mock(side_effect=[
            (frame(), authenticated, 0, None),
            (b"", eof, 0, None),
        ])
        dispatcher = Mock(return_value=b'{"result":"closed"}\n')
        contexts = self.constants(SERVICE)
        with contexts[0], contexts[1], contexts[2], contexts[3], contexts[4], contexts[5]:
            SERVICE.serve_connection(connection, cfg, dispatcher)
        dispatcher.assert_called_once_with(frame())

    def test_channel_idle_has_no_request_deadline_and_two_later_frames_succeed(self):
        reader, writer = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        received = []
        errors = []

        def target():
            try:
                received.append(PEER._read_channel_frame(reader, frame_seconds=0.05))
                received.append(PEER._read_channel_frame(reader, frame_seconds=0.05))
            except BaseException as error:
                errors.append(error)

        worker = threading.Thread(target=target)
        worker.start()
        time.sleep(0.08)
        writer.sendall(frame("observe"))
        time.sleep(0.08)
        writer.sendall(frame("observeHead"))
        worker.join(2)
        reader.close()
        writer.close()
        self.assertFalse(worker.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(received, [frame("observe"), frame("observeHead")])

    def test_partial_channel_frame_uses_one_absolute_deadline(self):
        reader, writer = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        errors = []

        def target():
            try:
                PEER._read_channel_frame(reader, frame_seconds=0.05)
            except BaseException as error:
                errors.append(error)

        worker = threading.Thread(target=target)
        worker.start()
        writer.sendall(b'{"protocol"')
        time.sleep(0.08)
        worker.join(2)
        reader.close()
        writer.close()
        self.assertFalse(worker.is_alive())
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], (TimeoutError, RuntimeError))

    def test_channel_clean_eof_and_parent_death_race_fail_closed(self):
        reader, writer = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        writer.close()
        self.assertIsNone(PEER._read_channel_frame(reader, frame_seconds=0.01))
        reader.close()
        libc = Mock()
        libc.prctl.return_value = 0
        with patch.object(PEER.ctypes, "CDLL", return_value=libc), patch.object(
            PEER.os, "getppid", side_effect=[9001, 9002]
        ):
            with self.assertRaises(RuntimeError):
                PEER._arm_parent_death(PEER.os.getppid())
        libc.prctl.assert_called_once_with(PEER.PR_SET_PDEATHSIG, PEER.PDEATHSIG, 0, 0, 0)

    @unittest.skipUnless(sys.platform == "linux", "real SO_PEERCRED socketpair requires Linux")
    def test_persistent_channel_processes_two_frames_then_clean_eof(self):
        if os.geteuid() == 0:
            self.skipTest("channel production role refuses root")
        uid = os.geteuid()
        cfg = config(uid, uid + 1)
        coordinator, peer = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        coordinator.settimeout(2)
        peer_fd = os.dup(peer.fileno())
        peer.close()
        responses = []
        errors = []

        def exchange(_config, request):
            responses.append(request)
            return (b'{"sequence":' + str(len(responses)).encode("ascii") + b'}\n')

        def target():
            try:
                PEER.run_channel(config=cfg, descriptor=peer_fd, exchange=exchange)
            except BaseException as error:
                errors.append(error)

        contexts = (
            patch.object(PEER.os, "getuid", return_value=uid),
            patch.object(PEER.os, "geteuid", return_value=uid),
            patch.object(PEER.os, "getgid", return_value=os.getegid()),
            patch.object(PEER.os, "getegid", return_value=os.getegid()),
            patch.object(PEER.os, "getppid", return_value=os.getpid()),
            patch.object(PEER, "_arm_parent_death"),
            patch.object(PEER.sys, "argv", ["peer"]),
            patch.dict(os.environ, {"NODE_ENV": "production", "POSTA_PROCESS_ROLE": PEER.CHANNEL_ROLE}, clear=False),
        )
        with contexts[0], contexts[1], contexts[2], contexts[3], contexts[4], contexts[5], contexts[6], contexts[7]:
            worker = threading.Thread(target=target)
            worker.start()
            for sequence in (1, 2):
                coordinator.sendall(frame("observe" if sequence == 1 else "observeHead"))
                received = bytearray()
                while not received.endswith(b"\n"):
                    received.extend(coordinator.recv(4096))
                self.assertEqual(bytes(received), b'{"sequence":' + str(sequence).encode("ascii") + b'}\n')
            coordinator.shutdown(socket.SHUT_WR)
            worker.join(2)
        coordinator.close()
        self.assertFalse(worker.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(len(responses), 2)

    def test_peer_authenticates_service_before_reading_or_forwarding_frame(self):
        # This mocked peer always represents the non-root coordinator, including
        # when the Linux test runner itself needs root for the other probes.
        uid = os.geteuid() or 1000
        cfg = config(uid, uid + 1)
        service_peer = (654, uid + 1, os.getegid())
        ancillary = [(socket.SOL_SOCKET, SCM_CREDENTIALS, struct.pack("3i", *service_peer))]
        response = b'{"result":"closed"}\n'
        connection = FakeConnection(service_peer, [PEER.PEER_TAG, response], ancillary)
        stdin = io.BytesIO(frame())
        stdout = io.BytesIO()
        contexts = self.constants(PEER)
        with patch.object(PEER.sys, "platform", "linux"), patch.object(PEER.os, "getuid", return_value=uid), patch.object(PEER.os, "geteuid", return_value=uid), patch.object(PEER.os, "getgid", return_value=os.getegid()), patch.object(PEER.os, "getegid", return_value=os.getegid()), patch.object(PEER.sys, "argv", ["peer"]), patch.dict(os.environ, {"NODE_ENV": "production", "POSTA_PROCESS_ROLE": "intake-coordinator-authority-v2-peer"}, clear=False), patch.object(PEER, "assert_socket_path", return_value=(1, 2)), contexts[0], contexts[1], contexts[2], contexts[3], contexts[4], contexts[5]:
            PEER.run(
                config=cfg,
                connection_factory=lambda: connection,
                stdin=stdin,
                stdout=stdout,
            )
        self.assertEqual(connection.sent, [frame()])
        self.assertEqual(stdout.getvalue(), response)
        self.assertLess(connection.events.index("recvmsg"), connection.events.index("sendall"))

    def test_wrong_service_uid_gets_no_coordinator_frame(self):
        uid = os.geteuid()
        cfg = config(uid, uid + 1)
        wrong = (654, uid + 2, os.getegid())
        ancillary = [(socket.SOL_SOCKET, SCM_CREDENTIALS, struct.pack("3i", *wrong))]
        connection = FakeConnection(wrong, [PEER.PEER_TAG], ancillary)
        contexts = self.constants(PEER)
        with patch.object(PEER.sys, "platform", "linux"), patch.object(PEER.os, "getuid", return_value=uid), patch.object(PEER.os, "geteuid", return_value=uid), patch.object(PEER.os, "getgid", return_value=os.getegid()), patch.object(PEER.os, "getegid", return_value=os.getegid()), patch.object(PEER.sys, "argv", ["peer"]), patch.dict(os.environ, {"NODE_ENV": "production", "POSTA_PROCESS_ROLE": "intake-coordinator-authority-v2-peer"}, clear=False), patch.object(PEER, "assert_socket_path", return_value=(1, 2)), contexts[0], contexts[1], contexts[2], contexts[3], contexts[4], contexts[5]:
            with self.assertRaises(RuntimeError):
                PEER.run(
                    config=cfg,
                    connection_factory=lambda: connection,
                    stdin=io.BytesIO(frame()),
                    stdout=io.BytesIO(),
                )
        self.assertEqual(connection.sent, [])

    def test_peer_rejects_trailing_response_bytes(self):
        uid = os.geteuid()
        cfg = config(uid, uid + 1)
        service_peer = (654, uid + 1, os.getegid())
        ancillary = [(socket.SOL_SOCKET, SCM_CREDENTIALS, struct.pack("3i", *service_peer))]
        connection = FakeConnection(
            service_peer,
            [PEER.PEER_TAG, b'{"result":"closed"}\n', b"trailing"],
            ancillary,
        )
        output = io.BytesIO()
        contexts = self.constants(PEER)
        with patch.object(PEER.sys, "platform", "linux"), patch.object(PEER.os, "getuid", return_value=uid), patch.object(PEER.os, "geteuid", return_value=uid), patch.object(PEER.os, "getgid", return_value=os.getegid()), patch.object(PEER.os, "getegid", return_value=os.getegid()), patch.object(PEER.sys, "argv", ["peer"]), patch.dict(os.environ, {"NODE_ENV": "production", "POSTA_PROCESS_ROLE": "intake-coordinator-authority-v2-peer"}, clear=False), patch.object(PEER, "assert_socket_path", return_value=(1, 2)), contexts[0], contexts[1], contexts[2], contexts[3], contexts[4], contexts[5]:
            with self.assertRaises(RuntimeError):
                PEER.run(
                    config=cfg,
                    connection_factory=lambda: connection,
                    stdin=io.BytesIO(frame()),
                    stdout=output,
                )
        self.assertEqual(output.getvalue(), b"")

    def test_candidate_units_keep_one_ledger_and_no_send_or_database_capability(self):
        service = (ROOT / "infra/aws/candidates/paired/posta-authority-v2-dispatch.service").read_text()
        socket_unit = (ROOT / "infra/aws/candidates/paired/posta-authority-v2-dispatch.socket").read_text()
        self.assertIn("KillMode=control-group", service)
        self.assertIn("Restart=no", service)
        self.assertIn("User=posta-authority-v2-dispatch", service)
        self.assertIn("StateDirectory=posta-authority-v2-dispatch", service)
        self.assertIn("IPAddressDeny=169.254.169.254/32", service)
        self.assertIn("IPAddressDeny=169.254.170.2/32", service)
        self.assertIn("IPAddressDeny=fd00:ec2::254/128", service)
        self.assertIn("ReadOnlyPaths=/etc/posta/intake", service)
        self.assertIn("InaccessiblePaths=-/opt/posta/data", service)
        self.assertIn("-/var/lib/posta-intake-coordinator", service)
        self.assertNotIn("[Install]", service.replace("# Candidate only. Intentionally no [Install].", ""))
        self.assertNotIn("SES_", service.split("UnsetEnvironment=")[0])
        self.assertNotIn("SQS_", service.split("UnsetEnvironment=")[0])
        self.assertNotIn("posta_intake_authority_broker.py", service)
        self.assertIn("SocketUser=posta-intake-coordinator", socket_unit)
        self.assertIn("SocketMode=0660", socket_unit)
        self.assertNotIn("[Install]", socket_unit.replace("# Candidate only. Intentionally no [Install].", ""))


if __name__ == "__main__":
    unittest.main()
