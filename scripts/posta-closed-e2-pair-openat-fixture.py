#!/usr/bin/python3
"""Native launch for the two isolated CLOSED E2 fixture releases."""

from contextlib import ExitStack
import ctypes
import errno
import fcntl
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import select
import socket
import stat
import struct
import subprocess
import sys
import time
import types


TOOLS = Path("/run/posta-closed-e2-service-tools")
LEASE_DIRECTORY = TOOLS / "custody.activation"
LEASE_PATH = LEASE_DIRECTORY / "lease"
LEASE_SLOT = 24
DOMAIN = Path("/run/posta-closed-e2-paired-domain")
LANDLOCK_SYNTHETIC = DOMAIN / "landlock-candidate-0600"
LANDLOCK_ALIAS = DOMAIN / "landlock-target-alias"
LANDLOCK_SYNTHETIC_BYTES = b"POSTA_CLOSED_E2_LANDLOCK_CANDIDATE_ONLY\n"
LANDLOCK_WRITE_RIGHTS = sum(1 << bit for bit in (1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14))
RELEASES = Path("/opt/posta/releases")
UNIT_ROOT = Path("/etc/systemd/system")
UIDS = {"coordinator": 23101, "application": 23106}
GROUP = 23107
CONTROLS = ("declaration_pin", "projection_pin", "application_selection", "application_manifest",
            "coordinator_selection", "coordinator_manifest", "role_policy", "integrity_manifest",
            "declaration", "projection")
MODULES = ("posta_main_receipt_closed_pair_fixture.py", "posta_main_receipt_closed_e2_openat_fixture.py",
           "posta_intake_coordinator_openat.py", "posta-intake-peer.py")
ARTIFACTS = {19: "bin/node", 20: "app/intake-coordinator-context.mjs",
             21: "app/intake-loader.mjs", 22: "app/intake-bootstrap.mjs"}
FD6_TOPOLOGY = {"protocol": "POSTA_CLOSED_E2_RESERVED_FD6_TOPOLOGY_V2", "coordinatorFd": 6,
                "domainFd": 7, "targetFd": 4, "sourceFd": 9, "childSlots": [3, 6, 7, 8, 9],
                "handoffFd": 23, "hello": False, "authority": False, "lease": False}
LANDLOCK_CANDIDATE = {"protocol": "POSTA_CLOSED_E2_LANDLOCK_CANDIDATE_V1", "minAbi": 3,
                      "handledWriteRights": LANDLOCK_WRITE_RIGHTS, "writeRules": 0,
                      "synthetic": str(LANDLOCK_SYNTHETIC), "alias": str(LANDLOCK_ALIAS),
                      "syntheticSha256": hashlib.sha256(LANDLOCK_SYNTHETIC_BYTES).hexdigest()}
DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
STAMP = ("st_dev", "st_ino", "st_uid", "st_gid", "st_mode", "st_nlink", "st_size", "st_mtime_ns", "st_ctime_ns")


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def unit(role):
    return "posta-closed-e2-paired-" + role + ".service"


def launcher(role):
    return TOOLS / ("paired-" + role + ".py")


def release_root(role):
    return RELEASES / ("closed-e2-paired-" + role)


def selection_name(role):
    return "posta-" + ("intake-coordinator" if role == "coordinator" else role) + "-release-selection"


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def digest(value):
    return type(value) is str and re.fullmatch(r"[a-f0-9]{64}", value) is not None


def stamp(info):
    return tuple(getattr(info, field) for field in STAMP)


def custody_pin():
    """Read-only custody exercise, independent of F1a activation."""
    directory, file = LEASE_DIRECTORY.lstat(), LEASE_PATH.lstat()
    owner = UIDS["coordinator"]
    require(directory.st_mode == stat.S_IFDIR | 0o700 and file.st_mode == stat.S_IFREG | 0o600 and
            directory.st_uid == directory.st_gid == file.st_uid == file.st_gid == owner and
            file.st_nlink == 1 and file.st_size == 0, "invalid custody lease")
    return {"protocol": "POSTA_CLOSED_E2_CUSTODY_RO_V1", "slot": LEASE_SLOT,
            "directory": list(map(str, stamp(directory))), "file": list(map(str, stamp(file)))}


def check_custody(pid, fd, pin):
    # Reading fdinfo does not duplicate the description or keep the lock alive.
    path = Path(f"/proc/{pid}/fd/{fd}")
    info = path.stat()
    require(custody_pin() == pin and os.readlink(path) == str(LEASE_PATH) and
            list(map(str, stamp(info))) == pin["file"], "custody lease identity drift")
    with open(f"/proc/{pid}/fdinfo/{fd}", encoding="ascii") as stream:
        wire = stream.read(8193)
    flags = re.findall(r"^flags:\s+([0-7]+)$", wire, re.M)
    locks = [line for line in wire.splitlines() if line.startswith("lock:")]
    require(len(wire) <= 8192 and len(flags) == len(locks) == 1 and
            int(flags[0], 8) & (os.O_ACCMODE | os.O_PATH) == os.O_RDONLY, "custody mode or lock drift")
    lock = re.fullmatch(r"lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+([0-9a-f]+):([0-9a-f]+):(\d+) 0 EOF",
                        locks[0])
    require(lock and int(lock[1]) == pid and int(lock[2], 16) == os.major(info.st_dev) and
            int(lock[3], 16) == os.minor(info.st_dev) and int(lock[4]) == info.st_ino and
            stamp(info) == stamp(path.stat()) and custody_pin() == pin, "custody lock owner drift")
    return info


