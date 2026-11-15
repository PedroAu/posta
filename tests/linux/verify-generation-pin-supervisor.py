#!/usr/bin/env python3
"""Disposable VM only: closed supervisor must fail on record replacement."""
import os
from pathlib import Path
import shutil
import subprocess
import time

assert os.geteuid() == 0
assert subprocess.run(['/usr/bin/systemd-detect-virt', '--vm'], capture_output=True).returncode == 0
assert Path('/run/posta-pin-fixture-only').read_text().strip() == 'disposable-pin-vm'
unit = 'posta-coordinator-supervisor.service'
state = Path('/var/lib/posta-supervisor')
source = Path('/opt/posta-supervisor')
unit_file = Path('/etc/systemd/system') / unit

def call(*args, check=True):
    return subprocess.run(args, capture_output=True, text=True, check=check, timeout=15).stdout.strip()

def prop(name): return call('/usr/bin/systemctl', 'show', '--value', '-p', name, unit)

def wait(predicate, seconds=20):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate(): return
        time.sleep(.05)
    raise RuntimeError('fixture timeout')

assert not state.exists() and not source.exists() and not unit_file.exists()
assert prop('LoadState') == 'not-found'
try:
    (source / 'lib').mkdir(parents=True, mode=0o700)
    os.chmod(source, 0o700); state.mkdir(mode=0o700)
    for name in ('posta-supervisor-bootstrap.py', 'posta_generation_ledger.py'):
        shutil.copyfile('/tmp/' + name, source / 'lib' / name); os.chmod(source / 'lib' / name, 0o600)
    shutil.copyfile('/tmp/' + unit, unit_file)
    call('/usr/bin/systemctl', 'daemon-reload')
    call('/usr/bin/systemctl', 'start', '--no-block', unit)
    marker = state / 'generation.dirty'
    group = Path('/sys/fs/cgroup/system.slice') / unit / 'posta-generation'
    wait(lambda: marker.exists() and group.exists() and prop('ActiveState') == 'activating')
    # The replacement has identical contents but a different inode.
    replacement = state / 'replacement'
    replacement.write_bytes(marker.read_bytes()); replacement.chmod(0o600)
    os.replace(replacement, marker)
    wait(lambda: prop('ActiveState') == 'failed' and prop('MainPID') == '0')
    assert marker.exists() and not group.exists()
    print('record replacement detected; supervisor closed; dirty preserved; no admission or ACK')
finally:
    call('/usr/bin/systemctl', 'stop', unit, check=False)
    call('/usr/bin/systemctl', 'reset-failed', unit, check=False)
    unit_file.unlink(missing_ok=True)
    call('/usr/bin/systemctl', 'daemon-reload')
    shutil.rmtree(source); shutil.rmtree(state)
    assert prop('LoadState') == 'not-found' and not source.exists() and not state.exists()
