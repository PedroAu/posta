"""Root observer for the isolated, already running activated E2 fixture pair.

The caller owns unit lifecycle. This module observes the selected processes and
sends one synthetic review request; it never grants an operational scope.
"""

import ctypes
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import select
import signal
import socket
import stat
import struct
import subprocess
import time
from urllib.parse import urlparse
from uuid import uuid4


TOOLS = Path("/run/posta-closed-e2-service-tools")
AUTH = Path("/run/posta-closed-e2-service-authority")
ARTIFACTS = {19: "bin/node", 20: "app/intake-coordinator-context.mjs",
             21: "app/intake-loader.mjs", 22: "app/intake-bootstrap.mjs"}
UIDS = {"coordinator": 23101, "application": 23106}
HASH = re.compile(r"[a-f0-9]{64}\Z")


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def digest(path):
    with open(path, "rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def state_for(unit):
    output = subprocess.run(
        ["systemctl", "show", "--property=ActiveState,MainPID,InvocationID,ControlGroup,FragmentPath,DropInPaths", unit],
        check=True, capture_output=True, text=True, timeout=5).stdout
    state = dict(line.split("=", 1) for line in output.splitlines())
    require(state.get("ActiveState") == "active" and state.get("DropInPaths") == "", "unit inactive or overridden")
    pid = int(state["MainPID"])
    require(pid > 1 and re.fullmatch(r"[a-f0-9]{32}", state["InvocationID"]), "invalid systemd identity")
    proc = Path(f"/proc/{pid}")
    require((proc / "cgroup").read_text().splitlines() == ["0::" + state["ControlGroup"]],
            "MainPID outside selected unit")
    env = (proc / "environ").read_bytes().split(b"\0")
    require(b"INVOCATION_ID=" + state["InvocationID"].encode() in env and
            f"SYSTEMD_EXEC_PID={pid}".encode() in env, "systemd invocation mismatch")
    return state, proc, pid


def fd_flags(proc, number):
    wire = (proc / "fdinfo" / str(number)).read_text()
    match = re.findall(r"^flags:\s+([0-7]+)$", wire, re.M)
    require(len(match) == 1, f"FD{number} flags unavailable")
    return int(match[0], 8), wire


def fd_file(proc, number, record, *, active=False):
    path = proc / "fd" / str(number)
    named = Path(record["path"])
    info = path.stat()
    require(stat.S_ISREG(info.st_mode) and os.path.samefile(path, named) and
            os.readlink(path) == str(named) and
            (str(info.st_dev), str(info.st_ino)) == (record["dev"], record["ino"]) and
            info.st_uid == int(record["uid"]) and info.st_gid == int(record["gid"]) and
            info.st_nlink == int(record["nlink"]) and info.st_size == int(record["size"]) and
            info.st_mode == (stat.S_IFREG | (0o600 if active else int(record["mode"]) & 0o7777)) and
            digest(path) == record["sha256"], f"FD{number} original inode or bytes drifted")
    flags, _ = fd_flags(proc, number)
    require(flags & (os.O_ACCMODE | os.O_PATH) == os.O_RDONLY, f"FD{number} is writable")
    return info.st_ino


def lease_held(proc, target):
    lease_path = Path(str(target.parent) + ".activation/lease")
    descriptor = proc / "fd/24"
    info = descriptor.stat()
    flags, wire = fd_flags(proc, 24)
    require(os.path.samefile(descriptor, lease_path) and os.readlink(descriptor) == str(lease_path) and
            info.st_mode == stat.S_IFREG | 0o600 and info.st_uid == info.st_gid == UIDS["coordinator"] and
            info.st_nlink == 1 and info.st_size == 0 and
            flags & (os.O_ACCMODE | os.O_PATH) == os.O_RDONLY and
            any(re.fullmatch(r"lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+-?\d+\s+"
                             r"[0-9a-f]+:[0-9a-f]+:" + str(info.st_ino) + r" 0 EOF", line)
                for line in wire.splitlines()), "FD24 read-only custody lock missing")
    independent = os.open(lease_path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(independent, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            require(error.errno in (errno.EAGAIN, errno.EWOULDBLOCK), "lease check failed unexpectedly")
        else:
            fcntl.flock(independent, fcntl.LOCK_UN)
            raise RuntimeError("selected lease is not occupied")
    finally:
        os.close(independent)
    return info.st_ino


def socket_peer(pid, number):
    pidfd = os.pidfd_open(pid)
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        duplicate = libc.syscall(438, pidfd, number, 0)
        if duplicate < 0:
            code = ctypes.get_errno()
            raise OSError(code, os.strerror(code), f"pidfd_getfd(FD{number})")
        with socket.socket(fileno=duplicate) as endpoint:
            require(endpoint.family == socket.AF_UNIX and endpoint.type == socket.SOCK_STREAM,
                    f"FD{number} is not a Unix stream")
            return struct.unpack("3i", endpoint.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    finally:
        os.close(pidfd)


def wait_event(events, role, predicate, reason):
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        selected = [item for item in events(role) if predicate(item)]
        if selected:
            require(len(selected) == 1, "duplicate " + reason)
            return selected[0]
        time.sleep(0.03)
    raise RuntimeError("missing " + reason)


def release(role, binding, state, proc):
    unit = binding["unit"]
    require(unit == "posta-activated-e2-" + role + ".service", "wrong activation unit")
    selection_path = AUTH / ("activated-" + role + "-selection.json")
    selection_raw = selection_path.read_bytes()
    selection = json.loads(selection_raw)
    selected = Path(selection["releaseDir"])
    manifest_raw = (selected / "release-manifest.json").read_bytes()
    fragment = Path(state["FragmentPath"])
    launcher = TOOLS / ("activated-" + role + ".py")
    require(str(launcher) == binding["launcher"], "wrong launcher")
    require(fragment == Path("/etc/systemd/system") / unit and
            hashlib.sha256(selection_raw).hexdigest() == binding["selectionSha256"] and
            hashlib.sha256(manifest_raw).hexdigest() == binding["manifestSha256"] == selection["manifestSha256"] and
            digest(fragment) == binding["unitSha256"] == selection["unitSha256"] and
            digest(launcher) == binding["launcherSha256"] == selection["launcherSha256"] and
            selected.name == "sha256-" + binding["manifestSha256"], "selected release pin mismatch")
    artifacts = json.loads(manifest_raw)["artifacts"]
    require(set(artifacts) == set(ARTIFACTS.values()), "release artifact catalog drifted")
    for number, name in ARTIFACTS.items():
        descriptor = proc / "fd" / str(number)
        require(os.path.samefile(descriptor, selected / name) and
                digest(descriptor) == artifacts[name]["sha256"], f"selected FD{number} drifted")
    require(os.path.samefile(proc / "exe", proc / "fd/19"), "running Node differs from FD19")


def role_observation(role, declaration, pair_sha, projection, events, ready):
    binding = declaration["roles"][role]
    state, proc, pid = state_for(binding["unit"])
    expected = "POSTA_ACTIVE_E2_HELLO_V1" if role == "coordinator" else "POSTA_CLOSED_E2_PAIRED_OBSERVATION_V1"
    observation = wait_event(events, role, lambda item:
        item.get("protocol") == expected and
        item.get("pid") == pid and item.get("invocation") == state["InvocationID"], "paired observation")
    require(observation.get("role") == role and observation.get("pairSha256") == pair_sha and
            observation.get("fd") == 7 and observation.get("domainRequests") is False,
            "paired observation mismatch")
    status = dict(line.split(":", 1) for line in (proc / "status").read_text().splitlines() if ":" in line)
    require(status["Uid"].split() == status["Gid"].split() == [str(UIDS[role])] * 4 and
            status["NoNewPrivs"].strip() == "1" and
            all(int(status[key], 16) == 0 for key in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")),
            "paired role credentials mismatch")
    release(role, binding, state, proc)
    require(stat.S_ISSOCK((proc / "fd/7").stat().st_mode), "FD7 socket missing")
    if role == "coordinator":
        if "inspection" in declaration:
            wait_event(events, role, lambda item: item == dict(protocol="POSTA_SELECTED_READ_ONLY_V1",
                       pid=pid, sqliteQueryOnly=True), "read-only database")
            # Check both the original and the SQLite connection independently of Node's PRAGMAs.
            main = projection["target"]["file"]["path"]
            handles = [int(entry.name) for entry in (proc / "fd").iterdir() if os.path.samefile(entry, main)]
            require(4 in handles and len(handles) >= 2 and
                    all(fd_flags(proc, number)[0] & (os.O_ACCMODE | os.O_PATH) == os.O_RDONLY
                        for number in handles), "MAIN is not exclusively read-only")
        else:
            wait_event(events, role, lambda item: item == dict(protocol="POSTA_CLOSED_E2_LOADER_DENIAL_V1",
                       pid=pid, sqliteRefused=True), "selected loader denial")
        fd_file(proc, 4, projection["target"]["file"], active=True)
        fd_file(proc, 9, projection["source"]["file"])
        require(stat.S_ISSOCK((proc / "fd/6").stat().st_mode) and
                os.readlink(proc / "fd/6") != os.readlink(proc / "fd/7"), "FD6 socket missing or aliases FD7")
        lease_inode = lease_held(proc, Path(projection["target"]["file"]["path"]))
    else:
        expected_route = "inspection-only" if "inspection" in declaration else "review-only"
        if declaration.get("revisionFixture") is True:
            expected_route = "revision-only"
        require(ready["pid"] == pid and ready.get("route") == expected_route and
                ready.get("send") is False, "application HTTP readiness mismatch")
        lease_inode = None
    return {"pid": pid, "uid": UIDS[role], "invocation": state["InvocationID"],
            "starttime": int((proc / "stat").read_text().rsplit(")", 1)[1].split()[19]),
            "leaseInode": lease_inode}


def review_post(pid, origin, operation_id):
    script = r'''
from http.client import HTTPConnection
from datetime import datetime, timedelta, timezone
import json, sys
port, operation = sys.argv[1:]
now = datetime.now(timezone.utc)
body = dict(action='review', purpose='activated E2 fixture',
            windowStart=(now + timedelta(minutes=2)).isoformat(timespec='milliseconds'),
            windowEnd=(now + timedelta(hours=1)).isoformat(timespec='milliseconds'))
conn = HTTPConnection('127.0.0.1', int(port), timeout=3)
try:
    conn.request('POST', '/api/campaigns/campaign/revision-operations/' + operation,
                 json.dumps(body), {'Content-Type':'application/json',
                 'Origin':'http://127.0.0.1:' + port, 'Cookie':'posta_session=' + 'a' * 64})
    reply = conn.getresponse()
    raw = reply.read(4097)
    print(json.dumps({'status':reply.status, 'cache':reply.getheader('Cache-Control'),
                      'operation':reply.getheader('X-Posta-Operation-Id'),
                      'body':json.loads(raw)}))
finally:
    conn.close()
'''
    port = urlparse(origin).port
    require(origin == f"http://127.0.0.1:{port}", "application origin mismatch")
    result = subprocess.run(["/usr/bin/nsenter", "--target", str(pid), "--net", "/usr/bin/python3",
                             "-I", "-B", "-c", script, str(port), operation_id],
                            check=True, capture_output=True, text=True, timeout=6)
    response = json.loads(result.stdout)
    require(response == {"status": 503, "cache": "no-store", "operation": operation_id,
                         "body": {"error": "Operação indisponível."}}, "review HTTP denial mismatch")


def revoke_fixture(coordinator, pair_sha, events):
    """Stop only the pinned disposable CAS in this coordinator's cgroup."""
    pid = coordinator["pid"]
    proc = Path(f"/proc/{pid}")
    group = (proc / "cgroup").read_text()
    require(Path("/.dockerenv").is_file() and group.strip() ==
            "0::/system.slice/posta-activated-e2-coordinator.service", "unexpected test group")

    def child(parent, entry):
        children = Path(f"/proc/{parent}/task/{parent}/children").read_text().split()
        selected = [int(p) for p in children if Path(f"/proc/{p}/cmdline").read_bytes().split(b"\0")[1:4]
                    == [b"-I", b"-B", b"/workspace/scripts/posta-receipt-binding-" + entry + b"-fixture.py"]]
        require(len(selected) == 1, "test process missing or ambiguous")
        path = Path(f"/proc/{selected[0]}")
        require((path / "cgroup").read_text() == group and path.stat().st_uid == UIDS["coordinator"],
                "test process outside selected group")
        return selected[0]

    main = os.pidfd_open(pid)
    try:
        bridge = child(pid, b"peer")
        authority = child(bridge, b"authority")
        target = os.pidfd_open(authority)
        try:
            require(child(pid, b"peer") == bridge and child(bridge, b"authority") == authority and
                    not select.select([main, target], [], [], 0)[0], "test process changed")
            signal.pidfd_send_signal(target, signal.SIGTERM)
            require(select.select([target], [], [], 3)[0], "CAS did not exit")
            require(select.select([main], [], [], 5)[0], "coordinator survived lost authority")
        finally:
            os.close(target)
    finally:
        os.close(main)
    item = wait_event(events, "coordinator", lambda e: e.get("protocol") == "POSTA_ACTIVE_E2_REVOKED_V1",
                      "post-exec revocation")
    require(item == dict(protocol="POSTA_ACTIVE_E2_REVOKED_V1", pid=pid, invocation=coordinator["invocation"],
                         pairSha256=pair_sha, scopeAvailable=False, send=False), "unbound revocation")


def verify(declaration, pair_sha, projection, events, *, revoke=False, inspection=False):
    """Observe an activated pair after readiness; return redacted fixture evidence."""
    require(os.geteuid() == 0 and callable(events) and
            declaration.get("protocol") == "POSTA_ACTIVATED_E2_PAIR_V1" and
            HASH.fullmatch(pair_sha) and set(declaration["roles"]) == set(UIDS),
            "activated pair declaration unavailable")
    _, _, coordinator_pid = state_for(declaration["roles"]["coordinator"]["unit"])
    _, _, application_pid = state_for(declaration["roles"]["application"]["unit"])
    listening = wait_event(events, "coordinator", lambda item:
        item.get("listening") is True and item.get("pid") == coordinator_pid and
        type(item.get("custodyFd")) is int, "pre-exec listening")
    ready = wait_event(events, "application", lambda item:
        item.get("protocol") == "POSTA_CLOSED_E2_HTTP_READY_V1" and
        item.get("pid") == application_pid, "application readiness")
    roles = {role: role_observation(role, declaration, pair_sha, projection, events, ready)
             for role in UIDS}
    coordinator = roles["coordinator"]
    application = roles["application"]
    require(listening["pid"] == coordinator["pid"] and listening["custodyFd"] == 24,
            "coordinator PID changed across exec")
    hello = wait_event(events, "coordinator", lambda item:
        item.get("protocol") == "POSTA_ACTIVE_E2_HELLO_V1" and
        item.get("pid") == coordinator["pid"] and
        item.get("invocation") == coordinator["invocation"], "active E2 hello")
    require(hello.get("pairSha256") == pair_sha and
            hello.get("selectedSnapshot") is True and hello.get("generation") == declaration["generation"] and
            hello.get("manifestSha256") == declaration["roles"]["coordinator"]["manifestSha256"] and
            hello.get("scopeAvailable") is False and hello.get("send") is False,
            "active hello exceeds fixture scope")
    supervisor = Path("/proc") / str(hello["supervisorPid"])
    coord = Path("/proc") / str(coordinator_pid)
    require((supervisor / "stat").read_text().rsplit(")", 1)[1].split()[19] == hello["supervisorStart"]
            and (supervisor / "cgroup").read_bytes() == (coord / "cgroup").read_bytes()
            and (supervisor / "cmdline").read_bytes().split(b"\0")[3] ==
            b"/workspace/scripts/posta-receipt-supervisor-fd6-fixture.py", "unbound supervisor")
    require(re.fullmatch(r"[1-9][0-9]*", hello["handoffIno"]) and
            all(os.readlink(p) != "pipe:[" + hello["handoffIno"] + "]" for p in (coord / "fd").iterdir()),
            "secret handoff still open")
    for own, peer in ((coordinator, application), (application, coordinator)):
        require(socket_peer(own["pid"], 7) == (peer["pid"], peer["uid"], peer["uid"]),
                "FD7 kernel peer mismatch")
    if inspection:
        require("inspection" in declaration and not revoke, "wrong inspection selection")
        return dict(pid=application_pid, origin=ready["origin"], coordinator=coordinator,
                    selectedSnapshot=True, handoffClosed=True,
                    fd7KernelPeers=True, supervisorIdentityVerified=True, mainReadOnly=True, sqliteReadOnly=True, fixtureOnly=True,
                    scopeAvailable=False, send=False)
    operation_id = str(uuid4())
    if revoke:
        revoke_fixture(coordinator, pair_sha, events)
    review_post(application["pid"], ready["origin"], operation_id)
    denials = []
    for role, protocol in (("coordinator", "POSTA_CLOSED_E2_FD7_DENIAL_V1"),
                           ("application", "POSTA_CLOSED_E2_FD7_DENIAL_V1"),
                           ("application", "POSTA_CLOSED_E2_HTTP_DENIAL_V1")):
        if revoke and protocol == "POSTA_CLOSED_E2_FD7_DENIAL_V1":
            continue
        item = wait_event(events, role, lambda event:
            event.get("protocol") == protocol and event.get("operationId") == operation_id,
            "correlated denial")
        require(item.get("pid") == roles[role]["pid"] and item.get("status") == 503 and
                item.get("send") is False, "denial PID or status mismatch")
        denials.append(item)
    if not revoke:
        require(denials[0].get("operation") == "campaign.revision.write" and
                denials[0].get("sqliteOpened") is False and denials[0].get("authorityCurrent") is False and
                denials[1].get("fd7Response") is True, "FD7 refusal did not come from coordinator")
    require(all(sum(item.get("protocol") == "POSTA_CLOSED_E2_FD7_DENIAL_V1" and
                    item.get("operationId") == operation_id for item in events(role)) == int(not revoke)
                for role in UIDS) and
            sum(item.get("protocol") == "POSTA_CLOSED_E2_HTTP_DENIAL_V1" and
                item.get("operationId") == operation_id for item in events("application")) == 1,
            "duplicate request or denial")
    return {"fixtureOnly": True, "pairSha256": pair_sha,
            "roles": {role: {key: value for key, value in observed.items() if key != "leaseInode"}
                      for role, observed in roles.items()},
            "sameCoordinatorPidAcrossExec": True, "selectedReleaseFds": [19, 20, 21, 22],
            "coordinatorSqliteDenied": True, "mainReadOnly": True, "custodyReadOnlyLockHeld": True, "fd6Socket": True,
            "fd7KernelPeers": True, "activeHello": True, "reviewHttpStatus": 503,
            "selectedSnapshot": True, "supervisorIdentityVerified": True, "handoffClosed": True,
            "authorityExitedAfterHello": revoke, "coordinatorRevokedBeforeReview": revoke,
            "correlatedDenials": len(denials), "scopeAvailable": False, "send": False}