def acquire_custody(stack, pin):
    require(custody_pin() == pin, "custody pin mismatch")
    directory = os.open(LEASE_DIRECTORY, DIR)
    try:
        require(list(map(str, stamp(os.fstat(directory)))) == pin["directory"], "custody directory drift")
        fd = os.open("lease", FILE, dir_fd=directory)
        stack.callback(os.close, fd)
    finally:
        os.close(directory)
    require(list(map(str, stamp(os.fstat(fd)))) == pin["file"], "custody lease drift")
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError as error:
        raise ValueError("custody lease busy") from error
    check_custody(os.getpid(), fd, pin)
    return fd


def raw_file(directory, name, owner, mode, limit):
    with os.fdopen(os.open(name, FILE, dir_fd=directory), "rb") as stream:
        first = os.fstat(stream.fileno())
        require(first.st_uid == owner and stat.S_ISREG(first.st_mode) and stat.S_IMODE(first.st_mode) == mode
                and first.st_nlink == 1 and 0 < first.st_size <= limit, "unprotected paired input")
        raw = stream.read(limit + 1)
        require(len(raw) == first.st_size and stamp(first) == stamp(os.fstat(stream.fileno())) ==
                stamp(os.stat(name, dir_fd=directory, follow_symlinks=False)), "paired input drift")
        return raw


def canonical(raw):
    data = json.loads(raw.decode("ascii"))
    require(type(data) is dict and
            raw == (json.dumps(data, separators=(",", ":"), sort_keys=True) + "\n").encode("ascii"),
            "noncanonical paired material")
    return data


def digest_record(value, keys):
    return type(value) is dict and value.keys() == set(keys) and all(map(digest, value.values()))


def pair_record(credential, owner):
    pin = canonical(raw_file(credential, "closed-e2-pair-pin", owner, 0o400, 4096))
    require(pin.keys() == {"protocol", "pairSha256"} and pin["protocol"] == "POSTA_CLOSED_E2_LIVE_PAIR_PIN_V2"
            and digest(pin["pairSha256"]), "wrong independent paired pin protocol")
    raw = raw_file(credential, "closed-e2-pair", owner, 0o400, 16384)
    require(sha(raw) == pin["pairSha256"], "independent paired pin mismatch")
    pair = canonical(raw)
    require(pair.keys() == {"protocol", "generation", "projectionSha256", "projectionIdentitySha256", "controls", "modules", "roles", "fd6Topology", "landlockCandidate", "custody"} and
            pair["protocol"] == "POSTA_CLOSED_E2_LIVE_PAIR_V2" and digest(pair["generation"]) and
            type(pair["custody"]) is dict and pair["custody"].keys() == {"protocol", "slot", "directory", "file"} and
            pair["custody"]["protocol"] == "POSTA_CLOSED_E2_CUSTODY_RO_V1" and
            type(pair["custody"]["slot"]) is int and pair["custody"]["slot"] == LEASE_SLOT and
            all(isinstance(pair["custody"][key], list) and len(pair["custody"][key]) == len(STAMP) and
                all(type(n) is str and re.fullmatch(r"[0-9]{1,20}", n) for n in pair["custody"][key])
                for key in ("directory", "file")) and
            pair["fd6Topology"] == FD6_TOPOLOGY and
            pair["landlockCandidate"] == LANDLOCK_CANDIDATE and
            digest(pair["projectionSha256"]) and digest(pair["projectionIdentitySha256"]) and digest_record(pair["modules"], MODULES) and
            digest_record(pair["controls"], CONTROLS) and pair["projectionSha256"] == pair["controls"]["projection"] and
            type(pair["roles"]) is dict and
            pair["roles"].keys() == UIDS.keys(), "invalid paired declaration")
    for role, binding in pair["roles"].items():
        require(type(binding) is dict and binding.keys() ==
                {"unit", "launcher", "unitSha256", "launcherSha256", "selectionSha256", "manifestSha256"} and
                binding["unit"] == unit(role) and binding["launcher"] == str(launcher(role)) and
                all(digest(binding[name]) for name in binding if name.endswith("Sha256")), "invalid paired role binding")
    require(all(pair["roles"]["application"][name] != pair["roles"]["coordinator"][name]
                for name in ("selectionSha256", "manifestSha256")), "paired release role collision")
    return pair, pin["pairSha256"]


