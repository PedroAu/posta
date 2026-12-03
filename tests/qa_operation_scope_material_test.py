"""Live Linux FD checks for main scope material, inside a disposable container.

Release-selection verification has its own tests. This fixture supplies that
already-verified selection and exercises the new file/FD checks against real
root-owned files and /proc, including a separate descriptor-owning process.
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import signal
import socket
import stat
import subprocess
import sys
import unittest


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("qa_scope_release", ROOT / "scripts/posta_supervisor_release_v2.py")
RELEASE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(RELEASE)
ENABLED = (sys.platform == "linux" and os.geteuid() == 0
           and Path("/.dockerenv").exists()
           and os.environ.get("POSTA_QA_SCOPE_MATERIAL") == "1")


@unittest.skipUnless(ENABLED, "requires isolated root Linux container")
class ScopeMaterialLiveTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        subprocess.run(["groupadd", "-g", "23101", "posta-intake-coordinator"], check=True)
        subprocess.run(["useradd", "-u", "23101", "-g", "23101", "-M", "posta-intake-coordinator"], check=True)

    def setUp(self):
        self.directory = Path("/var/lib/posta-intake-coordinator")
        self.directory.mkdir(parents=True, exist_ok=True)
        self.admin = Path("/etc/posta/intake")
        self.admin.mkdir(parents=True, exist_ok=True)
        self.main = self.directory / "main.sqlite"
        self.spool = self.directory / "spool.sqlite"
        for path in (self.main, self.spool):
            path.write_bytes(b"synthetic database inode")
            os.chown(path, 23101, 23101)
            path.chmod(0o600)
        info = self.main.stat()
        anchor = dict(protocol="POSTA_INTAKE_MAIN_ANCHOR_V1", installationId="installation",
                      generationId="generation", epochId="epoch", storeId="main",
                      mainPath=str(self.main), mainDev=str(info.st_dev), mainIno=str(info.st_ino))
        self.anchor = self.admin / "posta-intake-main-anchor.json"
        self.pin = self.admin / "posta-intake-main-anchor.sha256"
        self.anchor.write_text(json.dumps(anchor, sort_keys=True, separators=(",", ":")))
        self.pin.write_text(hashlib.sha256(self.anchor.read_bytes()).hexdigest() + "\n")
        self.anchor.chmod(0o444)
        self.pin.chmod(0o444)
        self.verifier = RELEASE.ReleaseVerifier.__new__(RELEASE.ReleaseVerifier)
        self.verifier._closed = False
        self.verifier._selection = {"value": {"manifestSha256": "a" * 64}}
        self.verifier._refresh_release = lambda: None
        self.verifier.read_protected = self.read_protected
        self.pid = None
        self.peer = None

    @staticmethod
    def read_protected(path, limit):
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            info = os.fstat(descriptor)
            if info.st_uid != 0 or info.st_gid != 0 or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o444:
                raise RuntimeError("protected file unavailable")
            return RELEASE.ReleaseVerifier._read_fd(descriptor, limit)
        finally:
            os.close(descriptor)

    def start(self, readonly=False, regular_scope=False):
        left, right = socket.socketpair()
        descriptors = [os.open(self.spool, os.O_RDWR),
                       os.open(self.main, os.O_RDONLY if readonly else os.O_RDWR),
                       os.open(self.pin, os.O_RDONLY), right.fileno()]
        # Move sources above destination FDs before fork/dup2.
        import fcntl
        sources = [fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 64) for fd in descriptors]
        ready_r, ready_w = os.pipe()
        self.pid = os.fork()
        if self.pid == 0:
            try:
                for target, source in zip((3, 4, 5, 6), sources):
                    os.dup2(source, target)
                if regular_scope:
                    os.dup2(5, 6)
                os.write(ready_w, b"1")
                while True:
                    signal.pause()
            finally:
                os._exit(1)
        os.close(ready_w)
        self.assertEqual(os.read(ready_r, 1), b"1")
        os.close(ready_r)
        for fd in sources + descriptors[:3]:
            os.close(fd)
        right.close()
        self.peer = left

    def tearDown(self):
        if self.pid:
            os.kill(self.pid, signal.SIGKILL)
            os.waitpid(self.pid, 0)
        if self.peer:
            self.peer.close()
        for path in self.directory.iterdir():
            path.unlink()

    def test_live_fds_match_authenticated_main_identity(self):
        self.start()
        value = self.verifier.operation_scope_material(self.pid)
        self.assertEqual(value["mainIno"], str(self.main.stat().st_ino))
        self.assertEqual(value["releaseSha256"], "a" * 64)

    def test_readonly_main_fd_is_rejected(self):
        self.start(readonly=True)
        with self.assertRaises(RuntimeError):
            self.verifier.operation_scope_material(self.pid)

    def test_replaced_main_path_is_rejected(self):
        self.start()
        self.main.rename(self.directory / "retired.sqlite")
        self.main.write_bytes(b"replacement")
        os.chown(self.main, 23101, 23101)
        self.main.chmod(0o600)
        with self.assertRaises(RuntimeError):
            self.verifier.operation_scope_material(self.pid)

    def test_hardlinked_main_is_rejected(self):
        self.start()
        os.link(self.main, self.directory / "alias.sqlite")
        with self.assertRaises(RuntimeError):
            self.verifier.operation_scope_material(self.pid)

    def test_pin_drift_is_rejected(self):
        self.start()
        self.pin.write_text("b" * 64 + "\n")
        with self.assertRaises(RuntimeError):
            self.verifier.operation_scope_material(self.pid)

    def test_scope_fd_must_be_socket(self):
        self.start(regular_scope=True)
        with self.assertRaises(RuntimeError):
            self.verifier.operation_scope_material(self.pid)


if __name__ == "__main__":
    unittest.main()
