#!/usr/bin/env python3
"""Exercise the real closed candidate against one synthetic systemd slice."""
import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

assert sys.platform == 'linux' and os.geteuid() == 0 and Path('/.dockerenv').exists()
assert os.environ.get('POSTA_DISPOSABLE_SYSTEMD_TEST') == '1'
unit = 'posta-coordinator-supervisor.service'
worker = 'posta-slice-unexpected-fixture.service'
state, source = Path('/var/lib/posta-supervisor'), Path('/opt/posta-supervisor')
unit_file = Path('/etc/systemd/system') / unit
child = Path('/sys/fs/cgroup/system.slice') / unit / 'posta-generation'
slice_dir = Path('/sys/fs/cgroup/system.slice/system-posta.slice')
sentinel = Path('/run/posta-paired-fixture-only')
db_path = Path('/run/posta-sqlite-fixture.sqlite')
writer_ready = Path('/run/posta-sqlite-writer-ready')


def call(*args, check=True):
    return subprocess.run(args, capture_output=True, text=True, check=check, timeout=15).stdout.strip()


def prop(name, target=unit):
    return call('/usr/bin/systemctl', 'show', '--value', '-p', name, target)


def wait(predicate):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if predicate(): return
        time.sleep(.02)
    raise RuntimeError('fixture timeout')


assert not any(path.exists() for path in (state, source, unit_file, slice_dir, sentinel, db_path, writer_ready))
assert prop('LoadState') == 'not-found' and prop('LoadState', worker) == 'not-found'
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
    sentinel.write_text('disposable-slice')
    call('/usr/bin/systemd-run', '--quiet', '--unit=posta-slice-unexpected-fixture', '--slice=system-posta.slice', '--setenv=POSTA_FIXTURE_WAL=1', '/usr/bin/python3', '-I', '-B', '/app/tests/linux/paused-sqlite-writer-fixture.py')
    pid = int(prop('MainPID', worker))
    assert pid > 1 and prop('ControlGroup', worker) == '/system.slice/system-posta.slice/' + worker
    wait(writer_ready.exists)
    assert writer_ready.read_text() == str(pid)
    assert Path(str(db_path) + '-wal').stat().st_size > 0
    with sqlite3.connect('file:' + str(db_path) + '?mode=ro', uri=True) as db:
        assert db.execute('SELECT value FROM writes').fetchall() == [('committed-before-stop',)]
    os.kill(pid, signal.SIGSTOP)
    wait(lambda: '\nState:\tT' in Path('/proc', str(pid), 'status').read_text())
    assert 'populated 1' in (slice_dir / 'cgroup.events').read_text().splitlines()
    os.kill(main, signal.SIGCONT)
    wait(lambda: prop('MainPID', worker) == '0')
    wait(lambda: prop('ActiveState') == 'failed' and prop('MainPID') == '0')
    assert marker.exists() and not child.exists()
    with sqlite3.connect(db_path) as db:
        assert db.execute('PRAGMA integrity_check').fetchone() == ('ok',)
        assert db.execute('PRAGMA journal_mode').fetchone() == ('wal',)
        assert db.execute('SELECT value FROM writes').fetchall() == [('committed-before-stop',)]
    call('/usr/bin/systemctl', 'reset-failed', unit)
    call('/usr/bin/systemctl', 'start', '--no-block', unit)
    wait(lambda: prop('ActiveState') == 'failed' and prop('MainPID') == '0')
    assert marker.exists()
    print('closed supervisor retired suspended slice member; dirty restart refused; no admission')
finally:
    if main:
        try: os.kill(main, signal.SIGCONT)
        except ProcessLookupError: pass
    call('/usr/bin/systemctl', 'stop', worker, unit, check=False)
    call('/usr/bin/systemctl', 'reset-failed', worker, unit, check=False)
    unit_file.unlink(missing_ok=True)
    call('/usr/bin/systemctl', 'daemon-reload')
    shutil.rmtree(source)
    shutil.rmtree(state)
    for path in (sentinel, db_path, writer_ready, Path(str(db_path) + '-journal'), Path(str(db_path) + '-wal'), Path(str(db_path) + '-shm')):
        path.unlink(missing_ok=True)
    assert not source.exists() and not state.exists() and not unit_file.exists()
