"""Measure both post-exec endpoints of the isolated CLOSED E2 pair."""

from contextlib import contextmanager
import base64
import ctypes
import errno
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import secrets
import select
import stat
import socket
import struct
import subprocess
import time
from datetime import datetime, timedelta, timezone
from urllib.parse import urlparse
from uuid import uuid4


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ROOT = Path("/workspace")
PROBE = load("closed_e2_service_probe", ROOT / "tests/linux/probe-operational-closed-e2-service-preopen.py")
LAUNCH = load("closed_e2_live_pair_launcher", ROOT / "scripts/posta-closed-e2-pair-openat-fixture.py")
CLOSED = load("closed_pair_socket_observer", ROOT / "tests/linux/probe-operational-v2-closed-selection.py")
AUTH, run, encode, require = PROBE.AUTH, PROBE.run, PROBE.encode, PROBE.require


def control_path(role, record):
    suffix = "" if record == "declaration" else "-" + record
    return AUTH / ("paired-" + role + suffix + ".json")


def set_record(role, name, raw):
    file = control_path(role, name)
    file.unlink(missing_ok=True)
    PROBE.protected_file(file, raw, mode=0o400)


def pin(raw):
    return encode({"protocol": "POSTA_CLOSED_E2_LIVE_PAIR_PIN_V2", "pairSha256": LAUNCH.sha(raw)})


def stage(records, projection, *, extra_fd=False):
    launcher_source = (ROOT / "scripts/posta-closed-e2-pair-openat-fixture.py").read_bytes()
    LAUNCH.DOMAIN.mkdir(mode=0o750)
    os.chown(LAUNCH.DOMAIN, LAUNCH.UIDS["coordinator"], LAUNCH.GROUP)
    LAUNCH.DOMAIN.chmod(0o2750)
    PROBE.protected_file(LAUNCH.LANDLOCK_SYNTHETIC, LAUNCH.LANDLOCK_SYNTHETIC_BYTES, mode=0o600)
    os.chown(LAUNCH.LANDLOCK_SYNTHETIC, LAUNCH.UIDS["coordinator"], LAUNCH.UIDS["coordinator"])
    LAUNCH.LANDLOCK_ALIAS.symlink_to(projection["target"]["file"]["path"])
    LAUNCH.LEASE_DIRECTORY.mkdir(mode=0o700)
    os.chown(LAUNCH.LEASE_DIRECTORY, LAUNCH.UIDS["coordinator"], LAUNCH.UIDS["coordinator"])
    PROBE.protected_file(LAUNCH.LEASE_PATH, b"", mode=0o600)
    os.chown(LAUNCH.LEASE_PATH, LAUNCH.UIDS["coordinator"], LAUNCH.UIDS["coordinator"])
    for name in LAUNCH.MODULES:
        if not (LAUNCH.TOOLS / name).exists():
            PROBE.protected_file(LAUNCH.TOOLS / name, (ROOT / "scripts" / name).read_bytes())

    identity = encode({"protocol": "POSTA_CLOSED_E2_LIVE_PROJECTION_IDENTITY_V1",
                       "projectionSha256": LAUNCH.sha(records["projection"]),
                       "targetGeneration": projection["target"]["identity"]["generationId"]})
    roles = {}
    for role in LAUNCH.UIDS:
        path = LAUNCH.launcher(role)
        unit_name = LAUNCH.unit(role)
        unit_raw = (ROOT / "tests/fixtures/systemd" / unit_name).read_bytes()
        role_launcher = launcher_source + ("\n# Selected fixture role: " + role + "\n").encode("ascii")
        if extra_fd and role == "coordinator":
            # Pin a distinct test launcher. Leave its actual O_RDWR trial FD
            # inheritable across exec, without touching the descriptor guard.
            close = b"    os.close(trial)\n"
            require(role_launcher.count(close) == 1, "writable trial hook drifted")
            role_launcher = role_launcher.replace(close, b"""    if (TOOLS / "topology-negative").read_text() == "extra":
        inject_extra_fd(trial, expected)
    else:
        os.close(trial)
""")
            hook = b'        runtime = "/proc/self/fd/19"'
            require(role_launcher.count(hook) == 1, "topology fault hook drifted")
            role_launcher = role_launcher.replace(hook, b'        inject_topology_fault(pair)\n' + hook)
            helpers = b'''def inject_extra_fd(trial, expected):
    os.set_inheritable(trial, True)
    require(trial not in expected and os.get_inheritable(trial) and
            fcntl.fcntl(trial, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDWR and
            os.path.samestat(os.fstat(trial), LANDLOCK_SYNTHETIC.stat()), "extra FD fixture unavailable")
    print(json.dumps({"extraWritableFd": True, "pid": os.getpid()}), flush=True)

def inject_topology_fault(pair):
    fault = (TOOLS / "topology-negative").read_text()
    if fault == "consumed":
        copy = os.dup(23)
        require(len(os.read(copy, 33)) == 32 and not os.read(23, 1), "handoff already absent")
        os.close(copy)
    elif fault == "wrong-key":
        read_end, write_end = os.pipe()
        require(os.write(write_end, secrets.token_bytes(32)) == 32, "replacement unavailable")
        os.close(write_end)
        os.dup2(read_end, 23)
        os.close(read_end)
    elif fault == "generation":
        pair["generation"] = format(int(pair["generation"], 16) ^ 1, "064x")
    elif fault in ("peer", "dead"):
        replacement, substitute = socket.socketpair()
        with replacement, substitute:
            if fault == "peer" and os.fork() == 0:
                # Same UID, no handoff key and no original sockets or files.
                try:
                    os.dup2(substitute.fileno(), 6)
                    os.closerange(3, 6)
                    os.closerange(7, 1024)
                    endpoint = socket.socket(fileno=6)
                    require(select.select([6], [], [], 4)[0], "missing topology request")
                    frame = endpoint.recv(68, socket.MSG_WAITALL)
                    require(len(frame) == 68 and frame[:4] == b"P6Q1", "wrong topology request")
                    endpoint.sendall(b"P6R1" + bytes(32))
                    print(json.dumps({"substituteReplied": True, "parent": os.getppid()}), flush=True)
                    select.select([6], [], [], 3)
                finally:
                    os._exit(0)
            replacement.setblocking(False)
            os.dup2(replacement.fileno(), 6)
    elif fault == "hello":
        message = b'{"protocol":"POSTA_MAIN_RECEIPT_FIXTURE_SUPERVISOR_FD6_V2","op":"hello"}'
        require(os.write(6, message) == len(message) and select.select([6], [], [], 2)[0],
                "premature hello not closed")
        try:
            require(not os.read(6, 1), "premature hello answered")
        except ConnectionResetError:
            pass
    elif fault == "unlock":
        fcntl.flock(24, fcntl.LOCK_UN)
    elif fault == "reopen":
        replacement = os.open(LEASE_PATH, os.O_RDONLY | os.O_CLOEXEC)
        os.dup2(replacement, 24, inheritable=True)
        if replacement != 24:
            os.close(replacement)
    else:
        raise ValueError("unknown topology fault")
    print(json.dumps({"fault": fault, "pid": os.getpid()}), flush=True)


'''
            require(role_launcher.count(b"def main():") == 1, "fault helper hook drifted")
            role_launcher = role_launcher.replace(b"def main():", helpers + b"def main():")
        PROBE.protected_file(path, role_launcher, mode=0o555)
        PROBE.protected_file(LAUNCH.UNIT_ROOT / unit_name, unit_raw, mode=0o644)
        result = run(PROBE.PYTHON, "-I", "-B", str(ROOT / "tests/linux/package-closed-e2-node-fixture.py"), role,
                     check=False)
        require(result.returncode == 0, "paired package failure: " + result.stderr)
        selected = json.loads(result.stdout)
        selection = selected["selection"].encode("ascii")
        require(control_path(role, "selection").read_bytes() == selection, "installed paired selection drift")
        roles[role] = {"unit": unit_name, "launcher": str(path), "unitSha256": LAUNCH.sha(unit_raw),
                       "launcherSha256": LAUNCH.sha(role_launcher), "selectionSha256": LAUNCH.sha(selection),
                       "manifestSha256": selected["manifestSha256"]}
        set_record(role, "projection", identity)

    declaration = {"protocol": "POSTA_CLOSED_E2_LIVE_PAIR_V2", "generation": secrets.token_hex(32),
                   "projectionSha256": LAUNCH.sha(records["projection"]),
                   "projectionIdentitySha256": LAUNCH.sha(identity), "roles": roles,
                   "fd6Topology": LAUNCH.FD6_TOPOLOGY,
                   "custody": LAUNCH.custody_pin(),
                   "landlockCandidate": LAUNCH.LANDLOCK_CANDIDATE,
                   "controls": {name: LAUNCH.sha(raw) for name, raw in records.items()},
                   "modules": {name: LAUNCH.sha((LAUNCH.TOOLS / name).read_bytes()) for name in LAUNCH.MODULES}}
    pair_raw = encode(declaration)
    for role in LAUNCH.UIDS:
        set_record(role, "declaration", pair_raw)
        set_record(role, "pin", pin(pair_raw))
    run("systemctl", "daemon-reload")
    return declaration, LAUNCH.sha(pair_raw)


