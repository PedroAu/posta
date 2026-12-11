#!/usr/bin/python3
"""Bootstrap for the isolated read-only E2 pre-open service fixture."""

import errno
from contextlib import ExitStack
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import types


UNIT = "posta-intake-closed-e2-preopen.service"
CREDENTIALS = f"/run/credentials/{UNIT}"
TOOLS = "/run/posta-closed-e2-service-tools"
UID = GID = 23101
PIN = "posta-closed-e2-service-pin"
PRIVILEGED = "/run/posta-closed-e2-service-authority"
MODULES = ("posta_main_receipt_closed_pair_fixture.py", "posta_main_receipt_closed_e2_openat_fixture.py")
ENTRY = "posta-intake-closed-e2-preopen-service.py"
_DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
_STAMP = ("st_dev", "st_ino", "st_uid", "st_gid", "st_mode", "st_nlink", "st_size", "st_mtime_ns", "st_ctime_ns")


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def stamp(info):
    return tuple(getattr(info, field) for field in _STAMP)


def module_directory():
    current = os.open("/", _DIR)
    try:
        for part in TOOLS.strip("/").split("/"):
            previous, current = current, os.open(part, _DIR, dir_fd=current)
            os.close(previous)
            info = os.fstat(current)
            require((info.st_uid, info.st_gid) == (0, 0) and info.st_mode & 0o022 == 0,
                    "module directory is not root-protected")
        return os.dup(current)
    finally:
        os.close(current)


def read_pinned(directory, name, *, owners, mode, limit):
    with os.fdopen(os.open(name, _FILE, dir_fd=directory), "rb") as stream:
        info = os.fstat(stream.fileno())
        require(info.st_uid in owners and stat.S_ISREG(info.st_mode) and
                stat.S_IMODE(info.st_mode) == mode and info.st_nlink == 1 and 0 < info.st_size <= limit,
                "unprotected service input")
        raw = stream.read(limit + 1)
        require(len(raw) == info.st_size and stamp(info) == stamp(os.fstat(stream.fileno())) ==
                stamp(os.stat(name, dir_fd=directory, follow_symlinks=False)), "service input drifted")
        return raw


def read_trust():
    directory = os.open(CREDENTIALS, _DIR)
    try:
        info = os.fstat(directory)
        require(info.st_uid in (0, UID) and info.st_gid in (0, GID) and
                stat.S_IMODE(info.st_mode) in (0o500, 0o700), "unprotected systemd credential directory")
        raw = read_pinned(directory, PIN, owners=(0, UID), mode=0o400, limit=4096)
    finally:
        os.close(directory)
    trust = json.loads(raw.decode("ascii"))
    require((json.dumps(trust, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii") == raw and
            trust.keys() == {"protocol", "version", "modules", "controls"} and
            trust["protocol"] == "POSTA_CLOSED_E2_SERVICE_PREOPEN_PIN_V1" and
            type(trust["version"]) is int and trust["version"] == 1 and
            type(trust["modules"]) is dict and trust["modules"].keys() == {*MODULES, ENTRY} and
            type(trust["controls"]) is dict and
            all(type(value) is str and re.fullmatch(r"[0-9a-f]{64}", value)
                for value in (*trust["modules"].values(), *trust["controls"].values())),
            "invalid independent service credential")
    return trust


def load_verified_modules(trust):
    directory = module_directory()
    try:
        captured = {name: read_pinned(directory, name, owners=(0,), mode=0o444, limit=65536)
                    for name in (*MODULES, ENTRY)}
        require(all(hashlib.sha256(raw).hexdigest() == trust["modules"][name] for name, raw in captured.items()),
                "service module hash mismatch")
    finally:
        os.close(directory)
    pair = types.ModuleType("posta_service_verified_pair")
    gate = types.ModuleType("posta_service_verified_gate")
    for name, module in zip(MODULES, (pair, gate)):
        module.__file__ = TOOLS + "/" + name
        if module is gate:
            module._VERIFIED_PAIR_CONTRACT = pair
        exec(compile(captured[name], module.__file__, "exec"), module.__dict__)
    return gate


def require_denied(path, flags):
    try:
        fd = os.open(path, flags, 0o600)
    except OSError as error:
        require(error.errno in (errno.EROFS, errno.EACCES, errno.EPERM, errno.ENOENT), "unexpected isolation error")
    else:
        os.close(fd)
        raise ValueError("service unexpectedly accessed a protected path")


def main():
    require(sys.platform == "linux" and sys.argv[1:] == [] and Path("/.dockerenv").is_file() and
            os.getresuid() == (UID, UID, UID) and os.getresgid() == (GID, GID, GID) and
            os.environ.get("CREDENTIALS_DIRECTORY") == CREDENTIALS, "unexpected candidate unit identity")
    status = dict(line.split(":", 1) for line in Path("/proc/self/status").read_text().splitlines() if ":" in line)
    require(status["Uid"].split() == [str(UID)] * 4 and status["Gid"].split() == [str(GID)] * 4 and
            all(int(status[name], 16) == 0 for name in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")) and
            status["NoNewPrivs"].strip() == "1", "candidate unit has elevated privileges")
    invocation = os.environ.get("INVOCATION_ID")
    require(invocation and re.fullmatch(r"[0-9a-f]{32}", invocation), "invalid candidate invocation")
    trust = read_trust()
    gate = load_verified_modules(trust)
    require_denied(PRIVILEGED + "/" + PIN, os.O_RDONLY | os.O_NOFOLLOW)
    fixed = {"source": 9, "target": 4}
    with ExitStack() as close:
        with gate.closed_e2_service_originals_fixture(trust["controls"]) as (originals, control):
            copies = {}
            for role, fd in originals.items():
                copies[role] = fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 10)
                close.callback(os.close, copies[role])
        for role, fd in fixed.items():
            os.dup2(copies[role], fd, inheritable=False)
            close.callback(os.close, fd)
        with gate.closed_e2_service_originals_fixture(trust["controls"], expected_control=control) as (originals, _):
            require(read_trust() == trust and originals == fixed, "independent controls or descriptor mapping changed")
            facts = {role: gate._stamp(os.fstat(fd)) for role, fd in originals.items()}
            require_denied(gate.SERVICE_CONTROL + "/service-write-probe", os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            for fd in originals.values():
                try:
                    os.fchmod(fd, 0o444)
                except OSError as error:
                    require(error.errno in (errno.EROFS, errno.EACCES, errno.EPERM), "unexpected seal fence error")
                else:
                    raise ValueError("service can chmod an original")
    print(json.dumps({"uid": UID, "gid": GID, "invocation": invocation, "originals": facts,
                      "fixtureOnly": True, "readOnly": True, "privateControlsProtected": True, "fds": fixed,
                      "sqliteOpened": False, "scopeAvailable": False, "selectionActive": False, "send": False},
                     sort_keys=True))


if __name__ == "__main__":
    original_opens = []

    def audit(event, args):
        if event == "open" and isinstance(args[0], str) and (".sqlite" in args[0] or "spool" in args[0]):
            original_opens.append(args[0])

    sys.addaudithook(audit)
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(json.dumps({"refused": str(error), "originalOpens": len(original_opens)}, sort_keys=True))
        sys.exit(1)
