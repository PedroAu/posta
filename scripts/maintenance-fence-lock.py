"""Acquire a non-blocking flock on an inherited open-file description."""
import fcntl
import sys

fd = 3
mode = {"shared": fcntl.LOCK_SH, "exclusive": fcntl.LOCK_EX}.get(sys.argv[1] if len(sys.argv) == 2 else "")
if mode is None:
    sys.exit(2)
try:
    fcntl.flock(fd, mode | fcntl.LOCK_NB)
except OSError:
    sys.exit(1)
