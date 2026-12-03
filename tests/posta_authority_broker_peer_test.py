import importlib.util
import io
import os
from pathlib import Path
import stat
import struct
import sys
import tempfile
import unittest
import socket
from types import SimpleNamespace
from unittest.mock import Mock, patch


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "scripts" / "posta-authority-broker-peer.py"
SPEC = importlib.util.spec_from_file_location("posta_authority_broker_peer_test", SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
SCM_CREDENTIALS = 0x02


class FakeConnection:
    def __init__(self, uid, chunks=None, ancillary=None, ancillary_sequence=None, flags=0, on_recv=None):
        self.uid = uid
        self.chunks = list(chunks or [])
        self.ancillary = ancillary
        self.ancillary_sequence = list(ancillary_sequence or [])
        self.flags = flags
        self.on_recv = on_recv
        self.sent = []
        self.closed = False
        self.events = []
        self.received = False

    def settimeout(self, _timeout):
        self.events.append("settimeout")
        return None

    def setsockopt(self, _level, option, value):
        self.events.append(("setsockopt", option, value))

    def recvmsg(self, size, _control_size, _flags):
        self.events.append("recvmsg")
        self.received = True
        if not self.chunks:
            return b"", [], 0, None
        chunk = self.chunks.pop(0)
        if self.on_recv is not None:
            self.on_recv(len(self.chunks))
        if self.ancillary_sequence:
            ancillary = self.ancillary_sequence.pop(0)
        else:
            ancillary = self.ancillary or []
        return chunk[:size], ancillary, self.flags, None

    def sendall(self, frame):
        self.events.append("sendall")
        self.sent.append(frame)

    def close(self):
        self.events.append("close")
        self.closed = True


class AuthorityBrokerPeerTest(unittest.TestCase):
    def _config(self, socket_path, uid):
        return {
            "protocol": MODULE.PROTOCOL,
            "installationId": "installation-a",
            "storeId": "store-a",
            "generationId": "generation-a",
            "epochId": "epoch-a",
            "coordinatorUid": uid,
            "brokerUid": uid + 1,
            "writerUid": uid + 2,
            "brokerSocketPath": socket_path,
            "writerSocketPath": "/run/posta-intake-authority/fence.sock",
        }

    def _linux_constants(self):
        return patch.object(
            MODULE.socket,
            "SO_PASSCRED", 0x4002, create=True,
        ), patch.object(
            MODULE.socket,
            "SCM_CREDENTIALS", SCM_CREDENTIALS, create=True,
        ), patch.object(
            MODULE.socket,
            "MSG_CMSG_CLOEXEC", 0, create=True,
        ), patch.object(
            MODULE.socket,
            "MSG_CTRUNC", 0x08, create=True,
        ), patch.object(
            MODULE.socket,
            "MSG_TRUNC", 0x20, create=True,
        )

    def _run_context(self, socket_path):
        contexts = [
            patch.dict(
                os.environ,
                {"NODE_ENV": "production", "POSTA_INTAKE_AUTHORITY_BROKER_CLIENT": "1"},
                clear=False,
            ),
            patch.object(MODULE, "SOCKET_PATH", socket_path),
            patch.object(MODULE.sys, "argv", ["posta-authority-broker-peer.py"]),
            *self._linux_constants(),
        ]
        return contexts

    def test_wrong_peer_uid_is_rejected_before_read_or_frame(self):
        uid = os.geteuid()
        with tempfile.TemporaryDirectory() as directory:
            socket_path = os.path.join(directory, "control.sock")
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            listener.bind(socket_path)
            os.chmod(socket_path, 0o660)
            config = {
                "protocol": MODULE.PROTOCOL,
                "installationId": "installation-a",
                "storeId": "store-a",
                "generationId": "generation-a",
                "epochId": "epoch-a",
                "coordinatorUid": uid,
                "brokerUid": uid + 1,
                "writerUid": uid + 2,
                "brokerSocketPath": socket_path,
                "writerSocketPath": "/run/posta-intake-authority/fence.sock",
            }
            connection = FakeConnection(
                uid + 7,
                chunks=[MODULE.PEER_TAG],
                ancillary=[(MODULE.socket.SOL_SOCKET, SCM_CREDENTIALS, struct.pack("3i", 123, uid + 7, os.getegid()))],
            )
            with patch.dict(os.environ, {"NODE_ENV": "production", "POSTA_INTAKE_AUTHORITY_BROKER_CLIENT": "1"}, clear=False), patch.object(MODULE, "SOCKET_PATH", socket_path), patch.object(MODULE.socket, "SO_PASSCRED", 0x4002, create=True), patch.object(MODULE.socket, "SCM_CREDENTIALS", SCM_CREDENTIALS, create=True), patch.object(MODULE.socket, "MSG_CMSG_CLOEXEC", 0, create=True), patch.object(MODULE.socket, "MSG_CTRUNC", 0x08, create=True), patch.object(MODULE.socket, "MSG_TRUNC", 0x20, create=True), patch.object(MODULE.sys, "argv", ["posta-authority-broker-peer.py"]):
                with self.assertRaises(RuntimeError):
                    MODULE.run(config=config, connection_factory=lambda: connection, stdin_frame=object())
            listener.close()
        self.assertEqual(connection.sent, [])
        self.assertIn("recvmsg", connection.events)
        self.assertNotIn("sendall", connection.events)
        self.assertTrue(connection.closed)

    def test_valid_peer_checks_message_credentials_before_forwarding_frame(self):
        uid = os.geteuid()
        with tempfile.TemporaryDirectory() as directory:
            socket_path = os.path.join(directory, "control.sock")
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            listener.bind(socket_path)
            os.chmod(socket_path, 0o660)
            config = {
                "protocol": MODULE.PROTOCOL,
                "installationId": "installation-a",
                "storeId": "store-a",
                "generationId": "generation-a",
                "epochId": "epoch-a",
                "coordinatorUid": uid,
                "brokerUid": uid + 1,
                "writerUid": uid + 2,
                "brokerSocketPath": socket_path,
                "writerSocketPath": "/run/posta-intake-authority/fence.sock",
            }
            credential = struct.pack("3i", 123, uid + 1, os.getegid())
            connection = FakeConnection(
                uid + 1,
                chunks=[MODULE.PEER_TAG, b"signed-response\n"],
                ancillary=[(MODULE.socket.SOL_SOCKET, SCM_CREDENTIALS, credential)],
            )
            output = io.BytesIO()
            with patch.dict(os.environ, {"NODE_ENV": "production", "POSTA_INTAKE_AUTHORITY_BROKER_CLIENT": "1"}, clear=False), patch.object(MODULE, "SOCKET_PATH", socket_path), patch.object(MODULE.socket, "SO_PASSCRED", 0x4002, create=True), patch.object(MODULE.socket, "SCM_CREDENTIALS", SCM_CREDENTIALS, create=True), patch.object(MODULE.socket, "MSG_CMSG_CLOEXEC", 0, create=True), patch.object(MODULE.socket, "MSG_CTRUNC", 0x08, create=True), patch.object(MODULE.socket, "MSG_TRUNC", 0x20, create=True), patch.object(MODULE.sys, "argv", ["posta-authority-broker-peer.py"]):
                MODULE.run(config=config, connection_factory=lambda: connection, stdin_frame=b"signed\n", stdout=output)
            listener.close()
        self.assertEqual(connection.sent, [b"signed\n"])
        self.assertEqual(output.getvalue(), b"signed-response\n")
        self.assertLess(connection.events.index("recvmsg"), connection.events.index("sendall"))
        set_cred = next(
            index for index, item in enumerate(connection.events)
            if isinstance(item, tuple) and item[0] == "setsockopt" and item[2] == 1
        )
        self.assertLess(set_cred, connection.events.index("recvmsg"))
        self.assertEqual([item[0] for item in connection.events if isinstance(item, tuple)], ["setsockopt"])
        self.assertEqual(connection.events.count("recvmsg"), 2)
        self.assertTrue(connection.closed)

    def test_invalid_path_and_mode_fail_before_peer_or_frame(self):
        uid = os.geteuid()
        with tempfile.TemporaryDirectory() as directory:
            missing = os.path.join(directory, "missing.sock")
            config = {
                "protocol": MODULE.PROTOCOL,
                "installationId": "installation-a",
                "storeId": "store-a",
                "generationId": "generation-a",
                "epochId": "epoch-a",
                "coordinatorUid": uid,
                "brokerUid": uid + 1,
                "writerUid": uid + 2,
                "brokerSocketPath": missing,
                "writerSocketPath": "/run/posta-intake-authority/fence.sock",
            }
            missing_factory = Mock()
            with patch.object(MODULE, "SOCKET_PATH", missing), patch.dict(os.environ, {"NODE_ENV": "production", "POSTA_INTAKE_AUTHORITY_BROKER_CLIENT": "1"}, clear=False), patch.object(MODULE.sys, "argv", ["posta-authority-broker-peer.py"]):
                with self.assertRaises((RuntimeError, FileNotFoundError)):
                    MODULE.run(config=config, connection_factory=missing_factory, stdin_frame=object())
            missing_factory.assert_not_called()

            socket_path = os.path.join(directory, "control.sock")
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            listener.bind(socket_path)
            os.chmod(socket_path, 0o600)
            config["brokerSocketPath"] = socket_path
            mode_factory = Mock()
            with patch.object(MODULE, "SOCKET_PATH", socket_path), patch.object(MODULE.socket, "SO_PEERCRED", 0x4001, create=True), patch.dict(os.environ, {"NODE_ENV": "production", "POSTA_INTAKE_AUTHORITY_BROKER_CLIENT": "1"}, clear=False), patch.object(MODULE.sys, "argv", ["posta-authority-broker-peer.py"]):
                with self.assertRaises(RuntimeError):
                    MODULE.run(config=config, connection_factory=mode_factory, stdin_frame=object())
            listener.close()
            mode_factory.assert_not_called()

    def test_invalid_owner_fails_before_peer_lookup(self):
        uid = os.geteuid()
        config = {
            "protocol": MODULE.PROTOCOL,
            "installationId": "installation-a",
            "storeId": "store-a",
            "generationId": "generation-a",
            "epochId": "epoch-a",
            "coordinatorUid": uid,
            "brokerUid": uid + 1,
            "writerUid": uid + 2,
            "brokerSocketPath": MODULE.SOCKET_PATH,
            "writerSocketPath": "/run/posta-intake-authority/fence.sock",
        }
        edge = SimpleNamespace(st_mode=stat.S_IFSOCK | 0o660, st_nlink=1, st_uid=uid + 7)
        owner_factory = Mock()
        with patch.object(MODULE.os, "lstat", return_value=edge), patch.object(MODULE.socket, "SO_PEERCRED", 0x4001, create=True), patch.dict(os.environ, {"NODE_ENV": "production", "POSTA_INTAKE_AUTHORITY_BROKER_CLIENT": "1"}, clear=False), patch.object(MODULE.sys, "argv", ["posta-authority-broker-peer.py"]):
            with self.assertRaises(RuntimeError):
                MODULE.run(config=config, connection_factory=owner_factory, stdin_frame=object())
        owner_factory.assert_not_called()

    def test_root_duplicate_and_truncated_credentials_fail_closed(self):
        uid = os.geteuid()
        with tempfile.TemporaryDirectory() as directory:
            socket_path = os.path.join(directory, "control.sock")
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            listener.bind(socket_path)
            os.chmod(socket_path, 0o660)
            config = self._config(socket_path, uid)
            credential = struct.pack("3i", 123, config["brokerUid"], os.getegid())
            cases = (
                ("root", [(MODULE.socket.SOL_SOCKET, SCM_CREDENTIALS, struct.pack("3i", 123, 0, os.getegid()))], 0),
                ("duplicate", [(MODULE.socket.SOL_SOCKET, SCM_CREDENTIALS, credential)] * 2, 0),
                ("control-truncated", [(MODULE.socket.SOL_SOCKET, SCM_CREDENTIALS, credential)], 0x08),
                ("data-truncated", [(MODULE.socket.SOL_SOCKET, SCM_CREDENTIALS, credential)], 0x20),
            )
            for name, ancillary, flags in cases:
                with self.subTest(name=name):
                    connection = FakeConnection(uid + 1, chunks=[MODULE.PEER_TAG], ancillary=ancillary, flags=flags)
                    contexts = self._run_context(socket_path)
                    with contexts[0], contexts[1], contexts[2], contexts[3], contexts[4], contexts[5], contexts[6]:
                        with self.assertRaises(RuntimeError):
                            MODULE.run(config=config, connection_factory=lambda: connection, stdin_frame=object())
                    self.assertEqual(connection.sent, [])
                    self.assertTrue(connection.closed)
            listener.close()

    def test_changed_uid_pid_and_greeting_fail_before_forwarding(self):
        uid = os.geteuid()
        with tempfile.TemporaryDirectory() as directory:
            socket_path = os.path.join(directory, "control.sock")
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            listener.bind(socket_path)
            os.chmod(socket_path, 0o660)
            config = self._config(socket_path, uid)
            expected = struct.pack("3i", 123, config["brokerUid"], os.getegid())
            changed_uid = struct.pack("3i", 123, config["brokerUid"] + 3, os.getegid())
            changed_pid = struct.pack("3i", 124, config["brokerUid"], os.getegid())
            cases = (
                ("changed-uid", [expected, changed_uid], [MODULE.PEER_TAG, b"signed-response\n"]),
                ("changed-pid", [expected, changed_pid], [MODULE.PEER_TAG, b"signed-response\n"]),
                ("wrong-greeting", [expected], [b"wrong-peer-tag\0\0\0\0\0\0\0\0\0\0"]),
            )
            for name, credentials, chunks in cases:
                with self.subTest(name=name):
                    connection = FakeConnection(
                        uid + 1,
                        chunks=chunks,
                        ancillary_sequence=[
                            [(MODULE.socket.SOL_SOCKET, SCM_CREDENTIALS, value)]
                            for value in credentials
                        ],
                    )
                    contexts = self._run_context(socket_path)
                    with contexts[0], contexts[1], contexts[2], contexts[3], contexts[4], contexts[5], contexts[6]:
                        with self.assertRaises(RuntimeError):
                            MODULE.run(config=config, connection_factory=lambda: connection, stdin_frame=object())
                    self.assertEqual(connection.sent, [])
                    self.assertTrue(connection.closed)
            listener.close()

    def test_socket_substitution_is_rejected_before_send_and_after_response(self):
        uid = os.geteuid()
        with tempfile.TemporaryDirectory() as directory:
            socket_path = os.path.join(directory, "control.sock")
            config = self._config(socket_path, uid)
            credential = struct.pack("3i", 123, config["brokerUid"], os.getegid())
            for phase in ("before-send", "after-response"):
                with self.subTest(phase=phase):
                    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                    listener.bind(socket_path)
                    os.chmod(socket_path, 0o660)
                    replacement = []

                    def substitute(remaining):
                        if (phase == "before-send" and remaining == 1) or (phase == "after-response" and remaining == 0):
                            os.unlink(socket_path)
                            replacement_socket = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                            replacement_socket.bind(socket_path)
                            os.chmod(socket_path, 0o660)
                            replacement.append(replacement_socket)

                    connection = FakeConnection(
                        uid + 1,
                        chunks=[MODULE.PEER_TAG, b"signed-response\n"],
                        ancillary=[(MODULE.socket.SOL_SOCKET, SCM_CREDENTIALS, credential)],
                        on_recv=substitute,
                    )
                    output = io.BytesIO()
                    contexts = self._run_context(socket_path)
                    with contexts[0], contexts[1], contexts[2], contexts[3], contexts[4], contexts[5], contexts[6]:
                        with self.assertRaises(RuntimeError):
                            MODULE.run(config=config, connection_factory=lambda: connection, stdin_frame=b"signed\n", stdout=output)
                    self.assertTrue(replacement)
                    self.assertTrue(connection.closed)
                    if phase == "before-send":
                        self.assertEqual(connection.sent, [])
                    else:
                        self.assertEqual(connection.sent, [b"signed\n"])
                        self.assertEqual(output.getvalue(), b"")
                    replacement[0].close()
                    os.unlink(socket_path)
                    listener.close()


if __name__ == "__main__":
    unittest.main()
