import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "posta_authority_observed_supervisor",
    ROOT / "scripts/posta-authority-observed-supervisor.py",
)
SUPERVISOR = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SUPERVISOR)


class ExactUidInventoryTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.proc = Path(self.temporary.name)
        self.reader, self.writer = os.pipe()

    def tearDown(self):
        os.close(self.reader)
        os.close(self.writer)
        self.temporary.cleanup()

    def process(self, pid, uid, cgroup):
        path = self.proc / str(pid)
        path.mkdir()
        (path / "status").write_text(
            f"Name:\tfixture\nState:\tS (sleeping)\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\n",
            encoding="ascii",
        )
        (path / "cgroup").write_text(f"0::{cgroup}\n", encoding="ascii")

    def inspect(self, expected):
        with patch.object(
            SUPERVISOR.os,
            "pidfd_open",
            side_effect=lambda _pid: os.dup(self.reader),
            create=True,
        ):
            return SUPERVISOR.exact_uid_inventory(expected, self.proc)

    def test_accepts_exact_protected_uid_processes(self):
        self.process(101, 1001, "/system.slice/posta-coordinator.service")
        self.process(102, 1002, "/system.slice/posta-observer.service")
        self.process(103, 2000, "/unrelated.service")
        self.assertTrue(
            self.inspect(
                {
                    1001: (101, "/system.slice/posta-coordinator.service"),
                    1002: (102, "/system.slice/posta-observer.service"),
                }
            )
        )

    def test_rejects_extra_process_using_a_protected_uid(self):
        self.process(101, 1001, "/system.slice/posta-coordinator.service")
        self.process(104, 1001, "/external.scope")
        with self.assertRaises(RuntimeError):
            self.inspect({1001: (101, "/system.slice/posta-coordinator.service")})

    def test_rejects_expected_pid_in_another_cgroup(self):
        self.process(101, 1001, "/external.scope")
        with self.assertRaises(RuntimeError):
            self.inspect({1001: (101, "/system.slice/posta-coordinator.service")})


if __name__ == "__main__":
    unittest.main()
