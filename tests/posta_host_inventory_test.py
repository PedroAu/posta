import importlib.util
import contextlib
import io
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "posta_host_inventory.py"
SPEC = importlib.util.spec_from_file_location("posta_host_inventory", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class InventoryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="posta-host-qa-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.db = self.root / "posta.sqlite"
        self.db.write_bytes(b"fixture")
        self.proc = self.root / "proc"
        (self.proc / "100" / "fd").mkdir(parents=True)
        (self.proc / "100" / "status").write_text("Name:\tsecret_name\nPPid:\t1\nUid:\t1000\t1000\nGid:\t1000\t1000\n")
        (self.proc / "100" / "stat").write_text("100 (secret name) S " + "0 " * 18 + "42\n")
        (self.proc / "sys/kernel/random").mkdir(parents=True)
        (self.proc / "sys/kernel/random/boot_id").write_text("12345678-1234-1234-1234-123456789abc\n")
        (self.proc / "100" / "fd" / "7").symlink_to(self.db)
        (self.proc / "100" / "exe").symlink_to("/usr/bin/node")
        (self.proc / "100" / "ns").mkdir()
        (self.proc / "100" / "ns" / "net").symlink_to("net:[4026531993]")
        (self.proc / "100" / "cmdline").write_text("VERY_SECRET_COMMAND")
        (self.proc / "100" / "environ").write_text("VERY_SECRET_ENV")
        (self.proc / "net").mkdir()
        (self.proc / "net" / "tcp").write_text("header\n 0: 0100007F:10D7 00000000:0000 0A\n")
        (self.proc / "net" / "tcp6").write_text("header\n")
        (self.proc / "self").mkdir()
        (self.proc / "self" / "mountinfo").write_text("1 0 8:1 / / rw - ext4 /dev/secret rw\n")
        self.calls = []

    def fake(self, argv):
        self.calls.append(argv)
        if argv[:2] == ["/usr/bin/systemctl", "show"]:
            if "--property=Result" in argv:
                return {"value": "Result=success\nExecMainCode=exited\nExecMainStatus=0\nExecMainStartTimestampMonotonic=100\nExecMainExitTimestampMonotonic=200\n", "reason": None}
            return {"value": "LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=100\nControlGroup=/secret/path\n", "reason": None}
        if argv[:3] == ["/usr/bin/docker", "ps", "--all"]:
            return {"value": "a" * 64 + "\n", "reason": None}
        if argv[:2] == ["/usr/bin/docker", "inspect"]:
            return {"value": "a" * 64 + ' 100 "unless-stopped"\n', "reason": None}
        self.fail("unexpected command")

    def test_inventory_is_scoped_and_redacts_unneeded_data(self):
        report = MODULE.inventory(str(self.db), str(self.proc), self.fake)
        self.assertFalse(report["ready"])
        self.assertEqual(report["processes"]["value"][0]["matching_fds"], [{"fd": 7, "resource": "database"}])
        self.assertEqual(report["processes"]["value"][0]["start_tick"], "42")
        self.assertEqual(report["boot_identity"]["value"], "12345678-1234-1234-1234-123456789abc")
        self.assertEqual(report["processes"]["value"][0]["network_namespace"], "4026531993")
        self.assertEqual(report["processes"]["value"][0]["executable_class"], "node")
        self.assertEqual(report["ports"]["value"]["tcp"], [4311])
        self.assertEqual(report["mount"]["value"]["filesystem"], "ext4")
        self.assertEqual(report["containers"]["value"][0]["restart_policy"], "unless-stopped")
        self.assertEqual(report["imds_access"]["reason"], "not_tested")
        self.assertEqual(report["backup_execution"]["value"]["outcome"], "reported_success")
        serialized = json.dumps(report)
        for secret in ("VERY_SECRET_COMMAND", "VERY_SECRET_ENV", "secret_name", "/secret/path", "/dev/secret"):
            self.assertNotIn(secret, serialized)
        self.assertTrue(all(call[1] in ("show", "ps", "inspect") for call in self.calls))

    def test_missing_and_partial_are_unknown_not_zero(self):
        (self.proc / "100" / "status").unlink()
        report = MODULE.inventory(str(self.db), str(self.proc), lambda _argv: MODULE.unknown("access_denied"))
        self.assertEqual(report["processes"]["reason"], "partial_proc_visibility")
        self.assertEqual(report["containers"], MODULE.unknown("access_denied"))
        self.assertIsNone(report["files"]["wal"]["value"])
        self.assertEqual(report["files"]["wal"]["reason"], "not_observed")
        self.assertFalse(report["ready"])

    def test_database_replaced_during_process_scan_discards_descriptor_attribution(self):
        real_scan = MODULE.process_inventory
        def replace_during_scan(proc_root, identities):
            observed = real_scan(proc_root, identities)
            self.db.rename(self.root / "old.sqlite")
            self.db.write_bytes(b"replacement")
            return observed
        with patch.object(MODULE, "process_inventory", side_effect=replace_during_scan):
            report = MODULE.inventory(str(self.db), str(self.proc), self.fake)
        self.assertEqual(report["processes"], MODULE.unknown("file_identity_changed_during_process_scan"))
        self.assertEqual(report["files"]["database"], MODULE.unknown("file_identity_changed_during_process_scan"))
        self.assertFalse(report["ready"])

    def test_wal_appearing_during_process_scan_is_uncertain(self):
        real_scan = MODULE.process_inventory
        def create_wal(proc_root, identities):
            observed = real_scan(proc_root, identities)
            Path(str(self.db) + "-wal").write_bytes(b"wal")
            return observed
        with patch.object(MODULE, "process_inventory", side_effect=create_wal):
            report = MODULE.inventory(str(self.db), str(self.proc), self.fake)
        self.assertEqual(report["processes"]["reason"], "file_identity_changed_during_process_scan")

    def test_oversized_proc_metadata_is_bounded_and_never_reported_as_complete(self):
        with patch.object(MODULE, "MAX_PROC_TEXT_BYTES", 64):
            (self.proc / "100" / "status").write_text("X" * 65)
            result = MODULE.process_inventory(self.proc, MODULE._target_identities(self.db)[0])
            self.assertEqual(result["reason"], "partial_proc_visibility")
            self.assertEqual(result["value"], [])
            (self.proc / "net" / "tcp").write_text("X" * 65)
            self.assertEqual(MODULE.port_inventory(self.proc)["reason"], "partial_network_visibility")
            (self.proc / "self" / "mountinfo").write_text("X" * 65)
            self.assertEqual(MODULE.mount_inventory(self.proc, self.db)["reason"], "mountinfo_unavailable")
            (self.proc / "sys/kernel/random/boot_id").write_text("X" * 65)
            self.assertEqual(MODULE.boot_identity(self.proc)["reason"], "boot_identity_unavailable")

    def test_vanished_descriptor_remains_partial(self):
        (self.proc / "100" / "fd" / "8").symlink_to(self.root / "missing-file")
        result = MODULE.process_inventory(self.proc, MODULE._target_identities(self.db)[0])
        self.assertEqual(result["reason"], "partial_proc_visibility")
        self.assertEqual(result["unavailable_observations"], 1)
        self.assertEqual(result["unavailable_by_kind"]["descriptor"], 1)
        self.assertEqual(result["value"][0]["matching_fds"], [{"fd": 7, "resource": "database"}])

    def test_missing_executable_and_namespace_are_counted_without_asserting_safety(self):
        (self.proc / "100" / "exe").unlink()
        (self.proc / "100" / "ns" / "net").unlink()
        result = MODULE.process_inventory(self.proc, MODULE._target_identities(self.db)[0])
        self.assertEqual(result["reason"], "partial_proc_visibility")
        self.assertEqual(result["unavailable_observations"], 2)
        self.assertEqual(result["unavailable_by_kind"]["executable"], 1)
        self.assertEqual(result["unavailable_by_kind"]["network_namespace"], 1)
        self.assertEqual(sum(result["unavailable_by_kind"].values()), 2)
        self.assertEqual(result["value"][0]["matching_fds"], [{"fd": 7, "resource": "database"}])

    def test_backup_execution_does_not_infer_success_from_skipped_or_missing_data(self):
        def sample(result, code, status, start, end):
            payload = f"Result={result}\nExecMainCode={code}\nExecMainStatus={status}\nExecMainStartTimestampMonotonic={start}\nExecMainExitTimestampMonotonic={end}\n"
            return MODULE.backup_execution_inventory(lambda _argv: {"value": payload, "reason": None})
        self.assertEqual(sample("success", "0", 0, 0, 0)["value"]["outcome"], "not_observed")
        self.assertEqual(sample("success", "exited", 0, 100, 0)["value"]["outcome"], "incomplete")
        self.assertEqual(sample("exit-code", "exited", 1, 100, 200)["value"]["outcome"], "failed_or_skipped")
        self.assertEqual(sample("condition", "exited", 0, 100, 200)["value"]["outcome"], "failed_or_skipped")
        self.assertEqual(sample("success", "exited", 0, 200, 100)["reason"], "inconsistent_response")
        self.assertEqual(MODULE.backup_execution_inventory(lambda _argv: MODULE.unknown("access_denied"))["reason"], "access_denied")

    def test_cli_reports_incomplete_when_backup_execution_is_unavailable(self):
        good = {"value": {}, "reason": None}
        report = {"files": {"database": good}, "units": {"unit": good},
                  "containers": good, "processes": good, "ports": good, "mount": good,
                  "backup_execution": MODULE.unknown("access_denied")}
        with patch.object(MODULE.sys, "platform", "linux"), patch.object(MODULE.sys, "argv", ["inventory", "--database", str(self.db)]), patch.object(MODULE, "inventory", return_value=report), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(MODULE.main(), 1)

    def test_symlink_or_hardlink_database_is_not_trusted(self):
        alias = self.root / "alias.sqlite"
        alias.hardlink_to(self.db)
        identities, files = MODULE._target_identities(self.db)
        self.assertNotIn("database", identities)
        self.assertEqual(files["database"]["reason"], "not_single_link_regular_file")
        link = self.root / "link.sqlite"
        link.symlink_to(self.db)
        self.assertEqual(MODULE._target_identities(link)[1]["database"]["reason"], "not_single_link_regular_file")

    def test_incomplete_or_malformed_subprocess_results_do_not_assert_facts(self):
        def invalid(argv):
            if argv[1] == "show":
                return {"value": "LoadState=loaded\nActiveState=active\n", "reason": None}
            return {"value": "secrets-in-place-of-container-id\n", "reason": None}
        report = MODULE.inventory(str(self.db), str(self.proc), invalid)
        self.assertEqual(report["units"]["posta.service"]["reason"], "incomplete_response")
        self.assertIsNone(report["containers"]["value"])
        self.assertNotIn("secrets-in-place-of-container-id", json.dumps(report))

    def test_non_process_units_use_only_properties_that_apply_to_them(self):
        def timer_response(argv):
            if argv[2].endswith(('.timer', '.socket', '.slice')):
                self.assertNotIn('--property=MainPID', argv)
                self.assertNotIn('--property=ControlGroup', argv)
                return {"value": "LoadState=loaded\nActiveState=active\nSubState=waiting\nUnitFileState=enabled\n", "reason": None}
            return self.fake(argv)
        report = MODULE.units_inventory(timer_response)
        for name in ('posta-backup.timer', 'posta-receiver.socket', 'system-posta.slice'):
            with self.subTest(name=name):
                item = report[name]
                self.assertIsNone(item['reason'])
                self.assertTrue(item['value']['installed'])
                self.assertEqual(item['value']['sub'], 'waiting')
                self.assertIsNone(item['value']['main_pid'])
                self.assertIsNone(item['value']['cgroup_reported'])

    def test_missing_candidate_unit_is_explicit_not_an_incomplete_success(self):
        missing = {'posta-coordinator-supervisor.service', 'posta-coordinator.service',
                   'posta-receiver.service', 'posta-worker.service',
                   'posta-receiver.socket', 'system-posta.slice'}
        def response(argv):
            unit = argv[2]
            if unit in missing:
                suffix = '' if unit not in MODULE.PROCESS_UNITS else 'MainPID=0\nControlGroup=\n'
                return {"value": ("LoadState=not-found\nActiveState=inactive\nSubState=dead\n"
                                  "UnitFileState=\n" + suffix), "reason": None}
            return self.fake(argv)
        report = MODULE.units_inventory(response)
        for name in missing:
            with self.subTest(name=name):
                self.assertIsNone(report[name]['reason'])
                self.assertFalse(report[name]['value']['installed'])
                self.assertEqual(report[name]['value']['load'], 'not-found')

    def test_inconsistent_missing_unit_is_unknown(self):
        def response(argv):
            if argv[2] == 'posta-worker.service':
                return {"value": ("LoadState=not-found\nActiveState=active\nSubState=running\n"
                                  "UnitFileState=\nMainPID=123\nControlGroup=/unexpected\n"),
                        "reason": None}
            return self.fake(argv)
        item = MODULE.units_inventory(response)['posta-worker.service']
        self.assertEqual(item['reason'], 'inconsistent_not_found_response')

    def test_unavailable_proc_and_invalid_path_are_explicit(self):
        self.assertEqual(MODULE.process_inventory(self.root / "missing", {})["reason"], "proc_unavailable")
        with self.assertRaises(ValueError):
            MODULE.inventory("relative.sqlite", str(self.proc), self.fake)

    def test_process_budget_is_partial(self):
        with patch.object(MODULE, "MAX_TOTAL_FDS", 0):
            result = MODULE.process_inventory(self.proc, {"database": (0, 0)})
        self.assertEqual(result["reason"], "scan_budget_exceeded")
        self.assertEqual(result["value"], [])
        with patch.object(MODULE, "MAX_FDS_PER_PROCESS", 0):
            result = MODULE.process_inventory(self.proc, {"database": (0, 0)})
        self.assertEqual(result["reason"], "partial_proc_visibility")
        self.assertEqual(result["value"], [])

    def test_process_limit_fails_without_scanning_over_limit(self):
        (self.proc / "101").mkdir()
        with patch.object(MODULE, "MAX_PROCESSES", 1), patch.object(MODULE, "_process_start_tick") as read_process:
            result = MODULE.process_inventory(self.proc, {})
        self.assertEqual(result, MODULE.unknown("process_limit"))
        read_process.assert_not_called()

    def test_process_scan_budget_includes_pid_enumeration(self):
        with patch.object(MODULE.time, "monotonic", side_effect=[0, MODULE.PROCESS_SCAN_SECONDS]):
            result = MODULE.process_inventory(self.proc, {})
        self.assertEqual(result["reason"], "scan_budget_exceeded")
        self.assertEqual(result["value"], [])

    def test_reused_pid_or_missing_boot_identity_is_not_reported_as_stable(self):
        with patch.object(MODULE, "_process_start_tick", side_effect=["42", "43"]):
            result = MODULE.process_inventory(self.proc, {})
        self.assertEqual(result["reason"], "partial_proc_visibility")
        self.assertEqual(result["value"], [])
        (self.proc / "sys/kernel/random/boot_id").unlink()
        report = MODULE.inventory(str(self.db), str(self.proc), self.fake)
        self.assertEqual(report["processes"]["reason"], "boot_identity_changed_or_unavailable")
        self.assertIsNone(report["processes"]["value"])

    def test_malformed_or_changed_boot_identity_remains_unknown(self):
        boot_file = self.proc / "sys/kernel/random/boot_id"
        boot_file.write_text("not-a-uuid\n")
        self.assertEqual(MODULE.boot_identity(self.proc)["reason"], "invalid_boot_identity")
        with patch.object(MODULE, "boot_identity", side_effect=[{"value": "a", "reason": None}, {"value": "b", "reason": None}]):
            report = MODULE.inventory(str(self.db), str(self.proc), self.fake)
        self.assertEqual(report["processes"]["reason"], "boot_identity_changed_or_unavailable")

    def test_symlink_ancestor_is_not_used_for_file_or_mount_classification(self):
        physical = self.root / "physical"
        physical.mkdir()
        (physical / "posta.sqlite").write_bytes(b"fixture")
        alias = self.root / "alias"
        alias.symlink_to(physical, target_is_directory=True)
        (self.proc / "self" / "mountinfo").write_text(
            f"1 0 8:1 / / rw - rootfs /dev/root rw\n2 1 0:2 / {physical} ro - tmpfs tmpfs ro\n"
        )
        report = MODULE.inventory(str(alias / "posta.sqlite"), str(self.proc), self.fake)
        self.assertEqual(report["files"]["database"]["reason"], "ancestor_not_directory_or_symlink")
        self.assertEqual(report["mount"]["reason"], "ancestor_not_directory_or_symlink")
        self.assertIsNone(report["mount"]["value"])
        self.assertEqual(MODULE.mount_inventory(self.proc, physical / "posta.sqlite")["value"],
                         {"filesystem": "tmpfs", "read_only": True})

    def test_missing_or_changed_directory_fails_closed(self):
        report = MODULE.inventory(str(self.root / "missing" / "posta.sqlite"), str(self.proc), self.fake)
        self.assertEqual(report["mount"]["reason"], "ancestor_not_observed")
        real = MODULE.directory_chain
        calls = 0
        def changed(path):
            nonlocal calls
            calls += 1
            result, reason = real(path)
            if calls == 3 and result:
                return result + ((1, 1),), reason
            return result, reason
        with patch.object(MODULE, "directory_chain", side_effect=changed):
            report = MODULE.inventory(str(self.db), str(self.proc), self.fake)
        self.assertEqual(report["mount"]["reason"], "path_changed_during_inspection")
        self.assertEqual(report["files"]["database"]["reason"], "path_changed_during_inspection")

    def test_ambiguous_stacked_mount_is_unknown(self):
        (self.proc / "self" / "mountinfo").write_text(
            "1 0 8:1 / / rw - ext4 /dev/a rw\n2 0 8:2 / / ro - tmpfs /dev/b ro\n"
        )
        self.assertEqual(MODULE.mount_inventory(self.proc, self.db)["reason"], "ambiguous_mount")

    def test_query_bounds_stdout_discards_stderr_and_reaps_on_timeout(self):
        start = time.monotonic()
        flood = MODULE.query([sys.executable, "-c", "import sys; sys.stderr.write('SECRET'*100000); sys.stdout.write('X'*1000000)"],
                             timeout=3, output_limit=1024)
        self.assertEqual(flood, MODULE.unknown("output_limit"))
        self.assertNotIn("SECRET", json.dumps(flood))
        timeout = MODULE.query([sys.executable, "-c", "import time; time.sleep(10)"], timeout=0.15)
        self.assertEqual(timeout, MODULE.unknown("command_unavailable_or_timeout"))
        self.assertLess(time.monotonic() - start, 3)

    def test_query_nonzero_invalid_encoding_and_exact_limit(self):
        ok = MODULE.query([sys.executable, "-c", "import sys; sys.stdout.write('X'*1024)"], output_limit=1024)
        self.assertEqual(len(ok["value"]), 1024)
        self.assertEqual(MODULE.query([sys.executable, "-c", "raise SystemExit(2)"])["reason"], "command_failed")
        self.assertIsNone(MODULE.query([sys.executable, "-c", "import os; os.write(1, bytes([255]))"])["value"])

    def test_query_timeout_kills_and_reaps_child(self):
        pid_file = self.root / "fixture-child.pid"
        source = "import os,sys,time; open(sys.argv[1], 'w').write(str(os.getpid())); time.sleep(10)"
        result = MODULE.query([sys.executable, "-c", source, str(pid_file)], timeout=0.5)
        self.assertEqual(result["reason"], "command_unavailable_or_timeout")
        pid = int(pid_file.read_text())
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)

    def test_inaccessible_ancestor_is_unknown(self):
        original = Path.lstat
        def denied(path):
            if path == self.root:
                raise PermissionError("fixture")
            return original(path)
        with patch.object(Path, "lstat", denied):
            report = MODULE.inventory(str(self.db), str(self.proc), self.fake)
        self.assertIsNone(report["files"]["database"]["value"])
        self.assertEqual(report["files"]["database"]["reason"], "ancestor_unavailable")
        self.assertEqual(report["mount"]["reason"], "ancestor_unavailable")


if __name__ == "__main__":
    unittest.main()
