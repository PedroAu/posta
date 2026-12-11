#!/usr/bin/env python3
"""Build, install and capture one real production coordinator release.

The outer process prepares two pinned Linux executables in a private temporary
directory.  The inner process runs with no network in a disposable Linux
container.  It invokes the production zero-argument packager as a dedicated,
capability-free builder, invokes the production zero-argument installer as
root, generates the real RoleProfileV2 policy/integrity chain from installed
root-owned bytes and finally constructs the real ``ReleaseVerifier``.

Synthetic identities and trust roots are deliberate fixture inputs.  This is
not a systemd, AWS, external-authority or production-readiness proof.
"""

import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import uuid


ROOT = Path(__file__).resolve().parents[2]
IMAGE = "posta-systemd-fixture:20261202"
NODE_IMAGE = "node:22.23.5-bookworm-slim"
BUILDER_UID = 23001
BUILDER_GID = 23001
ROLE_UID_BASE = 23101
ESBUILD_VERSION = "0.28.2"
ESBUILD_INTEGRITY = {
    "arm64": "sha512-pW4AC0P3it8c7do9MVM4p51FzHzdM/TZrerurgRcHJ2WTa1VQ1CIq18xncfpBJw4ojkiZZrKW2yIBWBP92j6Ug==",
    "x64": "sha512-4xTZr1FUmSoQW4XIWmit3tzQrUTZM+N3P0XV8xROKYF50XfI7xeO90+1bZvNwxIufQ9hDQVRJH5YhgPVF8A/HQ==",
}


def _run(arguments, **options):
    return subprocess.run(arguments, check=True, **options)


def _module(name, path):
    specification = importlib.util.spec_from_file_location(name, path)
    if specification is None or specification.loader is None:
        raise RuntimeError("selected release fixture unavailable")
    value = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(value)
    return value


def _write(path, value, mode, owner=0, group=0):
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor = os.open(
        path,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
        0o600,
    )
    try:
        offset = 0
        while offset < len(value):
            written = os.write(descriptor, value[offset:])
            if written <= 0:
                raise RuntimeError("selected release fixture unavailable")
            offset += written
        os.fchown(descriptor, owner, group)
        os.fchmod(descriptor, mode)
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def _copy_owned(source, destination, mode, uid, gid):
    _write(destination, source.read_bytes(), mode, uid, gid)


def _copy_tree_owned(source, destination, uid, gid):
    shutil.copytree(source, destination, symlinks=False)
    paths = tuple(destination.rglob("*"))
    for path in paths:
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode):
            raise RuntimeError("selected release fixture unavailable")
        if not path.is_dir():
            os.chmod(path, 0o400)
            os.chown(path, uid, gid)
    for path in sorted(
        (item for item in paths if item.is_dir()),
        key=lambda item: len(item.parts),
        reverse=True,
    ):
        os.chmod(path, 0o500)
        os.chown(path, uid, gid)
    os.chmod(destination, 0o500)
    os.chown(destination, uid, gid)


