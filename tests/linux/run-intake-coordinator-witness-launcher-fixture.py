#!/usr/bin/python3
"""Prove the coordinator launcher's pinned FD24 peer on real Linux processes."""

import hashlib
import fcntl
import importlib.util
import json
import os
import platform
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import time
import traceback


COORDINATOR_UID = 21001
COORDINATOR_GID = 22001
OBSERVER_UID = 21002
OBSERVER_GID = 22002
CORE_TARGET = "/opt/posta/libexec/posta-witness-observe-unix.py"
PEER_TARGET = "/opt/posta/libexec/posta-witness-observe-peer.py"
MAX_OUTPUT = 65_536
ANCHOR_PIN = "/etc/posta/intake/posta-authority-v2-anchor.sha256"
AUTHORITY_PEER_TARGET = "/opt/posta/libexec/posta-authority-v2-dispatch-unix-peer.py"
AUTHORITY_SOCKET = "/run/posta-authority-v2-dispatch/control.sock"
DISPATCHER_UID = 21005
DISPATCHER_GID = 22005


def unavailable():
    return RuntimeError("coordinator witness launcher fixture unavailable")


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def install(source, destination):
    Path(destination).parent.mkdir(parents=True, exist_ok=True, mode=0o755)
    shutil.copyfile(source, destination)
    os.chown(destination, 0, 0)
    os.chmod(destination, 0o444)


def write_credential(path, value, uid, gid):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
    try:
        offset = 0
        while offset < len(value):
            count = os.write(descriptor, value[offset:])
            if count <= 0:
                raise unavailable()
            offset += count
        os.fchown(descriptor, uid, gid)
        os.fchmod(descriptor, 0o400)
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def prepare_runtime(core):
    Path("/run/credentials").mkdir(mode=0o755, exist_ok=True)
    os.chown("/run/credentials", 0, 0)
    os.chmod("/run/credentials", 0o755)
    config = {
        "protocol": core.PROTOCOL,
        "installationId": "fixture-installation",
        "generationId": "fixture-generation",
        "epochId": "fixture-epoch",
        "coordinatorUid": COORDINATOR_UID,
        "coordinatorGid": COORDINATOR_GID,
        "observerUid": OBSERVER_UID,
        "observerGid": OBSERVER_GID,
        "socketPath": core.SOCKET_PATH,
    }
    for directory, uid, gid, config_path in (
        (
            "/run/credentials/posta-intake-coordinator.service",
            COORDINATOR_UID,
            COORDINATOR_GID,
            core.COORDINATOR_CONFIG_PATH,
        ),
        (
            "/run/credentials/posta-witness-observe.service",
            OBSERVER_UID,
            OBSERVER_GID,
            core.OBSERVER_CONFIG_PATH,
        ),
    ):
        Path(directory).mkdir(mode=0o700, exist_ok=False)
        os.chown(directory, uid, gid)
        write_credential(config_path, core.canonical(config), uid, gid)
    coordinator_directory = Path(core.COORDINATOR_CONFIG_PATH).parent
    write_credential(
        coordinator_directory / "posta-witness-observe-peer-sha256",
        hashlib.sha256(Path(PEER_TARGET).read_bytes()).hexdigest().encode("ascii"),
        COORDINATOR_UID,
        COORDINATOR_GID,
    )
    write_credential(
        coordinator_directory / "posta-witness-observe-unix-sha256",
        hashlib.sha256(Path(CORE_TARGET).read_bytes()).hexdigest().encode("ascii"),
        COORDINATOR_UID,
        COORDINATOR_GID,
    )
    socket_directory = Path(core.SOCKET_PATH).parent
    socket_directory.mkdir(mode=0o755, exist_ok=False)
    os.chown(socket_directory, 0, 0)
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
    listener.bind(core.SOCKET_PATH)
    os.chown(core.SOCKET_PATH, COORDINATOR_UID, OBSERVER_GID)
    os.chmod(core.SOCKET_PATH, 0o660)
    listener.listen(4)
    return listener


def drop(uid, gid):
    os.setgroups([])
    os.setgid(gid)
    os.setuid(uid)


def response(core, selected):
    import base64

    return {
        "protocol": core.FRAME_PROTOCOL,
        "id": selected["id"],
        "op": "observe",
        "kind": selected["kind"],
        "signedObservation": {
            "observation": {"fixture": True},
            "signature": base64.urlsafe_b64encode(b"s" * 64)
            .decode("ascii")
            .rstrip("="),
            "production": False,
            "clean": False,
            "admission": False,
            "ack": False,
            "deletePermitted": False,
            "send": False,
        },
    }


