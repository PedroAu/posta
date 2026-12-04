#!/usr/bin/env python3
"""Launch isolated synthetic Node driver with an inherited AF_UNIX socketpair."""
import os
import signal
import socket
import subprocess
import sys

def main():
    if sys.platform != 'linux' or not sys.argv[1:]:
        raise SystemExit('Linux and contact counts required')
    a, b = socket.socketpair()
    a.setblocking(False)
    b.setblocking(False)
    os.dup2(a.fileno(), 20, inheritable=True)
    os.dup2(b.fileno(), 21, inheritable=True)
    env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'}
    try:
        child = subprocess.Popen(['node', 'tests/bench/schedule-separated-http-workload.mjs', *sys.argv[1:]], pass_fds=(20, 21), env=env, start_new_session=True)
        os.close(20)
        os.close(21)
        a.close()
        b.close()
        try:
            return child.wait(timeout=360)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
            return 124
    finally:
        a.close()
        b.close()

if __name__ == '__main__':
    sys.exit(main())
