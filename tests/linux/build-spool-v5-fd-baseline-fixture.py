#!/usr/bin/env python3
"""Build a content-addressed, non-selectable baseline from real packager bytes.

This is the current coordinator entrypoint, not a V5 release or authority.
Only synthetic Linux fixtures may consume it. No environment credentials are read.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
BUILDER = ROOT / 'tests/linux/build-operational-writable-context-release-fixture.py'
PACKAGER = ROOT / 'scripts/package-intake-coordinator-release.py'
ENTRY = ROOT / 'scripts/posta-intake-coordinator-context.mjs'


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def write(path, data, mode):
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, mode)
    try:
        with os.fdopen(fd, 'wb', closefd=False) as stream:
            stream.write(data); stream.flush(); os.fsync(fd)
        os.fchmod(fd, mode)
    finally:
        os.close(fd)


def main():
    if len(sys.argv) != 3:
        raise RuntimeError('baseline fixture unavailable')
    root = Path(sys.argv[1])
    node = Path(sys.argv[2])
    root_info = root.lstat()
    node_info = node.lstat()
    if (not stat.S_ISDIR(root_info.st_mode) or root_info.st_uid != os.geteuid() or
            stat.S_IMODE(root_info.st_mode) != 0o700 or not stat.S_ISREG(node_info.st_mode) or
            node_info.st_nlink != 1 or node_info.st_size > 200 * 1024 * 1024):
        raise RuntimeError('baseline fixture unavailable')
    node_bytes = node.read_bytes()
    if node.lstat() != node_info:
        raise RuntimeError('runtime changed during read')
    revision = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=ROOT, check=True,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10).stdout.strip()
    clean = subprocess.run(['git', 'diff', '--quiet', 'HEAD', '--', 'scripts', 'server',
        'tests/linux/build-operational-writable-context-release-fixture.py'], cwd=ROOT,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10).returncode == 0
    if not clean or len(revision) != 40 or any(ch not in '0123456789abcdef' for ch in revision):
        raise RuntimeError('tracked sources must be clean')
    if node_bytes[:4] != b'\x7fELF':
        raise RuntimeError('baseline requires Linux Node executable')
    with tempfile.TemporaryDirectory(prefix='.baseline-build-', dir=root) as workspace:
        workspace_path = Path(workspace)
        result = subprocess.run([sys.executable, '-B', str(BUILDER), str(workspace_path)],
            cwd=ROOT, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, timeout=90, env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC'})
        if result.returncode != 0 or result.stderr:
            raise RuntimeError('baseline packager failed')
        end_revision = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=ROOT, check=True,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10).stdout.strip()
        end_clean = subprocess.run(['git', 'diff', '--quiet', 'HEAD', '--', 'scripts', 'server',
            'tests/linux/build-operational-writable-context-release-fixture.py'], cwd=ROOT,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10).returncode == 0
        if end_revision != revision or not end_clean:
            raise RuntimeError('tracked sources changed during build')
        details = json.loads(result.stdout)
        values = {'node': node_bytes, 'bundle': (workspace_path / 'context.mjs').read_bytes(),
                  'loader': (workspace_path / 'loader.mjs').read_bytes(),
                  'bootstrap': (workspace_path / 'bootstrap.mjs').read_bytes()}
        for role in ('bundle', 'loader', 'bootstrap'):
            if digest(values[role]) != details[role + 'Sha256']:
                raise RuntimeError('baseline digest mismatch')
        manifest = {'protocol': 'POSTA_V5_FD_BASELINE_FIXTURE_V1', 'version': 1,
            'candidateV5': False, 'selectionAllowed': False, 'grantsAllowed': False,
            'sourceRevision': revision,
            'trackedRuntimeInputsCleanAtStartAndEnd': True,
            'entrySha256': digest(ENTRY.read_bytes()), 'packagerSha256': digest(PACKAGER.read_bytes()),
            'builderSha256': digest(BUILDER.read_bytes()), 'builtins': details['builtins'],
            'artifacts': {key: {'sha256': digest(value), 'bytes': len(value)} for key, value in values.items()}}
        raw = json.dumps(manifest, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii') + b'\n'
        name = 'sha256-' + digest(raw)
        target = root / name
        os.mkdir(target, 0o700)
        try:
            for key, value in values.items(): write(target / key, value, 0o500 if key == 'node' else 0o400)
            write(target / 'manifest.json', raw, 0o400)
        except BaseException:
            shutil.rmtree(target)
            raise
        print(json.dumps({'directory': name, 'manifestSha256': digest(raw), 'candidateV5': False,
                          'selectionAllowed': False}, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        raise SystemExit('baseline fixture unavailable')