def request(core, sequence, kind):
    import base64

    return {
        "protocol": core.FRAME_PROTOCOL,
        "id": str(sequence),
        "op": "observe",
        "kind": kind,
        "challenge": base64.urlsafe_b64encode(bytes([sequence]) * 32)
        .decode("ascii")
        .rstrip("="),
        "operationId": "a" * 64,
        "minimumWitnessVersion": "0",
        "expectedRootVersion": "7",
        "expectedBindingDigest": "b" * 64,
    }


def read_frame(stream, core):
    value = bytearray()
    while not value.endswith(b"\n") and len(value) <= core.MAX_FRAME:
        chunk = stream.recv(core.MAX_FRAME + 1 - len(value))
        if not chunk:
            raise unavailable()
        value.extend(chunk)
    if len(value) > core.MAX_FRAME or value.count(b"\n") != 1:
        raise unavailable()
    return core.strict_json(bytes(value).removesuffix(b"\n"))


def wait(pid, seconds=10):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        child, status = os.waitpid(pid, os.WNOHANG)
        if child:
            return status
        time.sleep(0.01)
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    raise unavailable()


def drain_pipe(descriptor, seconds=2):
    os.set_blocking(descriptor, False)
    deadline = time.monotonic() + seconds
    value = bytearray()
    while time.monotonic() < deadline:
        try:
            chunk = os.read(descriptor, MAX_OUTPUT + 1 - len(value))
        except BlockingIOError:
            time.sleep(0.01)
            continue
        if not chunk:
            return bytes(value)
        value.extend(chunk)
        if len(value) > MAX_OUTPUT:
            raise unavailable()
    raise unavailable()


def expected_node_warnings(value):
    return (
        0 < len(value) <= MAX_OUTPUT
        and b"SecurityWarning: The flag --allow-worker" in value
        and b"ExperimentalWarning: `--experimental-loader`" in value
        and b"ExperimentalWarning: SQLite is an experimental feature" in value
        and b"POSTA_" not in value
        and b"Traceback" not in value
        and b"Error:" not in value
    )


