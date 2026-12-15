import importlib.util
import json
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("retire_legacy", ROOT / "scripts/retire-legacy-app.py")
legacy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(legacy)
APP, PROXY = "a" * 64, "b" * 64
FALSE = [["/usr/bin/false", ["/usr/bin/false"], False, 0, 0, 0, 0, 0, 0, 0]]


class Retirement(unittest.TestCase):
    def setUp(self):
        self.policy = "unless-stopped"
        self.state = "running"
        self.proxy_start = "T1"
        self.events = []
        self.slot = APP
        self.lose_reply = False
        self.unit = dict(Job="", NeedDaemonReload="no", LoadState="loaded", DropInPaths=legacy.dropin_path(),
                         OnFailure="", OnSuccess="", FailureAction="none", SuccessAction="none", Restart="no",
                         Requires="-.mount docker.service system.slice sysinit.target", Wants="", Requisite="",
                         BindsTo="", Upholds="", TriggeredBy="",
                         FragmentPath="/etc/systemd/system/posta.service", ExecCondition=FALSE,
                         ExecStart=FALSE, ExecStartPre=[], ExecStartPost=[], ExecReload=[], ExecStop=[], ExecStopPost=[])
        self.enterContext(patch.object(legacy, "run", self.command))

    def command(self, *args):
        if args[0] == legacy.SYSTEMCTL[0]:
            return "\n".join(f"{k}={v}" for k, v in self.unit.items() if not k.startswith("Exec"))
        if args[0] == "/usr/bin/busctl":
            return "\n".join(json.dumps({"type": "a(sasbttttuii)", "data": self.unit[k]}) for k in args[7:])
        op, *params = args[len(legacy.DOCKER):]
        if op == "ps":
            return self.slot if "label=com.docker.compose.service=app" in params else PROXY
        if op == "inspect":
            if params[-1] == PROXY:
                return f"{PROXY} running unless-stopped {self.proxy_start} 10 aws caddy {legacy.WORKDIR}"
            return f"{APP} {self.state} {self.policy} T1 {0 if self.state == 'exited' else 20} aws app {legacy.WORKDIR}"
        self.events.append((op, params))
        self.assertEqual(params[-1], APP)
        if op == "update":
            self.policy = "no"
        elif op == "stop":
            self.state = "exited"
            if self.lose_reply:
                raise subprocess.TimeoutExpired("docker", 55)
        else:
            self.fail(f"unexpected operation {op}")
        return APP

    def test_exit_observed_and_second_inspection_is_read_only(self):
        self.assertEqual(legacy.retire(APP, PROXY)["result"], "pinned_app_exited")
        legacy.retire(APP, PROXY)
        self.assertEqual(self.events, [("update", ["--restart=no", APP]), ("stop", ["-t", "30", APP])])

    def test_listing_returned_container_from_different_service(self):
        command = self.command
        def mislabeled(*args):
            return command(*args).replace(" aws app ", " aws caddy ")
        with patch.object(legacy, "run", mislabeled), self.assertRaises(legacy.Refused):
            legacy.retire(APP, PROXY)
        self.assertEqual(self.events, [])

    def test_changed_or_ambiguous_target(self):
        for self.slot in (PROXY, APP + "\n" + PROXY):
            with self.assertRaises(legacy.Refused):
                legacy.retire(APP, PROXY)
        self.assertEqual(self.events, [])

    def test_effective_hooks_pending_job_or_partial_reload_refuse_before_mutation(self):
        for k, v in (("ExecStop", "compose down"), ("Job", "123"), ("NeedDaemonReload", "yes"),
                     ("DropInPaths", ""), ("ExecCondition", FALSE + FALSE), ("OnFailure", "other.service"),
                     ("OnSuccess", "other.service"), ("FailureAction", "reboot"), ("SuccessAction", "reboot"),
                     ("Restart", "always"), ("Wants", "other.service"), ("Requires", "docker.service other.service"),
                     ("Requisite", "other.service"), ("BindsTo", "other.service"), ("Upholds", "other.service"),
                     ("TriggeredBy", "other.timer")):
            with patch.dict(self.unit, {k: v}), self.assertRaises(legacy.Refused):
                legacy.retire(APP, PROXY)
        self.assertEqual(self.events, [])

    def test_absent_hook_is_not_an_empty_typed_property(self):
        def missing(*args):
            result = self.command(*args)
            return "\n".join(result.splitlines()[:-1]) if args[0] == "/usr/bin/busctl" else result
        with patch.object(legacy, "run", missing), self.assertRaises(legacy.Refused):
            legacy.retire(APP, PROXY)
        self.assertEqual(self.events, [])

    def test_stop_reply_lost_reconciled_before_another_mutation(self):
        self.lose_reply = True
        with self.assertRaises(subprocess.TimeoutExpired):
            legacy.retire(APP, PROXY)
        self.assertEqual(legacy.retire(APP, PROXY)["result"], "pinned_app_exited")
        self.assertEqual(len(self.events), 2)

    def test_proxy_restart_after_policy_change_stops_progress(self):
        command = self.command
        def change_proxy(*args):
            result = command(*args)
            if "update" in args:
                self.proxy_start = "T2"
            return result
        with patch.object(legacy, "run", change_proxy), self.assertRaises(legacy.Refused):
            legacy.retire(APP, PROXY)
        self.assertEqual([op for op, _ in self.events], ["update"])

    def test_restarted_app_after_policy_change_does_not_receive_stop(self):
        for started, pid in (("T2", "20"), ("T1", "21")):
            with self.subTest(started=started, pid=pid):
                self.policy = "unless-stopped"
                self.state = "running"
                self.events.clear()
                def restarted(*args):
                    result = self.command(*args)
                    if "inspect" in args and args[-1] == APP and self.events:
                        return result.replace(" T1 20 ", f" {started} {pid} ")
                    return result
                with patch.object(legacy, "run", restarted), self.assertRaises(legacy.Refused):
                    legacy.retire(APP, PROXY)
                self.assertEqual([op for op, _ in self.events], ["update"])

    def test_restarted_then_exited_after_stop_requires_reconciliation(self):
        def restarted(*args):
            result = self.command(*args)
            if "inspect" in args and args[-1] == APP and self.state == "exited":
                return result.replace(" T1 0 ", " T2 0 ")
            return result
        with patch.object(legacy, "run", restarted), self.assertRaises(legacy.Refused):
            legacy.retire(APP, PROXY)
        self.assertEqual([op for op, _ in self.events], ["update", "stop"])

    def test_invalid_app_state_and_pid_refuse_before_policy_change(self):
        for state, pid in (("running", "0"), ("exited", "20")):
            with self.subTest(state=state, pid=pid):
                def invalid(*args):
                    result = self.command(*args)
                    if "inspect" in args and args[-1] == APP:
                        return f"{APP} {state} unless-stopped T1 {pid} aws app {legacy.WORKDIR}"
                    return result
                with patch.object(legacy, "run", invalid), self.assertRaises(legacy.Refused):
                    legacy.retire(APP, PROXY)
                self.assertEqual(self.events, [])
