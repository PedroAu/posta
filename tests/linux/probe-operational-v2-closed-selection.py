#!/usr/bin/python3
"""Read-only assertions for the selected CLOSED Policy5 systemd pair."""

import base64
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import struct
import subprocess
import time
import urllib.error
import urllib.request


COORDINATOR = "posta-intake-coordinator.service"
APPLICATION = "posta-application.service"
INTAKE = Path("/etc/posta/intake")
DATABASES = Path("/var/lib/posta-intake-coordinator")
UNAVAILABLE = {"error": "Operação indisponível."}


def observe(*args, **options):
    return subprocess.run(args, check=True, capture_output=True, timeout=8, **options).stdout


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def role(unit, identity):
    properties = observe("systemctl", "show", "--property=ActiveState,MainPID,ControlGroup,InvocationID,FragmentPath",
                         unit, text=True)
    state = dict(line.split("=", 1) for line in properties.splitlines())
    pid = int(state["MainPID"])
    proc = Path(f"/proc/{pid}")
    require(state["ActiveState"] == "active" and pid > 1, f"{unit} inactive")
    require(state["ControlGroup"] == f"/system.slice/system-posta.slice/{unit}" and
            (proc / "cgroup").read_text() == f"0::{state['ControlGroup']}\n", f"{unit} cgroup mismatch")
    require(state["FragmentPath"] == f"/etc/systemd/system/{unit}", f"{unit} unit fragment mismatch")
    env = (proc / "environ").read_bytes().split(b"\0")
    invocation = state["InvocationID"]
    require(re.fullmatch("[a-f0-9]{32}", invocation) and b"INVOCATION_ID=" + invocation.encode() in env and
            f"SYSTEMD_EXEC_PID={pid}".encode() in env, f"{unit} invocation mismatch")
    credentials = dict(line.split(":", 1) for line in (proc / "status").read_text().splitlines() if ":" in line)
    require(all(credentials[key].split() == [str(identity)] * 4 for key in ("Uid", "Gid")),
            f"{unit} role UID/GID mismatch")
    start = (proc / "stat").read_text().rsplit(")", 1)[1].split()[19]
    fd7 = os.readlink(proc / "fd/7")
    require(re.fullmatch(r"socket:\[\d+\]", fd7), f"{unit} FD7 unavailable")
    return {"pid": pid, "uid": identity, "gid": identity, "starttime": int(start),
            "invocation": invocation, "cgroup": state["ControlGroup"], "fd7": fd7[8:-1]}


