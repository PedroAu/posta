import base64
import importlib.util
import json
import os
from pathlib import Path
import socket
import struct
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CORE = load("posta_witness_observe_unix_test", ROOT / "scripts/posta-witness-observe-unix.py")
PEER = load("posta_witness_observe_peer_test", ROOT / "scripts/posta-witness-observe-peer.py")
SCM_CREDENTIALS = getattr(socket, "SCM_CREDENTIALS", 0x02)
SO_PASSCRED = getattr(socket, "SO_PASSCRED", 0x10)
SO_PEERCRED = getattr(socket, "SO_PEERCRED", 0x11)
MSG_CMSG_CLOEXEC = getattr(socket, "MSG_CMSG_CLOEXEC", 0)
MSG_CTRUNC = getattr(socket, "MSG_CTRUNC", 0x08)
MSG_TRUNC = getattr(socket, "MSG_TRUNC", 0x20)


def config(observer_uid=None, observer_gid=None):
    observer_uid = observer_uid if observer_uid is not None else max(os.geteuid(), 1001)
    observer_gid = observer_gid if observer_gid is not None else max(os.getegid(), 1001)
    coordinator_uid = observer_uid + 10
    coordinator_gid = observer_gid + 10
    return {
        "protocol": CORE.PROTOCOL,
        "installationId": "fixture-installation",
        "generationId": "fixture-generation",
        "epochId": "fixture-epoch",
        "coordinatorUid": coordinator_uid,
        "coordinatorGid": coordinator_gid,
        "observerUid": observer_uid,
        "observerGid": observer_gid,
        "socketPath": CORE.SOCKET_PATH,
    }


def request(sequence="1", kind="main"):
    return {
        "protocol": CORE.FRAME_PROTOCOL,
        "id": sequence,
        "op": "observe",
        "kind": kind,
        "challenge": base64.urlsafe_b64encode(bytes([int(sequence) % 256]) * 32).decode().rstrip("="),
        "operationId": "a" * 64,
        "minimumWitnessVersion": "0",
        "expectedRootVersion": "7",
        "expectedBindingDigest": "b" * 64,
    }


def response(selected):
    return {
        "protocol": CORE.FRAME_PROTOCOL,
        "id": selected["id"],
        "op": "observe",
        "kind": selected["kind"],
        "signedObservation": {
            "observation": {"synthetic": True},
            "signature": base64.urlsafe_b64encode(b"s" * 64).decode().rstrip("="),
            "production": False,
            "clean": False,
            "admission": False,
            "ack": False,
            "deletePermitted": False,
            "send": False,
        },
    }


class FakeConnection:
    def __init__(self, peer, chunks, ancillary=None, flags=0, name=None):
        self.peer = peer
        self.chunks = list(chunks)
        self.ancillary = ancillary
        self.flags = flags
        self.sent = []
        self.name = name if name is not None else CORE.SOCKET_PATH

    def setsockopt(self, *_args):
        pass

    def settimeout(self, *_args):
        pass

    def getsockopt(self, *_args):
        return struct.pack("3i", *self.peer)

    def getsockname(self):
        return self.name

    def recvmsg(self, *_args):
        chunk = self.chunks.pop(0) if self.chunks else b""
        ancillary = self.ancillary
        if ancillary is None:
            ancillary = [
                (socket.SOL_SOCKET, SCM_CREDENTIALS, struct.pack("3i", *self.peer))
            ] if chunk else []
        return chunk, ancillary, self.flags, None

    def sendall(self, value):
        self.sent.append(value)

    def shutdown(self, *_args):
        pass

    def close(self):
        pass


class FakePrivateChannel:
    def __init__(self, chunks):
        self.chunks = list(chunks)
        self.timeouts = []

    def settimeout(self, value):
        self.timeouts.append(value)

    def recv(self, _size):
        return self.chunks.pop(0) if self.chunks else b""


