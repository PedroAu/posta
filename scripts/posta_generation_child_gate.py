#!/usr/bin/env python3
"""Synthetic child gate: ordered cancellation before Node execution."""
import fcntl
import os
import select
import socket
import sys
import time

if os.environ.get('NODE_ENV') != 'test' or len(sys.argv) != 3 or not all(os.path.isabs(value) for value in sys.argv[1:]):
    raise SystemExit(1)
raw, state_raw = os.environ.get('POSTA_FIXTURE_GATE_FD', ''), os.environ.get('POSTA_FIXTURE_STATE_FD', '')
parent_raw, parent_pid_raw = os.environ.get('POSTA_FIXTURE_PARENT_FD', ''), os.environ.get('POSTA_FIXTURE_PARENT_PID', '')
if (not raw.isascii() or not raw.isdecimal() or not state_raw.isascii() or not state_raw.isdecimal()
        or not parent_raw.isascii() or not parent_raw.isdecimal() or not parent_pid_raw.isascii() or not parent_pid_raw.isdecimal()
        or min(int(raw), int(state_raw), int(parent_raw)) < 3 or len({raw, state_raw, parent_raw}) != 3):
    raise SystemExit(1)
fd, state_fd, parent_fd = int(raw), int(state_raw), int(parent_raw)
parent_pid = int(parent_pid_raw)
if fcntl.fcntl(state_fd, fcntl.F_GETFL) & os.O_ACCMODE != os.O_RDONLY or os.fstat(state_fd).st_mode & 0o222: raise SystemExit(1)
with socket.socket(fileno=fd) as gate:
    gate.settimeout(10)
    gate.sendall(b'R')
    if gate.recv(1) != b'G': raise SystemExit(1)
# The supervisor holds an independent exclusive open-file-description lock
# until it has finished release. Child's FD is read-only. The single-byte state
# orders a completed cancellation write against this read, not an OS signal's
# arrival time and not any work that has already been admitted.
poll = select.poll(); poll.register(parent_fd, select.POLLIN)
deadline = time.monotonic() + 10
while True:
    if os.getppid() != parent_pid or poll.poll(0) or time.monotonic() >= deadline: raise SystemExit(1)
    try:
        fcntl.flock(state_fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        break
    except BlockingIOError: time.sleep(.02)
try:
    if os.getppid() != parent_pid or poll.poll(0) or os.pread(state_fd, 1, 0) != b'G' or poll.poll(0): raise SystemExit(1)
finally:
    fcntl.flock(state_fd, fcntl.LOCK_UN)
    os.close(state_fd)
    os.close(parent_fd)
env = {'PATH': '/usr/bin:/bin', 'NODE_ENV': 'test', 'TMPDIR': os.environ['TMPDIR'],
       'NODE_CHANNEL_FD': os.environ['NODE_CHANNEL_FD'], 'NODE_CHANNEL_SERIALIZATION_MODE': 'json'}
os.execve(sys.argv[1], [sys.argv[1], sys.argv[2]], env)
