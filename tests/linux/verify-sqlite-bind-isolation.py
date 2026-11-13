#!/usr/bin/env python3
"""Disposable Linux VM only: bind file mounts into an unwritable directory.

This tests a proposed mechanism, not production fencing or recovery.
"""
import grp
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import uuid

assert sys.platform == 'linux' and os.geteuid() == 0
gid = grp.getgrnam('nogroup').gr_gid
base = tempfile.mkdtemp(prefix='posta-bind-fixture-', dir='/tmp')
src, dst = os.path.join(base, 'source'), os.path.join(base, 'visible')
mounts = []
sentinel = None
try:
    os.chown(base, 0, gid); os.chmod(base, 0o750)
    os.mkdir(src, 0o700); os.mkdir(dst, 0o750)
    os.chown(dst, 0, gid)
    writable = os.path.join(base, 'writable')
    os.mkdir(writable, 0o770); os.chown(writable, 0, gid); os.chmod(writable, 0o770)
    assert os.stat(dst).st_dev == os.stat(writable).st_dev
    db, visible = os.path.join(src, 'main.sqlite'), os.path.join(dst, 'main.sqlite')
    c = sqlite3.connect(db); c.execute('CREATE TABLE fixture(marker TEXT NOT NULL)'); c.commit(); c.close()
    os.chown(db, 0, gid); os.chmod(db, 0o660)
    sentinel_code = """import sqlite3,sys
c=sqlite3.connect(sys.argv[1]); assert c.execute('PRAGMA journal_mode=WAL').fetchone()[0]=='wal'
c.execute('INSERT INTO fixture VALUES (?)',('sentinel',)); c.commit(); print('ready',flush=True)
sys.stdin.read(); c.close()
"""
    sentinel = subprocess.Popen([sys.executable, '-c', sentinel_code, db], stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    assert sentinel.stdout.readline().strip() == 'ready'
    for suffix in ('', '-wal', '-shm'):
        source, target = db + suffix, visible + suffix
        os.chown(source, 0, gid); os.chmod(source, 0o660)
        open(target, 'x').close()
        subprocess.run(['/usr/bin/mount', '--bind', source, target], check=True, timeout=10)
        mounts.append(target)
    os.chmod(dst, 0o550)
    code = """import errno,json,os,sqlite3,sys
p=sys.argv[1]
denied={}
for s in ('','-wal','-shm'):
    try: os.rename(p+s,p+s+'.moved')
    except OSError as e:
        if e.errno not in (errno.EPERM,errno.EACCES,errno.EBUSY): raise
        denied['rename'+s]=e.errno
    else: raise AssertionError('rename allowed: '+s)
try: os.link(p,p+'.alias')
except OSError as e:
    if e.errno not in (errno.EXDEV,errno.EPERM,errno.EACCES): raise
    denied['link_inside']=e.errno
else: raise AssertionError('hardlink allowed')
try: os.link(p,sys.argv[3])
except OSError as e:
    if e.errno not in (errno.EXDEV,errno.EPERM,errno.EACCES): raise
    denied['link_other_directory']=e.errno
else: raise AssertionError('hardlink to writable same-filesystem directory allowed')
try: os.stat(sys.argv[4])
except PermissionError as e: denied['source_access']=e.errno
else: raise AssertionError('service can access unmounted source')
c=sqlite3.connect(p); assert c.execute('SELECT COUNT(*) FROM fixture').fetchone()[0]==int(sys.argv[2])
c.execute('INSERT INTO fixture VALUES (?)',('service',)); c.commit(); c.close()
print('commit_ok '+json.dumps(denied,sort_keys=True))
"""
    def service(count):
        unit = 'posta-bind-fixture-' + uuid.uuid4().hex + '.service'
        return subprocess.run(['/usr/bin/systemd-run', '--quiet', '--wait', '--pipe', '--collect', '--unit', unit,
                               '--uid=nobody', '--property=NoNewPrivileges=yes', sys.executable, '-c', code, visible, str(count),
                               os.path.join(writable, 'alias'), db],
                              capture_output=True, text=True, timeout=30)
    for count in (1, 2):
        out = service(count)
        if out.returncode:
            raise RuntimeError('service failed: ' + out.stderr)
        assert out.stdout.strip().startswith('commit_ok ')
    sentinel.kill(); sentinel.wait(timeout=10); sentinel.stdin.close(); sentinel = None
    out = service(3)
    if out.returncode:
        raise RuntimeError('restart failed: ' + out.stderr)
    assert out.stdout.strip().startswith('commit_ok ')
    c = sqlite3.connect(db)
    assert c.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
    assert c.execute('SELECT COUNT(*) FROM fixture').fetchone()[0] == 4
    c.close()
    source_wal = os.path.exists(db + '-wal')
    target_wal = os.path.exists(visible + '-wal')
    # Recreate the source WAL and compare its view with the already-bound WAL.
    new_source = sqlite3.connect(db)
    try:
        assert new_source.execute('PRAGMA journal_mode=WAL').fetchone()[0] == 'wal'
        new_source.execute('INSERT INTO fixture VALUES (?)', ('new-source',)); new_source.commit()
        assert new_source.execute('SELECT COUNT(*) FROM fixture').fetchone()[0] == 5
        read_code = "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(c.execute('SELECT COUNT(*) FROM fixture').fetchone()[0]); c.close()"
        probe = subprocess.run(['/usr/bin/systemd-run', '--quiet', '--wait', '--pipe', '--collect',
                                '--unit', 'posta-bind-fixture-' + uuid.uuid4().hex + '.service',
                                '--uid=nobody', '--property=NoNewPrivileges=yes', sys.executable, '-c', read_code, visible],
                               capture_output=True, text=True, timeout=30)
        assert source_wal is False and target_wal is True
        assert probe.returncode == 0 and probe.stdout.strip() == '4'
        print('bind_files: '+out.stdout.strip()+'; sqlite_commit_ok; sentinel_sigkill_reopen_ok; '
              f'source_wal_exists_after_root_close={source_wal}; bind_wal_exists_after_root_close={target_wal}; '
              f'source_after_new_commit=5; bound_view_exit={probe.returncode}; bound_view={probe.stdout.strip()}; '
              f'bound_view_error={probe.stderr.strip()}')
    finally:
        new_source.close()
finally:
    if sentinel is not None:
        sentinel.stdin.close(); sentinel.wait(timeout=10)
    for target in reversed(mounts):
        subprocess.run(['/usr/bin/umount', target], check=True, timeout=10)
    shutil.rmtree(base)
