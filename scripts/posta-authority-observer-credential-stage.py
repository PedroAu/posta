#!/usr/bin/python3
"""Stage the fixed observer credentials into a read-only, UID-stable view.

PID 1 performs LoadCredential/LoadCredentialEncrypted.  This root-only oneshot
validates the resulting bytes and atomically publishes a root-owned directory
which is exposed read-only to the long-running observer.  It never implements
decryption and never prints credential content.
"""

import grp
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys


UNIT = "posta-authority-observer-credentials.service"
SOURCE = Path(f"/run/credentials/{UNIT}")
PARENT = Path("/run/posta-authority-observer-credentials")
GENERATION = "authority-observed-closed-v1"
FINAL = PARENT / GENERATION
GROUP = "posta-observer-credentials"
OPENSSL = "/usr/bin/openssl"
NAMES = (
    "posta-authority-observer-config",
    "posta-authority-observer-certificate",
    "posta-authority-observer-private-key",
    "posta-authority-observer-server-ca",
)
MANIFEST = "manifest.json"
LIMITS = {
    "posta-authority-observer-config": 4096,
    "posta-authority-observer-certificate": 16384,
    "posta-authority-observer-private-key": 16384,
    "posta-authority-observer-server-ca": 16384,
}
HASH = re.compile(r"^[0-9a-f]{64}$")
STABLE = (
    "st_dev", "st_ino", "st_mode", "st_uid", "st_gid", "st_nlink",
    "st_size", "st_mtime_ns", "st_ctime_ns",
)


def require(value):
    if not value:
        raise RuntimeError("authority observer credential staging unavailable")


def _same(left, right):
    return all(getattr(left, field) == getattr(right, field) for field in STABLE)


def _pairs(items):
    value = {}
    for name, item in items:
        require(name not in value)
        value[name] = item
    return value


def _directory(path, uid, gid=None, modes=()):
    info = path.lstat()
    require(
        stat.S_ISDIR(info.st_mode)
        and info.st_uid == uid
        and (gid is None or info.st_gid == gid)
        and (not modes or stat.S_IMODE(info.st_mode) in modes)
        and not path.is_symlink()
        and path.resolve() == path
    )
    return info


def _read_source(path, limit, expected_uid=0):
    descriptor = os.open(
        path,
        os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK,
    )
    try:
        before = os.fstat(descriptor)
        require(
            stat.S_ISREG(before.st_mode)
            and before.st_uid == expected_uid
            and before.st_nlink == 1
            and not before.st_mode & 0o077
            and 0 < before.st_size <= limit
        )
        value = bytearray()
        while len(value) <= limit:
            chunk = os.read(descriptor, min(65536, limit + 1 - len(value)))
            if not chunk:
                break
            value.extend(chunk)
        after = os.fstat(descriptor)
        require(
            len(value) == before.st_size
            and len(value) <= limit
            and _same(before, after)
            and _same(after, path.lstat())
        )
        return value
    finally:
        os.close(descriptor)


def _run(arguments, limit=65536):
    require(arguments and arguments[0] == OPENSSL)
    result = subprocess.run(
        arguments,
        check=False,
        capture_output=True,
        stdin=subprocess.DEVNULL,
        timeout=5,
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
    )
    require(
        result.returncode == 0
        and len(result.stdout) <= limit
        and len(result.stderr) <= limit
    )
    return result.stdout


