#!/usr/bin/env python3
"""Bounded Linux metadata inventory; never grants readiness or changes the host.

No process environments, command lines, open-file paths, credentials or raw
Docker inspection output are collected. This tool does not fence processes.
"""

import argparse
import json
import os
import re
import selectors
import signal
import stat
import subprocess
import sys
import time
from pathlib import Path

UNITS = (
    "posta.service",
    "posta-backup.service",
    "posta-backup.timer",
    "docker.service",
    "posta-coordinator-supervisor.service",
    "posta-coordinator.service",
    "posta-receiver.service",
    "posta-worker.service",
    "posta-receiver.socket",
    "system-posta.slice",
)
PROCESS_UNITS = frozenset(unit for unit in UNITS if unit.endswith(".service"))
PROPERTIES = ("LoadState", "ActiveState", "SubState", "UnitFileState", "MainPID", "ControlGroup")
MAX_PROCESSES = 4096
MAX_FDS_PER_PROCESS = 4096
MAX_CONTAINERS = 256
MAX_TOTAL_FDS = 50000
PROCESS_SCAN_SECONDS = 15
MAX_PROC_TEXT_BYTES = 1024 * 1024


def read_proc_text(path, encoding):
    """Bound pseudo-file reads; oversized or invalid content is unavailable."""
    with open(path, "rb") as handle:
        value = handle.read(MAX_PROC_TEXT_BYTES + 1)
    if len(value) > MAX_PROC_TEXT_BYTES:
        raise ValueError("proc text limit")
    return value.decode(encoding)


def unknown(reason):
    return {"value": None, "reason": reason}


def query(argv, *, timeout=5, output_limit=131072):
    """Bound stdout while reading, discard stderr, kill/reap on timeout or overflow."""
    process = None
    selector = None
    completed = False
    try:
        deadline = time.monotonic() + timeout
        process = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                   stdin=subprocess.DEVNULL, start_new_session=True,
                                   env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LC_ALL": "C"})
        selector = selectors.DefaultSelector()
        os.set_blocking(process.stdout.fileno(), False)
        selector.register(process.stdout, selectors.EVENT_READ)
        data = bytearray()
        while selector.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return unknown("command_unavailable_or_timeout")
            events = selector.select(remaining)
            if not events:
                return unknown("command_unavailable_or_timeout")
            for key, _ in events:
                chunk = os.read(key.fd, min(65536, output_limit + 1 - len(data)))
                if not chunk:
                    selector.unregister(key.fileobj)
                    continue
                data.extend(chunk)
                if len(data) > output_limit:
                    return unknown("output_limit")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return unknown("command_unavailable_or_timeout")
        if process.wait(timeout=remaining) != 0:
            return unknown("command_failed")
        value = data.decode("utf-8")
        completed = True
        return {"value": value, "reason": None}
    except (OSError, UnicodeError, subprocess.TimeoutExpired):
        return unknown("command_unavailable_or_timeout")
    finally:
        if selector is not None:
            selector.close()
        if process is not None:
            if not completed:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except OSError:
                    pass
            if process.poll() is None:
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
            if process.stdout is not None:
                process.stdout.close()