def legacy_main():
    if sys.platform != "linux" or os.geteuid() != 0 or len(sys.argv) != 5:
        raise unavailable()
    node, launcher_source, core_source, peer_source = sys.argv[1:]
    version = subprocess.run(
        [node, "--version"], check=False, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5,
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
    )
    if version.returncode != 0 or version.stdout != b"v22.23.5\n" or version.stderr:
        raise unavailable()
    install(core_source, CORE_TARGET)
    install(peer_source, PEER_TARGET)
    core = load("posta_witness_observe_unix_launcher_fixture", CORE_TARGET)
    launcher = load("posta_intake_coordinator_openat_launcher_fixture", launcher_source)
    listener = prepare_runtime(core)
    Path(ANCHOR_PIN).parent.mkdir(parents=True, exist_ok=False, mode=0o755)
    Path(ANCHOR_PIN).write_bytes(b"a" * 64 + b"\n")
    os.chown(ANCHOR_PIN, 0, 0)
    os.chmod(ANCHOR_PIN, 0o444)
    anchor_fd = os.open(ANCHOR_PIN, os.O_RDONLY | os.O_NOFOLLOW)
    launcher._validate_anchor_pin_fd(anchor_fd)

    service_pid = os.fork()
    if service_pid == 0:
        try:
            drop(OBSERVER_UID, OBSERVER_GID)
            config = core.read_config(core.OBSERVER_CONFIG_PATH, "observer")
            service = core.WitnessObserveUnixService(config, lambda value: response(core, value))
            for _ in range(2):
                connection, _ = listener.accept()
                try:
                    service.serve_connection(connection)
                finally:
                    connection.close()
            os._exit(0)
        except BaseException:
            os._exit(70)

    output_reader, output_writer = os.pipe2(os.O_CLOEXEC)
    coordinator_pid = os.fork()
    if coordinator_pid == 0:
        stage = "start"
        try:
            stage = "close-listener"
            listener.close()
            stage = "open-credential-directory"
            credential_fd = os.open(
                "/run/credentials/posta-intake-coordinator.service",
                os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
            )
            stage = "open-peer"
            peer_fd = os.open(PEER_TARGET, os.O_RDONLY | os.O_NOFOLLOW)
            stage = "open-core"
            core_fd = os.open(CORE_TARGET, os.O_RDONLY | os.O_NOFOLLOW)
            stage = "open-python"
            python_fd = os.open("/proc/self/exe", os.O_RDONLY | os.O_CLOEXEC)
            peer_identity = launcher._identity(os.fstat(peer_fd))
            core_identity = launcher._identity(os.fstat(core_fd))
            stage = "drop"
            drop(COORDINATOR_UID, COORDINATOR_GID)
            stage = "start-peer"
            channel_fd, peer_pid = launcher._start_witness_observe_channel(
                {"python_fd": python_fd},
                credential_fd,
                peer_fd,
                peer_identity,
                core_fd,
                core_identity,
            )
            time.sleep(0.1)
            exited, status = os.waitpid(peer_pid, os.WNOHANG)
            if exited:
                stage = f"peer-exited-{status}"
                raise unavailable()
            stage = "map-descriptors"
            authority, authority_peer = socket.socketpair(
                socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC
            )
            authority.setblocking(False)
            duplicates = [
                fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 64)
                for fd in (authority.fileno(), channel_fd, anchor_fd)
            ]
            os.dup2(output_writer, 1, inheritable=True)
            os.dup2(output_writer, 2, inheritable=True)
            for source, target in zip(duplicates, (23, 24, 25)):
                os.dup2(source, target, inheritable=True)
            for name in os.listdir("/proc/self/fd"):
                if name.isdigit() and int(name) not in (0, 1, 2, 23, 24, 25):
                    try:
                        os.close(int(name))
                    except OSError:
                        pass
            program = """
import{fstatSync,readFileSync}from'node:fs';import net from'node:net';
const a=fstatSync(23),w=fstatSync(24),p=fstatSync(25);
if(process.getuid()!==21001||process.geteuid()!==21001||!a.isSocket()||!w.isSocket()||!p.isFile()||p.uid!==0||p.gid!==0||(p.mode&0o777)!==0o444||p.nlink!==1||p.size!==65||!/^[a-f0-9]{64}\\n$/.test(readFileSync(25,'ascii')))throw Error('descriptor fixture unavailable');
const stream=new net.Socket({fd:24,readable:true,writable:true});let pending='',ids=[];
const frame=(id,kind)=>JSON.stringify({protocol:'POSTA_WITNESS_OBSERVE_CHANNEL_V1',id:String(id),op:'observe',kind,challenge:Buffer.alloc(32,id).toString('base64url'),operationId:'a'.repeat(64),minimumWitnessVersion:'0',expectedRootVersion:'7',expectedBindingDigest:'b'.repeat(64)})+'\\n';
await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('timeout')),5000);stream.on('error',reject);stream.on('data',chunk=>{pending+=chunk;for(;;){const end=pending.indexOf('\\n');if(end<0)break;const value=JSON.parse(pending.slice(0,end));pending=pending.slice(end+1);ids.push(value.id);if(ids.length===1)stream.write(frame(2,'dlq'));else{clearTimeout(timer);resolve();}}});stream.write(frame(1,'main'));});
stream.destroy();process.stdout.write(JSON.stringify({anchorPin:true,fd23Socket:true,fd24Socket:true,ids,nodeUid:process.getuid()})+'\\n');
"""
            stage = "exec-node"
            os.execve(
                node,
                (node, "--no-addons", "--input-type=module", "--eval", program),
                {"NODE_ENV": "production", "NODE_NO_WARNINGS": "1"},
            )
        except BaseException as error:
            try:
                line = traceback.extract_tb(error.__traceback__)[-1].lineno
                os.write(
                    output_writer,
                    f"PYERROR:{stage}:{line}\n".encode("ascii"),
                )
            except BaseException:
                pass
            os._exit(70)
    os.close(output_writer)
    coordinator_status = wait(coordinator_pid)
    marker = os.read(output_reader, MAX_OUTPUT)
    os.close(output_reader)
    if coordinator_status != 0:
        try:
            os.kill(service_pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            os.waitpid(service_pid, 0)
        except ChildProcessError:
            pass
        raise RuntimeError(marker.decode("utf-8", "replace"))
    service_status = wait(service_pid)
    listener.close()
    if (
        coordinator_status != 0
        or service_status != 0
        or json.loads(marker) != {
            "anchorPin": True,
            "fd23Socket": True,
            "fd24Socket": True,
            "ids": ["1", "2"],
            "nodeUid": COORDINATOR_UID,
        }
    ):
        raise unavailable()
    print(
        json.dumps(
            {
                "fd23Untouched": True,
                "fd24Frames": 2,
                "fd25RootPin": True,
                "nodeNonRoot": True,
                "peerAndCoreHashPinned": True,
                "protocol": "POSTA_COORDINATOR_WITNESS_LAUNCHER_LINUX_V1",
                "rootOwnedSources": True,
            },
            sort_keys=True,
            separators=(",", ":"),
        )
    )


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def copy_owned(source, target, uid, gid, mode):
    Path(target).parent.mkdir(parents=True, exist_ok=True, mode=0o755)
    shutil.copyfile(source, target)
    os.chown(target, uid, gid)
    os.chmod(target, mode)


def read_line(stream, limit=65_536):
    value = bytearray()
    while not value.endswith(b"\n") and len(value) <= limit:
        chunk = stream.recv(limit + 1 - len(value))
        if not chunk:
            raise unavailable()
        value.extend(chunk)
    if len(value) > limit or value.count(b"\n") != 1:
        raise unavailable()
    return json.loads(value)


def start_artifact_backend(node, helper):
    parent, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
    directory = "/tmp/posta-full-launcher-artifacts"
    pid = os.fork()
    if pid == 0:
        try:
            parent.close()
            os.dup2(child.fileno(), 30, inheritable=True)
            if child.fileno() != 30:
                child.close()
            os.execve(
                node,
                (node, helper),
                {
                    "AWS_LAMBDA_FUNCTION_NAME": "posta-full-launcher-backend-fixture",
                    "NODE_ENV": "production",
                    "POSTA_FIXTURE_ARTIFACT_DIRECTORY": directory,
                    "POSTA_FIXTURE_BACKEND_FD": "30",
                },
            )
        except BaseException:
            os._exit(70)
    child.close()
    parent.settimeout(10)
    if read_line(parent) != {"fixtureAuthority": True, "ready": True}:
        raise unavailable()
    return parent, pid, Path(directory)


def run_node_as(uid, gid, node, module, environment):
    pid = os.fork()
    if pid == 0:
        try:
            drop(uid, gid)
            os.execve(node, (node, module), environment)
        except BaseException:
            os._exit(70)
    if wait(pid) != 0:
        raise unavailable()


def prepare_full_credentials(node, spool_setup, artifact_directory, authority_service, core):
    for directory in ("/var/lib/posta-intake-coordinator", "/run/credentials"):
        if os.path.lexists(directory):
            raise unavailable()
    Path("/var/lib/posta-intake-coordinator").mkdir(parents=True, mode=0o700)
    os.chown("/var/lib/posta-intake-coordinator", COORDINATOR_UID, COORDINATOR_GID)
    Path("/run/credentials").mkdir(mode=0o755)
    credential_directory = Path("/run/credentials/posta-intake-coordinator.service")
    credential_directory.mkdir(mode=0o700)
    os.chown(credential_directory, COORDINATOR_UID, COORDINATOR_GID)
    run_node_as(
        COORDINATOR_UID,
        COORDINATOR_GID,
        node,
        spool_setup,
        {"NODE_ENV": "test", "POSTA_TEST_SLICE": "1"},
    )
    coordinator = Path("/run/credentials/posta-intake-coordinator.service")
    for source in artifact_directory.iterdir():
        if source.name == "anchor.sha256":
            continue
        copy_owned(source, coordinator / source.name, COORDINATOR_UID, COORDINATOR_GID, 0o400)
    copy_owned(artifact_directory / "anchor.sha256", ANCHOR_PIN, 0, 0, 0o444)

    authority_config = {
        "protocol": authority_service.PROTOCOL,
        "installationId": "fixture-installation",
        "storeId": "main",
        "generationId": "fixture-generation-v2",
        "epochId": "fixture-epoch-v2",
        "coordinatorUid": COORDINATOR_UID,
        "dispatcherUid": DISPATCHER_UID,
        "socketPath": AUTHORITY_SOCKET,
    }
    witness_config = {
        "protocol": core.PROTOCOL,
        "installationId": "fixture-installation",
        "generationId": "fixture-generation-v2",
        "epochId": "fixture-epoch-v2",
        "coordinatorUid": COORDINATOR_UID,
        "coordinatorGid": COORDINATOR_GID,
        "observerUid": OBSERVER_UID,
        "observerGid": OBSERVER_GID,
        "socketPath": core.SOCKET_PATH,
    }
    write_credential(coordinator / "posta-authority-v2-dispatch-unix-config", canonical(authority_config), COORDINATOR_UID, COORDINATOR_GID)
    write_credential(coordinator / "posta-authority-v2-dispatch-unix-peer-sha256", hashlib.sha256(Path(AUTHORITY_PEER_TARGET).read_bytes()).hexdigest().encode("ascii"), COORDINATOR_UID, COORDINATOR_GID)
    write_credential(coordinator / "posta-witness-observe-unix-config", core.canonical(witness_config), COORDINATOR_UID, COORDINATOR_GID)
    write_credential(coordinator / "posta-witness-observe-peer-sha256", hashlib.sha256(Path(PEER_TARGET).read_bytes()).hexdigest().encode("ascii"), COORDINATOR_UID, COORDINATOR_GID)
    write_credential(coordinator / "posta-witness-observe-unix-sha256", hashlib.sha256(Path(CORE_TARGET).read_bytes()).hexdigest().encode("ascii"), COORDINATOR_UID, COORDINATOR_GID)
    os.chmod(coordinator, 0o500)
    for unit, uid, gid, config, name in (
        ("posta-authority-v2-dispatch.service", DISPATCHER_UID, DISPATCHER_GID, authority_config, "posta-authority-v2-dispatch-unix-config"),
        ("posta-witness-observe.service", OBSERVER_UID, OBSERVER_GID, witness_config, "posta-witness-observe-unix-config"),
    ):
        directory = Path("/run/credentials") / unit
        directory.mkdir(mode=0o700)
        os.chown(directory, uid, gid)
        write_credential(directory / name, canonical(config), uid, gid)
    return authority_config, witness_config


def make_listener(path, uid, gid, mode):
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=False, mode=0o755)
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
    listener.bind(path)
    os.chown(path, uid, gid)
    os.chmod(path, mode)
    listener.listen(8)
    listener.settimeout(0.2)
    return listener


