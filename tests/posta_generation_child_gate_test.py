import fcntl
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest

GATE = Path(__file__).resolve().parents[1] / 'scripts/posta_generation_child_gate.py'


class GenerationChildGateTest(unittest.TestCase):
    def run_gate(self, mode):
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / 'executed'
            program = Path(tmp) / 'target.py'
            program.write_text('from pathlib import Path\nPath(' + repr(str(marker)) + ').write_text("executed")\n')
            state_path = Path(tmp) / 'state'; state_path.write_bytes(b'G')
            state = os.open(state_path, os.O_RDWR); child_state = os.open(state_path, os.O_RDONLY)
            os.fchmod(state, 0o400)
            fcntl.flock(state, fcntl.LOCK_EX | fcntl.LOCK_NB)
            parent_read, parent_write = os.pipe()
            parent, child = socket.socketpair()
            env = {'PATH': os.environ.get('PATH', ''), 'NODE_ENV': 'test', 'TMPDIR': tmp,
                   'NODE_CHANNEL_FD': '7', 'POSTA_FIXTURE_GATE_FD': str(child.fileno()),
                   'POSTA_FIXTURE_STATE_FD': str(child_state), 'POSTA_FIXTURE_PARENT_FD': str(parent_read),
                   'POSTA_FIXTURE_PARENT_PID': str(os.getpid())}
            proc = subprocess.Popen([sys.executable, '-I', '-B', str(GATE), sys.executable, str(program)],
                                    env=env, pass_fds=(child.fileno(), child_state, parent_read), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            child.close(); os.close(child_state); os.close(parent_read); parent.settimeout(5)
            try:
                self.assertEqual(parent.recv(1), b'R')
                self.assertFalse(marker.exists())
                if mode != 'eof':
                    parent.sendall(b'G')
                    time.sleep(.05)
                    self.assertFalse(marker.exists())  # parent still holds exclusive lock
                    if mode == 'cancel': os.pwrite(state, b'X', 0)
                parent.close(); fcntl.flock(state, fcntl.LOCK_UN)
                code = proc.wait(timeout=5)
                self.assertEqual(code == 0, mode == 'release')
                self.assertEqual(marker.exists(), mode == 'release')
            finally:
                parent.close(); os.close(parent_write); os.close(state)
                if proc.poll() is None: proc.kill(); proc.wait(timeout=5)

    def test_eof_cancels_before_target_execution(self): self.run_gate('eof')
    def test_release_executes_only_after_lock_is_released(self): self.run_gate('release')
    def test_cancellation_after_byte_before_unlock_blocks_target(self): self.run_gate('cancel')


if __name__ == '__main__': unittest.main()