def units_inventory(run=query):
    items = {}
    for unit in UNITS:
        # Timers, sockets and slices do not expose the service-specific
        # MainPID/ControlGroup contract used to identify a process owner.
        properties = PROPERTIES if unit in PROCESS_UNITS else PROPERTIES[:4]
        command = ["/usr/bin/systemctl", "show", unit, "--no-pager"]
        command.extend(f"--property={item}" for item in properties)
        raw = run(command)
        if raw["reason"] is not None:
            items[unit] = raw
            continue
        values = {}
        for line in raw["value"].splitlines():
            key, sep, value = line.partition("=")
            if sep and key in properties and key not in values:
                values[key] = value
        if any(key not in values for key in properties):
            items[unit] = unknown("incomplete_response")
            continue
        if values["LoadState"] == "not-found":
            if (values["ActiveState"] != "inactive" or values["SubState"] != "dead" or
                    values["UnitFileState"] not in ("", "not-found") or
                    (unit in PROCESS_UNITS and
                     (values.get("MainPID") != "0" or values.get("ControlGroup") != ""))):
                items[unit] = unknown("inconsistent_not_found_response")
                continue
            items[unit] = {"value": {"load": "not-found", "installed": False,
                            "active": "inactive", "sub": "dead", "unit_file": None,
                            "main_pid": 0 if unit in PROCESS_UNITS else None,
                            "cgroup_reported": False if unit in PROCESS_UNITS else None},
                           "reason": None}
            continue
        if any(not re.fullmatch(r"[a-z-]{1,64}", values[key]) for key in
               ("LoadState", "ActiveState", "SubState", "UnitFileState")):
            items[unit] = unknown("incomplete_response")
            continue
        # Do not print a cgroup path: only expose whether one was reported.
        items[unit] = {"value": {"load": values["LoadState"], "installed": True,
                        "active": values["ActiveState"],
                        "sub": values["SubState"], "unit_file": values["UnitFileState"],
                        "main_pid": int(values["MainPID"]) if values.get("MainPID", "").isdigit() else None,
                        "cgroup_reported": bool(values["ControlGroup"]) if "ControlGroup" in values else None}, "reason": None}
        if unit in PROCESS_UNITS and items[unit]["value"]["main_pid"] is None:
            items[unit]["reason"] = "incomplete_response"
    return items


def backup_execution_inventory(run=query):
    """Report systemd's last observed execution; never attest a remote backup."""
    names = ("Result", "ExecMainCode", "ExecMainStatus", "ExecMainStartTimestampMonotonic", "ExecMainExitTimestampMonotonic")
    raw = run(["/usr/bin/systemctl", "show", "posta-backup.service", "--no-pager", *(f"--property={name}" for name in names)])
    if raw["reason"] is not None:
        return raw
    values = {}
    for line in raw["value"].splitlines():
        key, sep, value = line.partition("=")
        if sep and key in names and key not in values:
            values[key] = value
    if (any(name not in values for name in names) or
            not re.fullmatch(r"[a-z0-9-]{1,40}", values["Result"]) or
            values["ExecMainCode"] not in ("0", "1", "2", "3", "exited", "killed", "dumped") or
            any(not re.fullmatch(r"[0-9]{1,20}", values[name]) for name in names[2:])):
        return unknown("incomplete_response")
    started = int(values["ExecMainStartTimestampMonotonic"])
    ended = int(values["ExecMainExitTimestampMonotonic"])
    status = int(values["ExecMainStatus"])
    if ended and (not started or ended < started):
        return unknown("inconsistent_response")
    if not ended:
        outcome = "not_observed" if not started else "incomplete"
    elif values["Result"] == "success" and values["ExecMainCode"] in ("1", "exited") and status == 0:
        outcome = "reported_success"
    else:
        outcome = "failed_or_skipped"
    return {"value": {"outcome": outcome, "systemd_result": values["Result"], "exit_status": status,
                      "started_monotonic_usec": started, "ended_monotonic_usec": ended}, "reason": None}


def containers_inventory(run=query):
    listed = run(["/usr/bin/docker", "ps", "--all", "--no-trunc", "--format", "{{.ID}}"])
    if listed["reason"] is not None:
        return listed
    ids = listed["value"].splitlines()
    if len(ids) > MAX_CONTAINERS or any(not re.fullmatch(r"[a-f0-9]{64}", item) for item in ids):
        return unknown("incomplete_or_invalid_container_list")
    if not ids:
        return {"value": [], "reason": None, "unavailable_count": 0}
    # One bounded read-only request; projection excludes environment and mounts.
    entry = run(["/usr/bin/docker", "inspect", "--format",
                 '{{.Id}} {{json .State.Pid}} {{json .HostConfig.RestartPolicy.Name}}', *ids])
    if entry["reason"] is not None:
        return unknown("container_inspection_unavailable")
    containers, seen = [], set()
    for line in entry["value"].splitlines():
        match = re.fullmatch(r'([a-f0-9]{64}) (\d+) "([a-z-]*)"', line)
        if (not match or match.group(1) not in ids or match.group(1) in seen or
                match.group(3) not in ("", "no", "always", "unless-stopped", "on-failure")):
            return unknown("invalid_container_inspection")
        seen.add(match.group(1))
        containers.append({"id": match.group(1)[:12], "pid": int(match.group(2)), "restart_policy": match.group(3)})
    return {"value": containers, "reason": "partial_inspection" if len(seen) != len(ids) else None,
            "unavailable_count": len(ids) - len(seen)}


