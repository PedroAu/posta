#!/usr/bin/env python3
"""Run the fixed synthetic supervisor under systemd in a disposable VM."""
import json
import grp
import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

assert sys.platform == 'linux' and os.geteuid() == 0
assert len(sys.argv) in (2, 3) and Path(sys.argv[1]).resolve() == Path('/tmp/posta-fixture-delegated-supervisor.py')
assert len(sys.argv) == 2 or sys.argv[2] == '--crash'
crash = len(sys.argv) == 3
ident = uuid.uuid4().hex
base = Path('/tmp/posta-owned-fixture-' + ident)
unit = 'posta-owned-fixture-' + ident + '.service'
base.mkdir(mode=0o700)
os.chown(base, 0, grp.getgrnam('nogroup').gr_gid); os.chmod(base, 0o750)
job = None
try:
    job = subprocess.Popen(['/usr/bin/systemd-run', '--quiet', '--wait', '--pipe', '--collect', '--unit', unit,
        '--property=Type=exec', '--property=Delegate=yes', '--property=KillMode=control-group',
        '--property=Restart=no', sys.executable, sys.argv[1], str(base), unit],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    ready = json.loads(job.stdout.readline())
    assert ready['ready'] is True and ready['admission'] is False and ready['ack'] is False
    worker = ready['worker']
    # Suspend the actual SQLite worker, not its runuser parent.
    os.kill(worker, signal.SIGSTOP)
    if crash:
        main_pid = int(subprocess.run(['/usr/bin/systemctl', 'show', '--property=MainPID', '--value', unit],
                            check=True, capture_output=True, text=True, timeout=10).stdout.strip())
        assert main_pid > 1
        os.kill(main_pid, signal.SIGKILL)
        assert job.wait(timeout=20) != 0
        deadline = time.monotonic() + 10
        while Path('/proc', str(worker)).exists() and time.monotonic() < deadline: time.sleep(.05)
        assert not Path('/proc', str(worker)).exists()
        assert subprocess.run(['/usr/bin/mountpoint', '-q', str(base / 'visible' / 'main.sqlite')], check=False).returncode == 0
        assert (base / 'generation.dirty').is_file()
        # Reuse the same fixture identity and retain stale mounts. The dirty
        # marker must refuse the new invocation before it can touch them.
        subprocess.run(['/usr/bin/systemctl', 'reset-failed', unit], check=False, capture_output=True, timeout=10)
        again = subprocess.run(['/usr/bin/systemd-run', '--quiet', '--wait', '--pipe', '--collect', '--unit', unit,
            '--property=Type=exec', '--property=Delegate=yes', '--property=KillMode=control-group',
            '--property=Restart=no', sys.executable, sys.argv[1], str(base), unit],
            input='', capture_output=True, text=True, timeout=20)
        assert again.returncode != 0 and 'FileExistsError' in again.stderr
        assert subprocess.run(['/usr/bin/mountpoint', '-q', str(base / 'visible' / 'main.sqlite')], check=False).returncode == 0
        assert (base / 'generation.dirty').is_file()
        print(json.dumps({'supervisor_killed': True, 'worker_gone': True, 'mounts_require_manual_cleanup': True,
                          'restart_refused_dirty': True, 'admission': False, 'ack': False}))
    else:
        job.stdin.write('STOP\n'); job.stdin.flush()
        result = json.loads(job.stdout.readline())
        assert result == {'stopped': True, 'group_empty': True, 'mounts_removed': True, 'admission': False, 'ack': False}
        assert job.wait(timeout=20) == 0
        assert not Path('/proc', str(worker)).exists()
        with sqlite3.connect(base / 'source' / 'main.sqlite') as db:
            assert db.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
            assert db.execute('SELECT COUNT(*) FROM fixture').fetchone()[0] == 2
        print(json.dumps({'group_empty_before_unmount': True, 'integrity_ok': True, 'admission': False, 'ack': False}))
finally:
    stopped = subprocess.run(['/usr/bin/systemctl', 'stop', unit], check=False, capture_output=True, timeout=15)
    if stopped.returncode:
        # --collect may already have unloaded the completed transient unit.
        state = subprocess.run(['/usr/bin/systemctl', 'show', '--property=LoadState', '--value', unit],
                               check=True, capture_output=True, text=True, timeout=10).stdout.strip()
        assert state == 'not-found' and job is not None and job.poll() is not None
    if job and job.poll() is None: job.kill(); job.wait(timeout=10)
    events = Path('/sys/fs/cgroup/system.slice') / unit / 'cgroup.events'
    if events.exists():
        assert dict(line.split() for line in events.read_text().splitlines()).get('populated') == '0'
    for suffix in ('-shm', '-wal', ''):
        path = base / 'visible' / ('main.sqlite' + suffix)
        subprocess.run(['/usr/bin/umount', str(path)], check=False, capture_output=True, timeout=10)
    shutil.rmtree(base)
    subprocess.run(['/usr/bin/systemctl', 'reset-failed', unit], check=False, capture_output=True, timeout=10)