def projection_identity(credentials, owner, pair):
    raw = raw_file(credentials, "closed-e2-projection-identity", owner, 0o400, 4096)
    identity = canonical(raw)
    require(sha(raw) == pair["projectionIdentitySha256"] and
            identity.keys() == {"protocol", "projectionSha256", "targetGeneration"} and
            identity["protocol"] == "POSTA_CLOSED_E2_LIVE_PROJECTION_IDENTITY_V1" and
            identity["projectionSha256"] == pair["projectionSha256"] and
            type(identity["targetGeneration"]) is str and
            re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", identity["targetGeneration"]), "paired projection credential mismatch")
    return identity


def modules(pair, role):
    directory = os.open(TOOLS, DIR)
    try:
        info = os.fstat(directory)
        require((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (0, 0, 0o555),
                "unprotected paired module directory")
        captured = {name: raw_file(directory, name, 0, 0o444, 262144) for name in MODULES}
        require(all(sha(raw) == pair["modules"][name] for name, raw in captured.items()),
                "paired module hash mismatch")
    finally:
        os.close(directory)
    loaded = [types.ModuleType("posta_verified_" + str(index)) for index in range(len(MODULES))]
    loaded[1]._VERIFIED_PAIR_CONTRACT = loaded[0]
    module_list = zip(MODULES, loaded) if role == "coordinator" else zip(MODULES[2:], loaded[2:])
    for name, module in module_list:
        module.__file__ = str(TOOLS / name)
        exec(compile(captured[name], module.__file__, "exec"), module.__dict__)
    return loaded[1:]


def starttime(pid):
    return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19]


def service_identity(name, pid, end):
    require(name in {unit(role) for role in UIDS}, "unexpected paired unit")
    left = end - time.monotonic()
    require(left > 0, "paired peer deadline expired")
    result = subprocess.run(["/usr/bin/systemctl", "show", "--property=ActiveState,MainPID,InvocationID,ControlGroup,"
                             "Restart,FragmentPath,DropInPaths", name], check=True, capture_output=True, text=True,
                            env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}, timeout=min(3, left))
    state = dict(line.split("=", 1) for line in result.stdout.splitlines())
    group = "/system.slice/" + name
    require(state.get("ActiveState") in ("active", "activating") and state.get("MainPID") == str(pid) and
            state.get("ControlGroup") == group and state.get("Restart") == "no" and
            state.get("FragmentPath") == str(UNIT_ROOT / name) and state.get("DropInPaths") == "" and
            re.fullmatch(r"[a-f0-9]{32}", state.get("InvocationID", "")) and
            Path(f"/proc/{pid}/cgroup").read_text().splitlines() == ["0::" + group],
            "paired peer is not the selected systemd invocation")
    return state["InvocationID"]


def domain_directory():
    info = DOMAIN.lstat()
    require(stat.S_ISDIR(info.st_mode) and (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) ==
            (UIDS["coordinator"], GROUP, 0o2750), "unexpected paired socket directory")
    return (info.st_dev, info.st_ino)


def connect(role, pair_sha, peer, stack, end, custody):
    parent = domain_directory()
    path = DOMAIN / "peer.sock"
    peer.service_identity = service_identity
    other = "application" if role == "coordinator" else "coordinator"
    with ExitStack() as listener_lifetime:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        if role == "coordinator":
            listener_lifetime.enter_context(sock)
            original_mask = os.umask(0o117)
            try:
                sock.bind(str(path))
            finally:
                os.umask(original_mask)
            socket_info = path.lstat()
            socket_id = (socket_info.st_dev, socket_info.st_ino)
            def unlink_socket():
                current = path.lstat()
                require((current.st_dev, current.st_ino) == socket_id, "paired socket was replaced")
                path.unlink()
            listener_lifetime.callback(unlink_socket)
            require(stat.S_ISSOCK(socket_info.st_mode) and
                    (socket_info.st_uid, socket_info.st_gid, stat.S_IMODE(socket_info.st_mode)) ==
                    (UIDS[role], GROUP, 0o660), "unexpected paired socket ownership")
            sock.listen(1)
            print(json.dumps({"listening": True, "pid": os.getpid(), "custodyFd": custody}), flush=True)
            sock.settimeout(peer.remaining(end))
            stream, _ = sock.accept()
            stack.enter_context(stream)
        else:
            stack.enter_context(sock)
            while True:
                try:
                    peer.check_path(path, 0o660, UIDS["coordinator"], GROUP, stat.S_ISSOCK)
                    sock.settimeout(peer.remaining(end))
                    sock.connect(str(path))
                    break
                except OSError as error:
                    if error.errno not in (errno.ENOENT, errno.ECONNREFUSED):
                        raise
                    time.sleep(min(.05, peer.remaining(end)))
            stream = sock
        stream.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        pid, _, _ = peer.CRED.unpack(stream.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, peer.CRED.size))
        before = starttime(pid)
        try:
            pin = peer.pin_authenticated_peer(stream, unit(other), UIDS[other], UIDS[other], end,
                                                b"posta-closed-e2-live-pair/v1\0" + bytes.fromhex(pair_sha))
        except (RuntimeError, OSError) as error:
            raise ValueError("paired peer refused: " + str(error)) from error
        stack.callback(os.close, pin[0])
        require(starttime(pid) == before and domain_directory() == parent, "paired peer or socket directory drift")
        stream.setblocking(False)
        return stream, pin, before