def _target_identities(db_path):
    identities, result = {}, {}
    for label, suffix in (("database", ""), ("wal", "-wal"), ("shm", "-shm")):
        path = Path(str(db_path) + suffix)
        try:
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                result[label] = unknown("not_single_link_regular_file")
                continue
            identities[label] = (info.st_dev, info.st_ino)
            result[label] = {"value": {"device": info.st_dev, "inode": info.st_ino,
                                      "uid": info.st_uid, "mode": oct(stat.S_IMODE(info.st_mode))}, "reason": None}
        except FileNotFoundError:
            # Absent at observation is not proof that no process has it open.
            result[label] = unknown("not_observed")
        except OSError:
            result[label] = unknown("stat_unavailable")
    return identities, result


def _process_start_tick(directory):
    """Read Linux starttime without exposing the executable's comm field."""
    text = read_proc_text(directory / "stat", "utf-8")
    prefix, separator, suffix = text.rpartition(")")
    if not separator or not prefix.startswith(f"{directory.name} ("):
        raise ValueError("invalid process stat")
    fields = suffix.split()
    # suffix starts at field 3 (state); field 22 is starttime.
    if len(fields) < 20 or not fields[19].isdigit():
        raise ValueError("invalid process stat")
    return fields[19]


def boot_identity(proc_root):
    try:
        value = read_proc_text(Path(proc_root) / "sys/kernel/random/boot_id", "ascii").strip()
        if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", value):
            return unknown("invalid_boot_identity")
        return {"value": value, "reason": None}
    except (OSError, UnicodeError, ValueError):
        return unknown("boot_identity_unavailable")


