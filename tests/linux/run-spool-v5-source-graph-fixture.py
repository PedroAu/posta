#!/usr/bin/env python3
"""Closed Linux source-graph exercise; never a selectable V5 release."""

import hashlib
import json
import os
from pathlib import Path
import select
import signal
import stat
import subprocess
import sys
import tempfile
import time


ROOT = Path(__file__).resolve().parents[2]
SOURCES = (
    'scripts/posta_intake_coordinator_openat.py',
    'scripts/posta_supervisor_spool_closed_pair.py',
    'scripts/posta_supervisor_spool_closed_monitor.py',
    'scripts/posta_spool_closed_pair_peer.py',
    'scripts/posta_spool_closed_launcher_population.py',
    'scripts/posta_supervisor_spool_closed_v5.py',
    'tests/linux/spool_v5_structural_collector.py',
)
CHILD = 'fixture-child.py'
FIXTURE_TRUSTED_MANIFEST_SHA256 = 'cced68a72673118c7b0c4e719b37620a770489978761b7c774af289dd5754f62'
CHILD_BYTES = (
    b'import importlib.machinery, importlib.util, time\n'
    b'for fd in range(40, 47):\n'
    b'    name = "posta_v5_fixture_" + str(fd)\n'
    b'    loader = importlib.machinery.SourceFileLoader(name, "/proc/self/fd/" + str(fd))\n'
    b'    spec = importlib.util.spec_from_loader(name, loader)\n'
    b'    module = importlib.util.module_from_spec(spec)\n'
    b'    loader.exec_module(module)\n'
    b'print("READY", flush=True)\n'
    b'time.sleep(30)\n'
)
PROTOCOL = 'POSTA_V5_SOURCE_GRAPH_CLOSED_FIXTURE_V1'


def unavailable():
    raise RuntimeError('V5 source graph fixture unavailable')


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii') + b'\n'


def identity(info):
    return tuple(getattr(info, key) for key in
                 ('st_dev', 'st_ino', 'st_mode', 'st_uid', 'st_gid', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns'))


def write(path, raw):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o400)
    try:
        offset = 0
        while offset < len(raw):
            written = os.write(fd, raw[offset:])
            if written <= 0:
                unavailable()
            offset += written
        os.fchmod(fd, 0o400)
        os.fsync(fd)
    finally:
        os.close(fd)


def read_pinned(directory, name):
    if '/' in name or name in ('.', '..'):
        unavailable()
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=directory)
    try:
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_gid != 0 or
                stat.S_IMODE(before.st_mode) != 0o400 or before.st_nlink != 1 or before.st_size > 1024 * 1024):
            unavailable()
        chunks = []
        remaining = before.st_size + 1
        while remaining:
            chunk = os.read(fd, remaining)
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        raw = b''.join(chunks)
        if len(raw) != before.st_size or identity(os.fstat(fd)) != identity(before):
            unavailable()
        return raw, before
    finally:
        os.close(fd)


def verify_graph(path, trusted_manifest_sha, expected_pins=None):
    if sys.platform != 'linux' or os.geteuid() != 0 or type(trusted_manifest_sha) is not str or len(trusted_manifest_sha) != 64:
        unavailable()
    directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        root_info = os.fstat(directory)
        if (root_info.st_uid != 0 or root_info.st_gid != 0 or
                stat.S_IMODE(root_info.st_mode) != 0o700):
            unavailable()
        names = {item.name for item in os.scandir(directory)}
        if names != {'manifest.json', *[Path(source).name for source in SOURCES], CHILD}:
            unavailable()
        manifest_raw, manifest_info = read_pinned(directory, 'manifest.json')
        if digest(manifest_raw) != trusted_manifest_sha:
            unavailable()
        manifest = json.loads(manifest_raw)
        expected_names = sorted([Path(source).name for source in SOURCES] + [CHILD])
        if (type(manifest) is not dict or set(manifest) != {'protocol', 'candidateV5', 'selectionAllowed', 'sources'} or
                manifest['protocol'] != PROTOCOL or manifest['candidateV5'] is not False or
                manifest['selectionAllowed'] is not False or type(manifest['sources']) is not dict or
                sorted(manifest['sources']) != expected_names or canonical(manifest) != manifest_raw):
            unavailable()
        sources = {'manifest.json': (identity(manifest_info), trusted_manifest_sha)}
        for name in expected_names:
            raw, info = read_pinned(directory, name)
            if digest(raw) != manifest['sources'][name]:
                unavailable()
            sources[name] = (identity(info), manifest['sources'][name])
        if {item.name for item in os.scandir(directory)} != names or identity(os.fstat(directory)) != identity(root_info):
            unavailable()
        if expected_pins is not None and sources != expected_pins:
            unavailable()
        return sources
    finally:
        os.close(directory)


def verify_pinned_graph(path, expected_pins=None):
    """Use a reviewed fixture pin, never the manifest hash generated in staging."""
    return verify_graph(path, FIXTURE_TRUSTED_MANIFEST_SHA256, expected_pins)


def rejects(closure):
    try:
        closure()
    except (RuntimeError, OSError, ValueError, TypeError):
        return
    raise AssertionError('invalid source graph accepted')


