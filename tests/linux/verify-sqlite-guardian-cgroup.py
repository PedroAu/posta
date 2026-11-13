#!/usr/bin/env python3
"""Disposable VM only: guardian death kills a suspended SQLite worker.

This tests one ordering, not authority, exclusive access or production fencing.
"""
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
base = Path(tempfile.mkdtemp(prefix='posta-guard-cgroup-', dir='/tmp'))
source, visible = base / 'source', base / 'visible'
unit = 'posta-guard-fixture-' + uuid.uuid4().hex + '.service'
gid = grp.getgrnam('nogroup').gr_gid
mounted = []

def run(*args, check=True):
    return subprocess.run(args, check=check, capture_output=True, text=True, timeout=15).stdout.strip()

def wait_for(predicate, seconds=20):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if predicate(): return
        time.sleep(0.05)
    raise RuntimeError('fixture timed out')

guardian = r'''import os,sqlite3,subprocess,sys,time
db,visible,base=sys.argv[1:]
c=sqlite3.connect(db); assert c.execute('PRAGMA journal_mode=WAL').fetchone()[0]=='wal'
c.execute("INSERT INTO fixture VALUES ('guardian')"); c.commit()
open(base+'/ready','w').close()
while not os.path.exists(base+'/launch'): time.sleep(.05)
code="import os,sqlite3,sys,time; c=sqlite3.connect(sys.argv[1]); c.execute(\"INSERT INTO fixture VALUES ('worker')\"); c.commit(); open(sys.argv[2],'w').write(str(os.getpid())); time.sleep(300)"
p=subprocess.Popen(['/usr/sbin/runuser','-u','nobody','--',sys.executable,'-c',code,visible,base+'/runtime/worker'])
p.wait(); c.close()
'''

try:
    os.chown(base, 0, gid); os.chmod(base, 0o750)
    runtime = base / 'runtime'; runtime.mkdir(mode=0o770); os.chown(runtime, 0, gid); os.chmod(runtime, 0o770)
    source.mkdir(mode=0o700); visible.mkdir(mode=0o750); os.chown(visible, 0, gid)
    db, exposed = source / 'main.sqlite', visible / 'main.sqlite'
    c = sqlite3.connect(db); c.execute('CREATE TABLE fixture(marker TEXT NOT NULL)'); c.commit(); c.close()
    os.chown(db, 0, gid); os.chmod(db, 0o660)
    run('/usr/bin/systemd-run', '--quiet', '--unit', unit, '--property=Type=exec',
        '--property=KillMode=control-group', '--property=Restart=no', '--property=TimeoutStopSec=3s',
        sys.executable, '-c', guardian, str(db), str(exposed), str(base))
    wait_for(lambda: (base / 'ready').exists())
    for suffix in ('', '-wal', '-shm'):
        src, dst = Path(str(db) + suffix), Path(str(exposed) + suffix)
        os.chown(src, 0, gid); os.chmod(src, 0o660); dst.touch(exist_ok=False)
        run('/usr/bin/mount', '--bind', str(src), str(dst)); mounted.append(dst)
    os.chmod(visible, 0o550)
    (base / 'launch').touch()
    wait_for(lambda: (runtime / 'worker').exists() and (runtime / 'worker').read_text().strip().isdigit())
    worker = int((runtime / 'worker').read_text().strip())
    guardian_pid = int(run('/usr/bin/systemctl', 'show', unit, '--property=MainPID', '--value'))
    cgroup = run('/usr/bin/systemctl', 'show', unit, '--property=ControlGroup', '--value')
    assert worker > 1 and guardian_pid > 1 and worker != guardian_pid
    assert cgroup.startswith('/system.slice/' + unit)
    assert f'0::{cgroup}' in Path('/proc', str(worker), 'cgroup').read_text().splitlines()
    os.kill(worker, signal.SIGSTOP)
    os.kill(guardian_pid, signal.SIGKILL)
    wait_for(lambda: run('/usr/bin/systemctl', 'show', unit, '--property=ActiveState', '--value') in ('failed', 'inactive'))
    wait_for(lambda: not Path('/proc', str(worker)).exists())
    group_events = Path('/sys/fs/cgroup') / cgroup.lstrip('/') / 'cgroup.events'
    def cgroup_empty():
        try:
            events = dict(line.split() for line in group_events.read_text().splitlines())
            return events.get('populated') == '0'
        except FileNotFoundError:
            return True
    wait_for(cgroup_empty)
    assert run('/usr/bin/systemctl', 'show', unit, '--property=MainPID', '--value') == '0'
    # Retire all old mounts before a new SQLite generation can open the source.
    for target in reversed(mounted): run('/usr/bin/umount', str(target))
    mounted.clear()
    check = sqlite3.connect(db)
    try:
        assert check.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
        assert check.execute('SELECT COUNT(*) FROM fixture').fetchone()[0] == 2
        check.execute("INSERT INTO fixture VALUES ('new-generation')"); check.commit()
    finally: check.close()
    reopened = sqlite3.connect(db)
    try: assert reopened.execute('SELECT COUNT(*) FROM fixture').fetchone()[0] == 3
    finally: reopened.close()
    print('guardian_sigkill; suspended_worker_gone; cgroup_empty; old_mounts_removed; source_integrity_ok; new_generation_commit_visible')
finally:
    run('/usr/bin/systemctl', 'stop', unit, check=False)
    for target in reversed(mounted): run('/usr/bin/umount', str(target), check=False)
    shutil.rmtree(base, ignore_errors=True)
