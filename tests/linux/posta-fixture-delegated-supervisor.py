#!/usr/bin/env python3
"""Disposable VM supervisor: one synthetic SQLite generation, never admission.

Run only as the main process of a delegated posta-owned-fixture systemd unit.
Loss of this process does not prove clean-up; recovery must remain closed.
"""
import grp
import json
import os
import re
import signal
import sqlite3
import subprocess
import sys
import time
from pathlib import Path


def require(ok):
    if not ok:
        raise RuntimeError('fixture supervisor unavailable')


def run(*args):
    return subprocess.run(args, check=True, capture_output=True, text=True, timeout=10,
                          env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}).stdout.strip()


def main():
    require(sys.platform == 'linux' and os.geteuid() == 0 and len(sys.argv) == 3)
    base = Path(sys.argv[1]); unit = sys.argv[2]
    require(re.fullmatch(r'/tmp/posta-owned-fixture-[0-9a-f]{32}', str(base)) is not None)
    require(re.fullmatch(r'posta-owned-fixture-[0-9a-f]{32}\.service', unit) is not None)
    require(unit == base.name + '.service')
    gid = grp.getgrnam('nogroup').gr_gid
    require(base.is_dir() and base.resolve() == base and base.stat().st_uid == 0 and base.stat().st_gid == gid and base.stat().st_mode & 0o777 == 0o750)
    props = run('/usr/bin/systemctl', 'show', '--all', '--property=MainPID,ControlGroup,InvocationID,ActiveState,Delegate,Restart', unit)
    props = dict(line.split('=', 1) for line in props.splitlines() if '=' in line)
    group = '/system.slice/' + unit
    require(props.get('MainPID') == str(os.getpid()) and props.get('ControlGroup') == group and props.get('Delegate') == 'yes' and props.get('Restart') == 'no' and props.get('ActiveState') in ('active', 'activating') and re.fullmatch(r'[0-9a-f]{32}', props.get('InvocationID', '')) is not None)
    # Persist a dirty-generation record before opening SQLite or creating any
    # mounts. A subsequent invocation must refuse, including after SIGKILL.
    # Only the disposable VM harness removes its whole synthetic directory.
    # This local record is not independent of a host restore and is not a fence.
    marker = base / 'generation.dirty'
    marker_fd = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        record = json.dumps({'unit': unit, 'invocation': props['InvocationID'],
                             'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip()},
                            sort_keys=True).encode('ascii')
        written = os.write(marker_fd, record)
        require(written == len(record))
        os.fsync(marker_fd)
    finally:
        os.close(marker_fd)
    dir_fd = os.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(dir_fd)
    finally:
        os.close(dir_fd)
    child = Path('/sys/fs/cgroup') / group.lstrip('/') / 'posta-worker'
    source = base / 'source'; visible = base / 'visible'; runtime = base / 'runtime'
    for directory, mode in ((source, 0o700), (visible, 0o750), (runtime, 0o777)):
        directory.mkdir(mode=mode); os.chmod(directory, mode)
    os.chown(visible, 0, gid)
    db = source / 'main.sqlite'; exposed = visible / 'main.sqlite'
    sentinel = sqlite3.connect(db)
    mounts = []; proc = None; child_created = False
    try:
        sentinel.execute('CREATE TABLE fixture(marker TEXT NOT NULL)')
        sentinel.commit()
        require(sentinel.execute('PRAGMA journal_mode=WAL').fetchone()[0] == 'wal')
        sentinel.execute("INSERT INTO fixture VALUES ('sentinel')"); sentinel.commit()
        child.mkdir(); child_created = True
        for suffix in ('', '-wal', '-shm'):
            src, dst = Path(str(db) + suffix), Path(str(exposed) + suffix)
            os.chown(src, 0, gid); os.chmod(src, 0o660); dst.touch(exist_ok=False)
            run('/usr/bin/mount', '--bind', str(src), str(dst)); mounts.append(dst)
        os.chmod(visible, 0o550)
        def join_child():
            (child / 'cgroup.procs').write_text('0')
        code = "import os,sqlite3,sys,time;c=sqlite3.connect(sys.argv[1]);c.execute(\"INSERT INTO fixture VALUES ('worker')\");c.commit();open(sys.argv[2],'w').write(str(os.getpid()));time.sleep(300)"
        proc = subprocess.Popen(['/usr/sbin/runuser', '-u', 'nobody', '--', sys.executable, '-c', code,
                                 str(exposed), str(runtime / 'worker-ready')], preexec_fn=join_child)
        deadline = time.monotonic() + 20
        while not (runtime / 'worker-ready').exists():
            require(proc.poll() is None and time.monotonic() < deadline); time.sleep(.05)
        require('populated 1' in (child / 'cgroup.events').read_text().splitlines())
        worker = int((runtime / 'worker-ready').read_text())
        require(worker > 1 and f'0::{group}/posta-worker' in Path('/proc', str(worker), 'cgroup').read_text().splitlines())
        print(json.dumps({'ready': True, 'worker': worker, 'admission': False, 'ack': False}), flush=True)
        require(sys.stdin.readline().strip() == 'STOP')
        # Closing admission happens before terminating the group; no restart
        # path exists in this process. Terminate descendants, not just pid.
        (child / 'cgroup.kill').write_text('1')
        proc.wait(timeout=10)
        deadline = time.monotonic() + 20
        while True:
            events = dict(line.split() for line in (child / 'cgroup.events').read_text().splitlines())
            if events.get('populated') == '0': break
            require(time.monotonic() < deadline); time.sleep(.05)
        for dst in reversed(mounts): run('/usr/bin/umount', str(dst))
        mounts.clear()
        sentinel.close(); sentinel = None
        child.rmdir(); child_created = False
        print(json.dumps({'stopped': True, 'group_empty': True, 'mounts_removed': True,
                          'admission': False, 'ack': False}), flush=True)
    finally:
        # On error do not claim successful retirement. The fixture's external
        # harness owns any remaining mounts and cleans only its private dir.
        if proc and proc.poll() is None:
            try: os.kill(proc.pid, signal.SIGKILL)
            except ProcessLookupError: pass
        if sentinel is not None: sentinel.close()
        if child_created:
            try: child.rmdir()
            except OSError: pass


if __name__ == '__main__':
    main()