def _prepare_release_inputs(node_source):
    build = Path("/var/lib/posta-intake-release-build")
    inputs = build / "inputs"
    releases = build / "releases"
    build.mkdir(parents=True, mode=0o755)
    inputs.mkdir(mode=0o700)
    releases.mkdir(mode=0o700)
    _copy_owned(node_source, inputs / "node", 0o555, BUILDER_UID, BUILDER_GID)
    _copy_owned(
        ROOT / "scripts/posta-intake-coordinator-context.mjs",
        inputs / "intake-coordinator-context.mjs",
        0o444,
        BUILDER_UID,
        BUILDER_GID,
    )
    # Preserve the real entrypoint bytes and their real relative import layout.
    _copy_tree_owned(ROOT / "server", build / "server", BUILDER_UID, BUILDER_GID)
    _copy_owned(
        ROOT / "scripts/posta_intake_coordinator_openat.py",
        inputs / "posta-intake-coordinator-openat.py",
        0o555,
        BUILDER_UID,
        BUILDER_GID,
    )
    _copy_owned(
        ROOT / "infra/aws/candidates/paired/posta-intake-coordinator.service",
        inputs / "posta-intake-coordinator.service",
        0o644,
        BUILDER_UID,
        BUILDER_GID,
    )
    node_digest = hashlib.sha256((inputs / "node").read_bytes()).hexdigest()
    # Populate while the private directory is still root-owned, then transfer
    # the complete input/output roots to the unprivileged release builder.
    os.chown(inputs, BUILDER_UID, BUILDER_GID)
    os.chown(releases, BUILDER_UID, BUILDER_GID)
    intake = Path("/etc/posta/intake")
    intake.mkdir(parents=True, exist_ok=True)
    _write(
        intake / "posta-intake-release-builder-identity.json",
        _canonical(
            {
                "version": 1,
                "protocol": "POSTA_INTAKE_RELEASE_BUILDER_IDENTITY_V1",
                "uid": BUILDER_UID,
                "gid": BUILDER_GID,
                "groups": [BUILDER_GID],
            }
        ),
        0o444,
    )
    _write(
        intake / "posta-node22-runtime-trust.json",
        _canonical(
            {
                "version": 1,
                "protocol": "POSTA_INTAKE_NODE22_RUNTIME_TRUST_V1",
                "major": 22,
                "sha256": [node_digest],
            }
        ),
        0o444,
    )
    return node_digest


def _run_real_packager():
    command = [
        "/usr/bin/setpriv",
        f"--reuid={BUILDER_UID}",
        f"--regid={BUILDER_GID}",
        f"--groups={BUILDER_GID}",
        "--bounding-set=-all",
        "--inh-caps=-all",
        "--ambient-caps=-all",
        "--no-new-privs",
        "/usr/bin/python3",
        "-I",
        "-B",
        str(ROOT / "scripts/package-intake-coordinator-release.py"),
    ]
    result = _run(
        command,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=90,
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "TZ": "UTC"},
    )
    if result.stderr:
        raise RuntimeError("selected release fixture unavailable")
    return json.loads(result.stdout)


def _prepare_install_roots():
    for path in (
        Path("/opt/posta/releases/operational-intake-coordinator"),
        Path("/opt/posta/libexec"),
        Path("/etc/systemd/system"),
        Path("/etc/posta/intake"),
    ):
        path.mkdir(parents=True, exist_ok=True)
        os.chown(path, 0, 0)
        os.chmod(path, 0o755)


def _interpreter_alias_snapshot():
    alias = Path("/usr/bin/python3")
    alias_info = alias.lstat()
    if not stat.S_ISLNK(alias_info.st_mode) or alias_info.st_uid != 0 or alias_info.st_gid != 0:
        raise RuntimeError("selected release fixture unavailable")
    target = alias.resolve(strict=True)
    target_info = target.lstat()
    if (
        not stat.S_ISREG(target_info.st_mode)
        or target_info.st_uid != 0
        or target_info.st_gid != 0
        or target_info.st_nlink != 1
        or stat.S_IMODE(target_info.st_mode) not in (0o555, 0o755)
    ):
        raise RuntimeError("selected release fixture unavailable")
    fields = (
        "st_dev",
        "st_ino",
        "st_uid",
        "st_gid",
        "st_mode",
        "st_nlink",
        "st_size",
        "st_mtime_ns",
        "st_ctime_ns",
    )
    return {
        "alias": tuple(getattr(alias_info, field) for field in fields),
        "link": os.readlink(alias),
        "target": str(target),
        "targetIdentity": tuple(getattr(target_info, field) for field in fields),
        "targetSha256": hashlib.sha256(target.read_bytes()).hexdigest(),
    }


