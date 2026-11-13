"""TEST ONLY: kernel-lock semantics, not an operational fencing authority."""
import fcntl
import os
import sys
import time


def main():
    command, path = sys.argv[1:3]
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags, 0o600)
    if command in ("hold-shared", "hold-exclusive", "exec-shared"):
        kind = fcntl.LOCK_EX if command == "hold-exclusive" else fcntl.LOCK_SH
        fcntl.flock(fd, kind | fcntl.LOCK_NB)
        if command == "exec-shared":
            os.set_inheritable(fd, True)
            os.execv(sys.executable, [sys.executable, __file__, "inherited", str(fd)])
        print("ready", flush=True)
        while True:
            time.sleep(60)
    if command == "probe-exclusive":
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 2
        return 0
    return 3


if __name__ == "__main__":
    if sys.argv[1] == "inherited":
        os.fstat(int(sys.argv[2]))
        print("ready", flush=True)
        while True:
            time.sleep(60)
    sys.exit(main())
