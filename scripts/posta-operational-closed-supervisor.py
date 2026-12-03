#!/usr/bin/python3
"""Fail-closed watchdog for the fixed OPERATIONAL_CLOSED generation."""
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import select
import signal
import socket
import stat
import subprocess
import sys
import threading
import time

UNIT = "posta-coordinator-supervisor.service"
ROOT = Path("/opt/posta/releases/operational-closed-v1")
MANIFEST = ROOT / "operational-closed-integrity.json"
SYSTEMD = Path("/etc/systemd/system")
ROLES = {
    "coordinator": ("posta-coordinator.service", "posta-coordinator"),
    "receiver": ("posta-receiver.service", "posta-receiver"),
    "worker": ("posta-worker.service", "posta-worker"),
}
UNIT_FILES = (
    "posta-operational-closed.target", "system-posta.slice",
    "posta-operational-closed.socket", "posta-receiver.socket",
    "posta-coordinator-supervisor.service", "posta-coordinator.service",
    "posta-receiver.service", "posta-worker.service",
)
RUNTIME_FILES = (
    "bin/node", "bin/python3", "scripts/prepare-operational-closed-integrity.py",
    "scripts/posta-operational-closed-peer.py",
    "scripts/posta-operational-closed-supervisor.py",
    "scripts/posta-coordinator-operational-closed.mjs",
    "scripts/posta-receiver-operational-closed.mjs",
    "scripts/posta-worker-operational-closed.mjs",
)
DATABASES = (Path("/opt/posta/data/posta.db"), Path("/var/lib/posta-coordinator/spool.db"))
STABLE_FIELDS = (
    "st_dev", "st_ino", "st_mode", "st_uid", "st_gid", "st_nlink",
    "st_size", "st_mtime_ns", "st_ctime_ns",
)


def require(value):
    if not value:
        raise RuntimeError("operational closed supervisor unavailable")


def exact_stat(left, right):
    return all(getattr(left, name) == getattr(right, name) for name in STABLE_FIELDS)


def strict_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result)
        result[key] = value
    return result


def protected_file(path, root_owned=True):
    require(path.is_absolute() and path.resolve() == path)
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size > 0)
    if root_owned:
        require(info.st_uid == 0 and not info.st_mode & 0o022)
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


def digest(path, root_owned=True):
    before = protected_file(path, root_owned)
    fd = (
        open_root_owned(path, os.O_RDONLY)
        if root_owned
        else os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    )
    try:
        opened = os.fstat(fd)
        require(exact_stat(before, opened))
        value = hashlib.sha256()
        total = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            value.update(chunk)
            total += len(chunk)
        after = os.fstat(fd)
        require(total == opened.st_size and exact_stat(opened, after))
        require(exact_stat(opened, path.lstat()))
        return value.hexdigest()
    finally:
        os.close(fd)


def expected_manifest_files():
    server = tuple(sorted(
        path.relative_to(ROOT).as_posix()
        for path in (ROOT / "server").rglob("*.mjs")
    ))
    return set(RUNTIME_FILES + tuple(f"units/{name}" for name in UNIT_FILES) + server)