def process_inventory(proc_root, identities):
    root = Path(proc_root)
    deadline = time.monotonic() + PROCESS_SCAN_SECONDS
    try:
        pids = []
        with os.scandir(root) as entries:
            for entry in entries:
                if time.monotonic() >= deadline:
                    return {"value": [], "reason": "scan_budget_exceeded", "unavailable_observations": 0}
                if not entry.name.isdigit():
                    continue
                if len(pids) >= MAX_PROCESSES:
                    return unknown("process_limit")
                pids.append(root / entry.name)
        pids.sort(key=lambda p: int(p.name))
    except OSError:
        return unknown("proc_unavailable")
    processes, inaccessible, total_fds = [], 0, 0
    reasons = {key: 0 for key in ("process_metadata", "executable", "network_namespace",
                                   "descriptor", "descriptor_limit", "process_identity")}

    def missing(reason):
        nonlocal inaccessible
        inaccessible += 1
        reasons[reason] += 1

    for directory in pids:
        if time.monotonic() >= deadline:
            return {"value": processes, "reason": "scan_budget_exceeded", "unavailable_observations": inaccessible, "unavailable_by_kind": reasons}
        try:
            start_tick = _process_start_tick(directory)
            status = read_proc_text(directory / "status", "utf-8")
            uid = re.search(r"^Uid:\s+(\d+)", status, re.MULTILINE)
            gid = re.search(r"^Gid:\s+(\d+)", status, re.MULTILINE)
            parent = re.search(r"^PPid:\s+(\d+)", status, re.MULTILINE)
            if not (uid and gid and parent):
                missing("process_metadata")
                continue
            executable = None
            network_namespace = None
            try:
                name = Path(os.readlink(directory / "exe")).name
                executable = name if name in ("node", "docker", "dockerd", "containerd", "caddy", "python3") else "other"
            except OSError:
                missing("executable")
            try:
                value = os.readlink(directory / "ns" / "net")
                match = re.fullmatch(r"net:\[(\d+)\]", value)
                if match:
                    network_namespace = match.group(1)
                else:
                    missing("network_namespace")
            except OSError:
                missing("network_namespace")
            matches = []
            fd_count = 0
            # Keep the directory stream open while inspecting its entries. On
            # /proc/self/fd the stream's own descriptor appears in the listing;
            # collecting names and then closing it creates a false missing fd.
            with os.scandir(directory / "fd") as entries:
                for fd in entries:
                    fd_count += 1
                    total_fds += 1
                    if time.monotonic() >= deadline or total_fds > MAX_TOTAL_FDS:
                        return {"value": processes, "reason": "scan_budget_exceeded", "unavailable_observations": inaccessible, "unavailable_by_kind": reasons}
                    if fd_count > MAX_FDS_PER_PROCESS:
                        break
                    if not fd.name.isdigit():
                        missing("descriptor")
                        continue
                    try:
                        info = fd.stat()
                    except OSError:
                        missing("descriptor")
                        continue
                    for label, identity in identities.items():
                        if (info.st_dev, info.st_ino) == identity:
                            matches.append({"fd": int(fd.name), "resource": label})
            if fd_count > MAX_FDS_PER_PROCESS:
                missing("descriptor_limit")
                continue
            # PID reuse between /proc observations makes every detail suspect.
            if _process_start_tick(directory) != start_tick:
                missing("process_identity")
                continue
            processes.append({"pid": int(directory.name), "start_tick": start_tick, "ppid": int(parent.group(1)),
                              "uid": int(uid.group(1)), "gid": int(gid.group(1)),
                              "executable_class": executable, "network_namespace": network_namespace,
                              "matching_fds": matches})
        except (OSError, UnicodeError, ValueError):
            missing("process_metadata")
    return {"value": processes, "reason": "partial_proc_visibility" if inaccessible else None,
            "unavailable_observations": inaccessible, "unavailable_by_kind": reasons}


def port_inventory(proc_root):
    result = {}
    for name in ("tcp", "tcp6"):
        try:
            lines = read_proc_text(Path(proc_root) / "net" / name, "ascii").splitlines()
            ports = []
            for line in lines[1:]:
                fields = line.split()
                if len(fields) < 4 or ":" not in fields[1]:
                    return unknown("invalid_network_table")
                if fields[3] == "0A":
                    port = int(fields[1].rsplit(":", 1)[1], 16)
                    if port in (80, 443, 4311):
                        ports.append(port)
            result[name] = sorted(ports)
        except (OSError, UnicodeError, ValueError):
            result[name] = None
    return {"value": result, "reason": "partial_network_visibility" if None in result.values() else None}


def directory_chain(db_path):
    """Reject symlink/unavailable ancestors; identity checks do not close TOCTOU."""
    directory = Path(db_path).parent
    current = Path(directory.anchor)
    result = []
    try:
        for part in ("", *directory.parts[1:]):
            if part:
                current = current / part
            info = current.lstat()
            if not stat.S_ISDIR(info.st_mode):
                return None, "ancestor_not_directory_or_symlink"
            result.append((info.st_dev, info.st_ino))
    except FileNotFoundError:
        return None, "ancestor_not_observed"
    except OSError:
        return None, "ancestor_unavailable"
    return tuple(result), None