def report_path(role):
    return AUTH / ("paired-" + role + "-result.jsonl")


def events(role):
    path = report_path(role)
    raw = path.read_bytes() if path.exists() else b""
    return [json.loads(line) for line in raw[:raw.rfind(b"\n") + 1].splitlines()]


def wait_event(role, predicate):
    end = time.monotonic() + 10
    while time.monotonic() < end:
        history = events(role)
        for event in history:
            if predicate(event):
                return event
        if any("refused" in event for event in history):
            raise RuntimeError("paired service refused: " + repr(history))
        time.sleep(.03)
    log = run("journalctl", "--no-pager", "-n", "15", "-u", LAUNCH.unit(role)).stdout
    raise RuntimeError("paired observation missing: " + repr(events(role)) + "\n" + log[-3000:])


def wait_refusal(role, reason):
    result = wait_event(role, lambda item: "refused" in item)
    require(reason in result["refused"] and result["originalOpens"] == 0 and
            not any("protocol" in record for record in events(role)), f"unexpected paired refusal: {events(role)}")


@contextmanager
def units(*roles, check_custody_release=False, observer_fds=None):
    for role in roles:
        report_path(role).unlink(missing_ok=True)
        run("systemctl", "reset-failed", LAUNCH.unit(role), check=False)
    try:
        yield
    finally:
        try:
            for descriptor in observer_fds or ():
                os.close(descriptor)
        finally:
            run("systemctl", "stop", *(LAUNCH.unit(role) for role in roles), check=False)
            if check_custody_release:
                custody_lock_available()


