#!/usr/bin/python3
"""Check a disposable systemd unit's effective hooks; never starts the unit."""
import importlib.util
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys

if sys.platform != 'linux' or os.geteuid() != 0 or sys.argv[1:] != ['--isolated-vm']:
    raise SystemExit('isolated root VM and explicit flag required')

spec = importlib.util.spec_from_file_location('legacy', '/tmp/posta-retire-legacy-fixture.py')
legacy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(legacy)
legacy.UNIT = f"posta-retired-fixture-{secrets.token_hex(8)}.service"
legacy.UNIT_DIR = '/etc/systemd/system'
unit = Path(legacy.UNIT_DIR) / legacy.UNIT
dropdir = Path(str(unit) + '.d')
dropin = dropdir / '90-retire-compose.conf'


def reload_units():
    subprocess.run(['/usr/bin/systemctl', '--system', 'daemon-reload'], check=True, timeout=20,
                   env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}, stdout=subprocess.DEVNULL)


created_unit = created_dir = False
try:
    with unit.open('x', encoding='utf-8') as handle:
        handle.write('[Unit]\nDescription=Disposable Posta fixture\n[Service]\nType=oneshot\nExecStart=/usr/bin/false\n')
    created_unit = True
    dropdir.mkdir(mode=0o700)
    created_dir = True
    base = '[Service]\nExecCondition=\nExecCondition=/usr/bin/false\nExecStart=\nExecStart=/usr/bin/false\n'
    for label, extra in [('clean', ''), ('failure_hook', '[Unit]\nOnFailure=example.service\n'),
                         ('success_hook', '[Unit]\nOnSuccess=example.service\n'), ('restart', '[Service]\nRestart=always\n'),
                         ('wants', '[Unit]\nWants=example.service\n'), ('requires', '[Unit]\nRequires=example.service\n')]:
        dropin.write_text(base + extra, encoding='utf-8')
        reload_units()
        if legacy.unit_retired() is not (label == 'clean'):
            raise RuntimeError('unexpected effective unit state: ' + label)
    print(json.dumps({'clean_accepted': True, 'failure_hook_refused': True, 'success_hook_refused': True,
                      'restart_refused': True, 'wants_refused': True, 'requires_refused': True,
                      'unit_started': False, 'production': False}))
finally:
    if created_dir:
        dropin.unlink(missing_ok=True)
        dropdir.rmdir()
    if created_unit:
        unit.unlink(missing_ok=True)
    if created_unit or created_dir:
        reload_units()
