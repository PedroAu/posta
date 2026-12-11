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
NODE_UNIT = "posta-intake-closed-e2-node.service"
NODE_CREDENTIALS = f"/run/credentials/{NODE_UNIT}"
NODE_RELEASES = "/opt/posta/releases/closed-e2-node-fixture"
TOOLS = "/run/posta-closed-e2-service-tools"
UID = GID = 23101
PIN = "posta-closed-e2-service-pin"
PRIVILEGED = "/run/posta-closed-e2-service-authority"
MODULES = ("posta_main_receipt_closed_pair_fixture.py", "posta_main_receipt_closed_e2_openat_fixture.py")
RELEASE = "posta_intake_coordinator_openat.py"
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


def exact_json(raw):
    value = json.loads(raw.decode("ascii"))
    require(type(value) is dict and
            (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii") == raw,
            "invalid canonical service material")
    return value


def hashes(values):
    return type(values) is dict and all(type(value) is str and re.fullmatch(r"[0-9a-f]{64}", value)
                                         for value in values.values())


def read_trust(*, node=False):
    directory = os.open(NODE_CREDENTIALS if node else CREDENTIALS, _DIR)
    try:
        info = os.fstat(directory)
        require(info.st_uid in (0, UID) and info.st_gid in (0, GID) and
                stat.S_IMODE(info.st_mode) in (0o500, 0o700), "unprotected systemd credential directory")
        raw = read_pinned(directory, PIN, owners=(0, UID), mode=0o400, limit=4096)
    finally:
        os.close(directory)
    trust = exact_json(raw)
    if node:
        require(trust.keys() == {"protocol", "version", "capsuleSha256"} and
                trust["protocol"] == "POSTA_CLOSED_E2_SERVICE_NODE_BOOT_PIN_V1" and
                type(trust["version"]) is int and trust["version"] == 1 and
                hashes({"capsule": trust["capsuleSha256"]}), "invalid independent Node boot pin")
        tools = module_directory()
        try:
            capsule = read_pinned(tools, "node-capsule.json", owners=(0,), mode=0o444, limit=8192)
        finally:
            os.close(tools)
        require(hashlib.sha256(capsule).hexdigest() == trust["capsuleSha256"], "independent Node capsule pin mismatch")
        trust = exact_json(capsule)
        require(hashes(trust["release"]) and trust["release"].keys() ==
                {"selectionSha256", "manifestSha256", "projectionSha256", "pairSha256"},
                "invalid candidate release binding")
    extras = {"release"} if node else set()
    modules = {*MODULES, ENTRY, RELEASE} if node else {*MODULES, ENTRY}
    protocol = "POSTA_CLOSED_E2_SERVICE_NODE_CAPSULE_V1" if node else "POSTA_CLOSED_E2_SERVICE_PREOPEN_PIN_V1"
    require(trust.keys() == {"protocol", "version", "modules", "controls"} | extras and
            trust["protocol"] == protocol and type(trust["version"]) is int and trust["version"] == 1 and
            hashes(trust["modules"]) and trust["modules"].keys() == modules and hashes(trust["controls"]),
            "invalid independent service credential")
    if node:
        require(trust["release"]["projectionSha256"] == trust["controls"].get("projection") and
                trust["release"]["pairSha256"] == trust["controls"].get("declaration"),
                "Node capsule does not bind the E2 projection and historical pair")
    return trust


def load_verified_modules(trust, *, node=False):
    directory = module_directory()
    try:
        names = (*MODULES, ENTRY, RELEASE) if node else (*MODULES, ENTRY)
        captured = {name: read_pinned(directory, name, owners=(0,),
                                     mode=0o555 if node and name == ENTRY else 0o444, limit=262144)
                    for name in names}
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
    if not node:
        return gate, None
    release = types.ModuleType("posta_service_verified_release")
    release.__file__ = TOOLS + "/" + RELEASE
    exec(compile(captured[RELEASE], release.__file__, "exec"), release.__dict__)
    return gate, release


def require_denied(path, flags):
    try:
        fd = os.open(path, flags, 0o600)
    except OSError as error:
        require(error.errno in (errno.EROFS, errno.EACCES, errno.EPERM, errno.ENOENT), "unexpected isolation error")
    else:
        os.close(fd)
        raise ValueError("service unexpectedly accessed a protected path")


def exec_selected_node(trust, invocation, gate, release):
    binding = trust["release"]
    artifacts = {19: "bin/node", 20: "app/intake-coordinator-context.mjs",
                 21: "app/intake-loader.mjs", 22: "app/intake-bootstrap.mjs"}
    copies = {}
    try:
        with ExitStack() as stack:
            def opened(path, flags):
                fd = os.open(path, flags)
                stack.callback(os.close, fd)
                return fd

            credentials = opened(NODE_CREDENTIALS, _DIR)
            selection = read_pinned(credentials, release.SELECTION, owners=(UID,), mode=0o400, limit=4096)
            require(hashlib.sha256(selection).hexdigest() == binding["selectionSha256"] and
                    exact_json(selection)["manifestSha256"] == binding["manifestSha256"],
                    "candidate selection differs from capsule")
            releases = opened(NODE_RELEASES, _DIR)
            release._directory(releases, (0,), (0o555,))
            launcher = TOOLS + "/" + ENTRY
            unit = "/etc/systemd/system/" + NODE_UNIT
            overrides = tuple(base + "/" + NODE_UNIT + ".d" for base in
                              ("/etc/systemd/system", "/run/systemd/system", "/usr/lib/systemd/system", "/lib/systemd/system"))
            try:
                contract = release.prepare_release_contract(
                    credentials, releases, opened(launcher, _FILE), opened("/proc/self/exe", os.O_RDONLY | os.O_CLOEXEC),
                    opened(unit, _FILE), releases_root=NODE_RELEASES, fixture_only=True, launcher_path=launcher,
                    python_path="/proc/self/exe", unit_path=unit, override_paths=overrides)
            except (RuntimeError, OSError) as error:
                raise ValueError("candidate release disagrees with selected manifest") from error
            stack.callback(release.close_release_contract, contract)
            require(os.pread(contract["selection_fd"], 4097, 0) == selection and
                    contract["release_name"] == "sha256-" + binding["manifestSha256"], "retained selection changed")
            release_path = NODE_RELEASES + "/" + contract["release_name"]
            named_edges = {NODE_RELEASES: stamp(os.fstat(releases)),
                           release_path: stamp(os.fstat(contract["release_fd"])),
                           release_path + "/release-manifest.json": stamp(os.fstat(contract["manifest_fd"])),
                           **{release_path + "/" + name: stamp(os.fstat(fd))
                              for name, fd in contract["directory_fds"].items()}}
            selected_stamps = {fd: stamp(os.fstat(contract["artifact_fds"][relative])) for fd, relative in artifacts.items()}
            named_edges.update({release_path + "/" + relative: selected_stamps[fd] for fd, relative in artifacts.items()})
            loader = release._loader_data_url(contract)
            with gate.closed_e2_service_originals_fixture(trust["controls"]) as (originals, control):
                inputs = {4: originals["target"], 9: originals["source"],
                          **{fd: contract["artifact_fds"][relative] for fd, relative in artifacts.items()}}
                for target, fd in inputs.items():
                    copies[target] = fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 64)
                require(read_trust(node=True) == trust, "independent Node credential changed")
                release.revalidate_release_contract(contract, credentials, releases)
        for target, fd in copies.items():
            os.dup2(fd, target, inheritable=True)
        with gate.closed_e2_service_originals_fixture(trust["controls"], expected_control=control):
            require(all(stamp(os.stat(path, follow_symlinks=False)) == expected
                        for path, expected in named_edges.items()) and
                    all(stamp(os.fstat(fd)) == expected for fd, expected in selected_stamps.items()),
                    "candidate release name or descriptor drifted")
        allowed = {0, 1, 2, 4, 9, *artifacts}
        for name in os.listdir("/proc/self/fd"):
            fd = int(name)
            if fd not in allowed:
                try:
                    os.close(fd)
                except OSError as error:
                    if error.errno != errno.EBADF:
                        raise
        copies.clear()
        require({int(name) for name in os.listdir("/proc/self/fd")
                 if os.path.lexists("/proc/self/fd/" + name)} == allowed, "unexpected Node exec descriptors")
        runtime = "/proc/self/fd/19"
        os.execve(runtime, (
            runtime, "--no-addons", "--permission", "--allow-worker", "--disable-warning=ExperimentalWarning",
            "--allow-fs-read=/proc/self/fd/20",
            "--allow-fs-read=/proc/self/fd/22", "--experimental-loader=" + loader,
            "--import=posta:intake-bootstrap", "--input-type=module", "--eval=import 'posta:intake-entry';",
        ), {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "NODE_ENV": "production", "INVOCATION_ID": invocation})
    finally:
        for fd in copies.values():
            os.close(fd)