def start(role):
    run("systemctl", "start", "--no-block", LAUNCH.unit(role))


def duplicate_fd(pid, number):
    """Duplicate a selected descriptor through pidfd, without trusting a path."""
    pidfd = os.pidfd_open(pid)
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        descriptor = libc.syscall(438, pidfd, number, 0)  # pidfd_getfd on fixture Linux
        require(descriptor >= 0, f"pidfd_getfd refused FD{number}: {ctypes.get_errno()}")
        return descriptor
    finally:
        os.close(pidfd)


def duplicate_socket(pid, number):
    return socket.socket(fileno=duplicate_fd(pid, number))


def custody_lock_available():
    descriptor = os.open(LAUNCH.LEASE_PATH, os.O_RDONLY | os.O_CLOEXEC)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(descriptor, fcntl.LOCK_UN)
    finally:
        os.close(descriptor)


def custody_lock_held():
    descriptor = os.open(LAUNCH.LEASE_PATH, os.O_RDONLY | os.O_CLOEXEC)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            require(error.errno in (errno.EAGAIN, errno.EWOULDBLOCK),
                    "custody lease failed for an unrelated reason")
        else:
            fcntl.flock(descriptor, fcntl.LOCK_UN)
            raise AssertionError("custody lease was available while selected coordinator ran")
    finally:
        os.close(descriptor)


def same_open_description(before, after):
    require(fcntl.fcntl(before, 1027, after) == 1,
            "custody FD24 lost its pre-exec open description")
    independent = os.open(LAUNCH.LEASE_PATH, os.O_RDONLY | os.O_CLOEXEC)
    try:
        require(fcntl.fcntl(independent, 1027, after) == 0,
                "custody comparison accepted an independent open")
    finally:
        os.close(independent)


def kernel_peer(pid, number):
    with duplicate_socket(pid, number) as endpoint:
        return struct.unpack("3i", endpoint.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))


def reserved_slot_layout(pid, child, application, slots):
    six, seven, nine = slots
    try:
        return (kernel_peer(pid, six)[0] == child and
                kernel_peer(pid, seven)[0] == application and
                stat.S_ISREG(Path(f"/proc/{pid}/fd/{nine}").stat().st_mode))
    except (OSError, RuntimeError):
        return False


def child_alive(pid):
    descriptor = os.pidfd_open(pid)
    try:
        return not select.select([descriptor], [], [], 0)[0]
    finally:
        os.close(descriptor)


