#!/usr/bin/python3
"""Compare candidate sandbox settings as parsed by a real, isolated systemd.

Loads unit files without starting Posta services. This is configuration evidence,
not process identity, confinement or authority evidence.
"""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[2]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main():
    if (sys.platform != 'linux' or os.geteuid() != 0
            or not Path('/.dockerenv').is_file()
            or Path('/proc/1/comm').read_text().strip() != 'systemd'):
        raise RuntimeError('private systemd container required')
    entry = load('entry', ROOT / 'scripts/posta-supervisor-operational-v2.py')
    profile = load('profile', ROOT / 'scripts/posta_supervisor_role_profile_v2.py')
    for target in entry.FRAGMENTS:
        destination = Path(target)
        group = 'operational-v2' if destination.name == 'posta-coordinator-supervisor.service' else 'paired'
        if destination.exists():
            raise RuntimeError('unit already exists')
        shutil.copyfile(ROOT / 'infra/aws/candidates' / group / destination.name, destination)
        destination.chmod(0o644)
    subprocess.run(['systemctl', 'daemon-reload'], check=True, timeout=10)
    differences = {}
    observed = {}
    for unit in profile.UNITS:
        result = subprocess.run(
            ['systemctl', 'show', unit, '--property=' + ','.join((
                'LoadState', 'ActiveState', 'MainPID', 'FragmentPath', *profile.ROLE_SANDBOX_PROPERTIES))],
            check=True, capture_output=True, text=True, timeout=5)
        props = dict(line.split('=', 1) for line in result.stdout.splitlines())
        if (props['LoadState'] != 'loaded' or props['ActiveState'] != 'inactive'
                or props['MainPID'] != '0'
                or props['FragmentPath'] != '/etc/systemd/system/' + unit):
            raise RuntimeError('candidate service state unexpected')
        observed[unit] = {key: props[key] for key in profile.ROLE_SANDBOX_PROPERTIES}
        mismatch = {key: {'expected': value, 'observed': props[key]}
                    for key, value in profile.SANDBOX[unit].items()
                    if not profile.sandbox_property_matches(key, props[key], value)}
        if mismatch:
            differences[unit] = mismatch
    print(json.dumps({'effectiveProperties': observed, 'differences': differences,
                      'postaServicesStarted': False, 'productionReady': False}, sort_keys=True))
    if differences:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