def start_services(authority_service, authority_config, core, witness_config, backend):
    authority_listener = make_listener(AUTHORITY_SOCKET, COORDINATOR_UID, DISPATCHER_GID, 0o660)
    witness_listener = make_listener(core.SOCKET_PATH, COORDINATOR_UID, OBSERVER_GID, 0o660)
    authority_events, authority_event_writer = os.pipe2(os.O_CLOEXEC)
    authority_pid = os.fork()
    if authority_pid == 0:
        try:
            os.close(authority_events)
            witness_listener.close()
            drop(DISPATCHER_UID, DISPATCHER_GID)
            while True:
                try:
                    connection, _ = authority_listener.accept()
                except socket.timeout:
                    continue
                try:
                    os.write(authority_event_writer, b"1")
                    authority_service.serve_connection(
                        connection,
                        authority_config,
                        lambda _frame: canonical({"protocol": "POSTA_AUTHORITY_V2_DISPATCH_RESULT_V1", "remoteState": "UNCERTAIN"}),
                    )
                finally:
                    connection.close()
        except BaseException:
            os._exit(70)
    witness_pid = os.fork()
    if witness_pid == 0:
        try:
            os.close(authority_events)
            os.close(authority_event_writer)
            authority_listener.close()
            drop(OBSERVER_UID, OBSERVER_GID)
            config = core.read_config(core.OBSERVER_CONFIG_PATH, "observer")
            stream = backend.makefile("rwb", buffering=0)
            def dispatch(value):
                stream.write(core.canonical(value))
                raw = stream.readline(core.MAX_FRAME + 1)
                if not raw.endswith(b"\n"):
                    raise unavailable()
                return core.strict_json(raw.removesuffix(b"\n"))
            service = core.WitnessObserveUnixService(config, dispatch)
            for _ in range(2):
                connection, _ = witness_listener.accept()
                try:
                    service.serve_connection(connection)
                finally:
                    connection.close()
            stream.close()
            os._exit(0)
        except BaseException:
            os._exit(70)
    authority_listener.close()
    witness_listener.close()
    os.close(authority_event_writer)
    backend.close()
    return authority_pid, witness_pid, authority_events


