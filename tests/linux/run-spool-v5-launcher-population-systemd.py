#!/usr/bin/python3
"""Disposable private-systemd test of the unselected pre-fork producer."""

import importlib.util
import json
import os
from pathlib import Path
import pwd
import grp
import subprocess
import sys
import time


ROOT = Path('/workspace')
SOURCE = ROOT / 'scripts/posta_spool_closed_launcher_population.py'
spec = importlib.util.spec_from_file_location('posta_spool_closed_launcher_population', SOURCE)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
UNIT = module.UNIT


def run(*argv, check=True):
    result = subprocess.run(argv, capture_output=True, text=True, timeout=10)
    if check and result.returncode != 0:
        raise RuntimeError('systemd fixture unavailable: ' + result.stderr)
    return result.stdout.strip()


def show(name):
    return run('systemctl', 'show', '-P', name, UNIT)


def start(command):
    run('systemd-run', '--unit=' + UNIT, '--slice=system-posta.slice',
        '--property=User=nobody', '--property=Group=nogroup',
        '--property=Restart=no', *command)
    for _ in range(50):
        pid = show('MainPID')
        if pid.isdecimal() and int(pid) > 1 and show('ActiveState') == 'active':
            return int(pid)
        time.sleep(0.1)
    raise RuntimeError('systemd launcher not active')


def stop():
    run('systemctl', 'stop', UNIT, check=False)
    run('systemctl', 'reset-failed', UNIT, check=False)


def rejects(closure):
    try:
        closure()
    except RuntimeError as error:
        if str(error) == 'closed spool launcher population unavailable':
            return
        raise
    raise AssertionError('launcher population accepted an invalid state')


def main():
    if Path('/proc/1/comm').read_text().strip() != 'systemd' or os.geteuid() != 0:
        raise RuntimeError('private systemd root required')
    uid, gid = pwd.getpwnam('nobody').pw_uid, grp.getgrnam('nogroup').gr_gid
    try:
        pid = start(('/bin/sleep', '60'))
        invocation = show('InvocationID')
        fragment = show('FragmentPath')
        producer = module.ClosedSpoolLauncherPopulation(
            fragment_path=fragment, invocation_id=invocation, uid=uid, gid=gid)
        assert producer.launcher_process_population(pid) == (pid,)
        inherited_path = os.environ.get('PATH')
        try:
            os.environ['PATH'] = '/no-systemctl-here'
            assert producer.launcher_process_population(pid) == (pid,)
        finally:
            if inherited_path is None:
                os.environ.pop('PATH', None)
            else:
                os.environ['PATH'] = inherited_path
        rejects(lambda: producer.launcher_process_population(pid + 1))
        rejects(lambda: module.ClosedSpoolLauncherPopulation(
            fragment_path=fragment, invocation_id='0' * 32, uid=uid, gid=gid
        ).launcher_process_population(pid))
        rejects(lambda: module.ClosedSpoolLauncherPopulation(
            fragment_path=fragment, invocation_id=invocation, uid=uid + 1, gid=gid
        ).launcher_process_population(pid))
        rejects(lambda: module.ClosedSpoolLauncherPopulation(
            fragment_path='/run/systemd/transient/other.service', invocation_id=invocation,
            uid=uid, gid=gid).launcher_process_population(pid))
        stop()
        pid = start(('/bin/sh', '-c', 'sleep 60 & wait'))
        for _ in range(50):
            if len(module._members()) >= 2:
                break
            time.sleep(0.1)
        assert len(module._members()) >= 2
        producer = module.ClosedSpoolLauncherPopulation(
            fragment_path=show('FragmentPath'), invocation_id=show('InvocationID'),
            uid=uid, gid=gid)
        rejects(lambda: producer.launcher_process_population(pid))
        print(json.dumps({'singletonAccepted': True, 'wrongPidRejected': True,
                          'wrongInvocationRejected': True, 'wrongUidRejected': True,
                          'wrongFragmentRejected': True, 'extraChildRejected': True,
                          'inheritedPathIgnored': True,
                          'runtimeSelected': False}, sort_keys=True))
    finally:
        stop()


if __name__ == '__main__':
    main()
