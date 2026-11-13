#!/usr/bin/env python3
"""Synthetic VM-only probe of a supervisor-owned delegated child cgroup.

This is a kernel/systemd observation; it does not control a Posta generation,
isolate a database or authorize admission.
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
unit = 'posta-delegate-fixture-' + uuid.uuid4().hex + '.service'
base = Path(tempfile.mkdtemp(prefix='posta-delegate-fixture-', dir='/tmp'))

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

supervisor = r'''import os,pathlib,subprocess,sys,time
base=pathlib.Path(sys.argv[1])
group=next(line[3:] for line in pathlib.Path('/proc/self/cgroup').read_text().splitlines() if line.startswith('0::'))
child=pathlib.Path('/sys/fs/cgroup') / group.lstrip('/') / 'posta-fixture-child'
child.mkdir()
def join_child():
    (child/'cgroup.procs').write_text('0')
p=subprocess.Popen([sys.executable,'-c','import os,sys,time;open(sys.argv[1],"w").write(str(os.getpid()));time.sleep(300)',str(base/'worker')], preexec_fn=join_child)
p.wait()
(base/'reaped').touch()
while not (base/'stop').exists(): time.sleep(.05)
child.rmdir()
'''

try:
    run('/usr/bin/systemd-run', '--quiet', '--unit', unit, '--property=Type=exec',
        '--property=Delegate=yes', '--property=KillMode=control-group', '--property=Restart=no',
        sys.executable, '-c', supervisor, str(base))
    marker = base / 'worker'
    wait_for(lambda: marker.exists() and marker.read_text().strip().isdigit())
    worker = int(marker.read_text().strip())
    before = props()
    pid = int(before['MainPID'])
    group = before['ControlGroup']
    boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    assert before['ActiveState'] == 'active' and pid > 1 and worker > 1 and worker != pid
    assert re.fullmatch(r'[a-f0-9]{32}', before['InvocationID'])
    assert group == '/system.slice/' + unit
    child_group = group + '/posta-fixture-child'
    assert f'0::{child_group}' in Path('/proc', str(worker), 'cgroup').read_text().splitlines()
    child = Path('/sys/fs/cgroup') / child_group.lstrip('/')
    event_file = child / 'cgroup.events'
    def event_values():
        return dict(line.split() for line in event_file.read_text().splitlines())
    assert event_values().get('populated') == '1'
    os.kill(worker, signal.SIGSTOP)
    os.kill(worker, signal.SIGKILL)
    wait_for(lambda: (base / 'reaped').exists())
    wait_for(lambda: event_values().get('populated') == '0')
    after = props()
    assert after['ActiveState'] == 'active' and after['MainPID'] == before['MainPID']
    assert after['InvocationID'] == before['InvocationID'] and event_file.exists()
    assert Path('/proc/sys/kernel/random/boot_id').read_text().strip() == boot
    print(json.dumps({'supervisor_alive': True, 'child_group_present': True,
                      'child_populated': 0, 'admission': False, 'ack': False}, sort_keys=True))
    (base / 'stop').touch()
    wait_for(lambda: props()['ActiveState'] in ('failed', 'inactive'))
finally:
    run('/usr/bin/systemctl', 'stop', unit, check=False)
    run('/usr/bin/systemctl', 'reset-failed', unit, check=False)
    shutil.rmtree(base, ignore_errors=True)
