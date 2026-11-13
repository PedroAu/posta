#!/usr/bin/env python3
"""Synthetic VM-only probe: retain an events fd across systemd cgroup teardown.

The result is observation only; it never authorizes a new generation or reads
or modifies production resources.
"""
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

assert sys.platform == 'linux' and os.geteuid() == 0
unit = 'posta-events-fixture-' + uuid.uuid4().hex + '.service'
base = Path(tempfile.mkdtemp(prefix='posta-events-fixture-', dir='/tmp'))
events = None
group_dir = None
worker = None

def run(*args, check=True):
    return subprocess.run(args, check=check, capture_output=True, text=True,
                          timeout=15, env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}).stdout.strip()

def wait_for(predicate):
    until = time.monotonic() + 20
    while time.monotonic() < until:
        if predicate(): return
        time.sleep(.05)
    raise RuntimeError('fixture timeout')

def props():
    value = run('/usr/bin/systemctl', 'show', '--all', '--property=MainPID,InvocationID,ControlGroup,ActiveState', unit)
    return dict(line.split('=', 1) for line in value.splitlines() if '=' in line)

try:
    child_code = "import os,sys,time; open(sys.argv[1],'w').write(str(os.getpid())); time.sleep(300)"
    guardian_code = "import subprocess,sys,time; subprocess.Popen([sys.executable,'-c',sys.argv[1],sys.argv[2]]); time.sleep(300)"
    marker = base / 'worker'
    run('/usr/bin/systemd-run', '--quiet', '--unit', unit, '--property=Type=exec',
        '--property=KillMode=control-group', '--property=Restart=no', sys.executable,
        '-c', guardian_code, child_code, str(marker))
    wait_for(lambda: marker.exists() and marker.read_text().strip().isdigit())
    worker = int(marker.read_text().strip())
    before = props()
    pid = int(before['MainPID'])
    group = before['ControlGroup']
    boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    assert before['ActiveState'] == 'active' and pid > 1 and worker > 1 and worker != pid
    assert re.fullmatch(r'[a-f0-9]{32}', before['InvocationID'])
    assert group == '/system.slice/' + unit
    assert f'0::{group}' in Path('/proc', str(worker), 'cgroup').read_text().splitlines()
    group_dir = Path('/sys/fs/cgroup') / group.lstrip('/')
    events_path = group_dir / 'cgroup.events'
    events = events_path.open('r')
    assert dict(line.split() for line in events.read().splitlines()).get('populated') == '1'
    os.kill(worker, signal.SIGSTOP)
    os.kill(pid, signal.SIGKILL)
    wait_for(lambda: props()['ActiveState'] in ('failed', 'inactive'))
    wait_for(lambda: not Path('/proc', str(worker)).exists())
    wait_for(lambda: not events_path.exists())
    after = props()
    assert after['MainPID'] == '0' and after['InvocationID'] == before['InvocationID']
    assert Path('/proc/sys/kernel/random/boot_id').read_text().strip() == boot
    try:
        events.seek(0)
        content = events.read()
        observed = {'read': 'ok', 'content': content.strip()}
    except OSError as exc:
        observed = {'read': 'error', 'errno': exc.errno}
    print(json.dumps({'unit_state': after['ActiveState'], 'worker_gone': True,
                      'path_removed': True, 'pinned_fd': observed,
                      'admission': False, 'ack': False}, sort_keys=True))
finally:
    if events is not None: events.close()
    run('/usr/bin/systemctl', 'stop', unit)
    run('/usr/bin/systemctl', 'reset-failed', unit)
    shutil.rmtree(base)
    assert not base.exists()
    if worker is not None: assert not Path('/proc', str(worker)).exists()
    if group_dir is not None: wait_for(lambda: not group_dir.exists())
    unit_status = run('/usr/bin/systemctl', 'show', '--all',
                      '--property=LoadState,ActiveState,MainPID', unit)
    state = dict(line.split('=', 1) for line in unit_status.splitlines() if '=' in line)
    assert state.get('LoadState') == 'not-found' and state.get('ActiveState') == 'inactive' and state.get('MainPID') == '0'
    print(json.dumps({'fixture_directory_absent': True, 'worker_absent': True,
                      'cgroup_absent': True, 'unit_not_found': True}, sort_keys=True))