def _validate_material(directory):
    config_path = directory / NAMES[0]
    certificate_path = directory / NAMES[1]
    key_path = directory / NAMES[2]
    ca_path = directory / NAMES[3]
    try:
        config = json.loads(config_path.read_bytes(), object_pairs_hook=_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeError("authority observer credential staging unavailable") from error
    require(
        isinstance(config, dict)
        and isinstance(config.get("certificateSha256"), str)
        and HASH.fullmatch(config["certificateSha256"]) is not None
    )
    require(key_path.read_bytes().startswith(b"-----BEGIN PRIVATE KEY-----\n"))
    for path in (certificate_path, ca_path):
        require(path.read_bytes().startswith(b"-----BEGIN CERTIFICATE-----\n"))
        _run([OPENSSL, "x509", "-in", str(path), "-noout", "-checkend", "0"])
    certificate_text = _run(
        [OPENSSL, "x509", "-in", str(certificate_path), "-noout", "-text"]
    )
    ca_text = _run([OPENSSL, "x509", "-in", str(ca_path), "-noout", "-text"])
    require(b"TLS Web Client Authentication" in certificate_text)
    require(b"CA:TRUE" in ca_text)
    _run([OPENSSL, "pkey", "-in", str(key_path), "-noout", "-check"])
    certificate_public = _run(
        [OPENSSL, "x509", "-in", str(certificate_path), "-pubkey", "-noout"]
    )
    key_public = _run([OPENSSL, "pkey", "-in", str(key_path), "-pubout"])
    require(certificate_public == key_public)
    fingerprint = _run(
        [OPENSSL, "x509", "-in", str(certificate_path), "-noout", "-fingerprint", "-sha256"]
    ).decode("ascii").strip().split("=", 1)
    require(
        len(fingerprint) == 2
        and fingerprint[0].replace(" ", "").upper() == "SHA256FINGERPRINT"
        and fingerprint[1].replace(":", "").lower() == config["certificateSha256"]
    )
    return config["certificateSha256"], hashlib.sha256(certificate_public).hexdigest()


def _write(path, value, gid, mode=0o440):
    descriptor = os.open(
        path,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
        0o400,
    )
    try:
        created = os.fstat(descriptor)
        require(created.st_uid == 0 and created.st_gid == gid)
        os.fchmod(descriptor, mode)
        offset = 0
        while offset < len(value):
            count = os.write(descriptor, value[offset:])
            require(count > 0)
            offset += count
        os.fsync(descriptor)
        info = os.fstat(descriptor)
        require(
            stat.S_ISREG(info.st_mode)
            and info.st_uid == 0
            and info.st_gid == gid
            and info.st_nlink == 1
            and stat.S_IMODE(info.st_mode) == mode
            and info.st_size == len(value)
        )
    finally:
        os.close(descriptor)


def stage(source=SOURCE, parent=PARENT, final=FINAL, gid=None):
    group_id = grp.getgrnam(GROUP).gr_gid if gid is None else gid
    require(group_id > 0 and final.parent == parent and final.name == GENERATION)
    _directory(source, 0)
    _directory(parent, 0)
    require(not any(parent.iterdir()) and not final.exists())
    values = {}
    temporary = parent / f".tmp-{os.getpid()}"
    os.mkdir(temporary, 0o700)
    try:
        require(temporary.parent == parent and not temporary.is_symlink())
        for name in NAMES:
            values[name] = _read_source(source / name, LIMITS[name])
            _write(temporary / name, values[name], group_id)
        fingerprint, public_digest = _validate_material(temporary)
        manifest_value = {
            "version": 1,
            "generation": GENERATION,
            "certificateSha256": fingerprint,
            "publicKeySha256": public_digest,
            "files": {
                name: hashlib.sha256(values[name]).hexdigest() for name in NAMES
            },
        }
        manifest = (
            json.dumps(manifest_value, sort_keys=True, separators=(",", ":")) + "\n"
        ).encode("ascii")
        _write(temporary / MANIFEST, manifest, group_id)
        descriptor = os.open(temporary, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            created = os.fstat(descriptor)
            require(created.st_uid == 0 and created.st_gid == group_id)
            os.fchmod(descriptor, 0o550)
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
        require(not final.exists())
        os.rename(temporary, final)
        parent_fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            os.fsync(parent_fd)
        finally:
            os.close(parent_fd)
        _directory(final, 0, group_id, (0o550,))
        return manifest_value
    finally:
        for value in values.values():
            value[:] = b"\0" * len(value)
        if temporary.exists():
            _safe_remove(temporary, group_id, complete=False)


def _safe_remove(directory, gid, complete=True, expected_uid=0):
    info = directory.lstat()
    require(
        stat.S_ISDIR(info.st_mode)
        and info.st_uid == expected_uid
        and info.st_gid in (0, gid)
        and stat.S_IMODE(info.st_mode) in (0o550, 0o700)
        and not directory.is_symlink()
        and directory.resolve() == directory
    )
    require(info.st_nlink >= 2)
    descriptor = os.open(
        directory,
        os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
    )
    try:
        opened = os.fstat(descriptor)
        require(_same(info, opened))
        if stat.S_IMODE(opened.st_mode) == 0o550:
            os.fchmod(descriptor, 0o700)
            os.fsync(descriptor)
    finally:
        os.close(descriptor)
    allowed = set(NAMES) | {MANIFEST}
    entries = list(directory.iterdir())
    observed = {entry.name for entry in entries}
    require(observed == allowed if complete else observed.issubset(allowed))
    for entry in entries:
        item = entry.lstat()
        require(
            stat.S_ISREG(item.st_mode)
            and item.st_uid == expected_uid
            and item.st_gid in (0, gid)
            and item.st_nlink == 1
            and stat.S_IMODE(item.st_mode) in (0o400, 0o440)
            and not entry.is_symlink()
        )
        entry.unlink()
    directory.rmdir()


def cleanup(parent=PARENT, final=FINAL, gid=None, expected_uid=0):
    group_id = grp.getgrnam(GROUP).gr_gid if gid is None else gid
    if not parent.exists():
        return
    _directory(parent, expected_uid)
    entries = list(parent.iterdir())
    require(all(entry == final or entry.name.startswith(".tmp-") for entry in entries))
    for entry in entries:
        _safe_remove(
            entry,
            group_id,
            complete=entry == final,
            expected_uid=expected_uid,
        )
    descriptor = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def main():
    require(
        sys.platform == "linux"
        and os.geteuid() == 0
        and os.environ.get("NODE_ENV") == "production"
        and os.environ.get("CREDENTIALS_DIRECTORY", str(SOURCE)) == str(SOURCE)
        and sys.argv[1:] in ([], ["--cleanup"])
        and not any(
            value
            for name, value in os.environ.items()
            if name.startswith(("AWS_", "SES_", "SQS_"))
            or name in {"SEND_ENABLED", "TEST_SEND_ENABLED", "EMAIL_PROVIDER"}
        )
    )
    if sys.argv[1:] == ["--cleanup"]:
        cleanup()
    else:
        stage()


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        sys.stderr.write("authority observer credential staging unavailable\n")
        raise SystemExit(1)