def main():
    credential_path = os.environ.get("CREDENTIALS_DIRECTORY")
    node = credential_path == NODE_CREDENTIALS
    require(sys.platform == "linux" and sys.argv[1:] == [] and Path("/.dockerenv").is_file() and
            os.getresuid() == (UID, UID, UID) and os.getresgid() == (GID, GID, GID) and
            credential_path in (CREDENTIALS, NODE_CREDENTIALS), "unexpected candidate unit identity")
    status = dict(line.split(":", 1) for line in Path("/proc/self/status").read_text().splitlines() if ":" in line)
    require(status["Uid"].split() == [str(UID)] * 4 and status["Gid"].split() == [str(GID)] * 4 and
            all(int(status[name], 16) == 0 for name in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")) and
            status["NoNewPrivs"].strip() == "1", "candidate unit has elevated privileges")
    invocation = os.environ.get("INVOCATION_ID")
    require(invocation and re.fullmatch(r"[0-9a-f]{32}", invocation), "invalid candidate invocation")
    trust = read_trust(node=node)
    gate, release = load_verified_modules(trust, node=node)
    require_denied(PRIVILEGED + "/" + PIN, os.O_RDONLY | os.O_NOFOLLOW)
    if node:
        exec_selected_node(trust, invocation, gate, release)
        return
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
    release_reads = []

    def audit(event, args):
        if event == "open" and isinstance(args[0], str):
            if ".sqlite" in args[0] or "spool" in args[0]:
                original_opens.append(args[0])
            elif args[0] in ("intake-loader.mjs", "intake-bootstrap.mjs"):
                release_reads.append(args[0])

    sys.addaudithook(audit)
    try:
        main()
    except (OSError, ValueError, RuntimeError, TypeError, KeyError) as error:
        print(json.dumps({"refused": str(error), "originalOpens": len(original_opens), "releaseReads": release_reads},
                         sort_keys=True))
        sys.exit(1)
