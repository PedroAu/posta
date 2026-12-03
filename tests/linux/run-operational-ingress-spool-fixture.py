"""Run the test-only spool composition on an actual Unix socketpair."""
import os
from pathlib import Path
import socket
import subprocess


def main():
    left, right = socket.socketpair()
    try:
        left.setblocking(False)
        right.setblocking(False)
        os.dup2(left.fileno(), 32, inheritable=True)
        os.dup2(right.fileno(), 33, inheritable=True)
        child = Path(__file__).resolve().parents[1] / 'helpers/operational-ingress-spool-fixture-child.mjs'
        result = subprocess.run(['node', str(child)], pass_fds=(32, 33),
                                env={**os.environ, 'NODE_ENV': 'test'}, timeout=60, check=False)
        return result.returncode
    finally:
        left.close()
        right.close()
        os.close(32)
        os.close(33)


if __name__ == '__main__':
    raise SystemExit(main())
