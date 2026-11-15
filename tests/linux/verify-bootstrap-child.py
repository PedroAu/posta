#!/usr/bin/env python3
"""Disposable VM: closed bootstrap's real pin + actual synthetic Node child."""
import grp
import json
import os
from pathlib import Path
import pwd
import shutil
import signal
import subprocess
import time

assert os.geteuid() == 0
assert subprocess.run(['/usr/bin/systemd-detect-virt', '--vm'], capture_output=True).returncode == 0
assert Path('/run/posta-bootstrap-child-fixture-only').read_text().strip() == 'disposable-bootstrap-child-vm'
unit = 'posta-coordinator-supervisor.service'
source = Path('/opt/posta-supervisor'); state = Path('/var/lib/posta-supervisor')
runtime = Path('/run/posta-supervisor-lab'); unit_file = Path('/etc/systemd/system') / unit
child_group = Path('/sys/fs/cgroup/system.slice') / unit / 'posta-generation'

def call(*args, check=True): return subprocess.run(args, capture_output=True, text=True, check=check, timeout=15).stdout.strip()
def prop(name): return call('/usr/bin/systemctl', 'show', '--value', '-p', name, unit)
def wait(predicate, seconds=25):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        if predicate(): return
        time.sleep(.05)
    raise RuntimeError('fixture timeout')
def log(invocation): return call('/usr/bin/journalctl', '_SYSTEMD_INVOCATION_ID=' + invocation, '-o', 'cat', '--no-pager')
def reset():
    call('/usr/bin/systemctl', 'reset-failed', unit, check=False)
    marker = state / 'generation.dirty'; marker.unlink()
    # The fixture alone removes its synthetic detail between scenarios.
    (state / 'reconciliation.required').unlink(missing_ok=True)
    fd = os.open(state, os.O_RDONLY | os.O_DIRECTORY); os.fsync(fd); os.close(fd)

def start():
    call('/usr/bin/systemctl', 'start', '--no-block', unit)
    wait(lambda: (state / 'generation.dirty').exists() and child_group.exists() and prop('ActiveState') == 'activating')
    invocation = prop('InvocationID'); assert len(invocation) == 32
    wait(lambda: 'synthetic-child-observed admission=false ack=false' in log(invocation))
    main = int(prop('MainPID')); members = child_group.joinpath('cgroup.procs').read_text().splitlines()
    assert main > 1 and len(members) == 1 and int(members[0]) != main
    child = int(members[0]); assert f'0::/system.slice/{unit}/posta-generation' in Path('/proc', str(child), 'cgroup').read_text().splitlines()
    return invocation, main, child

