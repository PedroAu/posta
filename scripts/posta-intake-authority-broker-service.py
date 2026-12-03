#!/usr/bin/python3
"""Pinned entrypoint: validate all loaded broker/writer bytes before import."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import stat


PIN_PATH = "/run/credentials/posta-intake-authority-broker.service/posta-intake-authority-broker-source-pin"
PIN_PROTOCOL = "POSTA_INTAKE_AUTHORITY_BROKER_SOURCE_PIN_V1"
FILES = {
    "brokerSourceSha256": "/opt/posta/libexec/posta_intake_authority_broker.py",
    "brokerEntrypointSha256": "/opt/posta/libexec/posta-intake-authority-broker-service.py",
    "authoritySourceSha256": "/opt/posta/libexec/posta_intake_authority_unix.py",
    "authorityEntrypointSha256": "/opt/posta/libexec/posta-intake-authority-broker-writer-service.py",
    "brokerServiceSha256": "/etc/systemd/system/posta-intake-authority-broker.service",
    "writerServiceSha256": "/etc/systemd/system/posta-intake-authority-broker-writer.service",
    "brokerSocketSha256": "/etc/systemd/system/posta-intake-authority-broker.socket",
    "writerSocketSha256": "/etc/systemd/system/posta-intake-authority-broker-writer.socket",
}
DIGEST = re.compile(r"^[a-f0-9]{64}$")


def unavailable():
    return RuntimeError("intake authority broker entrypoint unavailable")


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def read_pin():
    descriptor = os.open(PIN_PATH, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        edge = os.fstat(descriptor)
        if not stat.S_ISREG(edge.st_mode) or edge.st_uid != os.geteuid() or edge.st_gid not in (0, os.getegid()) or edge.st_nlink != 1 or stat.S_IMODE(edge.st_mode) != 0o400 or edge.st_size < 1 or edge.st_size > 65_536:
            raise unavailable()
        data = b""
        while len(data) < edge.st_size:
            chunk = os.read(descriptor, edge.st_size - len(data))
            if not chunk:
                raise unavailable()
            data += chunk
        after = os.fstat(descriptor)
        current = os.lstat(PIN_PATH)
        if (edge.st_dev, edge.st_ino, edge.st_size, edge.st_mtime_ns, edge.st_ctime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns) or (edge.st_dev, edge.st_ino) != (current.st_dev, current.st_ino):
            raise unavailable()
        return data
    finally:
        os.close(descriptor)


def strict_json(data):
    def pairs(items):
        result = {}
        for name, value in items:
            if name in result:
                raise unavailable()
            result[name] = value
        return result
    try:
        return json.loads(data.decode("ascii"), object_pairs_hook=pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise unavailable() from error


def hash_root_file(path):
    current = Path(path).parent
    while True:
        edge = current.lstat()
        if not stat.S_ISDIR(edge.st_mode) or edge.st_uid != 0 or edge.st_mode & 0o022 or current.resolve() != current:
            raise unavailable()
        if current == current.parent:
            break
        current = current.parent
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_nlink != 1 or before.st_size < 1 or before.st_size > 1_048_576 or before.st_mode & 0o022:
            raise unavailable()
        digest = hashlib.sha256()
        total = 0
        while total < before.st_size:
            chunk = os.read(descriptor, min(65_536, before.st_size - total))
            if not chunk:
                raise unavailable()
            digest.update(chunk)
            total += len(chunk)
        after = os.fstat(descriptor)
        current_edge = os.lstat(path)
        if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns) or (before.st_dev, before.st_ino) != (current_edge.st_dev, current_edge.st_ino):
            raise unavailable()
        return digest.hexdigest()
    finally:
        os.close(descriptor)


def validate_before_import():
    data = read_pin()
    value = strict_json(data)
    if not isinstance(value, dict) or set(value) != {"protocol", *FILES} or value["protocol"] != PIN_PROTOCOL or canonical(value) != data:
        raise unavailable()
    for field, path in FILES.items():
        if not isinstance(value[field], str) or not DIGEST.fullmatch(value[field]) or hash_root_file(path) != value[field]:
            raise unavailable()


def main():
    validate_before_import()
    spec = importlib.util.spec_from_file_location("posta_intake_authority_broker", FILES["brokerSourceSha256"])
    if spec is None or spec.loader is None:
        raise unavailable()
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.run_service()


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        raise SystemExit(1)