def outside_same_uid_refused(coordinator):
    name = "posta-e2-fd6-outsider-" + secrets.token_hex(12)
    address = "\0" + name
    script = ("import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(chr(0)+sys.argv[1]); "
              "s.listen(1); print('ready',flush=True); c,_=s.accept(); sys.stdin.buffer.read(1)")
    with subprocess.Popen(["/usr/bin/setpriv", "--reuid=23101", "--regid=23101", "--clear-groups",
                           "/usr/bin/python3", "-I", "-c", script, name],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          text=True) as outsider:
        require(outsider.stdout.readline().strip() == "ready", "same-UID outsider did not bind")
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as endpoint:
            endpoint.connect(address)
            credentials = struct.unpack("3i", endpoint.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            outside_group = Path(f"/proc/{outsider.pid}/cgroup").read_text().splitlines()
            selected_group = Path(f"/proc/{coordinator}/cgroup").read_text().splitlines()
            require(credentials == (outsider.pid, 23101, 23101) and outside_group != selected_group,
                    "same-UID outside invocation could impersonate the reserved peer")
        outsider.stdin.write("x")
        outsider.stdin.flush()
        outsider.wait(timeout=3)


def writable_fd_preopen_refused():
    script = ("import importlib.util,os,sys; p='/workspace/scripts/posta-closed-e2-pair-openat-fixture.py'; "
              "s=importlib.util.spec_from_file_location('landlock_candidate_negative',p); "
              "m=importlib.util.module_from_spec(s); s.loader.exec_module(m); "
              "fd=os.open(m.LANDLOCK_SYNTHETIC,os.O_RDWR); "
              "\ntry: m.check_writable_resources({0,1,2,fd})\n"
              "except ValueError as e:\n"
              " assert str(e)=='writable file descriptor before Landlock'; print('preopen-refused')\n"
              "else: sys.exit(2)")
    result = run("/usr/bin/setpriv", "--reuid=23101", "--regid=23101", "--clear-groups",
                 "/usr/bin/python3", "-I", "-B", "-c", script, check=False)
    require(result.returncode == 0 and result.stdout.strip() == "preopen-refused",
            "real writable FD preopen was not refused: " + result.stderr)


def proc_role(role, event, declaration, projection, pair_sha, ready=None):
    name = LAUNCH.unit(role)
    pid = event["pid"]
    proc = Path(f"/proc/{pid}")
    state = dict(line.split("=", 1) for line in run("systemctl", "show",
        "--property=MainPID,ActiveState,InvocationID,ControlGroup,ProtectSystem,PrivateNetwork,FragmentPath,DropInPaths,"
        "InaccessiblePaths,ReadOnlyPaths",
        name).stdout.splitlines())
    identity = str(LAUNCH.UIDS[role])
    require(state["ActiveState"] == "active" and state["MainPID"] == str(pid) and
            state["InvocationID"] == event["invocation"] and state["ControlGroup"] == "/system.slice/" + name and
            (proc / "cgroup").read_text().splitlines() == ["0::" + state["ControlGroup"]] and
            state["FragmentPath"] == str(LAUNCH.UNIT_ROOT / name) and state["DropInPaths"] == "" and
            state["ProtectSystem"] == "strict" and state["PrivateNetwork"] == "yes", "wrong paired live unit")
    scope = {str(PROBE.BASE), str(PROBE.CONTROL)}
    unreachable = set(state["InaccessiblePaths"].split())
    require({str(AUTH), "/var/lib/posta-intake-coordinator"} <= unreachable and
            scope <= (unreachable if role == "application" else set(state["ReadOnlyPaths"].split())),
            "wrong paired original/control mount policy")
    status = dict(line.split(":", 1) for line in (proc / "status").read_text().splitlines() if ":" in line)
    require(status["Uid"].split() == status["Gid"].split() == [identity] * 4 and
            status["NoNewPrivs"].strip() == "1" and
            all(int(status[field], 16) == 0 for field in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")),
            "wrong paired live identity")
    environments = (proc / "environ").read_bytes().split(b"\0")
    require(b"INVOCATION_ID=" + state["InvocationID"].encode() in environments and
            f"SYSTEMD_EXEC_PID={pid}".encode() in environments and event["role"] == role and
            event["pairSha256"] == pair_sha and event["fd"] == 7 and event["domainRequests"] is False,
            "wrong paired runtime observation")
    binding = declaration["roles"][role]
    selection_raw = control_path(role, "selection").read_bytes()
    selection = json.loads(selection_raw)
    selected = Path(selection["releaseDir"])
    manifest_raw = (selected / "release-manifest.json").read_bytes()
    require(LAUNCH.sha(selection_raw) == binding["selectionSha256"] and
            LAUNCH.sha(manifest_raw) == binding["manifestSha256"] == selection["manifestSha256"] and
            LAUNCH.sha(LAUNCH.launcher(role).read_bytes()) == binding["launcherSha256"] == selection["launcherSha256"] and
            LAUNCH.sha(Path(state["FragmentPath"]).read_bytes()) == binding["unitSha256"] == selection["unitSha256"],
            "wrong paired selection or launch bytes")
    artifacts = json.loads(manifest_raw)["artifacts"]
    for fd, name in LAUNCH.ARTIFACTS.items():
        descriptor = proc / "fd" / str(fd)
        require(os.path.samefile(descriptor, selected / name) and LAUNCH.sha(descriptor.read_bytes()) == artifacts[name]["sha256"],
                f"wrong paired selected runtime FD{fd}")
    require(os.path.samefile(proc / "exe", proc / "fd/19"), "paired Node executable differs from selected FD19")
    selected_loader = b"data:text/javascript;base64," + base64.b64encode((proc / "fd/21").read_bytes())
    require((proc / "cmdline").read_bytes().split(b"\0")[:-1] ==
            [b"/proc/self/fd/19", b"--no-addons", b"--permission", b"--allow-worker",
             b"--disable-warning=ExperimentalWarning", b"--allow-fs-read=/proc/self/fd/20",
             b"--allow-fs-read=/proc/self/fd/22",
             *([b"--allow-fs-read=/proc/self/fdinfo/24"] if role == "coordinator" else []),
             b"--experimental-loader=" + selected_loader,
             b"--import=posta:intake-bootstrap", b"--input-type=module", b"--eval=import 'posta:intake-entry';"],
            "paired runtime command line differs from selected loader and exact permission list")
    fds = {int(fd.name): os.readlink(fd) for fd in (proc / "fd").iterdir()}
    listening = set()
    if role == "application":
        require(ready is not None and ready["pid"] == pid and ready["route"] == "review-only",
                "paired application ingress missing")
        port = urlparse(ready["origin"]).port
        require(ready["origin"] == f"http://127.0.0.1:{port}", "paired application origin mismatch")
        for line in (proc / "net/tcp").read_text().splitlines()[1:]:
            fields = line.split()
            if fields[1] == f"0100007F:{port:04X}" and fields[3] == "0A":
                listening.add("socket:[" + fields[9] + "]")
        require(len(listening) == 1, "paired application listener missing")
    if role == "coordinator":
        custody = proc / "fd/24"
        custody_info = (proc / "fdinfo/24").read_text().splitlines()
        custody_flags = next(line.split()[1] for line in custody_info if line.startswith("flags:"))
        require(declaration["custody"] == LAUNCH.custody_pin() and
                os.path.samefile(custody, LAUNCH.LEASE_PATH) and
                list(map(str, LAUNCH.stamp(custody.stat()))) == declaration["custody"]["file"] and
                int(custody_flags, 8) & os.O_ACCMODE == os.O_RDONLY and
                any(line.startswith("lock:") and "FLOCK" in line and "WRITE" in line
                    for line in custody_info),
                "selected read-only custody lease or process pin missing")
        landlock = next((item for item in events(role)
                         if item.get("protocol") == "POSTA_CLOSED_E2_LANDLOCK_CANDIDATE_V1"), None)
        node_deny = next((item for item in events(role)
                          if item.get("protocol") == "POSTA_CLOSED_E2_LANDLOCK_NODE_DENIAL_V1"), None)
        require(landlock is not None and node_deny is not None and landlock["pid"] == node_deny["pid"] == pid and
                landlock["abi"] >= 3 and landlock["syntheticPreopen"] is True and
                landlock["handledWriteRights"] == LAUNCH.LANDLOCK_WRITE_RIGHTS and
                landlock["writeRules"] == 0 and landlock["denials"] == 5 and
                node_deny["fd4ReadOnlyObserved"] is True and node_deny["pathOpensRefused"] == 5 and
                declaration["landlockCandidate"] == LAUNCH.LANDLOCK_CANDIDATE,
                "selected Landlock candidate proof missing")
        child = event["fd6PeerPid"]
        child_proc = Path(f"/proc/{child}")
        require(event["fd6Reserved"] is True and event["fd6Generation"] == declaration["generation"] and
                child_alive(child) and
                event["fd6PeerStarttime"] == int(LAUNCH.starttime(child)) and
                kernel_peer(pid, 6) == (child, int(identity), int(identity)) and
                kernel_peer(child, 6) == (pid, int(identity), int(identity)) and
                (child_proc / "cgroup").read_text().splitlines() == ["0::" + state["ControlGroup"]] and
                b"INVOCATION_ID=" + state["InvocationID"].encode() in
                (child_proc / "environ").read_bytes().split(b"\0") and
                (child_proc / "stat").read_text().rsplit(")", 1)[1].split()[1] == str(pid) and
                {int(item.name) for item in (child_proc / "fd").iterdir()} == {0, 1, 2, 3, 6, 7, 8, 9},
                "selected reserved FD6 child identity mismatch")
        fd6 = proc / "fd/6"
        adoption = [entry for entry in events(role) if entry.get("protocol") == "POSTA_CLOSED_E2_TOPOLOGY_V1"]
        require(adoption == [{"protocol": "POSTA_CLOSED_E2_TOPOLOGY_V1", "pid": pid,
                              "invocation": state["InvocationID"], "pairSha256": pair_sha,
                              "manifestSha256": binding["manifestSha256"], "peerPid": child,
                              "fd6": str(fd6.stat().st_ino), "authority": False, "lease": False,
                              "hello": False, "send": False}] and
                f"POSTA_CLOSED_E2_FD6_PARENT_STARTTIME={LAUNCH.starttime(pid)}".encode() in environments and
                23 not in fds and declaration["fd6Topology"]["handoffFd"] == 23,
                "one-shot FD6 topology proof missing or handoff still open")
        flags6 = next(line.split()[1] for line in (proc / "fdinfo/6").read_text().splitlines()
                      if line.startswith("flags:"))
        require(stat.S_ISSOCK(fd6.stat().st_mode) and fds[6] != fds[7] and
                int(flags6, 8) & os.O_NONBLOCK and
                all((child_proc / "fd" / str(number)).resolve() == Path("/dev/null")
                    for number in (3, 7, 8, 9)), "reserved FD6 topology mismatch")
        for key, number in (("source", 9), ("target", 4)):
            file = projection[key]["file"]
            fd = proc / "fd" / str(number)
            flags = next(line.split()[1] for line in (proc / "fdinfo" / str(number)).read_text().splitlines()
                         if line.startswith("flags:"))
            require(os.path.samefile(fd, file["path"]) and
                    PROBE.STAGE.GATE._stamp(fd.stat()) == {k: file[k] for k in PROBE.STAGE.GATE._STAMP} and
                    int(flags, 8) & os.O_ACCMODE == os.O_RDONLY and LAUNCH.sha(fd.read_bytes()) == file["sha256"],
                    "paired coordinator lost an original FD")
    original_numbers = {4, 6, 9, 24} if role == "coordinator" else set()
    require(all(target in listening or target == "/dev/null" or target.startswith(("anon_inode:", "pipe:["))
                for fd, target in fds.items() if fd not in {0, 1, 2, 7, *LAUNCH.ARTIFACTS, *original_numbers}),
            "paired Node inherited an unexpected additional descriptor")
    require(stat.S_ISSOCK((proc / "fd/7").stat().st_mode), "paired selected FD7 is not a socket")
    return {"pid": pid, "uid": int(identity), "gid": int(identity), "fd7": fds[7][8:-1],
            **({"fd6": fds[6][8:-1], "fd6PeerPid": child} if role == "coordinator" else {}),
            "invocation": event["invocation"], "starttime": int(LAUNCH.starttime(pid))}


def invalid_http(application_pid, origin):
    # This launch consumes its one attempt on the malformed payload.
    # Run from the application's isolated network namespace, without a proxy.
    script = """
from http.client import HTTPConnection
from datetime import datetime, timedelta, timezone
from uuid import uuid4
import json, sys

origin = sys.argv[1]
assert origin.startswith('http://127.0.0.1:')
now = datetime.now(timezone.utc)
body = dict(action='review', purpose='closed invalid fixture',
            windowStart=(now + timedelta(minutes=2)).isoformat(timespec='milliseconds'),
            windowEnd=(now + timedelta(hours=1)).isoformat(timespec='milliseconds'))
cookie = 'posta_session=' + 'a' * 64
cases = [
    ('http://example.invalid', cookie, body, False),
    (origin, None, body, True),
    (origin, 'posta_session=invalid', body, True),
    (origin, cookie + '; posta_session=' + 'b' * 64, body, True),
    (origin, cookie, dict(body, tenant='foreign'), True),
]
for source, session, payload, correlated in cases:
    operation = str(uuid4())
    headers = {'Content-Type': 'application/json', 'Origin': source}
    if session is not None:
        headers['Cookie'] = session
    client = HTTPConnection('127.0.0.1', int(origin.rsplit(':', 1)[1]), timeout=3)
    try:
        client.request('POST', '/api/campaigns/campaign/revision-operations/' + operation,
                       json.dumps(payload), headers)
        reply = client.getresponse()
        assert reply.status == 503 and reply.getheader('Cache-Control') == 'no-store'
        assert reply.getheader('X-Posta-Operation-Id') == (operation if correlated else None)
        assert json.load(reply) == {'error': 'Operação indisponível.'}
        if correlated:
            print(operation)
    finally:
        client.close()
"""
    probe = run("/usr/bin/nsenter", "--target", str(application_pid), "--net",
                "/usr/bin/python3", "-I", "-B", "-c", script, origin)
    expected = probe.stdout.splitlines()
    require(len(expected) == len(set(expected)) == 4, "missing invalid request controls")
    wait_event("application", lambda item: item.get("operationId") == expected[-1] and
               item.get("protocol") == "POSTA_CLOSED_E2_HTTP_DENIAL_V1")
    observed = [item["operationId"] for item in events("application")
                if item.get("protocol") == "POSTA_CLOSED_E2_HTTP_DENIAL_V1" and
                item["status"] == 503 and item["pid"] == application_pid]
    require(observed == expected and not any(
        item.get("protocol") == "POSTA_CLOSED_E2_FD7_DENIAL_V1"
        for role in LAUNCH.UIDS for item in events(role)), "invalid HTTP reached FD7")


def positive(declaration, projection, pair_sha, *, request=False, invalid=False, duplicate_lease=False,
             lose_custody=False):
    observer_fds = []
    with units(*LAUNCH.UIDS, check_custody_release=True, observer_fds=observer_fds):
        start("coordinator")
        listening = wait_event("coordinator", lambda item: item.get("listening") is True and
                               isinstance(item.get("custodyFd"), int))
        pre_exec_lease = duplicate_fd(listening["pid"], listening["custodyFd"]) if duplicate_lease else None
        if pre_exec_lease is not None:
            observer_fds.append(pre_exec_lease)
        if not duplicate_lease:
            custody_lock_held()
        start("application")
        observations, roles = {}, {}
        ready = wait_event("application", lambda item: item.get("protocol") == "POSTA_CLOSED_E2_HTTP_READY_V1")
        for role in LAUNCH.UIDS:
            event = wait_event(role, lambda item: item.get("protocol") == "POSTA_CLOSED_E2_PAIRED_OBSERVATION_V1")
            observations[role] = event
            roles[role] = proc_role(role, event, declaration, projection, pair_sha,
                                    ready if role == "application" else None)
        CLOSED.connected_pair(roles["coordinator"], roles["application"])
        require(roles["coordinator"]["fd7"] != roles["application"]["fd7"], "duplicate paired endpoint identity")
        coordinator_pid = roles["coordinator"]["pid"]
        require(listening["pid"] == coordinator_pid, "custody lease moved to another coordinator PID")
        if duplicate_lease:
            post_exec_lease = duplicate_fd(coordinator_pid, LAUNCH.LEASE_SLOT)
            observer_fds.append(post_exec_lease)
            try:
                same_open_description(pre_exec_lease, post_exec_lease)
            finally:
                os.close(pre_exec_lease)
                os.close(post_exec_lease)
                observer_fds.clear()
        else:
            custody_lock_held()
        child = roles["coordinator"]["fd6PeerPid"]
        application_pid = roles["application"]["pid"]
        require(reserved_slot_layout(coordinator_pid, child, application_pid, (6, 7, 9)) and
                all(not reserved_slot_layout(coordinator_pid, child, application_pid, slots)
                    for slots in ((7, 6, 9), (9, 7, 6), (6, 9, 7))),
                "swapped reserved/domain/original descriptors were accepted")
        for own, other in (("coordinator", "application"), ("application", "coordinator")):
            evidence, peer = observations[own], roles[other]
            require((evidence["peerPid"], evidence["peerStarttime"], evidence["peerInvocation"]) ==
                    (peer["pid"], peer["starttime"], peer["invocation"]), "paired runtime and native peer pins differ")
        require(any(line.get("sqliteRefused") is True and line.get("pid") == roles["coordinator"]["pid"]
                    for line in events("coordinator")), "selected coordinator did not prove loader SQLite denial")
        if lose_custody:
            # Unlock the original description only after the Node observation.
            # No traffic on FD7 should be necessary to notice the loss.
            selected = os.pidfd_open(coordinator_pid)
            try:
                lease = duplicate_fd(coordinator_pid, LAUNCH.LEASE_SLOT)
                try:
                    fcntl.flock(lease, fcntl.LOCK_UN)
                finally:
                    os.close(lease)
                refusal = wait_event("coordinator", lambda event:
                                     event.get("protocol") == "POSTA_CLOSED_E2_TOPOLOGY_REVOKED_V1")
                require(refusal == {"protocol": "POSTA_CLOSED_E2_TOPOLOGY_REVOKED_V1",
                                    "pid": coordinator_pid, "authority": False, "send": False} and
                        select.select([selected], [], [], 3)[0] == [selected] and
                        not any(item.get("protocol") == "POSTA_CLOSED_E2_FD7_DENIAL_V1"
                                for item in events("coordinator")), "idle coordinator survived custody loss")
            finally:
                os.close(selected)
            return roles
        if invalid:
            invalid_http(application_pid, ready["origin"])
            return roles
        if not request:
            outside_same_uid_refused(coordinator_pid)
            child_pidfd = os.pidfd_open(child)
            try:
                with duplicate_socket(coordinator_pid, 6) as endpoint:
                    endpoint.sendall(b'{"protocol":"POSTA_MAIN_RECEIPT_FIXTURE_SUPERVISOR_FD6_V2","op":"hello"}\n')
                    require(select.select([child_pidfd], [], [], 3)[0] == [child_pidfd],
                            "early FD6 hello did not close the child")
                    try:
                        reply = endpoint.recv(1)
                    except ConnectionResetError:
                        reply = b""
                    require(reply == b"", "early FD6 hello received a reply")
                require(not child_alive(child), "dead reserved FD6 peer was accepted")
            finally:
                os.close(child_pidfd)
        if request:
            operation_id = str(uuid4())
            now = datetime.now(timezone.utc)
            body = {"session": "a" * 64, "purpose": "closed E2 fixture",
                    "windowStart": (now + timedelta(minutes=2)).isoformat(timespec="milliseconds"),
                    "windowEnd": (now + timedelta(hours=1)).isoformat(timespec="milliseconds")}
            cli = run("/usr/bin/nsenter", "--target", str(roles["application"]["pid"]), "--net",
                      "/fixture-deps/node", "/workspace/scripts/campaign-approval-cli.mjs", "review",
                      ready["origin"], "campaign", "--operation", operation_id,
                      input=json.dumps(body), check=False)
            require(cli.returncode == 1 and not cli.stdout and "Resultado incerto" in cli.stderr and
                    "mesmo --operation" in cli.stderr and body["purpose"] not in cli.stderr,
                    "selected CLI did not receive an uncertain denial: " + cli.stderr)
            coordinator = wait_event("coordinator", lambda item: item.get("protocol") == "POSTA_CLOSED_E2_FD7_DENIAL_V1")
            application = wait_event("application", lambda item: item.get("protocol") == "POSTA_CLOSED_E2_FD7_DENIAL_V1")
            http = wait_event("application", lambda item: item.get("protocol") == "POSTA_CLOSED_E2_HTTP_DENIAL_V1")
            require(all(item["operationId"] == operation_id and item["status"] == 503
                        for item in (coordinator, application, http)) and
                    coordinator["pid"] == roles["coordinator"]["pid"] and
                    application["pid"] == http["pid"] == roles["application"]["pid"] and
                    application["fd7Response"] is True and
                    coordinator["operation"] == "campaign.revision.write",
                    "selected FD7 or HTTP denial correlation mismatch")
            require(all(sum(item.get("protocol") == "POSTA_CLOSED_E2_FD7_DENIAL_V1" for item in events(role)) == 1
                        for role in LAUNCH.UIDS) and
                    sum(item.get("protocol") == "POSTA_CLOSED_E2_HTTP_DENIAL_V1"
                        for item in events("application")) == 1,
                    "selected pair observed more than one domain request")
        return roles


def negative_inputs(declaration):
    selection = {role: control_path(role, "selection").read_bytes() for role in LAUNCH.UIDS}
    for role, other in (("coordinator", "application"), ("application", "coordinator")):
        with units(role):
            set_record(role, "selection", selection[other])
            start(role)
            wait_refusal(role, "paired release selection mismatch")
        set_record(role, "selection", selection[role])

    role = "application"
    correct = encode(declaration)
    for replacement, reason in (
        (encode({"protocol": "POSTA_CLOSED_E2_SERVICE_NODE_BOOT_PIN_V1", "version": 1,
                 "capsuleSha256": LAUNCH.sha(correct)}), "wrong independent paired pin protocol"),
        (pin(encode({**declaration, "generation": "a" * 64})), "independent paired pin mismatch"),
    ):
        with units(role):
            set_record(role, "pin", replacement)
            start(role)
            wait_refusal(role, reason)
    set_record(role, "pin", pin(correct))

    identity = control_path(role, "projection").read_bytes()
    with units(role):
        set_record(role, "projection", encode({**json.loads(identity), "targetGeneration": "different-fixture"}))
        start(role)
        wait_refusal(role, "paired projection credential mismatch")
    set_record(role, "projection", identity)

    alternate = encode({**declaration, "generation": "b" * 64})
    with units(*LAUNCH.UIDS):
        set_record(role, "declaration", alternate)
        set_record(role, "pin", pin(alternate))
        for name in LAUNCH.UIDS:
            start(name)
        for name in LAUNCH.UIDS:
            wait_refusal(name, "paired peer refused")
    set_record(role, "declaration", correct)
    set_record(role, "pin", pin(correct))


def impostor():
    with units("coordinator"):
        start("coordinator")
        wait_event("coordinator", lambda item: item.get("listening") is True)
        attempt = run("/usr/bin/setpriv", "--reuid=23106", "--regid=23106", "--groups=23106,23107",
                      "/usr/bin/python3", "-I", "-c",
                      "import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); "
                      "print('connected',flush=True); s.settimeout(5); s.recv(1)",
                      str(LAUNCH.DOMAIN / "peer.sock"), check=False)
        require(attempt.returncode == 0 and attempt.stdout == "connected\n", "same-role impostor never connected")
        wait_refusal("coordinator", "paired peer is not the selected systemd invocation")


def busy_custody_refused():
    with units("coordinator"):
        holder = os.open(LAUNCH.LEASE_PATH, os.O_RDONLY | os.O_CLOEXEC)
        try:
            fcntl.flock(holder, fcntl.LOCK_EX | fcntl.LOCK_NB)
            start("coordinator")
            wait_refusal("coordinator", "custody lease busy")
        finally:
            fcntl.flock(holder, fcntl.LOCK_UN)
            os.close(holder)
    custody_lock_available()


def originals(projection):
    result = {}
    for role in ("source", "target"):
        file = projection[role]["file"]
        path = Path(file["path"])
        result[role] = (PROBE.STAGE.GATE._stamp(path.stat()), LAUNCH.sha(path.read_bytes()))
        require(result[role] == ({key: file[key] for key in PROBE.STAGE.GATE._STAMP}, file["sha256"]) and
                not any(os.path.lexists(str(path) + suffix) for suffix in ("-wal", "-shm", "-journal")),
                "paired test changed an E2 original or added a sidecar")
    return result


def verify_extra_fd(records, projection):
    declaration, pair_sha = stage(records, projection, extra_fd=True)
    role = "coordinator"
    require(declaration["roles"][role]["launcherSha256"] == LAUNCH.sha(LAUNCH.launcher(role).read_bytes()),
            "fault launcher selection drifted")
    before = originals(projection)
    synthetic = LAUNCH.LANDLOCK_SYNTHETIC.read_bytes()
    selector = LAUNCH.TOOLS / "topology-negative"
    PROBE.protected_file(selector, b"extra")
    with units(*LAUNCH.UIDS):
        for name in LAUNCH.UIDS:
            start(name)
        result = wait_event(role, lambda item: "refused" in item)
        history = events(role)
        require(len(history) == 3 and history[0].get("listening") is True and
                history[1].get("extraWritableFd") is True and
                history[0].get("pid", 0) == history[1].get("pid", 0) > 1 and
                history[2] == result and result["refused"] == "unexpected pre-exec descriptor",
                "writable extra FD reached the wrong boundary: " + repr(history))
    faults = ("consumed", "wrong-key", "generation", "peer", "dead", "hello", "unlock", "reopen")
    for fault in faults:
        PROBE.replace(selector, fault.encode("ascii"))
        with units(*LAUNCH.UIDS):
            for name in LAUNCH.UIDS:
                start(name)
            refusal = wait_event(role, lambda item: item.get("protocol") == "POSTA_CLOSED_E2_TOPOLOGY_REFUSED_V1")
            if fault == "peer":
                wait_event(role, lambda item: item == {"substituteReplied": True, "parent": refusal["pid"]})
            history = events(role)
            require(refusal == {"protocol": "POSTA_CLOSED_E2_TOPOLOGY_REFUSED_V1",
                                "pid": history[0]["pid"], "authority": False, "send": False} and
                    {"fault": fault, "pid": refusal["pid"]} in history and
                    not any(event.get("protocol") in ("POSTA_CLOSED_E2_TOPOLOGY_V1",
                            "POSTA_CLOSED_E2_PAIRED_OBSERVATION_V1", "POSTA_CLOSED_E2_FD7_DENIAL_V1")
                            for event in history), "topology fault not contained: " + fault)
    require(originals(projection) == before and LAUNCH.LANDLOCK_SYNTHETIC.read_bytes() == synthetic,
            "pre-exec refusal changed the sealed originals or synthetic file")
    print(json.dumps({"fixtureOnly": True, "pairSha256": pair_sha, "instrumentedCoordinator": True,
                      "extraWritableFdRejectedBeforeExec": True, "noOriginalOrSidecarChange": True,
                      "topologyFaultsRejected": faults,
                      "custodyUnlockAndReopenRejected": True,
                      "send": False, "networkOffline": True}, sort_keys=True))


def verify(records, projection):
    declaration, pair_sha = stage(records, projection)
    writable_fd_preopen_refused()
    before = originals(projection)
    synthetic_before = (PROBE.STAGE.GATE._stamp(LAUNCH.LANDLOCK_SYNTHETIC.stat()),
                        LAUNCH.sha(LAUNCH.LANDLOCK_SYNTHETIC.read_bytes()))
    initial = positive(declaration, projection, pair_sha, duplicate_lease=True)
    negative_inputs(declaration)
    impostor()
    busy_custody_refused()
    positive(declaration, projection, pair_sha, lose_custody=True)
    positive(declaration, projection, pair_sha, invalid=True)
    final = positive(declaration, projection, pair_sha, request=True)
    require(originals(projection) == before and
            (PROBE.STAGE.GATE._stamp(LAUNCH.LANDLOCK_SYNTHETIC.stat()),
             LAUNCH.sha(LAUNCH.LANDLOCK_SYNTHETIC.read_bytes())) == synthetic_before and
            all(initial[role]["invocation"] != final[role]["invocation"] for role in initial),
            "paired restart or original seal invariant failed")
    print(json.dumps({"fixtureOnly": True, "pairSha256": pair_sha, "roles": final,
                      "networkOffline": True, "domainRequests": 1, "send": False,
                      "topologyProofVerified": True, "receiptSession": False,
                      "custodyReadOnlyLockVerified": True, "custodyPrePostExecDescriptionVerified": True,
                      "custodyIndependentOpenRefusedAndReleaseVerified": True,
                      "custodyConcurrentLaunchRefused": True,
                      "idleCustodyLossRevoked": True,
                      "invalidHttpDeniedBeforeFD7": 5,
                      "distinctSelectedReleases": True, "noOriginalOrSidecarChange": True,
                      "swappedReleaseAndOldPinAndIndependentGenerationRefused": True,
                      "connectedSameUidImpostorRefused": True, "coordinatorSqliteDenied": True}, sort_keys=True))
