"""Kill the staged-ingress process between main commit and spool update and check the persistent barrier."""
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys


def main():
    child = Path(__file__).resolve().parents[1] / 'helpers/ingress-fixture-barrier-resume-child.mjs'
    left, right = socket.socketpair()
    process = None
    directory = None
    try:
        left.setblocking(False)
        right.setblocking(False)
        os.dup2(left.fileno(), 32, inheritable=True)
        os.dup2(right.fileno(), 33, inheritable=True)
        env = {**os.environ, 'NODE_ENV': 'test'}
        process = subprocess.Popen(['node', str(child), 'write'], pass_fds=(32, 33), env=env,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        import select
        if not select.select([process.stdout], [], [], 30)[0]:
            raise RuntimeError('writer did not confirm fixture persistence')
        info = json.loads(process.stdout.readline())
        directory = info['directory']
        if not Path(directory).name.startswith('posta-async-coordinator-') or info['point'] != 'before-spool-reserve':
            raise RuntimeError('unexpected fixture marker')
        os.kill(process.pid, signal.SIGKILL)
        _, stderr = process.communicate(timeout=10)
        if process.returncode != -signal.SIGKILL:
            raise RuntimeError('writer was not killed')
        if os.environ.get('POSTA_FIXTURE_SCENARIO') == 'tamper-marker':
            with sqlite3.connect(str(Path(directory) / 'main.sqlite')) as db:
                db.execute("UPDATE intake_replay_applied SET payload_digest=zeroblob(32)")
        result = subprocess.run(['node', str(child), 'reopen', json.dumps(info)], env=env,
                                capture_output=True, text=True, timeout=60)
        if result.returncode != 0:
            sys.stderr.write(result.stderr)
            return result.returncode
        print(result.stdout.strip())
        return 0
    finally:
        if process is not None and process.poll() is None:
            process.kill()
            process.communicate()
        left.close(); right.close()
        os.close(32); os.close(33)
        if directory and Path(directory).name.startswith('posta-async-coordinator-'):
            shutil.rmtree(directory, ignore_errors=True)


if __name__ == '__main__':
    raise SystemExit(main())
