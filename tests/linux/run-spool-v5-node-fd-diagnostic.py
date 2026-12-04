#!/usr/bin/env python3
"""Inventory a synthetic Node/SQLite process; never create an allowlist.

This is a diagnostic building block, not the candidate V5 bundle, policy or
verifier. It is only permitted inside the disposable Linux fixture container.
No database contents, paths, environment or command line are emitted.
"""
import json
import os
import re
import stat
import subprocess
import sys

NODE = r'''
const readline = require('node:readline');
const { DatabaseSync } = require('node:sqlite');
const dbs = [];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
process.stdout.write('ready\n');
rl.on('line', command => {
  if (command === 'main' || command === 'spool') {
    const db = new DatabaseSync(`/tmp/posta-v5-${command}.sqlite`);
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS sample (id INTEGER PRIMARY KEY);');
    dbs.push(db);
  } else if (command === 'teardown') {
    for (const db of dbs) db.close();
  } else if (command === 'exit') { rl.close(); return; }
  process.stdout.write('ready\n');
});
'''


def classify(link, mode):
    if link.startswith('socket:['): return 'socket'
    if link.startswith('pipe:['): return 'pipe'
    if link.startswith('anon_inode:'):
        label = link[len('anon_inode:'):].strip('[]')
        return 'anon:' + label if re.fullmatch(r'[A-Za-z0-9_-]{1,32}', label) else 'anon:other'
    if stat.S_ISREG(mode): return 'regular'
    if stat.S_ISCHR(mode): return 'character'
    if stat.S_ISDIR(mode): return 'directory'
    return 'other'


def snapshot(pid):
    known = {}
    for store in ('main', 'spool'):
        for suffix, role in (('', 'db'), ('-wal', 'wal'), ('-shm', 'shm')):
            try:
                item = os.stat(f'/tmp/posta-v5-{store}.sqlite{suffix}', follow_symlinks=False)
            except FileNotFoundError:
                continue
            if not stat.S_ISREG(item.st_mode):
                raise RuntimeError('synthetic store path changed type')
            known[(item.st_dev, item.st_ino)] = f'{store}:{role}'
    rows = []
    for fd in sorted(int(name) for name in os.listdir(f'/proc/{pid}/fd')):
        path = f'/proc/{pid}/fd/{fd}'
        try:
            link = os.readlink(path)
            info = os.stat(path)
            data = open(f'/proc/{pid}/fdinfo/{fd}', encoding='ascii').read()
        except (FileNotFoundError, ProcessLookupError):
            raise RuntimeError('inventory changed during capture')
        flags = re.findall(r'^flags:\s*([0-7]+)$', data, re.M)
        if len(flags) != 1: raise RuntimeError('missing descriptor flags')
        watches = sorted(int(value) for value in re.findall(r'^tfd:\s*(\d+)', data, re.M))
        rows.append({'fd': fd, 'kind': classify(link, info.st_mode),
                     'device': info.st_dev, 'inode': info.st_ino,
                     'flagsOctal': flags[0], 'epollWatchFds': watches,
                     'syntheticRole': known.get((info.st_dev, info.st_ino))})
    return rows


def main():
    if sys.platform != 'linux' or os.environ.get('POSTA_V5_DIAGNOSTIC_FIXTURE') != '1':
        raise SystemExit('requires disposable isolated Linux fixture')
    for name in ('main', 'spool'):
        if os.path.lexists(f'/tmp/posta-v5-{name}.sqlite'):
            raise SystemExit('fixture paths must be fresh')
    child = subprocess.Popen(['/usr/local/bin/node', '--no-addons', '--permission',
        '--allow-fs-read=/tmp', '--allow-fs-write=/tmp', '-e', NODE],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    phases = {}
    try:
        if child.stdout.readline() != 'ready\n': raise RuntimeError('synthetic node did not start')
        phases['node_initialized'] = snapshot(child.pid)
        for command, phase in [('main', 'main_open'), ('spool', 'spool_open'), ('teardown', 'teardown')]:
            child.stdin.write(command + '\n'); child.stdin.flush()
            if child.stdout.readline() != 'ready\n': raise RuntimeError('synthetic phase unavailable')
            phases[phase] = snapshot(child.pid)
        child.stdin.write('exit\n'); child.stdin.close()
        if child.wait(timeout=5) != 0: raise RuntimeError('synthetic node failed')
        print(json.dumps({'protocol': 'POSTA_V5_FD_DIAGNOSTIC_V1', 'nodeVersion': subprocess.check_output(['/usr/local/bin/node', '--version'], text=True).strip(),
            'scope': 'synthetic-node-sqlite-only', 'candidateBundle': False, 'selectionAllowed': False,
            'allowlistGenerated': False, 'phases': phases}, sort_keys=True))
    finally:
        if child.poll() is None: child.kill(); child.wait()
        for stream in (child.stdin, child.stdout, child.stderr): stream.close()


if __name__ == '__main__': main()
