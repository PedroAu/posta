#!/usr/bin/python3
"""Exercise the real V2 coordinator artifact loader under the release policy."""

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys


CREDENTIAL_DIRECTORY = Path("/run/credentials/posta-intake-coordinator.service")
PIN_PATH = Path("/tmp/posta-coordinator-v2-anchor-pin/anchor.sha256")
SETUP_MARKER = b'{"protocol":"POSTA_COORDINATOR_V2_ARTIFACT_PREPARATION_FIXTURE_V1","setupComplete":true}\n'
ENTRY_MARKER = b"POSTA_COORDINATOR_V2_ARTIFACTS_OK\n"
ARTIFACTS = (
    "posta-authority-v2-handover.json",
    "posta-authority-v2-main-plan.json",
    "posta-authority-v2-dlq-plan.json",
    "posta-authority-v2-main-bundle.json",
    "posta-authority-v2-dlq-bundle.json",
    "posta-authority-v2-administrative-public-key.pem",
    "posta-authority-v2-main-witness-public-key.pem",
    "posta-authority-v2-dlq-witness-public-key.pem",
    "posta-authority-v2-main-witness-pins.json",
    "posta-authority-v2-dlq-witness-pins.json",
    "posta-authority-v2-anchor.json",
)


def unavailable():
    return RuntimeError("coordinator v2 artifact fixture unavailable")


def require(condition):
    if not condition:
        raise unavailable()


def file_identity(path, uid, gid, mode):
    info = path.lstat()
    require(
        stat.S_ISREG(info.st_mode)
        and info.st_uid == uid
        and info.st_gid == gid
        and stat.S_IMODE(info.st_mode) == mode
        and info.st_nlink == 1
        and info.st_size > 0
    )
    return (
        info.st_dev,
        info.st_ino,
        info.st_size,
        info.st_mtime_ns,
        info.st_ctime_ns,
        hashlib.sha256(path.read_bytes()).hexdigest(),
    )


def validate_setup():
    directory = CREDENTIAL_DIRECTORY.lstat()
    require(
        stat.S_ISDIR(directory.st_mode)
        and directory.st_uid == 1000
        and directory.st_gid == 1000
        and stat.S_IMODE(directory.st_mode) == 0o500
        and set(item.name for item in CREDENTIAL_DIRECTORY.iterdir()) == set(ARTIFACTS)
    )
    identities = {
        name: file_identity(CREDENTIAL_DIRECTORY / name, 1000, 1000, 0o400)
        for name in ARTIFACTS
    }
    pin_identity = file_identity(PIN_PATH, 0, 0, 0o444)
    pin = PIN_PATH.read_bytes()
    require(len(pin) == 65 and re.fullmatch(rb"[a-f0-9]{64}\n", pin) is not None)
    return identities, pin_identity


def corrupt_pin():
    original = PIN_PATH.read_bytes()
    replacement = (b"0" if original[:1] != b"0" else b"1") + original[1:]
    os.chmod(PIN_PATH, 0o600)
    descriptor = os.open(PIN_PATH, os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW)
    try:
        offset = 0
        while offset < len(replacement):
            count = os.write(descriptor, replacement[offset:])
            require(count > 0)
            offset += count
        os.fsync(descriptor)
    finally:
        os.close(descriptor)
    os.chown(PIN_PATH, 0, 0)
    os.chmod(PIN_PATH, 0o444)
    require(PIN_PATH.read_bytes() == replacement)
    file_identity(PIN_PATH, 0, 0, 0o444)