def mount_inventory(proc_root, db_path):
    _, reason = directory_chain(db_path)
    if reason:
        return unknown(reason)
    try:
        text = read_proc_text(Path(proc_root) / "self" / "mountinfo", "utf-8")
        directory = str(Path(db_path).parent)
        candidates = []
        for line in text.splitlines():
            before, sep, after = line.partition(" - ")
            fields, trailing = before.split(), after.split()
            if not sep or len(fields) < 6 or len(trailing) < 1:
                return unknown("invalid_mountinfo")
            mount = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), fields[4])
            if directory == mount or directory.startswith(mount.rstrip("/") + "/"):
                candidates.append((len(mount), trailing[0], fields[5].split(",")))
        if not candidates:
            return unknown("mount_not_observed")
        longest = max(item[0] for item in candidates)
        most_specific = [item for item in candidates if item[0] == longest]
        if len(most_specific) != 1:
            return unknown("ambiguous_mount")
        _, fs_type, options = most_specific[0]
        return {"value": {"filesystem": fs_type, "read_only": "ro" in options}, "reason": None}
    except (OSError, UnicodeError, ValueError):
        return unknown("mountinfo_unavailable")


def inventory(db_path, proc_root="/proc", run=query):
    if not os.path.isabs(str(db_path)) or os.path.normpath(str(db_path)) != str(db_path):
        raise ValueError("database path must be absolute and normalized")
    before, reason = directory_chain(db_path)
    identities, files = ({}, {label: unknown(reason) for label in ("database", "wal", "shm")}) if reason else _target_identities(db_path)
    mount = unknown(reason) if reason else mount_inventory(proc_root, db_path)
    after, after_reason = directory_chain(db_path)
    if not reason and (after_reason or before != after):
        identities = {}
        files = {label: unknown("path_changed_during_inspection") for label in ("database", "wal", "shm")}
        mount = unknown("path_changed_during_inspection")
    boot_before = boot_identity(proc_root)
    processes = process_inventory(proc_root, identities)
    boot_after = boot_identity(proc_root)
    if boot_before != boot_after or boot_before["reason"] is not None:
        processes = unknown("boot_identity_changed_or_unavailable")
    # An inode or its ancestor can be replaced while /proc is scanned. A
    # descriptor match against the earlier inode then says nothing reliable
    # about the path at the end of the scan; discard the stale attribution.
    final_chain, final_reason = directory_chain(db_path)
    if not reason and not after_reason and before == after and (final_reason or before != final_chain):
        processes = unknown("path_changed_or_unavailable_during_process_scan")
        files = {label: unknown("path_changed_or_unavailable_during_process_scan") for label in ("database", "wal", "shm")}
        mount = unknown("path_changed_or_unavailable_during_process_scan")
    elif not reason and not after_reason and before == after:
        final_identities, final_files = _target_identities(db_path)
        if final_identities != identities or final_files != files:
            processes = unknown("file_identity_changed_during_process_scan")
            files = {label: unknown("file_identity_changed_during_process_scan") for label in ("database", "wal", "shm")}
    return {"version": 1, "ready": False, "boot_identity": boot_after,
            "limitations": ["No fencing, authority, credentials, remote hosts or production readiness is established.",
                            "Missing permissions, process races and namespaces can hide processes and descriptors.",
                            "Boot ID and start tick are observations, not a pidfd, executable identity, or proof against PID reuse within a tick.",
                            "No process environment or command line is read; IMDS access is not tested.",
                            "Directory identity checks are observations, not TOCTOU protection or fencing."],
            "files": files, "units": units_inventory(run), "backup_execution": backup_execution_inventory(run), "containers": containers_inventory(run),
            "processes": processes, "ports": port_inventory(proc_root),
            "mount": mount, "imds_access": unknown("not_tested")}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", required=True, help="Absolute normalized database path")
    args = parser.parse_args()
    if sys.platform != "linux":
        print(json.dumps({"version": 1, "ready": False, "error": "linux_required"}))
        return 1
    try:
        report = inventory(args.database)
    except ValueError:
        print(json.dumps({"version": 1, "ready": False, "error": "invalid_database_path"}))
        return 1
    print(json.dumps(report, ensure_ascii=True))
    incomplete = (any(value["reason"] for value in report["files"].values()) or
                  any(value["reason"] for value in report["units"].values()) or
                  any(report[item]["reason"] for item in ("containers", "processes", "ports", "mount", "backup_execution")))
    return 1 if incomplete else 0


if __name__ == "__main__":
    sys.exit(main())