def connected_pair(coordinator, application):
    for own, peer in ((coordinator, application), (application, coordinator)):
        # The fixture only supports Linux aarch64 and x86_64, which share this
        # pidfd_getfd number. Duplicate FD7 only to read kernel socket metadata.
        pidfd = os.pidfd_open(own["pid"])
        try:
            libc = ctypes.CDLL(None, use_errno=True)
            duplicate = libc.syscall(438, pidfd, 7, 0)
            if duplicate < 0:
                code = ctypes.get_errno()
                raise OSError(code, os.strerror(code), "pidfd_getfd(FD7)")
            with socket.socket(fileno=duplicate) as endpoint:
                actual = struct.unpack("3i", endpoint.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
                require(endpoint.family == socket.AF_UNIX and endpoint.type == socket.SOCK_STREAM and
                        os.fstat(duplicate).st_ino == int(own["fd7"]) and
                        actual == (peer["pid"], peer["uid"], peer["gid"]),
                        f"kernel FD7 peer mismatch: expected {peer['pid']}, got {actual}")
        finally:
            os.close(pidfd)


def selected_release(unit, live, service, launcher, policy):
    proc = Path(f"/proc/{live['pid']}")
    path = INTAKE / f"{service}-release-selection.json"
    selection = json.loads(path.read_bytes())
    release = Path(selection["releaseDir"])
    manifest_path = release / "release-manifest.json"
    manifest_digest = sha(manifest_path)
    require(release.name == "sha256-" + selection["manifestSha256"] and
            manifest_digest == selection["manifestSha256"], f"{unit} content address mismatch")
    cred = proc / "root/run/credentials" / unit / path.stem
    require(cred.read_bytes() == path.read_bytes(), f"{unit} selection credential drift")
    launcher_path = Path("/opt/posta/libexec") / launcher
    unit_path = Path("/etc/systemd/system") / unit
    require(sha(launcher_path) == selection["launcherSha256"] == policy["artifacts"][str(launcher_path)] and
            sha(unit_path) == selection["unitSha256"] == policy["fragments"][unit] and
            sha(Path("/usr/bin/python3")) == selection["pythonSha256"], f"{unit} launcher/unit/interpreter hash mismatch")
    manifest = json.loads(manifest_path.read_bytes())
    artifacts = {
        19: "bin/node", 20: "app/intake-coordinator-context.mjs",
        21: "app/intake-loader.mjs", 22: "app/intake-bootstrap.mjs",
    }
    require(set(artifacts.values()) == manifest["artifacts"].keys(), f"{unit} artifact catalog mismatch")
    for fd, artifact in artifacts.items():
        pinned = proc / "fd" / str(fd)
        installed = release / artifact
        want = manifest["artifacts"][artifact]
        require(os.path.samefile(pinned, installed) and sha(pinned) == want["sha256"] and
                pinned.stat().st_size == want["size"] and f"{pinned.stat().st_mode & 0o777:04o}" == want["mode"],
                f"{unit} live artifact mismatch on FD{fd}")
    require(os.path.samefile(proc / "exe", proc / "fd/19"), f"{unit} runtime executable mismatch")
    entry = (proc / "fd/20").read_bytes()
    if unit == COORDINATOR:
        require(b"POSTA_CLOSED_FD7_READY" in entry and b"runOperationalDomainRequests" not in entry and
                b"executeOperationalQueueCleanupTick" not in entry and b"executeOperationalScheduleTick" not in entry,
                "selected coordinator includes automatic domain behavior")
    return manifest_digest


def application_isolation(application):
    proc = Path(f"/proc/{application['pid']}")
    runtime = proc / "fd/19"
    fds = {fd.name: os.readlink(fd) for fd in (proc / "fd").iterdir()}
    regular = {"19", "20", "21", "22"}
    require(all(fd in regular or target in ("/dev/null", "/dev/urandom") or
                target.startswith(("anon_inode:", "pipe:[", "socket:["))
                for fd, target in fds.items()), f"application FD inventory contains an unexpected descriptor: {fds}")
    require(not any(word in target.lower() for target in fds.values()
                    for word in ("sqlite", "/run/credentials/", "spool", "/var/lib/posta-intake-coordinator/")),
            "application holds SQLite, spool, MAIN or credential FD")
    loader = b"--experimental-loader=data:text/javascript;base64," + base64.b64encode((proc / "fd/21").read_bytes())
    argv = (proc / "cmdline").read_bytes().rstrip(b"\0").split(b"\0")
    require(argv == [b"/proc/self/fd/19", b"--no-addons", b"--permission", b"--allow-worker",
                    b"--allow-fs-read=/proc/self/fd/20", b"--allow-fs-read=/proc/self/fd/22",
                    loader, b"--import=posta:intake-bootstrap", b"--input-type=module",
                    b"--eval=import 'posta:intake-entry';"], "application did not exec the real selected loader")
    # Exercise the selected loader from the exact trusted entry parent URL.
    # From an eval parent even the coordinator's SQLite exception is denied.
    probe = os.memfd_create("closed-loader-probe")
    boot = os.open(proc / "fd/22", os.O_RDONLY | os.O_CLOEXEC)
    try:
        os.write(probe, b"""
          import { requireBuiltin } from 'posta:application-require';
          if (requireBuiltin('path').basename('/a/b') !== 'b' || process.getBuiltinModule !== undefined)
              throw new Error('selected loader/bootstrap probe unavailable');
          let denied = 0;
          try { await import('node:sqlite'); } catch (error) {
              if (error.message === 'intake module unavailable') denied++;
          }
          try { requireBuiltin('node:sqlite'); } catch (error) {
              if (error.message === 'application module unavailable') denied++;
          }
          if (denied !== 2) throw new Error('selected application loader admitted SQLite');
          for (const path of [
            '/var/lib/posta-intake-coordinator/main.sqlite',
            '/var/lib/posta-intake-coordinator/spool.sqlite',
            '/run/credentials/posta-intake-coordinator.service/posta-intake-main-integrity-key',
          ]) {
            try {
              requireBuiltin('fs').openSync(path, 'r');
              throw new Error('selected application granted private file access');
            } catch (error) {
              if (error.code !== 'ERR_ACCESS_DENIED') throw error;
            }
          }
          console.log('SQLITE_DENIED');
        """)
        os.dup2(probe, 20)
        os.dup2(boot, 22)
        try:
            result = observe(*argv, executable=runtime, pass_fds=(20, 22),
                             env={"PATH": "/usr/bin:/bin", "NODE_ENV": "production"})
        finally:
            os.close(20)
            os.close(22)
    finally:
        os.close(probe)
        os.close(boot)
    require(result == b"SQLITE_DENIED\n", "selected loader did not prove SQLite denial")
    return fds


def snapshot():
    main = DATABASES / "main.sqlite"
    db = sqlite3.connect(main.as_uri() + "?mode=ro", uri=True)
    try:
        head = db.execute("SELECT position,version,commitment,snapshot FROM posta_freshness_head").fetchone()
        counts = {table: db.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
                  for table in ("jobs", "posta_freshness_log", "intake_consent_audit")}
        session = db.execute("SELECT s.expires, u.id, u.tenant, u.email FROM sessions s JOIN users u "
                             "ON s.user=u.id WHERE s.token='fixture-session'").fetchone()
        require(session and session[0] > time.time() * 1000 and
                session[1:] == ("actor", "tenant", "owner@example.invalid"), "fixture cookie is not a live owner session")
    finally:
        db.close()
    names = ("main.sqlite", "main.sqlite-wal", "main.sqlite-journal",
             "spool.sqlite", "spool.sqlite-wal", "spool.sqlite-journal")
    return {"head": head, "counts": counts,
            "files": {name: sha(DATABASES / name) for name in names if (DATABASES / name).exists()},
            "authority": json.loads(Path("/run/posta-systemd-authority-status.json").read_bytes())}


def http(method, path, data=None):
    request = urllib.request.Request("http://127.0.0.1:4311" + path, method=method,
        data=None if data is None else json.dumps(data).encode(),
        headers={"Content-Type": "application/json", "Cookie": "posta_session=fixture-session",
                 "X-Posta-Request": "1", "Origin": "https://posta.rhcursos.com.br"})
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.load(error)


def wait_ready():
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        log = observe("journalctl", "--no-pager", "-o", "cat", "-u", COORDINATOR, text=True)
        if "POSTA_CLOSED_FD7_READY" in log.splitlines():
            try:
                with socket.create_connection(("127.0.0.1", 4311), timeout=1):
                    return
            except OSError:
                pass
        time.sleep(.25)
    raise RuntimeError(f"CLOSED pair did not start: {log}")


def main():
    require(os.geteuid() == 0 and Path("/.dockerenv").is_file() and
            os.environ.get("POSTA_SYSTEMD_CLOSED_APPLICATION_FIXTURE") == "1", "disposable fixture required")
    policy_path = Path("/opt/posta-supervisor/lib/posta-role-policy-v2.json")
    integrity = json.loads(Path("/opt/posta-supervisor/lib/posta-supervisor-v2-integrity.json").read_bytes())
    require(integrity["policyVersion"] == 5 and integrity["rolePolicy"] ==
            {"path": str(policy_path), "sha256": sha(policy_path)}, "integrity manifest does not pin Policy5")
    policy = json.loads(policy_path.read_bytes())
    require((policy["version"], policy["profile"]) == (5, "RoleProfileV2"), "Policy5 required")
    wait_ready()
    runner = {COORDINATOR: 23101, APPLICATION: 23106}
    roles = {unit: role(unit, identity) for unit, identity in runner.items()}
    connected_pair(roles[COORDINATOR], roles[APPLICATION])
    selections = {
        COORDINATOR: selected_release(COORDINATOR, roles[COORDINATOR], "posta-intake-coordinator",
                                     "posta-intake-coordinator-openat.py", policy),
        APPLICATION: selected_release(APPLICATION, roles[APPLICATION], "posta-application",
                                     "posta-operational-application-openat.py", policy),
    }
    application_fds = application_isolation(roles[APPLICATION])
    before = snapshot()
    require(before["head"][0] == "0" and not any(before["counts"].values()), "CLOSED baseline already mutated")
    methods = before["authority"]["methods"]
    require(set(methods) == {"/v2/authority/observeHead"} and
            methods["/v2/authority/observeHead"] == before["authority"]["requests"] > 0,
            "CLOSED startup authority activity was not limited to observeHead")
    campaign = "/api/campaigns/c"
    operation = campaign + "/revision-operations/11111111-1111-4111-8111-111111111111"
    revision = campaign + "/revisions/rev"
    requests = (
        ("GET", campaign + "/review", None), ("GET", revision, None),
        ("POST", operation, {"action": "review", "purpose": "purpose-1",
                             "windowStart": "2026-12-11T15:00:00.000Z", "windowEnd": "2026-12-11T16:00:00.000Z"}),
        ("POST", operation, {"action": "approve", "revision": "rev"}),
        ("POST", campaign + "/revisions", {"purpose": "purpose-1"}),
        ("POST", revision + "/approve", {}), ("POST", campaign + "/send", {}),
        ("POST", campaign + "/send-test", {}),
    )
    require(http("GET", campaign + "/report") == (403, UNAVAILABLE), "closed FD7 did not answer first report")
    for method, path, data in requests:
        require(http(method, path, data) == (503, UNAVAILABLE), f"HTTP closure failed: {method} {path}")
    idle_start = time.monotonic()
    time.sleep(3.2)
    require(http("GET", campaign + "/report") == (403, UNAVAILABLE), "closed FD7 did not answer second report")
    idle_seconds = time.monotonic() - idle_start
    require(snapshot() == before, "MAIN/spool or authority observations changed during CLOSED probe")
    require(roles == {unit: role(unit, identity) for unit, identity in runner.items()}, "role/FD7 identity changed")
    connected_pair(roles[COORDINATOR], roles[APPLICATION])
    log = observe("journalctl", "--no-pager", "-o", "cat",
                  f"_SYSTEMD_INVOCATION_ID={roles[COORDINATOR]['invocation']}", text=True)
    require(log.splitlines().count("POSTA_CLOSED_FD7_READY") == 1 and
            [line for line in log.splitlines() if line.startswith("POSTA_CLOSED_FD7_DENIED")] ==
            ["POSTA_CLOSED_FD7_DENIED queue.report"] * 2, "CLOSED invocation did not receive exactly two FD7 requests")
    print(json.dumps({"profile": "RoleProfileV2", "policyVersion": 5, "selections": selections,
          "roles": roles, "closedHttp": len(requests), "fd7Denials": 2, "idleSeconds": idle_seconds,
          "fd7KernelPeerCredentialsVerified": True, "applicationFds": application_fds,
          "applicationSqliteDenied": True, "applicationPrivateFileAccessDenied": True,
          "unchanged": before, "awsUsed": False, "send": False, "productionReady": False}, sort_keys=True))


if __name__ == "__main__":
    main()