def reserved_fd6_child(address, ready, parent, uid, gid, parent_start, pair_sha,
                       generation, invocation, manifest, node_identity, key, end, custody):
    """Answer one disposable topology challenge; no receipt hello or authority."""
    try:
        for name in os.listdir("/proc/self/fd"):
            fd = int(name)
            if fd > 2 and fd != ready:
                try:
                    os.close(fd)
                except OSError as error:
                    if error.errno != errno.EBADF:
                        raise
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(address)
        listener.listen(1)
        os.write(ready, b"1")
        os.close(ready)
        connected, _ = listener.accept()
        listener.close()  # Its descriptor must not survive the fixed-slot remap.
        require(peer_credentials(connected) == (parent, uid, gid), "reserved FD6 parent mismatch")
        connected.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        connected.setblocking(False)
        sources = {6: connected.detach()}
        for number in (3, 7, 8, 9):
            sources[number] = os.open("/dev/null", os.O_RDONLY | os.O_CLOEXEC)
        copies = {number: fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 64) for number, fd in sources.items()}
        for number, fd in copies.items():
            os.dup2(fd, number, inheritable=True)
        for name in os.listdir("/proc/self/fd"):
            fd = int(name)
            if fd > 2 and fd not in copies:
                try:
                    os.close(fd)
                except OSError as error:
                    if error.errno != errno.EBADF:
                        raise
        require({int(name) for name in os.listdir("/proc/self/fd")
                 if os.path.lexists("/proc/self/fd/" + name)} == {0, 1, 2, 3, 6, 7, 8, 9},
                "reserved FD6 child descriptor list mismatch")
        endpoint = socket.socket(fileno=6)
        child_start = starttime(os.getpid())
        request = bytearray()
        while len(request) < 68:
            require(os.getppid() == parent and time.monotonic() < end,
                    "reserved FD6 challenge deadline expired")
            if not select.select([6], [], [], max(0, min(.2, end - time.monotonic())))[0]:
                continue
            try:
                chunk, ancillary, flags, _ = endpoint.recvmsg(69 - len(request), socket.CMSG_SPACE(12))
            except BlockingIOError:
                continue
            require(chunk and not flags & socket.MSG_CTRUNC, "reserved FD6 challenge truncated")
            credentials = []
            for level, kind, data in ancillary:
                if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
                    for offset in range(0, len(data) // 4 * 4, 4):
                        os.close(struct.unpack_from("i", data, offset)[0])
                    raise ValueError("reserved FD6 received descriptor")
                require(level == socket.SOL_SOCKET and kind == socket.SCM_CREDENTIALS and len(data) == 12,
                        "reserved FD6 ancillary mismatch")
                credentials.append(struct.unpack("3i", data))
            require(credentials == [(parent, uid, gid)], "reserved FD6 frame credentials mismatch")
            request.extend(chunk)
            require(len(request) <= 68 and request[:min(len(request), 4)] == b"P6Q1"[:min(len(request), 4)],
                    "reserved FD6 challenge framing mismatch")
        selected_node = os.stat(f"/proc/{parent}/exe")
        require(os.getppid() == parent and starttime(parent) == parent_start and
                peer_credentials(endpoint) == (parent, uid, gid) and
                Path(f"/proc/{parent}/cgroup").read_text().splitlines() ==
                ["0::/system.slice/" + unit("coordinator")] and
                b"INVOCATION_ID=" + invocation.encode() in
                Path(f"/proc/{parent}/environ").read_bytes().split(b"\0") and
                (selected_node.st_dev, selected_node.st_ino) == node_identity,
                "reserved FD6 selected Node identity mismatch")
        parent_fd6 = os.stat(f"/proc/{parent}/fd/6")
        require(stat.S_ISSOCK(parent_fd6.st_mode), "reserved FD6 parent socket mismatch")
        lease = check_custody(parent, LEASE_SLOT, custody)
        context = ":".join(("POSTA_CLOSED_E2_TOPOLOGY_V2", pair_sha, generation, invocation,
                            manifest, str(parent), parent_start, str(os.getpid()), child_start,
                            str(parent_fd6.st_ino), str(lease.st_dev), str(lease.st_ino))).encode("ascii")
        nonce = bytes(request[4:36])
        require(hmac.compare_digest(bytes(request[36:]), hmac.new(key, b"P6Q1" + context + nonce,
                                                                  hashlib.sha256).digest()),
                "reserved FD6 challenge authentication failed")
        reply = b"P6R1" + hmac.new(key, b"P6R1" + context + nonce, hashlib.sha256).digest()
        key[:] = bytes(len(key))
        sent = 0
        while sent < len(reply):
            require(os.getppid() == parent and time.monotonic() < end,
                    "reserved FD6 response deadline expired")
            if select.select([], [6], [], max(0, end - time.monotonic()))[1]:
                check_custody(parent, LEASE_SLOT, custody)
                sent += endpoint.send(reply[sent:])
        while os.getppid() == parent:
            if select.select([6], [], [], .2)[0]:
                os._exit(3 if endpoint.recv(1) else 0)
            check_custody(parent, LEASE_SLOT, custody)
        os._exit(0)
    except BaseException:
        os._exit(4)


def peer_credentials(stream):
    return tuple(int(value) for value in __import__("struct").unpack("3i", stream.getsockopt(
        socket.SOL_SOCKET, socket.SO_PEERCRED, 12)))


def reserved_fd6(pair, pair_sha, invocation, manifest, parent_start, node_identity, stack, end):
    require(pair["generation"] and invocation, "reserved FD6 pair unavailable")
    parent, uid, gid = os.getpid(), os.getuid(), os.getgid()
    address = "\0posta-e2-fd6-" + pair_sha[:12] + "-" + pair["generation"][:12] + "-" + secrets.token_hex(8)
    key = bytearray(secrets.token_bytes(32))
    handoff_read, handoff_write = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
    stack.callback(os.close, handoff_read)
    read_ready, write_ready = os.pipe2(os.O_CLOEXEC)
    child = os.fork()
    if child == 0:
        os.close(read_ready)
        reserved_fd6_child(address, write_ready, parent, uid, gid, parent_start, pair_sha,
                           pair["generation"], invocation, manifest, node_identity, key, end, pair["custody"])
        os._exit(4)
    os.close(write_ready)
    try:
        require(os.write(handoff_write, key) == 32, "reserved FD6 handoff incomplete")
    finally:
        key[:] = bytes(len(key))
        os.close(handoff_write)
    try:
        require(select.select([read_ready], [], [], max(.01, end - time.monotonic()))[0] == [read_ready] and
                os.read(read_ready, 1) == b"1", "reserved FD6 child not ready")
    finally:
        os.close(read_ready)
    stream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    stack.enter_context(stream)
    stream.connect(address)
    stream.setblocking(False)
    child_start = starttime(child)
    expected_group = "0::/system.slice/" + unit("coordinator")
    require(peer_credentials(stream) == (child, uid, gid) and
            Path(f"/proc/{child}/cgroup").read_text().splitlines() == [expected_group] and
            b"INVOCATION_ID=" + invocation.encode() in Path(f"/proc/{child}/environ").read_bytes().split(b"\0") and
            Path(f"/proc/{child}/stat").read_text().rsplit(")", 1)[1].split()[1] == str(parent),
            "reserved FD6 child identity mismatch")
    pidfd = os.pidfd_open(child)
    stack.callback(os.close, pidfd)
    require(not select.select([pidfd], [], [], 0)[0], "reserved FD6 child exited")
    return stream, child, child_start, pidfd, handoff_read


def check_writable_resources(expected, expected_stdout=None):
    found = {int(name) for name in os.listdir("/proc/self/fd")
             if os.path.lexists("/proc/self/fd/" + name)}
    require(found == expected, "unexpected pre-exec descriptor")
    if expected_stdout is not None:
        require(os.readlink("/proc/self/fd/1") == expected_stdout and
                stat.S_ISREG(os.fstat(1).st_mode), "untrusted writable standard output")
    require(all("posta-closed-e2-service-originals" not in os.readlink(f"/proc/self/fd/{number}")
                for number in (0, 1, 2)), "standard stream aliases an E2 original")
    for number in found - {0, 1, 2}:
        image = os.fstat(number)
        if stat.S_ISREG(image.st_mode) or stat.S_ISDIR(image.st_mode):
            require(fcntl.fcntl(number, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY,
                    "writable file descriptor before Landlock")
    for line in Path("/proc/self/maps").read_text().splitlines():
        permissions = line.split()[1]
        require(not (permissions[1] == "w" and permissions[3] == "s"),
                "writable shared mapping before Landlock")


def landlock_candidate(target_path, expected):
    require(os.readlink(LANDLOCK_ALIAS) == target_path and
            stat.S_ISLNK(LANDLOCK_ALIAS.lstat().st_mode), "Landlock alias drift")
    directory = os.open(DOMAIN, DIR)
    try:
        require(raw_file(directory, LANDLOCK_SYNTHETIC.name, UIDS["coordinator"], 0o600, 128) ==
                LANDLOCK_SYNTHETIC_BYTES, "Landlock synthetic file drift")
    finally:
        os.close(directory)
    trial = os.open(LANDLOCK_SYNTHETIC, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
    os.close(trial)
    check_writable_resources(expected,
        "/run/posta-closed-e2-service-authority/paired-coordinator-result.jsonl")
    libc = ctypes.CDLL(None, use_errno=True)
    abi = libc.syscall(444, 0, 0, 1)  # landlock_create_ruleset VERSION
    require(abi >= 3, "Landlock ABI below truncate support")

    class Ruleset(ctypes.Structure):
        _fields_ = [("handled_access_fs", ctypes.c_uint64)]

    attributes = Ruleset(LANDLOCK_WRITE_RIGHTS)
    ruleset = libc.syscall(444, ctypes.byref(attributes), ctypes.sizeof(attributes), 0)
    require(ruleset >= 0, "Landlock ruleset unavailable")
    try:
        require(libc.syscall(446, ruleset, 0) == 0, "Landlock restriction unavailable")
    finally:
        os.close(ruleset)
    for path, flags in ((LANDLOCK_SYNTHETIC, os.O_RDWR),
                        (LANDLOCK_SYNTHETIC, os.O_RDONLY | os.O_TRUNC),
                        (LANDLOCK_ALIAS, os.O_RDWR), (target_path, os.O_RDWR),
                        ("/proc/self/fd/4", os.O_RDWR)):
        try:
            descriptor = os.open(path, flags | os.O_CLOEXEC)
        except OSError as error:
            require(error.errno in (errno.EACCES, errno.EPERM), "Landlock denial had wrong cause")
        else:
            os.close(descriptor)
            raise ValueError("Landlock admitted a protected open")
    print(json.dumps({"protocol": "POSTA_CLOSED_E2_LANDLOCK_CANDIDATE_V1", "pid": os.getpid(),
                      "abi": abi, "syntheticPreopen": True, "writeRules": 0,
                      "handledWriteRights": LANDLOCK_WRITE_RIGHTS, "denials": 5,
                      "authority": False, "fixtureOnly": True}), flush=True)


def role_identity(executing_file=__file__):
    role = next((name for name, uid in UIDS.items() if uid == os.geteuid()), None)
    require(role is not None and sys.platform == "linux" and sys.argv[1:] == [] and
            Path("/.dockerenv").is_file() and Path(executing_file) == launcher(role) and
            os.getresuid() == os.getresgid() == (UIDS[role],) * 3 and
            set(os.getgroups()) == {UIDS[role], GROUP}, "unexpected paired execution identity")
    directory = "/run/credentials/" + unit(role)
    require(os.environ.get("CREDENTIALS_DIRECTORY") == directory and
            os.environ.get("SYSTEMD_EXEC_PID") == str(os.getpid()), "unexpected paired credential path")
    status = dict(line.split(":", 1) for line in Path("/proc/self/status").read_text().splitlines() if ":" in line)
    require(status["Uid"].split() == status["Gid"].split() == [str(UIDS[role])] * 4 and
            all(int(status[name], 16) == 0 for name in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")) and
            status["NoNewPrivs"].strip() == "1", "paired process is elevated")
    return role, directory


def main():
    role, credentials_path = role_identity()
    owner = UIDS[role]
    invocation = os.environ.get("INVOCATION_ID")
    own_start = starttime(os.getpid())
    deadline = time.monotonic() + 12
    require(service_identity(unit(role), os.getpid(), deadline) == invocation, "own paired invocation mismatch")
    with ExitStack() as stack:
        def opened(path, flags):
            fd = os.open(path, flags)
            stack.callback(os.close, fd)
            return fd

        credentials = opened(credentials_path, DIR)
        data = os.fstat(credentials)
        require(data.st_uid in (0, owner) and data.st_gid in (0, owner) and
                stat.S_IMODE(data.st_mode) in (0o500, 0o700), "unprotected paired credential directory")
        pair, pair_sha = pair_record(credentials, owner)
        identity = projection_identity(credentials, owner, pair)
        binding = pair["roles"][role]
        unit_path = UNIT_ROOT / unit(role)
        tools = opened(TOOLS, DIR)
        units = opened(UNIT_ROOT, DIR)
        require(sha(raw_file(tools, launcher(role).name, 0, 0o555, 262144)) == binding["launcherSha256"] and
                sha(raw_file(units, unit(role), 0, 0o644, 65536)) == binding["unitSha256"], "paired launcher or unit mismatch")
        gate, release, peer = modules(pair, role)
        release.SELECTION = selection_name(role)
        if role == "application":
            release.FIXTURE_RELEASE_PROTOCOL = "POSTA_APPLICATION_RELEASE_FIXTURE_V1"
            release.FIXTURE_SELECTION_PROTOCOL = "POSTA_APPLICATION_RELEASE_SELECTION_FIXTURE_V1"
        selection = raw_file(credentials, release.SELECTION, owner, 0o400, 4096)
        require(sha(selection) == binding["selectionSha256"] and
                canonical(selection)["manifestSha256"] == binding["manifestSha256"], "paired release selection mismatch")

        root = release_root(role)
        releases = release._open_absolute_directory(str(root), (0,), (0o555,))
        stack.callback(os.close, releases)
        overrides = tuple("/etc/systemd/system/" + name for name in
                          ("service.d", "posta-.service.d", "posta-closed-.service.d", "posta-closed-e2-.service.d",
                           "posta-closed-e2-paired-.service.d", unit(role) + ".d"))
        contract = release.prepare_release_contract(
            credentials, releases, opened(launcher(role), FILE), opened("/proc/self/exe", os.O_RDONLY | os.O_CLOEXEC),
            opened(unit_path, FILE), releases_root=str(root), fixture_only=True, launcher_path=str(launcher(role)),
            python_path="/proc/self/exe", unit_path=str(unit_path), override_paths=overrides,
        )
        stack.callback(release.close_release_contract, contract)
        require(os.pread(contract["selection_fd"], 4097, 0) == selection and
                contract["release_name"] == "sha256-" + binding["manifestSha256"], "retained paired selection changed")
        selected = root / contract["release_name"]
        named = {root: stamp(os.fstat(releases)), selected: stamp(os.fstat(contract["release_fd"])),
                 launcher(role): stamp(os.fstat(contract["launcher_fd"])),
                 unit_path: stamp(os.fstat(contract["unit_fd"])),
                 selected / "release-manifest.json": stamp(os.fstat(contract["manifest_fd"])),
                 **{selected / name: stamp(os.fstat(fd)) for name, fd in contract["directory_fds"].items()},
                 **{selected / name: stamp(os.fstat(fd)) for name, fd in contract["artifact_fds"].items()}}

        if role == "coordinator":
            with ExitStack() as controls:
                projection, _, _ = gate._authenticated(controls, gate._SERVICE_LAYOUT, pair["controls"])
            require(projection["target"]["identity"]["generationId"] == identity["targetGeneration"],
                    "paired generation differs from original projection")

        custody = acquire_custody(stack, pair["custody"]) if role == "coordinator" else None
        stream, peer_pin, peer_start = connect(role, pair_sha, peer, stack, deadline, custody)
        peer_cred = stream.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, peer.CRED.size)
        peer_socket = stamp(os.fstat(stream.fileno()))
        fd6 = None
        if role == "coordinator":
            node_stat = os.fstat(contract["artifact_fds"]["bin/node"])
            fd6, fd6_child, fd6_start, fd6_pidfd, fd6_handoff = reserved_fd6(
                pair, pair_sha, invocation, binding["manifestSha256"], own_start,
                (node_stat.st_dev, node_stat.st_ino), stack, deadline)
        sources = {7: stream.fileno(), **({6: fd6.fileno()} if fd6 is not None else {}),
                   **({23: fd6_handoff, LEASE_SLOT: custody} if fd6 is not None else {}),
                   **{fd: contract["artifact_fds"][name] for fd, name in ARTIFACTS.items()}}
        loader = release._loader_data_url(contract)
        copies = {}
        with ExitStack() as mapping:
            def capture(inputs):
                for fixed, fd in inputs.items():
                    copies[fixed] = fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 64)
                    mapping.callback(os.close, copies[fixed])
            if role == "coordinator":
                with gate.closed_e2_service_originals_fixture(pair["controls"]) as (originals, control):
                    capture({**sources, 4: originals["target"], 9: originals["source"]})
            else:
                capture(sources)

            def final_check():
                require(pair_record(credentials, owner) == (pair, pair_sha) and
                        projection_identity(credentials, owner, pair) == identity, "paired credential drift")
                release.revalidate_release_contract(contract, credentials, releases)
                require(all(stamp(path.lstat()) == expected for path, expected in named.items()),
                        "paired release named edge drift")
                peer.check_pinned_peer(peer_pin, deadline)
                if fd6 is not None:
                    check_custody(os.getpid(), custody, pair["custody"])
                    require(peer_credentials(fd6) == (fd6_child, owner, owner) and
                            starttime(fd6_child) == fd6_start and
                            not select.select([fd6_pidfd], [], [], 0)[0] and
                            pair_record(credentials, owner) == (pair, pair_sha),
                            "reserved FD6 peer drift")
                require(starttime(peer_pin[1]) == peer_start and starttime(os.getpid()) == own_start and
                        service_identity(unit(role), os.getpid(), deadline) == invocation,
                        "paired process generation drift")

            final_check()

            # All source descriptors are safely duplicated above the fixed map.
            # Close retained verification resources before any dup2 can replace them.
            last_peer_fd = fcntl.fcntl(peer_pin[0], fcntl.F_DUPFD_CLOEXEC, 64)
            last_peer_pin = (last_peer_fd, *peer_pin[1:])
            last_fd6_pidfd = fcntl.fcntl(fd6_pidfd, fcntl.F_DUPFD_CLOEXEC, 64) if fd6 is not None else None
            stack.close()
            stack.callback(os.close, last_peer_fd)
            if last_fd6_pidfd is not None:
                stack.callback(os.close, last_fd6_pidfd)
            for fixed, fd in copies.items():
                os.dup2(fd, fixed, inheritable=True)

        if role == "coordinator":
            with gate.closed_e2_service_originals_fixture(pair["controls"], expected_control=control):
                pass

        require(all(stamp(path.lstat()) == expected for path, expected in named.items()) and
                all(stamp(os.fstat(fd)) == named[selected / name] for fd, name in ARTIFACTS.items()),
                "paired release drift after FD remap")
        peer.check_pinned_peer(last_peer_pin, deadline)
        require(starttime(peer_pin[1]) == peer_start and stamp(os.fstat(7)) == peer_socket,
                "paired peer generation drift after FD remap")
        with socket.fromfd(7, socket.AF_UNIX, socket.SOCK_STREAM) as endpoint:
            require(endpoint.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, peer.CRED.size) == peer_cred,
                    "paired FD7 kernel credentials drifted")
        if role == "coordinator":
            with socket.fromfd(6, socket.AF_UNIX, socket.SOCK_STREAM) as endpoint:
                require(peer_credentials(endpoint) == (fd6_child, owner, owner) and
                        os.fstat(6).st_ino != os.fstat(7).st_ino and
                        not select.select([last_fd6_pidfd], [], [], 0)[0] and
                        starttime(fd6_child) == fd6_start and
                        fcntl.fcntl(6, fcntl.F_GETFL) & os.O_NONBLOCK,
                        "reserved FD6 mapping drifted")

        stack.close()
        allowed = {0, 1, 2, *copies}
        for name in os.listdir("/proc/self/fd"):
            fd = int(name)
            if fd not in allowed:
                try:
                    os.close(fd)
                except OSError as error:
                    if error.errno != errno.EBADF:
                        raise
        require({int(name) for name in os.listdir("/proc/self/fd")
                 if os.path.lexists("/proc/self/fd/" + name)} == allowed, "unexpected paired exec descriptors")
        if role == "coordinator":
            landlock_candidate(projection["target"]["file"]["path"], allowed)
            check_custody(os.getpid(), LEASE_SLOT, pair["custody"])
        runtime = "/proc/self/fd/19"
        os.execve(runtime, (runtime, "--no-addons", "--permission", "--allow-worker",
                            "--disable-warning=ExperimentalWarning", "--allow-fs-read=/proc/self/fd/20",
                            "--allow-fs-read=/proc/self/fd/22",
                            *(("--allow-fs-read=/proc/self/fdinfo/24",) if role == "coordinator" else ()),
                            "--experimental-loader=" + loader,
                            "--import=posta:intake-bootstrap", "--input-type=module",
                            "--eval=import 'posta:intake-entry';"),
                  {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "NODE_ENV": "production", "INVOCATION_ID": invocation,
                   "POSTA_INTAKE_ROLE": role, "SYSTEMD_EXEC_PID": str(os.getpid()),
                   "POSTA_CLOSED_E2_PAIR_SHA256": pair_sha, "POSTA_CLOSED_E2_PEER_PID": str(peer_pin[1]),
                   "POSTA_CLOSED_E2_PEER_STARTTIME": peer_start, "POSTA_CLOSED_E2_PEER_INVOCATION": peer_pin[3],
                   **({"POSTA_CLOSED_E2_FD6_PEER_PID": str(fd6_child),
                       "POSTA_CLOSED_E2_FD6_PEER_STARTTIME": fd6_start,
                       "POSTA_CLOSED_E2_FD6_GENERATION": pair["generation"],
                       "POSTA_CLOSED_E2_FD6_INO": str(os.fstat(6).st_ino),
                       "POSTA_CLOSED_E2_FD6_PARENT_STARTTIME": own_start,
                       "POSTA_CLOSED_E2_FD6_MANIFEST": binding["manifestSha256"],
                       "POSTA_CLOSED_E2_LANDLOCK_TARGET": projection["target"]["file"]["path"],
                       "POSTA_CLOSED_E2_LANDLOCK_ALIAS": str(LANDLOCK_ALIAS),
                       "POSTA_CLOSED_E2_LANDLOCK_SYNTHETIC": str(LANDLOCK_SYNTHETIC)}
                      if role == "coordinator" else {})})


if __name__ == "__main__":
    original_opens = []

    def audit(event, args):
        if event == "open" and isinstance(args[0], str) and (".sqlite" in args[0] or "spool" in args[0]):
            original_opens.append(args[0])

    sys.addaudithook(audit)
    try:
        main()
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError, KeyError, TypeError) as error:
        print(json.dumps({"refused": str(error), "originalOpens": len(original_opens)}, sort_keys=True), flush=True)
        sys.exit(1)