class WitnessObserveUnixTest(unittest.TestCase):
    def socket_constants(self):
        return (
            patch.object(CORE.socket, "SO_PASSCRED", SO_PASSCRED, create=True),
            patch.object(CORE.socket, "SO_PEERCRED", SO_PEERCRED, create=True),
            patch.object(CORE.socket, "SCM_CREDENTIALS", SCM_CREDENTIALS, create=True),
            patch.object(CORE.socket, "MSG_CMSG_CLOEXEC", MSG_CMSG_CLOEXEC, create=True),
            patch.object(CORE.socket, "MSG_CTRUNC", MSG_CTRUNC, create=True),
            patch.object(CORE.socket, "MSG_TRUNC", MSG_TRUNC, create=True),
        )

    def test_request_is_exact_observe_only_and_rejects_fd23_schema(self):
        self.assertEqual(CORE.validate_request(request())["id"], "1")
        for invalid in (
            {"protocol": "POSTA_AUTHORITY_V2_DISPATCH_FRAME_V1", "method": "observe", "body": "{}"},
            {**request(), "op": "reserve"},
            {**request(), "endpoint": "https://example.com"},
            {**request(), "id": "01"},
        ):
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                CORE.validate_request(invalid)

    def test_service_keeps_one_global_sequence_and_latches_on_conflict(self):
        cfg = config()
        calls = []
        with patch.object(CORE.os, "geteuid", return_value=cfg["observerUid"]), patch.object(
            CORE.os, "getegid", return_value=cfg["observerGid"]
        ):
            service = CORE.WitnessObserveUnixService(
                cfg, lambda value: calls.append(value["id"]) or response(value)
            )
        self.assertEqual(json.loads(service.dispatch(CORE.canonical(request("1"))))["id"], "1")
        self.assertEqual(json.loads(service.dispatch(CORE.canonical(request("2"))))["id"], "2")
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            service.dispatch(CORE.canonical(request("2")))
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            service.dispatch(CORE.canonical(request("3")))
        self.assertEqual(calls, ["1", "2"])
        self.assertTrue(service.closed)

    def test_handler_failure_is_not_reexecuted(self):
        cfg = config()
        calls = []
        with patch.object(CORE.os, "geteuid", return_value=cfg["observerUid"]), patch.object(
            CORE.os, "getegid", return_value=cfg["observerGid"]
        ):
            service = CORE.WitnessObserveUnixService(
                cfg, lambda value: calls.append(value["id"]) or (_ for _ in ()).throw(ValueError())
            )
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            service.dispatch(CORE.canonical(request()))
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            service.dispatch(CORE.canonical(request()))
        self.assertEqual(calls, ["1"])

    def test_late_handler_response_is_not_sent_and_closes_service(self):
        cfg = config()
        peer = (321, cfg["coordinatorUid"], cfg["coordinatorGid"])
        connection = FakeConnection(peer, [])
        calls = []
        with patch.object(CORE.os, "geteuid", return_value=cfg["observerUid"]), patch.object(
            CORE.os, "getegid", return_value=cfg["observerGid"]
        ):
            service = CORE.WitnessObserveUnixService(
                cfg, lambda value: calls.append(value["id"]) or response(value)
            )
        managers = self.socket_constants()
        try:
            for manager in managers:
                manager.start()
            with patch.object(CORE, "validate_socket_path", return_value=(1, 2)), patch.object(
                CORE, "credentialled_frame", return_value=(CORE.canonical(request()), peer)
            ), patch.object(CORE, "require_eof"), patch.object(
                CORE.time, "monotonic", side_effect=(10.0, 46.0)
            ):
                with self.assertRaisesRegex(RuntimeError, "unavailable"):
                    service.serve_connection(connection)
        finally:
            for manager in reversed(managers):
                manager.stop()
        self.assertEqual(calls, ["1"])
        self.assertEqual(connection.sent, [CORE.PEER_TAG])
        self.assertTrue(service.closed)

    def test_socket_identity_is_revalidated_after_handler(self):
        cfg = config()
        peer = (321, cfg["coordinatorUid"], cfg["coordinatorGid"])
        connection = FakeConnection(peer, [])
        with patch.object(CORE.os, "geteuid", return_value=cfg["observerUid"]), patch.object(
            CORE.os, "getegid", return_value=cfg["observerGid"]
        ):
            service = CORE.WitnessObserveUnixService(cfg, response)
        managers = self.socket_constants()
        try:
            for manager in managers:
                manager.start()
            with patch.object(
                CORE, "validate_socket_path", side_effect=((1, 2), (1, 2), (3, 4))
            ), patch.object(
                CORE, "credentialled_frame", return_value=(CORE.canonical(request()), peer)
            ), patch.object(CORE, "require_eof"), patch.object(
                CORE.time, "monotonic", side_effect=(10.0, 10.1)
            ):
                with self.assertRaisesRegex(RuntimeError, "unavailable"):
                    service.serve_connection(connection)
        finally:
            for manager in reversed(managers):
                manager.stop()
        self.assertEqual(connection.sent, [CORE.PEER_TAG])
        self.assertTrue(service.closed)

    def test_config_requires_canonical_private_fixed_identity(self):
        cfg = config(observer_uid=os.geteuid(), observer_gid=os.getegid())
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory).resolve() / "config"
            path.write_bytes(CORE.canonical(cfg))
            path.chmod(0o400)
            with patch.object(CORE, "_validate_credential_path"):
                self.assertEqual(CORE.read_config(str(path), "observer"), cfg)
                path.chmod(0o600)
                path.write_text(json.dumps(cfg) + "\n", encoding="ascii")
                path.chmod(0o400)
                with self.assertRaisesRegex(RuntimeError, "unavailable"):
                    CORE.read_config(str(path), "observer")
                path.chmod(0o600)
                with self.assertRaisesRegex(RuntimeError, "unavailable"):
                    CORE.read_config(str(path), "observer")

    @unittest.skipUnless(sys.platform == "linux", "SCM_CREDENTIALS is Linux-only")
    def test_rights_are_closed_and_rejected(self):
        read_fd, write_fd = os.pipe()
        peer = (1234, os.geteuid(), os.getegid())
        ancillary = [
            (socket.SOL_SOCKET, SCM_CREDENTIALS, struct.pack("3i", *peer)),
            (socket.SOL_SOCKET, socket.SCM_RIGHTS, struct.pack("i", read_fd)),
        ]
        connection = FakeConnection(peer, [b"x"], ancillary=ancillary)
        managers = self.socket_constants()
        try:
            for manager in managers:
                manager.start()
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                CORE.credentialled_chunk(
                    connection, 1, time.monotonic() + 1, peer[1], peer[2]
                )
            with self.assertRaises(OSError):
                os.fstat(read_fd)
        finally:
            for manager in reversed(managers):
                manager.stop()
            os.close(write_fd)

    def test_service_rejects_wrong_uid_and_gid_before_handler(self):
        cfg = config()
        calls = []
        for name, peer in (
            ("uid", (123, cfg["coordinatorUid"] + 1, cfg["coordinatorGid"])),
            ("gid", (124, cfg["coordinatorUid"], cfg["coordinatorGid"] + 1)),
        ):
            with self.subTest(name=name), patch.object(
                CORE.os, "geteuid", return_value=cfg["observerUid"]
            ), patch.object(CORE.os, "getegid", return_value=cfg["observerGid"]):
                service = CORE.WitnessObserveUnixService(
                    cfg, lambda value: calls.append(value) or response(value)
                )
            connection = FakeConnection(peer, [])
            managers = self.socket_constants()
            try:
                for manager in managers:
                    manager.start()
                with patch.object(CORE, "validate_socket_path", return_value=(1, 2)):
                    with self.assertRaisesRegex(RuntimeError, "unavailable"):
                        service.serve_connection(connection)
            finally:
                for manager in reversed(managers):
                    manager.stop()
        self.assertEqual(calls, [])
        self.assertTrue(service.closed)

    def test_peer_rejects_wrong_tag_and_cross_protocol_without_response(self):
        cfg = config()
        service_peer = (321, cfg["observerUid"], cfg["observerGid"])
        credential = [
            (socket.SOL_SOCKET, SCM_CREDENTIALS, struct.pack("3i", *service_peer))
        ]
        wrong_tag = FakeConnection(service_peer, [b"wrong-tag"], ancillary=credential)
        managers = self.socket_constants()
        try:
            for manager in managers:
                manager.start()
            with patch.object(CORE, "validate_socket_path", return_value=(1, 2)):
                with self.assertRaisesRegex(RuntimeError, "unavailable"):
                    PEER.exchange_frame(
                        cfg,
                        CORE.canonical(request()),
                        core=CORE,
                        connection_factory=lambda: wrong_tag,
                    )
                with self.assertRaisesRegex(RuntimeError, "unavailable"):
                    PEER.exchange_frame(
                        cfg,
                        b'{"protocol":"POSTA_AUTHORITY_V2_DISPATCH_FRAME_V1","method":"observe","body":"{}"}\n',
                        core=CORE,
                        connection_factory=lambda: wrong_tag,
                    )
        finally:
            for manager in reversed(managers):
                manager.stop()

    def test_private_fd24_has_no_idle_deadline_and_one_absolute_frame_deadline(self):
        frame = CORE.canonical(request())
        channel = FakePrivateChannel([frame[:7], frame[7:]])
        with patch.object(PEER.time, "monotonic", side_effect=(10.0, 10.0, 10.0, 10.0)):
            self.assertEqual(PEER.read_private_frame(channel, CORE), frame)
        self.assertIsNone(channel.timeouts[0])
        self.assertGreater(channel.timeouts[1], 0)

        slow = FakePrivateChannel([frame[:1], frame[1:]])
        with patch.object(PEER.time, "monotonic", side_effect=(0.0, 36.0)):
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                PEER.read_private_frame(slow, CORE)
        self.assertEqual(len(slow.chunks), 1, "timed-out partial frame was not read again")


if __name__ == "__main__":
    unittest.main()
