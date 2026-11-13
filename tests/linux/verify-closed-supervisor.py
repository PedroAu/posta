#!/usr/bin/env python3
"""Disposable VM fixture for the always-closed supervisor candidate."""
import json
import os
import shutil
import signal
import subprocess
import time
from pathlib import Path

assert os.geteuid() == 0
unit = 'posta-coordinator-supervisor.service'
state = Path('/var/lib/posta-supervisor')
source = Path('/opt/posta-supervisor')
unit_file = Path('/etc/systemd/system') / unit

def call(*args, check=True):
    return subprocess.run(args, capture_output=True, text=True, check=check, timeout=15).stdout.strip()

def prop(name):
    return call('/usr/bin/systemctl', 'show', '--value', '-p', name, unit)

def wait(predicate, seconds=20):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        if predicate(): return
        time.sleep(.05)
    raise RuntimeError('fixture timeout')

assert not state.exists() and not source.exists() and not unit_file.exists()
assert prop('LoadState') == 'not-found'
try:
    source.mkdir(mode=0o700)
    (source / 'lib').mkdir(mode=0o700)
    state.mkdir(mode=0o700)
    for name in ('posta-supervisor-bootstrap.py', 'posta_generation_ledger.py'):
        shutil.copyfile('/tmp/' + name, source / 'lib' / name)
        os.chmod(source / 'lib' / name, 0o600)
    shutil.copyfile('/tmp/posta-coordinator-supervisor.service', unit_file)
    call('/usr/bin/systemctl', 'daemon-reload')
    call('/usr/bin/systemctl', 'start', '--no-block', unit)
    marker = state / 'generation.dirty'
    wait(lambda: marker.exists() and prop('ActiveState') == 'activating')
    main = int(prop('MainPID'))
    invocation = prop('InvocationID')
    assert main > 1 and prop('Restart') == 'no'
    child = Path('/sys/fs/cgroup/system.slice') / unit / 'posta-generation'
    wait(lambda: (child / 'cgroup.events').exists())
    assert 'populated 0' in (child / 'cgroup.events').read_text().splitlines()
    call('/usr/bin/systemctl', 'stop', unit)
    wait(lambda: prop('ActiveState') in ('inactive', 'failed'))
    assert prop('MainPID') == '0' and marker.exists() and not child.exists()
    log = call('/usr/bin/journalctl', '_SYSTEMD_INVOCATION_ID=' + invocation, '-o', 'cat', '--no-pager')
    assert '"stopped": true' in log
    call('/usr/bin/systemctl', 'reset-failed', unit, check=False)
    call('/usr/bin/systemctl', 'start', '--no-block', unit)
    wait(lambda: prop('ActiveState') == 'failed')
    assert prop('MainPID') == '0' and marker.exists() and not child.exists()
    # Reset only the explicitly synthetic marker to exercise a fresh crash.
    marker.unlink()
    directory_fd = os.open(state, os.O_RDONLY | os.O_DIRECTORY)
    try: os.fsync(directory_fd)
    finally: os.close(directory_fd)
    call('/usr/bin/systemctl', 'reset-failed', unit, check=False)
    call('/usr/bin/systemctl', 'start', '--no-block', unit)
    wait(lambda: marker.exists() and (child / 'cgroup.events').exists())
    main = int(prop('MainPID')); assert main > 1
    os.kill(main, signal.SIGKILL)
    wait(lambda: prop('ActiveState') == 'failed' and prop('MainPID') == '0')
    assert marker.exists()
    call('/usr/bin/systemctl', 'reset-failed', unit, check=False)
    call('/usr/bin/systemctl', 'start', '--no-block', unit)
    wait(lambda: prop('ActiveState') == 'failed')
    assert marker.exists() and prop('MainPID') == '0'
    marker.unlink()
    directory_fd = os.open(state, os.O_RDONLY | os.O_DIRECTORY)
    try: os.fsync(directory_fd)
    finally: os.close(directory_fd)
    call('/usr/bin/systemctl', 'reset-failed', unit, check=False)
    call('/usr/bin/systemctl', 'start', '--no-block', unit)
    wait(lambda: marker.exists() and (child / 'cgroup.events').exists())
    wait(lambda: prop('ActiveState') == 'failed' and prop('MainPID') == '0', seconds=45)
    assert marker.exists() and not child.exists() and prop('Result') == 'timeout'
    print(json.dumps({'activating_without_ready': True, 'stop_closed': True,
                      'dirty_restart_refused': True, 'sigkill_preserved_dirty': True,
                      'timeout_closed': True, 'admission': False, 'ack': False}))
finally:
    call('/usr/bin/systemctl', 'stop', unit, check=False)
    call('/usr/bin/systemctl', 'reset-failed', unit, check=False)
    unit_file.unlink(missing_ok=True)
    call('/usr/bin/systemctl', 'daemon-reload')
    shutil.rmtree(source)
    shutil.rmtree(state)
    assert not source.exists() and not state.exists() and not unit_file.exists()
    assert prop('LoadState') == 'not-found'