assert not source.exists() and not state.exists() and not unit_file.exists() and not runtime.exists()
assert prop('LoadState') == 'not-found'
try:
    (source / 'lib').mkdir(parents=True, mode=0o755); os.chmod(source, 0o755)
    lab = source / 'lab'; lab.mkdir(mode=0o755)
    subprocess.run(['/usr/bin/tar', '--warning=no-unknown-keyword', '--no-same-owner', '-xf', '/tmp/posta-bootstrap-child-fixture.tar', '-C', str(lab)], check=True)
    os.symlink('/opt/posta-lab/node_modules', lab / 'node_modules')
    shutil.copyfile('/opt/posta-lab/node', lab / 'node'); os.chmod(lab / 'node', 0o755)
    for name in ('posta-supervisor-bootstrap.py', 'posta_generation_ledger.py', 'posta_experimental_generation.py', 'posta_supervisor_experimental_entry.py', 'posta_generation_child_gate.py'):
        shutil.copyfile('/tmp/' + name, source / 'lib' / name); os.chmod(source / 'lib' / name, 0o644 if name == 'posta_generation_child_gate.py' else 0o600)
    state.mkdir(mode=0o700); runtime.mkdir(mode=0o755)
    scratch = runtime / 'scratch'; scratch.mkdir(mode=0o700); os.chown(scratch, pwd.getpwnam('nobody').pw_uid, grp.getgrnam('nogroup').gr_gid)
    unit_file.write_text('''[Service]\nType=notify\nNotifyAccess=main\nTimeoutStartSec=40\nTimeoutStopSec=10\nExecStart=/usr/bin/python3 -I -B /opt/posta-supervisor/lib/posta_supervisor_experimental_entry.py\nEnvironment=NODE_ENV=test\nDelegate=yes\nKillMode=control-group\nRestart=no\nUMask=0077\nNoNewPrivileges=yes\nProtectSystem=strict\nProtectHome=yes\nPrivateTmp=yes\nPrivateDevices=yes\nReadWritePaths=-/var/lib/posta-supervisor -/run/posta-supervisor-lab\n''')
    call('/usr/bin/systemctl', 'daemon-reload')
    invocation, main, child = start()
    os.kill(main, signal.SIGUSR1)
    wait(lambda: prop('ActiveState') == 'failed' and prop('MainPID') == '0')
    assert 'synthetic-child-stopped admission=false ack=false' in log(invocation)
    assert (state / 'generation.dirty').exists() and not child_group.exists() and not Path('/proc', str(child)).exists()
    reset()
    invocation, main, child = start()
    os.kill(child, signal.SIGSTOP); os.kill(main, signal.SIGKILL)
    wait(lambda: prop('ActiveState') == 'failed' and prop('MainPID') == '0' and not Path('/proc', str(child)).exists())
    assert (state / 'generation.dirty').exists()
    call('/usr/bin/systemctl', 'reset-failed', unit, check=False)
    call('/usr/bin/systemctl', 'start', '--no-block', unit)
    wait(lambda: prop('ActiveState') == 'failed' and prop('MainPID') == '0')
    assert (state / 'generation.dirty').exists()
    reset()
    invocation, main, child = start()
    marker = state / 'generation.dirty'; replacement = state / 'replacement'
    replacement.write_bytes(marker.read_bytes()); replacement.chmod(0o600); os.replace(replacement, marker)
    wait(lambda: prop('ActiveState') == 'failed' and prop('MainPID') == '0' and not Path('/proc', str(child)).exists())
    assert marker.exists() and not child_group.exists()
    # Synthetic variant only: SIGTERM goes to main first; systemd still kills
    # remaining cgroup members on timeout. Production unit remains unchanged.
    reset()
    unit_file.write_text(unit_file.read_text().replace('KillMode=control-group', 'KillMode=mixed'))
    call('/usr/bin/systemctl', 'daemon-reload')
    invocation, main, child = start()
    call('/usr/bin/systemctl', 'stop', unit)
    wait(lambda: prop('MainPID') == '0' and not Path('/proc', str(child)).exists())
    assert 'synthetic-child-stopped admission=false ack=false' in log(invocation)
    assert marker.exists() and not child_group.exists()
    reset()
    # Earlier crash scenarios can leave only synthetic scratch files. Start
    # this scenario with an empty private directory to observe new work.
    shutil.rmtree(scratch); scratch.mkdir(mode=0o700)
    os.chown(scratch, pwd.getpwnam('nobody').pw_uid, grp.getgrnam('nogroup').gr_gid)
    with unit_file.open('a') as output: output.write('Environment=POSTA_TEST_HOLD_GATE=1\n')
    call('/usr/bin/systemctl', 'daemon-reload')
    call('/usr/bin/systemctl', 'start', '--no-block', unit)
    wait(lambda: marker.exists() and child_group.exists() and prop('ActiveState') == 'activating')
    invocation = prop('InvocationID'); assert len(invocation) == 32
    wait(lambda: 'synthetic-child-held admission=false ack=false' in log(invocation))
    assert not list(scratch.iterdir())
    call('/usr/bin/systemctl', 'stop', unit)
    wait(lambda: prop('MainPID') == '0')
    transcript = log(invocation)
    assert 'synthetic-gate-cancelled admission=false ack=false' in transcript
    assert 'synthetic-child-observed' not in transcript and not list(scratch.iterdir())
    assert marker.exists() and not child_group.exists()
    # Hold exactly after writing G, before unlocking the shared cancellation
    # state. The gate must not run Node when SIGTERM is processed here.
    reset()
    unit_file.write_text(unit_file.read_text().replace('POSTA_TEST_HOLD_GATE=1', 'POSTA_TEST_HOLD_AFTER_SEND=1'))
    call('/usr/bin/systemctl', 'daemon-reload')
    call('/usr/bin/systemctl', 'start', '--no-block', unit)
    wait(lambda: marker.exists() and child_group.exists() and prop('ActiveState') == 'activating')
    invocation = prop('InvocationID'); assert len(invocation) == 32
    wait(lambda: 'synthetic-release-held admission=false ack=false' in log(invocation))
    assert not list(scratch.iterdir())
    call('/usr/bin/systemctl', 'stop', unit)
    wait(lambda: prop('MainPID') == '0')
    transcript = log(invocation)
    assert 'synthetic-child-observed' not in transcript and not list(scratch.iterdir())
    assert marker.exists() and not child_group.exists()
    recorded = json.loads(call('/usr/bin/python3', '-I', '-B', str(source / 'lib/posta_generation_ledger.py'), '--inspect'))
    assert recorded == {'state': 'dirty', 'reconciliationRequired': True, 'reason': 'startup_failure', 'admission': False, 'ack': False}
    call('/usr/bin/systemctl', 'reset-failed', unit, check=False)
    call('/usr/bin/systemctl', 'start', '--no-block', unit)
    wait(lambda: prop('ActiveState') == 'failed' and prop('MainPID') == '0')
    assert not child_group.exists()
    assert json.loads(call('/usr/bin/python3', '-I', '-B', str(source / 'lib/posta_generation_ledger.py'), '--inspect')) == recorded
    # A killed supervisor cannot release a blocked gate into work.
    reset()
    call('/usr/bin/systemctl', 'reset-failed', unit, check=False)
    call('/usr/bin/systemctl', 'start', '--no-block', unit)
    wait(lambda: marker.exists() and child_group.exists() and prop('ActiveState') == 'activating')
    invocation = prop('InvocationID'); assert len(invocation) == 32
    wait(lambda: 'synthetic-release-held admission=false ack=false' in log(invocation))
    main = int(prop('MainPID')); members = child_group.joinpath('cgroup.procs').read_text().splitlines()
    assert len(members) == 1
    child = int(members[0]); os.kill(main, signal.SIGKILL)
    wait(lambda: prop('MainPID') == '0' and not Path('/proc', str(child)).exists())
    assert marker.exists() and not list(scratch.iterdir())
    crash_state = json.loads(call('/usr/bin/python3', '-I', '-B', str(source / 'lib/posta_generation_ledger.py'), '--inspect'))
    assert crash_state == {'state': 'dirty', 'reconciliationRequired': True, 'reason': None, 'admission': False, 'ack': False}
    reset()
    unit_file.write_text(unit_file.read_text().replace('KillMode=mixed', 'KillMode=control-group').replace('Environment=POSTA_TEST_HOLD_AFTER_SEND=1\n', ''))
    call('/usr/bin/systemctl', 'daemon-reload')
    invocation, main, child = start()
    call('/usr/bin/systemctl', 'stop', unit)
    wait(lambda: prop('MainPID') == '0' and not Path('/proc', str(child)).exists())
    transcript = log(invocation)
    drained = 'synthetic-child-stopped admission=false ack=false' in transcript
    failed_closed = 'experimental supervisor unavailable admission=false ack=false' in transcript
    assert drained != failed_closed
    assert marker.exists() and not child_group.exists()
    print(json.dumps({'synthetic_control_group_stop_drained': drained, 'synthetic_control_group_failed_closed': failed_closed, 'bootstrap_pin_and_node_child': True, 'stop_closed': True, 'crash_child_gone': True,
        'dirty_restart_refused': True, 'marker_replacement_child_gone': True,
        'synthetic_mixed_systemd_stop_drained': True, 'startup_gate_cancelled_before_work': True,
        'stop_during_release_blocked_work': True, 'supervisor_death_during_release_blocked_work': True,
        'reconciliation_record_restart_observed': True,
        'production_admission': False, 'ack': False}))
finally:
    call('/usr/bin/systemctl', 'stop', unit, check=False)
    call('/usr/bin/systemctl', 'reset-failed', unit, check=False)
    unit_file.unlink(missing_ok=True); call('/usr/bin/systemctl', 'daemon-reload')
    shutil.rmtree(source); shutil.rmtree(state); shutil.rmtree(runtime)
    assert prop('LoadState') == 'not-found' and not source.exists() and not state.exists() and not runtime.exists()
