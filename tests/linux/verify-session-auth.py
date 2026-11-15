#!/usr/bin/env python3
"""Disposable VM only: authenticate session processes, never production data."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
import urllib.error
import urllib.request

assert os.geteuid() == 0
assert Path('/run/posta-session-fixture-only').read_text().strip() == 'disposable-session-vm'
assert subprocess.run(['systemd-detect-virt', '--vm'], capture_output=True).returncode == 0
base = Path('/opt/posta-session-fixture')
units = Path('/etc/systemd/system')
coord, app = units / 'posta-coordinator.service', units / 'posta-session-app.service'
assert not base.exists() and coord.is_file() and not app.exists()
assert subprocess.run(['id', 'posta-session-app'], capture_output=True).returncode != 0

def call(*args, check=True):
    return subprocess.run(args, check=check, capture_output=True, text=True, timeout=20).stdout.strip()

def wait(predicate, timeout=20):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        if predicate(): return
        time.sleep(.05)
    raise RuntimeError('fixture timeout')

def log(invocation):
    return call('journalctl', '_SYSTEMD_INVOCATION_ID=' + invocation, '-o', 'cat', '--no-pager')

backup = coord.read_bytes()
try:
    assert call('systemctl', 'is-active', 'posta-coordinator.service', check=False) == 'inactive'
    base.mkdir(mode=0o755)
    call('tar', '-xf', '/tmp/posta-session-peer-lab.tar', '-C', str(base))
    os.symlink('/opt/posta-lab/node_modules', base / 'node_modules')
    call('useradd', '--system', '--no-create-home', '-g', 'posta-channel', 'posta-session-app')
    coord.write_text('''[Service]\nType=exec\nUser=posta-coordinator\nGroup=posta-channel\nRuntimeDirectory=posta-intake-channel\nRuntimeDirectoryMode=0750\nEnvironment=NODE_ENV=test\nWorkingDirectory=/opt/posta-session-fixture\nExecStart=/usr/bin/python3 -I -B /opt/posta-session-fixture/scripts/posta-intake-peer.py coordinator-session /opt/posta-lab/node /opt/posta-session-fixture/tests/helpers/session-owned-coordinator-child.mjs\nRestart=no\n''')
    app.write_text('''[Service]\nType=exec\nUser=posta-session-app\nGroup=posta-channel\nEnvironment=NODE_ENV=test\nWorkingDirectory=/opt/posta-session-fixture\nExecStart=/usr/bin/python3 -I -B /opt/posta-session-fixture/scripts/posta-intake-peer.py session-app /opt/posta-lab/node /opt/posta-session-fixture/tests/helpers/session-only-app-child.mjs\nRestart=no\n''')
    call('systemctl', 'daemon-reload')
    call('systemctl', 'start', '--no-block', 'posta-coordinator.service')
    coord_invocation = call('systemctl', 'show', '-P', 'InvocationID', 'posta-coordinator.service')
    assert len(coord_invocation) == 32
    path = Path('/run/posta-intake-channel/session.sock')
    wait(path.exists)
    # Wrong UID and same UID/GID outside the registered service are rejected.
    for user in ('posta-receiver', 'posta-session-app'):
        attacker = subprocess.Popen(['runuser', '-u', user, '-g', 'posta-channel', '--', 'python3', '-c',
          'import socket; s=socket.socket(socket.AF_UNIX); s.settimeout(10); s.connect("/run/posta-intake-channel/session.sock"); assert s.recv(1)==b""'], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        _, err = attacker.communicate(timeout=15)
        assert attacker.returncode == 0, err
    call('systemctl', 'start', '--no-block', 'posta-session-app.service')
    app_invocation = call('systemctl', 'show', '-P', 'InvocationID', 'posta-session-app.service')
    assert len(app_invocation) == 32
    wait(lambda: 'owner-ready' in log(coord_invocation) and 'port:' in log(app_invocation))
    port = int(next(line[5:] for line in log(app_invocation).splitlines() if line.startswith('port:')))
    def request():
        req = urllib.request.Request('http://127.0.0.1:%d/api/session' % port, headers={'Cookie': 'posta_session=' + 'a' * 64})
        try:
            with urllib.request.urlopen(req, timeout=3) as response: return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            with error: return error.code, json.load(error)
    status, result = request()
    assert status == 200 and result['user']['tenant'] == 'tenant-a'
    call('systemctl', 'kill', '--kill-whom=main', '--signal=SIGUSR1', 'posta-coordinator.service')
    wait(lambda: call('systemctl', 'is-active', 'posta-coordinator.service', check=False) in ('inactive', 'failed'))
    assert request()[0] == 503
    print(json.dumps({'wrong_uid_rejected': True, 'same_uid_other_pid_rejected': True, 'authenticated_session': True,
                      'owner_loss_503': True, 'synthetic_only': True, 'production_admission': False}))
finally:
    call('systemctl', 'stop', 'posta-session-app.service', 'posta-coordinator.service', check=False)
    coord.write_bytes(backup)
    app.unlink(missing_ok=True)
    call('systemctl', 'daemon-reload', check=False)
    call('userdel', 'posta-session-app', check=False)
    shutil.rmtree(base, ignore_errors=True)