def load_manifest():
    raw = MANIFEST.read_bytes()
    require(len(raw) <= 1_048_576 and raw.endswith(b"\n"))
    value = json.loads(raw, object_pairs_hook=strict_object)
    require(set(value) == {"version", "files"} and value["version"] == 1)
    files = value["files"]
    require(isinstance(files, dict) and set(files) == expected_manifest_files())
    require(all(re.fullmatch(r"[a-f0-9]{64}", item) for item in files.values()))
    canonical = (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")
    require(raw == canonical)
    return files, hashlib.sha256(raw).hexdigest()


def verify_artifacts(files, manifest_hash):
    require(digest(MANIFEST) == manifest_hash)
    for name, expected in files.items():
        require(digest(ROOT / name) == expected)
    for name in UNIT_FILES:
        require(digest(SYSTEMD / name) == files[f"units/{name}"])
        output = subprocess.run(
            [
                "/usr/bin/systemctl", "--system", "show",
                "--property=FragmentPath,DropInPaths", name,
            ],
            check=True, capture_output=True, text=True, timeout=3,
            env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
        ).stdout.splitlines()
        require(all("=" in line for line in output))
        fields = dict(line.split("=", 1) for line in output)
        require(fields == {"FragmentPath": str(SYSTEMD / name), "DropInPaths": ""})


def process_cgroup(pid):
    entries = Path(f"/proc/{pid}/cgroup").read_text(encoding="ascii").splitlines()
    unified = [line.split("::", 1)[1] for line in entries if line.startswith("0::")]
    require(len(unified) == 1)
    return os.path.normpath(unified[0])


def systemd_fields(unit):
    keys = (
        "MainPID,ControlPID,ControlGroup,InvocationID,ActiveState,Restart,TasksCurrent,"
        "FragmentPath,DropInPaths,ExecStart,User,Group,PrivateNetwork,"
        "RestrictAddressFamilies,ProtectSystem"
    )
    output = subprocess.run(
        ["/usr/bin/systemctl", "--system", "show", f"--property={keys}", unit],
        check=True, capture_output=True, text=True, timeout=3,
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
    ).stdout.splitlines()
    require(all("=" in line for line in output))
    fields = dict(line.split("=", 1) for line in output)
    require(set(fields) == set(keys.split(",")))
    return fields


def supervisor_identity():
    fields = systemd_fields(UNIT)
    require(fields["MainPID"] == str(os.getpid()))
    require(fields["ControlGroup"] == process_cgroup(os.getpid()))
    require(fields["ControlGroup"].endswith("/system.slice/" + UNIT))
    require(fields["ActiveState"] in ("active", "activating") and fields["Restart"] == "no")
    require(fields["ControlPID"] == "0")
    require(fields["TasksCurrent"].isdigit() and int(fields["TasksCurrent"]) >= 1)
    require(fields["FragmentPath"] == str(SYSTEMD / UNIT) and not fields["DropInPaths"])
    require(str(ROOT / "bin/python3") in fields["ExecStart"])
    require(str(ROOT / "scripts/posta-operational-closed-supervisor.py") in fields["ExecStart"])
    require(fields["User"] in ("", "root") and fields["Group"] == "posta-channel")
    require(fields["PrivateNetwork"] == "yes")
    require(fields["RestrictAddressFamilies"] == "AF_UNIX" and fields["ProtectSystem"] == "strict")
    require(re.fullmatch(r"[a-f0-9]{32}", fields["InvocationID"]) is not None)
    require(os.environ.get("INVOCATION_ID") == fields["InvocationID"])


def process_status(pid, uid, gid):
    values = {}
    for line in Path(f"/proc/{pid}/status").read_text(encoding="ascii").splitlines():
        if ":" in line:
            key, value = line.split(":", 1)
            values[key] = value.strip()
    require(values["State"].split()[0] not in {"T", "t", "X", "Z"})
    require([int(value) for value in values["Uid"].split()] == [uid] * 4)
    require([int(value) for value in values["Gid"].split()][:3] == [gid] * 3)


def database_fds(pid, coordinator):
    seen = {str(path): [] for path in DATABASES}
    for entry in Path(f"/proc/{pid}/fd").iterdir():
        try:
            target = os.readlink(entry)
        except FileNotFoundError:
            continue
        if target in seen:
            flags_line = next(
                line for line in Path(f"/proc/{pid}/fdinfo/{entry.name}").read_text(encoding="ascii").splitlines()
                if line.startswith("flags:")
            )
            require(int(flags_line.split()[1], 8) & os.O_ACCMODE == os.O_RDONLY)
            seen[target].append(int(entry.name))
    require(all(bool(items) is coordinator for items in seen.values()))


def sidecars_absent():
    for path in DATABASES:
        for suffix in ("-wal", "-shm", "-journal"):
            require(not Path(f"{path}{suffix}").exists())


def database_hashes():
    sidecars_absent()
    values = {
        str(path): (
            digest(path, root_owned=False),
            tuple(getattr(path.lstat(), name) for name in STABLE_FIELDS),
        )
        for path in DATABASES
    }
    sidecars_absent()
    return values


def executable_identity(pid, _role):
    require(Path(f"/proc/{pid}/exe").resolve() == ROOT / "bin/node")


def observe_roles(bound):
    observed = {}
    for role, (unit, username) in ROLES.items():
        fields = systemd_fields(unit)
        require(fields["ActiveState"] == "active" and fields["Restart"] == "no")
        require(fields["ControlPID"] == "0")
        require(fields["TasksCurrent"].isdigit() and int(fields["TasksCurrent"]) >= 1)
        require(fields["FragmentPath"] == str(SYSTEMD / unit) and not fields["DropInPaths"])
        require(str(ROOT / "bin/python3") in fields["ExecStart"])
        require(str(ROOT / "scripts/posta-operational-closed-peer.py") in fields["ExecStart"])
        require(fields["User"] == username and fields["Group"] == "posta-channel")
        require(fields["PrivateNetwork"] == "yes")
        require(fields["RestrictAddressFamilies"] == "AF_UNIX" and fields["ProtectSystem"] == "strict")
        require(fields["MainPID"].isdigit() and int(fields["MainPID"]) > 1)
        pid = int(fields["MainPID"])
        identity = pwd.getpwnam(username)
        require(fields["ControlGroup"] == process_cgroup(pid))
        require(fields["ControlGroup"].endswith(f"/system.slice/system-posta.slice/{unit}"))
        cgroup_procs = Path("/sys/fs/cgroup" + fields["ControlGroup"] + "/cgroup.procs")
        require(cgroup_procs.read_text(encoding="ascii").split() == [str(pid)])
        require(re.fullmatch(r"[a-f0-9]{32}", fields["InvocationID"]) is not None)
        process_status(pid, identity.pw_uid, identity.pw_gid)
        executable_identity(pid, role)
        database_fds(pid, role == "coordinator")
        current = (pid, fields["InvocationID"], fields["ControlGroup"])
        if bound is not None:
            require(current == bound[role][:3])
            poller = select.poll()
            poller.register(bound[role][3], select.POLLIN)
            require(not poller.poll(0))
        observed[role] = current
    if bound is not None:
        return bound
    pinned = {}
    try:
        for role, current in observed.items():
            pidfd = os.pidfd_open(current[0])
            poller = select.poll()
            poller.register(pidfd, select.POLLIN)
            require(not poller.poll(0))
            pinned[role] = (*current, pidfd)
        return pinned
    except BaseException:
        for item in pinned.values():
            os.close(item[3])
        raise


def main():
    require(sys.platform == "linux" and os.geteuid() == 0 and len(sys.argv) == 1)
    require(os.environ.get("NODE_ENV") == "production")
    require(not any(value for name, value in os.environ.items() if name.startswith(("AWS_", "SES_", "SQS_"))))
    supervisor_identity()
    files, manifest_hash = load_manifest()
    verify_artifacts(files, manifest_hash)
    baseline = database_hashes()
    watchdog = os.environ.get("WATCHDOG_USEC", "")
    watchdog_pid = os.environ.get("WATCHDOG_PID", str(os.getpid()))
    require(watchdog.isascii() and watchdog.isdigit())
    require(1_000_000 <= int(watchdog) <= 60_000_000)
    require(watchdog_pid.isascii() and watchdog_pid.isdigit() and int(watchdog_pid) == os.getpid())
    address = os.environ.get("NOTIFY_SOCKET", "")
    require(address.startswith(("/", "@")) and len(address) <= 107)
    target = "\0" + address[1:] if address.startswith("@") else address
    stopped = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopped.set())
    signal.signal(signal.SIGINT, lambda *_: stopped.set())
    bound = None
    started = time.monotonic()
    interval = int(watchdog) / 3_000_000
    with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notify:
        notify.connect(target)
        ready = b"READY=1\nSTATUS=operational generation remains closed\n"
        require(notify.send(ready) == len(ready))
        while not stopped.wait(interval):
            supervisor_identity()
            verify_artifacts(files, manifest_hash)
            require(database_hashes() == baseline)
            try:
                bound = observe_roles(bound)
            except BaseException:
                require(bound is None and time.monotonic() - started < 8)
                continue
            require(notify.send(b"WATCHDOG=1") == len(b"WATCHDOG=1"))
    if bound is not None:
        for item in bound.values():
            os.close(item[3])


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        sys.stderr.write("operational closed supervisor unavailable\n")
        sys.exit(1)
