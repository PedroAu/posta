#!/usr/bin/python3
"""Parse/order candidate units inside a disposable Linux container only.

No services are started and no authority, credentials or databases are used.
Run with workspace read-only and network disabled. This is not a runtime test.
"""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]


def main():
    if sys.platform != 'linux' or os.geteuid() != 0 or not Path('/.dockerenv').is_file() or len(sys.argv) != 1:
        raise RuntimeError('disposable root Linux container required')
    spec = importlib.util.spec_from_file_location('entry_contract', ROOT / 'scripts/posta-supervisor-operational-v2.py')
    entry = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(entry)
    for target in entry.FRAGMENTS:
        name = Path(target).name
        group = 'operational-v2' if name == 'posta-coordinator-supervisor.service' else 'paired'
        shutil.copyfile(ROOT / 'infra/aws/candidates' / group / name, target)
    result = subprocess.run(['systemd-analyze', 'verify', '--man=no', *entry.FRAGMENTS],
                            capture_output=True, text=True, timeout=30, check=False)
    if result.returncode or result.stderr.strip():
        sys.stderr.write(result.stderr)
        raise RuntimeError('systemd unit verification failed or warned')
    print(json.dumps({'unitCount': len(entry.FRAGMENTS), 'parseAndOrderVerified': True,
                      'servicesStarted': False, 'productionReady': False, 'send': False}, sort_keys=True))


if __name__ == '__main__':
    main()