def _install_integrity_chain():
    entry_source = ROOT / "scripts/posta-supervisor-operational-v2.py"
    contract = _module("fixture_v2_contract", entry_source)
    for target in contract.SOURCES:
        path = Path(target)
        if path.name in ("posta-intake-coordinator-openat.py", "posta-node22-runtime-trust.json") or (path.name == "posta-operational-application-openat.py" and path.exists()):
            # The installer/fixture already wrote this pinned file.
            continue
        source_name = path.name
        source = ROOT / "scripts" / source_name
        if not source.is_file():
            raise RuntimeError("selected release fixture unavailable")
        path.parent.mkdir(parents=True, exist_ok=True)
        _copy_owned(source, path, 0o444, 0, 0)
    for target in contract.FRAGMENTS:
        path = Path(target)
        if path.name == "posta-intake-coordinator.service" or (path.name == "posta-application.service" and path.exists()):
            continue
        group = "operational-v2" if path.name == "posta-coordinator-supervisor.service" else "paired"
        source = ROOT / "infra/aws/candidates" / group / path.name
        path.parent.mkdir(parents=True, exist_ok=True)
        _copy_owned(source, path, 0o444, 0, 0)

    provision = _module("fixture_v2_provision", ROOT / "scripts/prepare-supervisor-integrity.py")
    for index, (user, _script) in enumerate(provision.V2_ROLES.values(), start=ROLE_UID_BASE):
        _run(["groupadd", "--gid", str(index), user], stdout=subprocess.DEVNULL)
        _run(
            [
                "useradd",
                "--uid",
                str(index),
                "--gid",
                user,
                "--no-create-home",
                "--no-log-init",
                user,
            ],
            stdout=subprocess.DEVNULL,
        )
    provision.write_manifest(provision.build_v2_policy(), provision.V2_POLICY)
    provision.write_manifest(provision.build_v2_manifest(), provision.V2_OUTPUT)


def _capture_selected_release(build_fact, install_fact, node_digest):
    entry = _module(
        "fixture_installed_v2_entry",
        Path("/opt/posta-supervisor/lib/posta-supervisor-operational-v2.py"),
    )
    manifest, captured = entry.capture_chain()
    launcher = entry._module("fixture_captured_launcher", entry.LAUNCHER, captured[entry.LAUNCHER])
    release_module = entry._module("fixture_captured_release", entry.RELEASE, captured[entry.RELEASE])
    verifier = release_module.ReleaseVerifier(
        launcher=launcher,
        read_protected=entry.read_protected,
        manifest=manifest,
        captured=captured,
    )
    try:
        verifier._refresh_release()
        sleeper = subprocess.Popen(['/bin/sleep', '30'], stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL)
        try:
            try:
                verifier.verify_starting_process(sleeper.pid, processes=(sleeper.pid,))
            except RuntimeError:
                pass
            else:
                raise RuntimeError('selected release accepted non-Python launcher')
        finally:
            sleeper.kill()
            sleeper.wait(timeout=5)
        release_dir = Path(install_fact["releaseDir"])
        selection = json.loads(Path(release_module.SELECTION_PATH).read_bytes())
        if release_dir.name != "sha256-" + selection["manifestSha256"]:
            raise RuntimeError("selected release fixture unavailable")
        if build_fact["releaseId"] != release_dir.name:
            raise RuntimeError("selected release fixture unavailable")
        return {
            "authorityExternalVerified": False,
            "awsUsed": False,
            "buildCandidateProductionProtocol": True,
            "builderCapabilitiesZero": True,
            "builderIdentitySynthetic": True,
            "captureChainVerified": True,
            "installedSelectionProductionProtocol": True,
            "manifestSha256": selection["manifestSha256"],
            "networkDuringSelection": False,
            "nodeRuntimeSha256": node_digest,
            "nodeRuntimeTrustSynthetic": True,
            "nodeVersion": "22.23.5",
            "productionReady": False,
            "releaseId": release_dir.name,
            "releaseVerifierCapturedAndRefreshed": True,
            "sleepRejectedAsLauncher": True,
            "send": False,
            "servicesStarted": False,
            "systemdVerified": False,
            "v2CapturedFiles": len(captured),
        }
    finally:
        verifier.close()


