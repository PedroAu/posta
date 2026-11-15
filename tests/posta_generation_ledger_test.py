import importlib.util
import json
import os
import signal
import tempfile
import time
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

    def test_pin_detects_replacement_and_missing_record(self):
        self.record()
        path = Path(self.tmp.name, 'generation.dirty')
        pin = ledger._pin_at(self.fd, self.generation, self.invocation, self.boot, owner=os.getuid())
        try:
            self.assertTrue(pin.check())
            data = path.read_bytes()
            path.rename(Path(self.tmp.name, 'old'))
            path.write_bytes(data); path.chmod(0o600)
            with self.assertRaises(ledger.LedgerUnavailable): pin.check()
            path.unlink()
            with self.assertRaises(ledger.LedgerUnavailable): pin.check()
        finally: pin.close()
        with self.assertRaises(ledger.LedgerUnavailable): pin.check()

    def test_pin_detects_replacement_during_content_check(self):
        self.record()
        pin = ledger._pin_at(self.fd, self.generation, self.invocation, self.boot, owner=os.getuid())
        path = Path(self.tmp.name, 'generation.dirty')
        replacement = Path(self.tmp.name, 'replacement')
        replacement.write_bytes(path.read_bytes()); replacement.chmod(0o600)
        original = ledger.os.stat
        calls = 0
        def changing_stat(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2: os.replace(replacement, path)
            return original(*args, **kwargs)
        try:
            with patch.object(ledger.os, 'stat', side_effect=changing_stat):
                with self.assertRaises(ledger.LedgerUnavailable): pin.check()
        finally: pin.close()

    def test_pin_rejects_wrong_generation_and_permission_change(self):
        self.record()
        with self.assertRaises(ledger.LedgerUnavailable):
            ledger._pin_at(self.fd, str(uuid.uuid4()), self.invocation, self.boot, owner=os.getuid())
        pin = ledger._pin_at(self.fd, self.generation, self.invocation, self.boot, owner=os.getuid())
        try:
            Path(self.tmp.name, 'generation.dirty').chmod(0o644)
            with self.assertRaises(ledger.LedgerUnavailable): pin.check()
        finally: pin.close()

    def test_absent_local_record_is_unanchored_and_never_authorizes(self):
        self.assertEqual(ledger._inspect_at(self.fd, owner=os.getuid()),
            {'state': 'unanchored', 'reconciliationRequired': True, 'admission': False, 'ack': False})

    def test_observed_failure_survives_crash_and_cannot_be_overwritten(self):
        pid = os.fork()
        if not pid:
            try:
                self.record()
                ledger._reconciliation_at(self.fd, self.generation, self.invocation, self.boot, 'child_failure', owner=os.getuid())
                os.kill(os.getpid(), signal.SIGKILL)
            finally: os._exit(1)
        _, status = os.waitpid(pid, 0)
        self.assertTrue(os.WIFSIGNALED(status))
        self.assertEqual(ledger._inspect_at(self.fd, owner=os.getuid()),
            {'state': 'dirty', 'reconciliationRequired': True, 'reason': 'child_failure', 'admission': False, 'ack': False})
        with self.assertRaises(ledger.LedgerUnavailable):
            ledger._reconciliation_at(self.fd, self.generation, self.invocation, self.boot, 'supervisor_failure', owner=os.getuid())
        self.assertEqual(ledger._inspect_at(self.fd, owner=os.getuid())['reason'], 'child_failure')
        with self.assertRaises(ledger.LedgerUnavailable): self.record(generation=str(uuid.uuid4()))

    def test_crash_without_failure_detail_is_still_dirty(self):
        pid = os.fork()
        if not pid:
            try: self.record(); os.kill(os.getpid(), signal.SIGKILL)
            finally: os._exit(1)
        os.waitpid(pid, 0)
        self.assertEqual(ledger._inspect_at(self.fd, owner=os.getuid()),
            {'state': 'dirty', 'reconciliationRequired': True, 'reason': None, 'admission': False, 'ack': False})

    def test_orphan_failure_record_blocks_new_generation(self):
        path = Path(self.tmp.name, 'reconciliation.required')
        path.write_text('orphan'); path.chmod(0o600)
        self.assertEqual(ledger._inspect_at(self.fd, owner=os.getuid())['state'], 'unanchored')
        with self.assertRaises(ledger.LedgerUnavailable): self.record()
        self.assertFalse(Path(self.tmp.name, 'generation.dirty').exists())
        self.assertTrue(path.exists())

    def test_invalid_failure_record_blocks_inspection_and_does_not_clear_dirty(self):
        self.record()
        path = Path(self.tmp.name, 'reconciliation.required')
        path.write_text('{"reason": []}'); path.chmod(0o600)
        with self.assertRaises(ledger.LedgerUnavailable): ledger._inspect_at(self.fd, owner=os.getuid())
        self.assertTrue(Path(self.tmp.name, 'generation.dirty').exists())
        with self.assertRaises(ledger.LedgerUnavailable): self.record(generation=str(uuid.uuid4()))

    def test_failure_detail_requires_exact_generation(self):
        self.record()
        with self.assertRaises(ledger.LedgerUnavailable):
            ledger._reconciliation_at(self.fd, str(uuid.uuid4()), self.invocation, self.boot, 'child_failure', owner=os.getuid())
        self.assertFalse(Path(self.tmp.name, 'reconciliation.required').exists())

    def test_fifo_marker_or_detail_fails_without_waiting_for_writer(self):
        for target, operation in [('generation.dirty', 'inspect'), ('generation.dirty', 'pin'), ('reconciliation.required', 'inspect')]:
            with self.subTest(target=target, operation=operation), tempfile.TemporaryDirectory(prefix='posta-ledger-fifo-') as tmp:
                directory = os.open(tmp, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    if target == 'reconciliation.required':
                        ledger._record_at(directory, self.generation, self.invocation, self.boot)
                    os.mkfifo(Path(tmp, target), 0o600)
                    pid = os.fork()
                    if not pid:
                        try:
                            try:
                                if operation == 'pin': ledger._pin_at(directory, self.generation, self.invocation, self.boot, owner=os.getuid())
                                else: ledger._inspect_at(directory, owner=os.getuid())
                            except ledger.LedgerUnavailable: os._exit(0)
                            os._exit(2)
                        except BaseException: os._exit(3)
                    deadline = time.monotonic() + 2
                    while True:
                        completed, status = os.waitpid(pid, os.WNOHANG)
                        if completed: break
                        if time.monotonic() >= deadline:
                            os.kill(pid, signal.SIGKILL); os.waitpid(pid, 0)
                            self.fail('FIFO read blocked')
                        time.sleep(.01)
                    self.assertEqual(os.waitstatus_to_exitcode(status), 0)
                finally: os.close(directory)

    def test_public_entry_refuses_non_linux_or_non_root(self):
        with patch.object(ledger.sys, "platform", "darwin"):
            with self.assertRaises(ledger.LedgerUnavailable):
                ledger.record_generation(self.generation, self.invocation)


if __name__ == "__main__":
    unittest.main()
