#!/usr/bin/env python3
"""Disposable container probe: kill a stopped process in its cgroup."""
import importlib.util
import os
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path

assert sys.platform == 'linux' and os.geteuid() == 0 and Path('/.dockerenv').exists()
assert os.environ.get('POSTA_DISPOSABLE_CGROUP_TEST') == '1'
spec = importlib.util.spec_from_file_location('supervisor', '/app/scripts/posta-supervisor-bootstrap.py')
supervisor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(supervisor)
child = Path('/sys/fs/cgroup') / ('posta-retirement-test-' + uuid.uuid4().hex)
child.mkdir()
proc = None
try:
    def join_group():
        (child / 'cgroup.procs').write_text('0')
    proc = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(300)'], preexec_fn=join_group)
    os.kill(proc.pid, signal.SIGSTOP)
    deadline = time.monotonic() + 5
    while '\nState:\tT' not in Path('/proc', str(proc.pid), 'status').read_text():
        assert time.monotonic() < deadline
        time.sleep(.01)
    assert 'populated 1' in (child / 'cgroup.events').read_text().splitlines()
    supervisor.CHILD_GROUP = child
    expected = ('synthetic',)
    supervisor.identity = lambda **_kwargs: expected
    assert supervisor._retire_child_group(expected) is True
    proc.wait(timeout=10)
    assert proc.returncode == -signal.SIGKILL
    assert 'populated 0' in (child / 'cgroup.events').read_text().splitlines()
    assert supervisor._retire_child_group(expected) is False
    print('stopped process killed; child cgroup empty; no admission or recovery asserted')
finally:
    if proc and proc.poll() is None:
        (child / 'cgroup.kill').write_text('1')
        proc.wait(timeout=10)
    child.rmdir()
