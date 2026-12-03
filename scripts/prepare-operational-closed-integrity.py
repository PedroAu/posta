#!/usr/bin/python3
"""Create the root-owned release manifest for the CLOSED generation."""
import hashlib
import json
import os
from pathlib import Path
import stat
import sys

ROOT = Path("/opt/posta/releases/operational-closed-v1")
MANIFEST = ROOT / "operational-closed-integrity.json"
FIXED = (
    "bin/node",
    "bin/python3",
    "scripts/prepare-operational-closed-integrity.py",
    "scripts/posta-operational-closed-peer.py",
    "scripts/posta-operational-closed-supervisor.py",
    "scripts/posta-coordinator-operational-closed.mjs",
    "scripts/posta-receiver-operational-closed.mjs",
    "scripts/posta-worker-operational-closed.mjs",
    "units/posta-operational-closed.target",
    "units/system-posta.slice",
    "units/posta-operational-closed.socket",
    "units/posta-receiver.socket",
    "units/posta-coordinator-supervisor.service",
    "units/posta-coordinator.service",
    "units/posta-receiver.service",
    "units/posta-worker.service",
)


def require(value):
    if not value:
        raise RuntimeError("operational closed integrity unavailable")


def protected(path, directory=False):
    require(path.is_absolute() and path.resolve() == path)
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode))
    require(info.st_uid == 0 and not info.st_mode & 0o022)
    if not directory:
        require(info.st_nlink == 1 and 0 < info.st_size <= 536_870_912)
    return info


def open_root_owned(path, final_flags):
    parent = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        for component in path.parts[1:-1]:
            current = os.open(
                component,
                os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                dir_fd=parent,
            )
            info = os.fstat(current)
            require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022)
            os.close(parent)
            parent = current
        return os.open(path.name, final_flags | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent)
    finally:
        os.close(parent)


def digest(path):
    before = protected(path)
    value = hashlib.sha256()
    fd = open_root_owned(path, os.O_RDONLY)
    try:
        opened = os.fstat(fd)
        require((before.st_dev, before.st_ino) == (opened.st_dev, opened.st_ino))
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            value.update(chunk)
        after = os.fstat(fd)
        fields = ("st_dev", "st_ino", "st_mode", "st_uid", "st_gid", "st_nlink", "st_size", "st_mtime_ns", "st_ctime_ns")
        require(all(getattr(opened, name) == getattr(after, name) for name in fields))
        require(all(getattr(opened, name) == getattr(path.lstat(), name) for name in fields))
        return value.hexdigest()
    finally:
        os.close(fd)


def files():
    protected(ROOT, directory=True)
    protected(ROOT / "server", directory=True)
    protected(ROOT / "scripts", directory=True)
    protected(ROOT / "units", directory=True)
    selected = set(FIXED)
    for path in (ROOT / "server").rglob("*.mjs"):
        require(path.is_file() and not path.is_symlink())
        selected.add(path.relative_to(ROOT).as_posix())
    return tuple(sorted(selected))


def main():
    require(sys.platform == "linux" and os.geteuid() == 0 and len(sys.argv) == 1)
    require(not MANIFEST.exists())
    entries = {name: digest(ROOT / name) for name in files()}
    payload = {"version": 1, "files": entries}
    raw = (json.dumps(payload, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")
    fd = os.open(MANIFEST, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o400)
    try:
        require(os.write(fd, raw) == len(raw))
        os.fsync(fd)
    finally:
        os.close(fd)
    directory = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        sys.stderr.write("operational closed integrity unavailable\n")
        sys.exit(1)
