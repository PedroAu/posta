"""Offline focal for the optional confirmed-approval recovery sink."""

from contextlib import ExitStack
import hashlib
import importlib.util
import os
from pathlib import Path
import socket
import struct
import sys
import threading
import unittest


SOURCE = Path(__file__).resolve().parents[1] / "scripts/posta-receipt-binding-authority-fixture.py"
SPEC = importlib.util.spec_from_file_location("posta_confirmation_sink_fixture", SOURCE)
CAS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CAS)
PACKET = {
    "protocol": CAS.CONFIRMED_APPROVAL,
    "instance": "a" * 64,
    "scope": {"installationId": "fixture", "storeId": "main", "generationId": "generation", "epochId": "epoch"},
    "binding": {"bindingSha256": "b" * 64, "mainDev": "1", "mainIno": "2",
                "e2MaterialsSha256": "c" * 64, "handoverSha256": "d" * 64},
    "profileSha256": "e" * 64,
    "predecessor": {"position": "1", "version": "44", "commitment": "f" * 64, "snapshot": "1" * 64},
    "seed": {"operationId": "11111111-2222-4333-8444-555555555555", "authorityId": "2" * 64,
             "action": "approve", "requestDigest": "3" * 64, "revision": "revision"},
    "successor": {"position": "2", "version": "46", "commitment": "4" * 64, "snapshot": "5" * 64},
    "receipt": {"status": 200, "approvalId": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
                "revision": "revision", "rejectCode": None},
}


@unittest.skipUnless(sys.platform == "linux", "SCM_CREDENTIALS and SOCK_SEQPACKET require Linux")
class ConfirmationSinkTest(unittest.TestCase):
    def exchange(self, mode):
        with ExitStack() as owned:
            cas, observer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
            owned.enter_context(cas)
            owned.enter_context(observer)
            cas.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            cas.settimeout(2)
            captured = []
            def answer():
                raw = observer.recv(4097)
                captured.append(raw)
                digest = hashlib.sha256(raw).hexdigest().encode("ascii")
                if mode == "valid":
                    observer.send(digest)
                elif mode == "wrong":
                    observer.send(b"0" * 64)
                elif mode == "newline":
                    observer.send(digest + b"\n")
                elif mode == "descriptor":
                    fd = os.open("/dev/null", os.O_RDONLY)
                    try:
                        observer.sendmsg([digest], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, struct.pack("i", fd))])
                    finally:
                        os.close(fd)
                elif mode == "lost":
                    observer.close()
            worker = threading.Thread(target=answer)
            worker.start()
            try:
                expected_peer = (os.getpid(), os.getuid(), os.getgid())
                if mode == "valid":
                    CAS.confirmed_approval_sink(cas, expected_peer, PACKET)
                else:
                    with self.assertRaises(RuntimeError):
                        CAS.confirmed_approval_sink(cas, expected_peer, PACKET)
            finally:
                worker.join(timeout=2)
                self.assertFalse(worker.is_alive())
            self.assertEqual(captured, [CAS.canonical(PACKET)])
            self.assertTrue(captured[0].endswith(b"\n"))

    def test_exact_canonical_packet_and_digest_ack(self):
        self.exchange("valid")

    def test_wrong_or_extended_ack_and_lost_observer_fail_closed(self):
        for mode in ("wrong", "newline", "lost", "descriptor"):
            with self.subTest(mode=mode):
                self.exchange(mode)


if __name__ == "__main__":
    unittest.main()
