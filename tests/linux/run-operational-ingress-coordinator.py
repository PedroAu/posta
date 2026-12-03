"""Real FD32 stream into fixed coordinator; no production peer/ACK claim."""
import os
from pathlib import Path
import socket
import subprocess

left,right=socket.socketpair()
try:
    left.setblocking(False);right.setblocking(False)
    os.dup2(left.fileno(),32,inheritable=True)
    os.dup2(right.fileno(),33,inheritable=True)
    result=subprocess.run(['node',str(Path(__file__).resolve().parents[1]/'helpers/operational-ingress-coordinator-child.mjs')],pass_fds=(32,33),env={**os.environ,'NODE_ENV':'test'},timeout=60,check=False)
    raise SystemExit(result.returncode)
finally:
    left.close();right.close()
    os.close(32);os.close(33)