def build_contract(launcher, node, launcher_source, bundle, loader, bootstrap, unit_source):
    fixed_launcher = "/opt/posta/libexec/posta-intake-coordinator-openat.py"
    fixed_unit = "/etc/systemd/system/posta-intake-coordinator.service"
    copy_owned(launcher_source, fixed_launcher, 0, 0, 0o555)
    copy_owned(unit_source, fixed_unit, 0, 0, 0o644)
    releases = Path("/opt/posta/releases/full-launcher-fixture")
    releases.mkdir(parents=True, mode=0o755)
    artifacts = {
        "app/intake-bootstrap.mjs": Path(bootstrap).read_bytes(),
        "app/intake-coordinator-context.mjs": Path(bundle).read_bytes(),
        "app/intake-loader.mjs": Path(loader).read_bytes(),
        "bin/node": Path(node).read_bytes(),
    }
    manifest = {
        "version": 1,
        "protocol": launcher.FIXTURE_RELEASE_PROTOCOL,
        "requiredOwnerUid": 0,
        "builderUid": COORDINATOR_UID,
        "builderGid": COORDINATOR_GID,
        "runtimePlatform": "linux",
        "runtimeArchitecture": platform.machine().lower(),
        "artifacts": {
            name: {
                "mode": f"{launcher.ARTIFACTS[name][0]:04o}",
                "sha256": hashlib.sha256(value).hexdigest(),
                "size": len(value),
            }
            for name, value in artifacts.items()
        },
    }
    manifest_bytes = launcher._canonical(manifest)
    digest = hashlib.sha256(manifest_bytes).hexdigest()
    release = releases / f"sha256-{digest}"
    (release / "app").mkdir(parents=True, mode=0o755)
    (release / "bin").mkdir(mode=0o755)
    for name, value in artifacts.items():
        path = release / name
        path.write_bytes(value)
        os.chown(path, 0, 0)
        os.chmod(path, launcher.ARTIFACTS[name][0])
    manifest_path = release / "release-manifest.json"
    manifest_path.write_bytes(manifest_bytes)
    os.chown(manifest_path, 0, 0)
    os.chmod(manifest_path, 0o444)
    for path in (release / "app", release / "bin", release):
        os.chown(path, 0, 0)
        os.chmod(path, 0o555)
    os.chown(releases, 0, 0)
    os.chmod(releases, 0o555)
    credential = Path("/run/credentials/posta-intake-coordinator.service")
    selection = {
        "version": 1,
        "protocol": launcher.FIXTURE_SELECTION_PROTOCOL,
        "releaseDir": str(release),
        "manifestSha256": digest,
        "launcherSha256": hashlib.sha256(Path(fixed_launcher).read_bytes()).hexdigest(),
        "pythonSha256": hashlib.sha256(Path("/proc/self/exe").read_bytes()).hexdigest(),
        "unitSha256": hashlib.sha256(Path(fixed_unit).read_bytes()).hexdigest(),
    }
    write_credential(credential / launcher.SELECTION, launcher._canonical(selection), 0, 0)
    credential_fd = os.open(credential, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    releases_fd = os.open(releases, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    launcher_fd = os.open(fixed_launcher, os.O_RDONLY | os.O_NOFOLLOW)
    python_fd = os.open("/proc/self/exe", os.O_RDONLY | os.O_CLOEXEC)
    unit_fd = os.open(fixed_unit, os.O_RDONLY | os.O_NOFOLLOW)
    contract = launcher.prepare_release_contract(
        credential_fd,
        releases_fd,
        launcher_fd,
        python_fd,
        unit_fd,
        releases_root=str(releases),
        runtime_platform="linux",
        runtime_architecture=platform.machine(),
        fixture_only=True,
        launcher_path=fixed_launcher,
        python_path="/proc/self/exe",
        unit_path=fixed_unit,
        override_paths=("/opt/posta/missing-systemd-override",),
    )
    contract.update({"credential_directory_fd": credential_fd, "releases_root_fd": releases_fd})
    return contract


def children(pid):
    path = Path(f"/proc/{pid}/task/{pid}/children")
    try:
        return tuple(int(value) for value in path.read_text(encoding="ascii").split())
    except FileNotFoundError:
        return ()


def await_processes_gone(pids, seconds=2):
    pending = set(pids)
    deadline = time.monotonic() + seconds
    while pending and time.monotonic() < deadline:
        for pid in tuple(pending):
            try:
                child, _status = os.waitpid(pid, os.WNOHANG)
                if child == pid:
                    pending.remove(pid)
            except ChildProcessError:
                if not Path(f"/proc/{pid}").exists():
                    pending.remove(pid)
        if pending:
            time.sleep(0.01)
    return tuple(sorted(pending))


def prove_helper_rollback(
    launcher,
    phase,
    contract,
    spool_dir_fd,
    spool_fd,
    helper_fd,
    witness_peer_fd,
    witness_core_fd,
    anchor_fd,
):
    pid = os.fork()
    if pid == 0:
        started = []
        try:
            drop(COORDINATOR_UID, COORDINATOR_GID)
            original_authority = launcher._start_authority_v2_channel
            original_witness = launcher._start_witness_observe_channel
            original_anchor = launcher._revalidate_anchor_pin

            def start_authority(*args, **kwargs):
                result = original_authority(*args, **kwargs)
                started.append(result[1])
                return result

            def start_witness(*args, **kwargs):
                if phase == "after-authority":
                    raise unavailable()
                result = original_witness(*args, **kwargs)
                started.append(result[1])
                return result

            def fail_anchor(*_args, **_kwargs):
                if phase == "after-both":
                    raise unavailable()
                return original_anchor(*_args, **_kwargs)

            launcher._start_authority_v2_channel = start_authority
            launcher._start_witness_observe_channel = start_witness
            launcher._revalidate_anchor_pin = fail_anchor
            failed = False
            try:
                launcher._exec_contract(
                    contract,
                    spool_dir_fd,
                    spool_fd,
                    launcher._identity(os.fstat(spool_fd)),
                    helper_fd,
                    launcher._identity(os.fstat(helper_fd)),
                    witness_peer_fd,
                    launcher._identity(os.fstat(witness_peer_fd)),
                    witness_core_fd,
                    launcher._identity(os.fstat(witness_core_fd)),
                    anchor_fd,
                    launcher._identity(os.fstat(anchor_fd)),
                )
            except BaseException:
                failed = True
            if not failed or len(started) != (1 if phase == "after-authority" else 2):
                os._exit(71)
            for helper_pid in started:
                try:
                    os.waitpid(helper_pid, os.WNOHANG)
                    os._exit(72)
                except ChildProcessError:
                    pass
                if Path(f"/proc/{helper_pid}").exists():
                    os._exit(73)
            os._exit(0)
        except BaseException:
            os._exit(74)
    if wait(pid) != 0:
        raise unavailable()


def full_main():
    if sys.platform != "linux" or os.geteuid() != 0 or len(sys.argv) != 13:
        raise unavailable()
    (
        node, launcher_source, authority_peer, authority_service_source,
        core_source, peer_source, backend_helper, spool_setup,
        bundle, loader, bootstrap, unit_source,
    ) = sys.argv[1:]
    version = subprocess.run([node, "--version"], capture_output=True, timeout=5)
    if version.returncode or version.stdout != b"v22.23.5\n" or version.stderr:
        raise unavailable()
    install(authority_peer, AUTHORITY_PEER_TARGET)
    install(core_source, CORE_TARGET)
    install(peer_source, PEER_TARGET)
    core = load("posta_full_witness_core", CORE_TARGET)
    authority_service = load("posta_full_authority_service", authority_service_source)
    launcher = load("posta_full_launcher", launcher_source)
    backend, backend_pid, artifact_directory = start_artifact_backend(node, backend_helper)
    authority_config, witness_config = prepare_full_credentials(
        node, spool_setup, artifact_directory, authority_service, core
    )
    contract = build_contract(
        launcher, node, launcher_source, bundle, loader, bootstrap, unit_source
    )
    credential = Path("/run/credentials/posta-intake-coordinator.service")
    helper_fd = os.open(AUTHORITY_PEER_TARGET, os.O_RDONLY | os.O_NOFOLLOW)
    witness_peer_fd = os.open(PEER_TARGET, os.O_RDONLY | os.O_NOFOLLOW)
    witness_core_fd = os.open(CORE_TARGET, os.O_RDONLY | os.O_NOFOLLOW)
    anchor_fd = os.open(ANCHOR_PIN, os.O_RDONLY | os.O_NOFOLLOW)
    spool_dir_fd = os.open("/var/lib/posta-intake-coordinator", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    spool_fd = os.open("/var/lib/posta-intake-coordinator/spool.sqlite", os.O_RDWR | os.O_NOFOLLOW)
    for phase in ("after-authority", "after-both"):
        prove_helper_rollback(
            launcher,
            phase,
            contract,
            spool_dir_fd,
            spool_fd,
            helper_fd,
            witness_peer_fd,
            witness_core_fd,
            anchor_fd,
        )
    authority_pid, witness_pid, authority_events = start_services(
        authority_service, authority_config, core, witness_config, backend
    )
    output_reader, output_writer = os.pipe2(os.O_CLOEXEC)
    error_reader, error_writer = os.pipe2(os.O_CLOEXEC)
    coordinator_pid = os.fork()
    if coordinator_pid == 0:
        try:
            os.dup2(output_writer, 1, inheritable=True)
            os.dup2(error_writer, 2, inheritable=True)
            os.environ["INVOCATION_ID"] = "a" * 32
            drop(COORDINATOR_UID, COORDINATOR_GID)
            launcher._exec_contract(
                contract,
                spool_dir_fd,
                spool_fd,
                launcher._identity(os.fstat(spool_fd)),
                helper_fd,
                launcher._identity(os.fstat(helper_fd)),
                witness_peer_fd,
                launcher._identity(os.fstat(witness_peer_fd)),
                witness_core_fd,
                launcher._identity(os.fstat(witness_core_fd)),
                anchor_fd,
                launcher._identity(os.fstat(anchor_fd)),
            )
        except BaseException:
            os._exit(70)
    os.close(output_writer)
    os.close(error_writer)
    deadline = time.monotonic() + 12
    witness_status = None
    while time.monotonic() < deadline:
        child, status = os.waitpid(witness_pid, os.WNOHANG)
        if child:
            witness_status = status
            break
        child, status = os.waitpid(coordinator_pid, os.WNOHANG)
        if child:
            detail = drain_pipe(output_reader)
            errors = drain_pipe(error_reader)
            witness_observed = os.waitpid(witness_pid, os.WNOHANG)
            backend_observed = os.waitpid(backend_pid, os.WNOHANG)
            raise RuntimeError(
                f"full coordinator exited early status={status} "
                f"witness={witness_observed} backend={backend_observed} "
                f"detail={detail!r} errors={errors!r}"
            )
        time.sleep(0.05)
    if witness_status != 0:
        raise unavailable()
    cmdline = Path(f"/proc/{coordinator_pid}/cmdline").read_bytes().split(b"\0")
    if cmdline[-1:] == [b""]:
        cmdline.pop()
    loader_url = launcher._loader_data_url(contract)
    expected_argv = [
        "/proc/self/fd/19",
        "--no-addons",
        "--permission",
        "--allow-worker",
        "--allow-fs-read=/proc/self/fd/3",
        f"--allow-fs-read={launcher.SPOOL_DIRECTORY}",
        f"--allow-fs-read={launcher.CREDENTIAL_DIRECTORY}",
        "--allow-fs-read=/proc/self/fdinfo/23",
        "--allow-fs-read=/proc/self/fdinfo/24",
        "--allow-fs-read=/proc/self/fd/25",
        "--allow-fs-read=/proc/self/fd/20",
        "--allow-fs-read=/proc/self/fd/21",
        "--allow-fs-read=/proc/self/fd/22",
        "--allow-fs-write=/proc/self/fd/3",
        f"--allow-fs-write={launcher.SPOOL_DIRECTORY}/{launcher.SPOOL_NAME}-wal",
        f"--allow-fs-write={launcher.SPOOL_DIRECTORY}/{launcher.SPOOL_NAME}-shm",
        f"--experimental-loader={loader_url}",
        "--import=posta:intake-bootstrap",
        "--input-type=module",
        "--eval=import 'posta:intake-entry';",
    ]
    if cmdline != [value.encode("utf8") for value in expected_argv]:
        raise unavailable()
    helper_children = children(coordinator_pid)
    roles = set()
    for pid in helper_children:
        raw = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
        for item in raw:
            if item.startswith(b"POSTA_PROCESS_ROLE="):
                roles.add(item.split(b"=", 1)[1].decode("ascii"))
    if roles != {
        "intake-coordinator-authority-v2-channel",
        "intake-coordinator-witness-observe-channel",
    }:
        raise unavailable()
    os.kill(coordinator_pid, signal.SIGTERM)
    coordinator_status = wait(coordinator_pid)
    output = drain_pipe(output_reader)
    errors = drain_pipe(error_reader)
    os.close(output_reader)
    os.close(error_reader)
    for pid in (authority_pid,):
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        wait(pid)
    authority_requests = len(drain_pipe(authority_events))
    os.close(authority_events)
    backend_status = wait(backend_pid)
    if coordinator_status != 0:
        raise RuntimeError(f"coordinator shutdown status {coordinator_status}")
    if backend_status != 0:
        raise RuntimeError(f"fixture backend status {backend_status}")
    if output:
        raise RuntimeError("coordinator produced stdout")
    if authority_requests != 0:
        raise RuntimeError("authority fixture unexpectedly received traffic")
    if not expected_node_warnings(errors):
        raise RuntimeError(
            f"unexpected coordinator stderr size={len(errors)} "
            f"security={b'SecurityWarning' in errors} "
            f"loader={b'--experimental-loader' in errors} "
            f"sqlite={b'SQLite is an experimental feature' in errors}"
        )
    lingering = await_processes_gone(helper_children)
    if lingering:
        raise RuntimeError(f"launcher helpers lingered count={len(lingering)}")
    print(json.dumps({
        "authorityChannelLoaded": True,
        "authorityDataPathExercised": False,
        "authorityRequests": authority_requests,
        "authoritySynthetic": True,
        "entryRuntimeLoaded": True,
        "helperRollbackAfterCounts": [1, 2],
        "helperRoles": sorted(roles),
        "nodeVersion": "22.23.5",
        "productionArgvExact": True,
        "systemdSupervisorVerified": False,
        "witnessChannelExercised": True,
        "witnessResponses": 2,
    }, sort_keys=True, separators=(",", ":")))


def main():
    if len(sys.argv) == 5:
        legacy_main()
    else:
        full_main()


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        raise SystemExit(1)