def _capture_in_fresh_interpreter(build_fact, install_fact, node_digest):
    # capture_chain binds /proc/self/exe to the manifest interpreter.  Start a
    # fresh process through the unchanged system alias so that both the
    # installer capture and ReleaseVerifier exercise the real resolved inode.
    payload = base64.b64encode(
        _canonical(
            {
                "build": build_fact,
                "install": install_fact,
                "nodeDigest": node_digest,
            }
        )
    ).decode("ascii")
    source = (
        "import base64,importlib.util,json,os;"
        "p='/workspace/tests/linux/run-supervisor-v2-selected-release-fixture.py';"
        "s=importlib.util.spec_from_file_location('selected_release_capture',p);"
        "m=importlib.util.module_from_spec(s);s.loader.exec_module(m);"
        "v=json.loads(base64.b64decode(os.environ.pop('POSTA_CAPTURE_INPUT')));"
        "print(json.dumps(m._capture_selected_release(v['build'],v['install'],v['nodeDigest']),sort_keys=True))"
    )
    result = _run(
        ["/usr/bin/python3", "-I", "-B", "-c", source],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=30,
        env={
            "PATH": "/usr/bin:/bin",
            "LC_ALL": "C",
            "TZ": "UTC",
            "POSTA_CAPTURE_INPUT": payload,
        },
    )
    if result.stderr:
        raise RuntimeError("selected release fixture unavailable")
    return json.loads(result.stdout)


def _inside():
    if (
        sys.platform != "linux"
        or os.geteuid() != 0
        or not Path("/.dockerenv").is_file()
        or os.environ.get("POSTA_SELECTED_RELEASE_FIXTURE") != "1"
    ):
        raise RuntimeError("selected release fixture unavailable")
    _run(["groupadd", "--gid", str(BUILDER_GID), "posta-release-builder"])
    _run(
        [
            "useradd",
            "--uid",
            str(BUILDER_UID),
            "--gid",
            "posta-release-builder",
            "--no-create-home",
            "--no-log-init",
            "posta-release-builder",
        ]
    )
    node_digest = _prepare_release_inputs(Path("/fixture-deps/node"))
    build_fact = _run_real_packager()
    _prepare_install_roots()
    interpreter_before = _interpreter_alias_snapshot()
    install_result = _run(
        [
            "/usr/bin/python3",
            "-I",
            "-B",
            str(ROOT / "scripts/install-intake-coordinator-release.py"),
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=60,
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "TZ": "UTC"},
    )
    if install_result.stderr:
        raise RuntimeError("selected release fixture unavailable")
    install_fact = json.loads(install_result.stdout)
    _install_integrity_chain()
    result = _capture_in_fresh_interpreter(build_fact, install_fact, node_digest)
    if _interpreter_alias_snapshot() != interpreter_before:
        raise RuntimeError("selected release fixture unavailable")
    result["interpreterAliasMaterializedInFixture"] = False
    result["isolatedSystemInterpreterAliasVerified"] = True
    result["systemInterpreterLayoutVerified"] = False
    print(json.dumps(result, sort_keys=True))


def _docker_architecture():
    result = _run(
        ["docker", "image", "inspect", IMAGE, "--format", "{{.Architecture}}"],
        stdout=subprocess.PIPE,
        text=True,
    )
    architecture = result.stdout.strip()
    if architecture not in ESBUILD_INTEGRITY:
        raise RuntimeError("selected release fixture unavailable")
    return architecture


def _prepare_esbuild(directory, architecture, *, offline=False):
    lock = json.loads((ROOT / "package-lock.json").read_bytes())
    locked = lock.get("packages", {}).get(f"node_modules/@esbuild/linux-{architecture}")
    if (
        not isinstance(locked, dict)
        or locked.get("version") != ESBUILD_VERSION
        or locked.get("integrity") != ESBUILD_INTEGRITY[architecture]
    ):
        raise RuntimeError("selected release fixture unavailable")
    package = f"@esbuild/linux-{architecture}@{ESBUILD_VERSION}"
    result = _run(
        ["npm", "pack", package, "--ignore-scripts", "--pack-destination", str(directory),
         *(["--offline"] if offline else [])],
        cwd=directory,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=60,
    )
    archive = directory / result.stdout.strip().splitlines()[-1]
    expected = base64.b64decode(locked["integrity"].split("-", 1)[1])
    if hashlib.sha512(archive.read_bytes()).digest() != expected:
        raise RuntimeError("selected release fixture unavailable")
    with tarfile.open(archive, "r:gz") as handle:
        member = handle.getmember("package/bin/esbuild")
        if not member.isfile() or member.size <= 0 or member.size > 32 * 1024 * 1024:
            raise RuntimeError("selected release fixture unavailable")
        source = handle.extractfile(member)
        if source is None:
            raise RuntimeError("selected release fixture unavailable")
        binary = source.read()
    path = directory / "esbuild"
    path.write_bytes(binary)
    path.chmod(0o555)
    return path, hashlib.sha256(binary).hexdigest()


