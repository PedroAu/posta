#!/usr/bin/env python3
"""Exercise the closed supervisor with a suspended member in a disposable container."""
import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

assert sys.platform == 'linux' and os.geteuid() == 0 and Path('/.dockerenv').exists()
assert os.environ.get('POSTA_DISPOSABLE_SYSTEMD_TEST') == '1'
unit = 'posta-coordinator-supervisor.service'
state = Path('/var/lib/posta-supervisor')
source = Path('/opt/posta-supervisor')
unit_file = Path('/etc/systemd/system') / unit
child = Path('/sys/fs/cgroup/system.slice') / unit / 'posta-generation'


def call(*args, check=True):
    return subprocess.run(args, capture_output=True, text=True, check=check, timeout=15).stdout.strip()


def prop(name):
    return call('/usr/bin/systemctl', 'show', '--value', '-p', name, unit)


def wait(predicate):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if predicate(): return
        time.sleep(.02)
    raise RuntimeError('fixture timeout')


assert not state.exists() and not source.exists() and not unit_file.exists()
assert prop('LoadState') == 'not-found'
process = None
main = None
try:
    (source / 'lib').mkdir(parents=True, mode=0o700)
    os.chmod(source, 0o700)
    state.mkdir(mode=0o700)
    for name in ('posta-supervisor-bootstrap.py', 'posta_generation_ledger.py'):
        shutil.copyfile('/app/scripts/' + name, source / 'lib' / name)
        os.chmod(source / 'lib' / name, 0o600)
    shutil.copyfile('/app/infra/aws/candidates/' + unit, unit_file)
    call('/usr/bin/systemctl', 'daemon-reload')
    call('/usr/bin/systemctl', 'start', '--no-block', unit)
    marker = state / 'generation.dirty'
    wait(lambda: marker.exists() and (child / 'cgroup.events').exists())
    main = int(prop('MainPID'))
    assert main > 1 and prop('ActiveState') == 'activating'
    os.kill(main, signal.SIGSTOP)
    wait(lambda: '\nState:\tT' in Path('/proc', str(main), 'status').read_text())
    def join():
        (child / 'cgroup.procs').write_text('0')
    code = ('import os,signal,subprocess,sys,time; '
            'p=subprocess.Popen([sys.executable,"-c","import os,signal,time; os.kill(os.getpid(),signal.SIGSTOP); time.sleep(300)"]); '
            'print(p.pid,flush=True); os.kill(os.getpid(),signal.SIGSTOP); time.sleep(300)')
    process = subprocess.Popen([sys.executable, '-c', code], preexec_fn=join, stdout=subprocess.PIPE, text=True)
    grandchild = int(process.stdout.readline().strip())
    wait(lambda: '\nState:\tT' in Path('/proc', str(process.pid), 'status').read_text())
    wait(lambda: '\nState:\tT' in Path('/proc', str(grandchild), 'status').read_text())
    assert 'populated 1' in (child / 'cgroup.events').read_text().splitlines()
    os.kill(main, signal.SIGCONT)
    process.wait(timeout=15)
    assert process.returncode == -signal.SIGKILL
    wait(lambda: not Path('/proc', str(grandchild), 'status').exists() or '\nState:\tZ' in Path('/proc', str(grandchild), 'status').read_text())
    wait(lambda: prop('ActiveState') == 'failed' and prop('MainPID') == '0')
    assert marker.exists() and not child.exists()
    call('/usr/bin/systemctl', 'reset-failed', unit)
    call('/usr/bin/systemctl', 'start', '--no-block', unit)
    wait(lambda: prop('ActiveState') == 'failed' and prop('MainPID') == '0')
    assert marker.exists()
    print('stopped process tree killed, generation remains dirty, restart refused, no admission')
finally:
    if main:
        try: os.kill(main, signal.SIGCONT)
        except ProcessLookupError: pass
    if process and process.poll() is None:
        process.kill()
        process.wait(timeout=10)
    call('/usr/bin/systemctl', 'stop', unit, check=False)
    call('/usr/bin/systemctl', 'reset-failed', unit, check=False)
    unit_file.unlink(missing_ok=True)
    call('/usr/bin/systemctl', 'daemon-reload')
    shutil.rmtree(source)
    shutil.rmtree(state)
    assert not source.exists() and not state.exists() and not unit_file.exists()