def run_loader(node, bundle, loader, bootstrap):
    sources = [
        os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
        for path in (bundle, loader, bootstrap, PIN_PATH)
    ]
    helper = (
        "import base64,os,sys\n"
        "node=sys.argv[1]\n"
        "sources=tuple(int(value) for value in sys.argv[2:6])\n"
        "for source,target in zip(sources,(20,21,22,25)):os.dup2(source,target,inheritable=True)\n"
        "for source in sources:\n"
        "  if source not in (20,21,22,25):os.close(source)\n"
        "size=os.fstat(21).st_size\n"
        "if not 0<size<=65536:raise RuntimeError('loader unavailable')\n"
        "value=os.pread(21,size,0)\n"
        "if len(value)!=size:raise RuntimeError('loader unavailable')\n"
        "loader='data:text/javascript;base64,'+base64.b64encode(value).decode('ascii')\n"
        "os.setgid(1000)\n"
        "os.setuid(1000)\n"
        "os.environ['SYSTEMD_EXEC_PID']=str(os.getpid())\n"
        "args=(node,'--no-addons','--permission','--allow-worker','--allow-fs-read=/proc/self/fd/20','--allow-fs-read=/proc/self/fd/21','--allow-fs-read=/proc/self/fd/22','--allow-fs-read=/proc/self/fd/25','--allow-fs-read=/run/credentials/posta-intake-coordinator.service',f'--experimental-loader={loader}','--import=posta:intake-bootstrap','--input-type=module','--eval=import \\'posta:intake-entry\\';')\n"
        "os.execve(node,args,os.environ)\n"
    )
    environment = {
        "PATH": "/usr/bin:/bin",
        "LC_ALL": "C",
        "TZ": "UTC",
        "NODE_ENV": "production",
        "NODE_NO_WARNINGS": "1",
        "POSTA_INTAKE_ROLE": "coordinator",
        "POSTA_COORDINATOR_ANCHOR_FD": "25",
        "CREDENTIALS_DIRECTORY": str(CREDENTIAL_DIRECTORY),
        "INVOCATION_ID": "a" * 32,
    }
    try:
        process = subprocess.run(
            [sys.executable, "-I", "-c", helper, node, *(str(fd) for fd in sources)],
            check=False,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=15,
            env=environment,
            pass_fds=tuple(sources),
        )
    finally:
        for descriptor in sources:
            os.close(descriptor)
    require(len(process.stdout) <= 4096 and len(process.stderr) <= 4096)
    return process


def main():
    require(
        sys.platform == "linux"
        and os.geteuid() == 0
        and len(sys.argv) == 7
        and sys.argv[6] in ("positive", "negative-pin")
    )
    node, setup, bundle, loader, bootstrap, mode = sys.argv[1:]
    version = subprocess.run(
        [node, "--version"],
        check=False,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=5,
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "TZ": "UTC"},
    )
    require(version.returncode == 0 and version.stdout == b"v22.23.5\n" and not version.stderr)
    setup_result = subprocess.run(
        [node, setup],
        check=False,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=15,
        env={
            "PATH": "/usr/bin:/bin",
            "LC_ALL": "C",
            "TZ": "UTC",
            "NODE_ENV": "production",
            "AWS_LAMBDA_FUNCTION_NAME": "posta-coordinator-v2-artifact-preparation-fixture",
        },
    )
    require(
        setup_result.returncode == 0
        and setup_result.stdout == SETUP_MARKER
        and setup_result.stderr == b""
    )
    identities, _pin_identity = validate_setup()
    if mode == "negative-pin":
        corrupt_pin()
    process = run_loader(node, bundle, loader, bootstrap)
    require(validate_setup()[0] == identities)
    if mode == "positive":
        require(process.returncode == 0 and process.stdout == ENTRY_MARKER and process.stderr == b"")
    else:
        require(process.returncode == 70 and process.stdout == b"" and process.stderr == b"")
    print(
        json.dumps(
            {
                "credentialsUnchanged": True,
                "loaderAccepted": mode == "positive",
                "loaderRejectedPin": mode == "negative-pin",
                "mode": mode,
                "node": "22.23.5",
                "setupComplete": True,
            },
            sort_keys=True,
            separators=(",", ":"),
        )
    )


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        raise SystemExit(1)