def _prepare_node(directory, *, offline=False):
    container = _run(
        ["docker", "create", "--network", "none",
         *(["--pull=never"] if offline else []), NODE_IMAGE],
        stdout=subprocess.PIPE,
        text=True,
    ).stdout.strip()
    try:
        destination = directory / "node"
        _run(["docker", "cp", f"{container}:/usr/local/bin/node", str(destination)])
        destination.chmod(0o555)
        return destination
    finally:
        subprocess.run(
            ["docker", "rm", "-f", container],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )


def _outer():
    if sys.platform != "darwin" or os.geteuid() == 0:
        raise RuntimeError("selected release fixture unavailable")
    architecture = _docker_architecture()
    with tempfile.TemporaryDirectory(prefix="posta-selected-release-") as temporary:
        dependency_root = Path(temporary)
        esbuild, esbuild_sha256 = _prepare_esbuild(dependency_root, architecture)
        node = _prepare_node(dependency_root)
        container_name = "posta-selected-release-" + uuid.uuid4().hex
        arguments = [
            "docker",
            "run",
            "--name",
            container_name,
            "--network",
            "none",
            "--pids-limit",
            "256",
            "--cap-drop",
            "ALL",
            "--cap-add",
            "CHOWN",
            "--cap-add",
            "SETUID",
            "--cap-add",
            "SETGID",
            "--cap-add",
            "SETPCAP",
            "--cap-add",
            "FOWNER",
            "--cap-add",
            "DAC_OVERRIDE",
            "--security-opt",
            "no-new-privileges=false",
            "-e",
            "POSTA_SELECTED_RELEASE_FIXTURE=1",
            "-v",
            f"{ROOT}:/workspace:ro",
            "-v",
            f"{esbuild}:/workspace/node_modules/esbuild/bin/esbuild:ro",
            "-v",
            f"{node}:/fixture-deps/node:ro",
            IMAGE,
            "/usr/bin/python3",
            "-I",
            "-B",
            "/workspace/tests/linux/run-supervisor-v2-selected-release-fixture.py",
            "--inside",
        ]
        result = None
        try:
            result = subprocess.run(
                arguments,
                check=False,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=180,
            )
        finally:
            subprocess.run(
                ["docker", "rm", "-f", container_name],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
                timeout=15,
            )
        cleanup = subprocess.run(
            ["docker", "inspect", container_name],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
            timeout=15,
        ).returncode != 0
        if result is None or result.returncode != 0 or result.stderr or not cleanup:
            if result is not None and result.stderr:
                sys.stderr.write(result.stderr[-4096:])
            raise RuntimeError("selected release fixture unavailable")
        payload = json.loads(result.stdout)
        payload["containerCleanupVerified"] = True
        payload["esbuildIntegrityFromLockVerified"] = True
        payload["esbuildSha256"] = esbuild_sha256
        payload["executionImage"] = IMAGE
        payload["executionImageId"] = _run(
            ["docker", "image", "inspect", IMAGE, "--format", "{{.Id}}"],
            stdout=subprocess.PIPE,
            text=True,
        ).stdout.strip()
        payload["nodeImageId"] = _run(
            ["docker", "image", "inspect", NODE_IMAGE, "--format", "{{.Id}}"],
            stdout=subprocess.PIPE,
            text=True,
        ).stdout.strip()
        print(json.dumps(payload, sort_keys=True))


def main():
    if sys.argv[1:] == ["--inside"]:
        _inside()
    elif len(sys.argv) == 1:
        _outer()
    else:
        raise RuntimeError("selected release fixture unavailable")


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        raise SystemExit(1)
