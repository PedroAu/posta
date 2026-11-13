#!/usr/bin/env python3
"""Disposable VM only: test root-owned SQLite names in a sticky directory.

This fixture does not establish fencing or authorize production use.
"""
import grp
import os
import pwd
import shutil
import sqlite3
import subprocess
import sys
import tempfile

assert sys.platform == "linux" and os.geteuid() == 0
uid = pwd.getpwnam("nobody").pw_uid
gid = grp.getgrnam("nogroup").gr_gid
directory = tempfile.mkdtemp(prefix="posta-sticky-fixture-", dir="/tmp")
sentinel = None
try:
    os.chown(directory, 0, gid)
    os.chmod(directory, 0o1770)
    db = os.path.join(directory, "main.sqlite")
    connection = sqlite3.connect(db)
    connection.execute("CREATE TABLE fixture(marker TEXT NOT NULL)")
    connection.commit()
    connection.close()
    os.chown(db, 0, gid)
    os.chmod(db, 0o660)
    sentinel_code = """import sqlite3,sys
c=sqlite3.connect(sys.argv[1]); assert c.execute('PRAGMA journal_mode=WAL').fetchone()[0]=='wal'
c.execute('INSERT INTO fixture VALUES (?)', ('sentinel',)); c.commit()
print('ready', flush=True); sys.stdin.read(); c.close()
"""
    sentinel = subprocess.Popen([sys.executable, "-c", sentinel_code, db], stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    assert sentinel.stdout.readline().strip() == "ready"
    for suffix in ("-wal", "-shm"):
        path = db + suffix
        os.chown(path, 0, gid)
        os.chmod(path, 0o660)
    pinned = {suffix: (os.stat(db + suffix).st_dev, os.stat(db + suffix).st_ino)
              for suffix in ("", "-wal", "-shm")}
    def check_names():
        for suffix, identity in pinned.items():
            st = os.stat(db + suffix)
            assert (st.st_dev, st.st_ino) == identity and st.st_uid == 0 and st.st_gid == gid
    test_code = """import errno,os,sqlite3,sys
p=sys.argv[1]
for suffix in ('','-wal','-shm'):
    try: os.rename(p+suffix,p+suffix+'.moved')
    except PermissionError: pass
    else: raise AssertionError('rename permitted: '+suffix)
    candidate=p+'.candidate'; open(candidate,'w').close()
    try: os.replace(candidate,p+suffix)
    except PermissionError: pass
    else: raise AssertionError('replacement permitted: '+suffix)
    os.unlink(candidate)
try:
    os.link(p,p+'.alias')
except PermissionError:
    alias='denied'
else:
    alias='allowed'
    try: os.unlink(p+'.alias')
    except PermissionError: alias='allowed_unlink_denied'
    if alias == 'allowed_unlink_denied':
        a=sqlite3.connect(p+'.alias')
        alias += '_count'+str(a.execute('SELECT COUNT(*) FROM fixture').fetchone()[0]); a.close()
c=sqlite3.connect(p); c.execute('INSERT INTO fixture VALUES (?)',('service',)); c.commit()
assert c.execute('SELECT COUNT(*) FROM fixture').fetchone()[0]==2
c.close(); print('service_rename_denied_and_commit_ok; hardlink='+alias)
"""
    result = subprocess.run(["/usr/sbin/runuser", "-u", "nobody", "--", sys.executable, "-c", test_code, db],
                            check=False, capture_output=True, text=True, timeout=15)
    if result.returncode:
        raise RuntimeError("service fixture failed: " + result.stderr)
    assert result.stdout.strip() in ("service_rename_denied_and_commit_ok; hardlink=allowed_unlink_denied_count0",
                                     "service_rename_denied_and_commit_ok; hardlink=allowed_unlink_denied_count1",
                                     "service_rename_denied_and_commit_ok; hardlink=allowed",
                                     "service_rename_denied_and_commit_ok; hardlink=denied")
    check_names()
    # Abrupt sentinel death leaves root-owned WAL/SHM on disk. Exercise two
    # independent service processes without fixing ownership between them.
    sentinel.kill()
    sentinel.wait(timeout=10)
    sentinel.stdin.close()
    sentinel = None
    restart_code = """import sqlite3,sys
c=sqlite3.connect(sys.argv[1]); assert c.execute('PRAGMA integrity_check').fetchone()[0]=='ok'
assert c.execute('SELECT COUNT(*) FROM fixture').fetchone()[0]==int(sys.argv[2])
c.execute('INSERT INTO fixture VALUES (?)',('restart',)); c.commit(); c.close()
"""
    for count in (2, 3):
        subprocess.run(["/usr/sbin/runuser", "-u", "nobody", "--", sys.executable, "-c", restart_code, db, str(count)],
                       check=True, capture_output=True, text=True, timeout=15)
        check_names()
    verify = sqlite3.connect(db)
    assert verify.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
    assert verify.execute('SELECT COUNT(*) FROM fixture').fetchone()[0] == 4
    verify.close()
    print(result.stdout.strip() + "; sqlite_commit_ok; sentinel_sigkill_two_reopens_ok")
finally:
    if sentinel is not None:
        sentinel.stdin.close()
        sentinel.wait(timeout=10)
    shutil.rmtree(directory)
