import importlib.util
import json
import os
import signal
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("posta_generation_ledger", Path(__file__).resolve().parents[1] / "scripts/posta_generation_ledger.py")
ledger = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ledger)


class GenerationLedgerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="posta-ledger-test-")
        self.fd = os.open(self.tmp.name, os.O_RDONLY | os.O_DIRECTORY)
        self.generation = str(uuid.uuid4())
        self.boot = str(uuid.uuid4())
        self.invocation = "a" * 32

    def tearDown(self):
        os.close(self.fd)
        self.tmp.cleanup()

    def record(self, generation=None, boot=None):
        return ledger._record_at(self.fd, generation or self.generation, self.invocation, boot or self.boot)

    def test_record_survives_process_death_and_reboot_identifier_change(self):
        pid = os.fork()
        if not pid:
            try:
                self.record()
                os.kill(os.getpid(), signal.SIGKILL)
            finally:
                os._exit(1)
        _, status = os.waitpid(pid, 0)
        self.assertTrue(os.WIFSIGNALED(status))
        record = json.loads(Path(self.tmp.name, "generation.dirty").read_text())
        self.assertEqual(record["generation"], self.generation)
        with self.assertRaises(ledger.LedgerUnavailable):
            self.record(generation=str(uuid.uuid4()), boot=str(uuid.uuid4()))
        self.assertEqual(json.loads(Path(self.tmp.name, "generation.dirty").read_text()), record)

    def test_competing_generations_have_one_winner(self):
        children = []
        for _ in range(2):
            pid = os.fork()
            if not pid:
                try:
                    self.record(generation=str(uuid.uuid4()))
                    os._exit(0)
                except ledger.LedgerUnavailable:
                    os._exit(1)
            children.append(pid)
        results = sorted(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) for pid in children)
        self.assertEqual(results, [0, 1])
        self.assertEqual(json.loads(Path(self.tmp.name, "generation.dirty").read_text())["v"], 1)

    def test_write_or_sync_failure_never_removes_possible_record(self):
        for failure in ("write", "file_sync", "directory_sync"):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory(prefix="posta-ledger-failure-") as directory:
                dir_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
                real_sync = os.fsync
                calls = []
                def sync(fd):
                    calls.append(fd)
                    if (failure == "file_sync" and len(calls) == 1) or (failure == "directory_sync" and len(calls) == 2):
                        raise OSError("injected failure")
                    return real_sync(fd)
                try:
                    with patch.object(ledger.os, "fsync", side_effect=sync):
                        if failure == "write":
                            with patch.object(ledger.os, "write", side_effect=OSError("injected failure")):
                                with self.assertRaises(ledger.LedgerUnavailable):
                                    ledger._record_at(dir_fd, self.generation, self.invocation, self.boot)
                        else:
                            with self.assertRaises(ledger.LedgerUnavailable):
                                ledger._record_at(dir_fd, self.generation, self.invocation, self.boot)
                    self.assertTrue(Path(directory, "generation.dirty").exists())
                    with self.assertRaises(ledger.LedgerUnavailable):
                        ledger._record_at(dir_fd, str(uuid.uuid4()), self.invocation, self.boot)
                finally:
                    os.close(dir_fd)

    def test_invalid_identity_has_no_side_effect_and_success_grants_no_admission(self):
        with self.assertRaises(ledger.LedgerUnavailable):
            ledger._record_at(self.fd, "bad", self.invocation, self.boot)
        self.assertFalse(Path(self.tmp.name, "generation.dirty").exists())
        self.assertEqual(self.record(), {"recorded": True, "admission": False, "ack": False})

    def test_public_entry_refuses_non_linux_or_non_root(self):
        with patch.object(ledger.sys, "platform", "darwin"):
            with self.assertRaises(ledger.LedgerUnavailable):
                ledger.record_generation(self.generation, self.invocation)


if __name__ == "__main__":
    unittest.main()
