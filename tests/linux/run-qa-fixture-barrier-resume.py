"""Functional refusal cases; no direct writes to checkpoint or replay markers."""
import importlib.util
import json
import os
from pathlib import Path
import select
import shutil
import signal
import socket
import subprocess

base = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('qa_bound_observations', base / 'run-qa-ingress-bound-recovery-crash.py')
observations = importlib.util.module_from_spec(spec)
spec.loader.exec_module(observations)
writer_child = base.parent / 'helpers/ingress-fixture-barrier-resume-child.mjs'
qa_child = base.parent / 'helpers/qa-fixture-barrier-resume-child.mjs'
results = []
for scenario in ('await-fence', 'wrapper', 'foreign-connection', 'main-unavailable'):
    left, right = socket.socketpair()
    writer = None
    directory = None
    try:
        left.setblocking(False); right.setblocking(False)
        os.dup2(left.fileno(), 32, inheritable=True)
        os.dup2(right.fileno(), 33, inheritable=True)
        env = {**os.environ, 'NODE_ENV': 'test', 'POSTA_FIXTURE_SCENARIO': 'success'}
        writer = subprocess.Popen(['node', str(writer_child), 'write'], pass_fds=(32, 33), env=env,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        assert select.select([writer.stdout], [], [], 30)[0]
        info = json.loads(writer.stdout.readline())
        directory = Path(info['directory']).resolve()
        assert directory.name.startswith('posta-async-coordinator-')
        assert info['point'] == 'before-spool-reserve'
        os.kill(writer.pid, signal.SIGKILL); writer.communicate(timeout=10)
        assert writer.returncode == -signal.SIGKILL
        before = observations.snapshot(directory)
        result = subprocess.run(['node', str(qa_child), json.dumps(info), scenario], env=env,
                                capture_output=True, text=True, timeout=30)
        assert result.returncode == 0, result.stderr
        assert observations.snapshot(directory) == before
        results.append(json.loads(result.stdout))
    finally:
        if writer is not None and writer.poll() is None:
            writer.kill(); writer.communicate(timeout=10)
        left.close(); right.close(); os.close(32); os.close(33)
        if directory is not None and directory.name.startswith('posta-async-coordinator-'):
            shutil.rmtree(directory)
print(json.dumps({'passed': True, 'cases': results, 'allSelectedRowsUnchanged': True}))
