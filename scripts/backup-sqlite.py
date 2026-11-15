"""Create a private, verified SQLite backup and publish it without overwrite.

An interrupted copy can leave a private .partial file, never a completed name.
The directory must be trusted; this does not establish fencing or restore age.
"""
import os
import pathlib
import sqlite3
import stat
import sys
import tempfile


def main():
    if len(sys.argv) != 3:
        raise SystemExit("Usage: backup-sqlite.py <source> <new-destination>")
    source, destination = map(pathlib.Path, sys.argv[1:])
    destination = destination.absolute()
    source_path = source.resolve(strict=True)
    source_identity = source_path.stat()
    if not stat.S_ISREG(source_identity.st_mode):
        raise RuntimeError("SQLite backup source unavailable")
    def check_source():
        current = source_path.stat()
        if (not stat.S_ISREG(current.st_mode) or source.resolve(strict=True) != source_path or
                (current.st_dev, current.st_ino) != (source_identity.st_dev, source_identity.st_ino)):
            raise RuntimeError("SQLite backup source changed")
    source_db = sqlite3.connect(source_path.as_uri() + "?mode=ro", uri=True)
    stage_path = None
    stage_fd = None
    try:
        stage_fd, stage_name = tempfile.mkstemp(prefix=".posta-backup-", suffix=".partial", dir=destination.parent)
        stage_path = pathlib.Path(stage_name)
        backup_db = sqlite3.connect(stage_path)
        try:
            source_db.backup(backup_db)
            if backup_db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise RuntimeError("SQLite backup integrity check failed")
        finally:
            backup_db.close()
        # Detect observed replacement of the named source while copying.
        # This is not a fence against writers or a proof of source freshness.
        check_source()
        os.fsync(stage_fd)
        # link is atomic and fails if the destination already exists, including
        # a symlink. Both names refer to the fully checked file after this point.
        os.link(stage_path, destination, follow_symlinks=False)
        os.unlink(stage_path)
        stage_path = None
        directory_fd = os.open(destination.parent, os.O_RDONLY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        if stage_fd is not None:
            os.close(stage_fd)
        if stage_path is not None:
            stage_path.unlink(missing_ok=True)
        source_db.close()


if __name__ == "__main__":
    main()