def verify_running_child(pid, child, pin, stage, pins):
    if type(pid) is not int or pid <= 1:
        unavailable()
    base = Path('/proc') / str(pid)
    pidfd = os.pidfd_open(pid, 0)
    try:
        def start_tick():
            raw = (base / 'stat').read_text(encoding='ascii')
            close = raw.rfind(')')
            fields = raw[close + 2:].split()
            if close < 1 or len(fields) < 20 or raw[:raw.index(' ')] != str(pid):
                unavailable()
            return int(fields[19])
        before = start_tick()
        if (base / 'cmdline').read_bytes() != b'/usr/bin/python3\0-I\0-B\0/proc/self/fd/35\0':
            unavailable()
        if os.readlink(base / 'exe') != str(Path('/usr/bin/python3').resolve(strict=True)):
            unavailable()
        fd_info = os.stat(base / 'fd' / '35')
        original = os.stat(child)
        if (identity(fd_info) != pin[0] or identity(original) != pin[0] or
                (fd_info.st_dev, fd_info.st_ino) != (original.st_dev, original.st_ino)):
            unavailable()
        with open(base / 'fd' / '35', 'rb') as stream:
            if digest(stream.read()) != pin[1]:
                unavailable()
        for index, source in enumerate(SOURCES):
            name = Path(source).name
            opened = os.stat(base / 'fd' / str(40 + index))
            original = os.stat(stage / name)
            if identity(opened) != pins[name][0] or identity(original) != pins[name][0]:
                unavailable()
            with open(base / 'fd' / str(40 + index), 'rb') as stream:
                if digest(stream.read()) != pins[name][1]:
                    unavailable()
        if start_tick() != before:
            unavailable()
        poller = select.poll()
        poller.register(pidfd, select.POLLIN | select.POLLERR | select.POLLHUP)
        if poller.poll(0):
            unavailable()
    finally:
        os.close(pidfd)


def main():
    if sys.platform != 'linux' or os.geteuid() != 0:
        unavailable()
    with tempfile.TemporaryDirectory(prefix='posta-v5-sources-') as temporary:
        stage = Path(temporary)
        os.chmod(stage, 0o700)
        values = {Path(source).name: (ROOT / source).read_bytes() for source in SOURCES}
        if len(values) != len(SOURCES):
            unavailable()
        values[CHILD] = CHILD_BYTES
        for name, raw in values.items():
            write(stage / name, raw)
        manifest = canonical({'protocol': PROTOCOL, 'candidateV5': False,
                              'selectionAllowed': False,
                              'sources': {name: digest(raw) for name, raw in values.items()}})
        write(stage / 'manifest.json', manifest)
        trusted = digest(manifest)
        sources = verify_pinned_graph(stage)
        rejects(lambda: verify_graph(stage, '0' * 64))
        child = stage / CHILD
        child_fd = os.open(child, os.O_RDONLY | os.O_NOFOLLOW)
        source_fds = []
        process = None
        try:
            if child_fd != 35:
                os.dup2(child_fd, 35, inheritable=True)
                os.close(child_fd)
                child_fd = 35
            for index, source in enumerate(SOURCES):
                fd = os.open(stage / Path(source).name, os.O_RDONLY | os.O_NOFOLLOW)
                target = 40 + index
                if fd != target:
                    os.dup2(fd, target, inheritable=True)
                    os.close(fd)
                source_fds.append(target)
            process = subprocess.Popen(['/usr/bin/python3', '-I', '-B', '/proc/self/fd/35'],
                                       pass_fds=(35, *source_fds), stdin=subprocess.DEVNULL,
                                       stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                       env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'})
            ready, _, _ = select.select([process.stdout], [], [], 5)
            if not ready or process.stdout.readline() != b'READY\n':
                unavailable()
            for _ in range(50):
                if process.poll() is not None:
                    unavailable()
                if Path(f'/proc/{process.pid}/fd/35').exists():
                    break
                time.sleep(0.01)
            verify_running_child(process.pid, child, sources[CHILD], stage, sources)
            wrong = subprocess.Popen(['/bin/sleep', '5'], stdin=subprocess.DEVNULL,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                rejects(lambda: verify_running_child(wrong.pid, child, sources[CHILD], stage, sources))
            finally:
                wrong.terminate()
                wrong.wait(timeout=5)
            verify_pinned_graph(stage, sources)
            process.send_signal(signal.SIGTERM)
            process.wait(timeout=5)
            process.stdout.close()
            process = None
            # Changed staged bytes cannot reuse the trusted manifest.
            os.chmod(child, 0o600)
            child.write_bytes(b'import time\ntime.sleep(31)\n')
            os.chmod(child, 0o400)
            rejects(lambda: verify_pinned_graph(stage))
            os.chmod(child, 0o600)
            child.write_bytes(CHILD_BYTES)
            os.chmod(child, 0o400)
            rejects(lambda: verify_pinned_graph(stage, sources))
            extra = stage / 'unexpected'
            write(extra, b'extra')
            rejects(lambda: verify_pinned_graph(stage))
            extra.unlink()
            symlink = stage / Path(SOURCES[0]).name
            symlink.unlink()
            symlink.symlink_to(stage / Path(SOURCES[1]).name)
            rejects(lambda: verify_pinned_graph(stage))
            print(canonical({'sourceCount': len(values), 'executedChildPinned': True,
                             'executedSourcesPinned': len(SOURCES),
                             'launcherSourceImported': True, 'launcherMainInvoked': False,
                             'wrongAnchorRejected': True, 'mutatedBytesRejected': True,
                             'extraEntryRejected': True, 'symlinkRejected': True,
                             'wrongProcessRejected': True, 'fixtureManifestSha256': trusted,
                             'pinnedAnchorSource': 'fixture-code-constant',
                             'candidateV5': False, 'selectionAllowed': False}).decode('ascii'), end='')
        finally:
            if process is not None:
                process.send_signal(signal.SIGTERM)
                process.wait(timeout=5)
                process.stdout.close()
            os.close(child_fd)
            for fd in source_fds:
                os.close(fd)


if __name__ == '__main__':
    main()
