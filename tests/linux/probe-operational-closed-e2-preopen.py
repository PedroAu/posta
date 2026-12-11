#!/usr/bin/python3
"""Test native FD4/FD9 on the actual retained E2 and installed fixture pair."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import select
import shutil
import subprocess
import sys
from unittest.mock import patch


SCRIPT = Path("/workspace/scripts/posta_main_receipt_closed_e2_openat_fixture.py")
SPEC = importlib.util.spec_from_file_location("posta_native_e2_preopen_tested", SCRIPT)
GATE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GATE)
CONTROL = Path(GATE.CONTROL)
PYTHON = "/usr/bin/python3"


def require(condition, context):
    if not condition:
        raise RuntimeError(context)


def encode(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def write_record(name, raw):
    path = CONTROL / (name + ".json")
    with path.open("xb") as stream:
        stream.write(raw)
        os.fchmod(stream.fileno(), 0o444)


def replace_record(name, raw):
    path = CONTROL / (name + ".json")
    path.unlink()
    write_record(name, raw)


def declaration_pin(raw):
    return encode({"protocol": GATE._PAIR.DECLARATION_PIN, "version": 1, "declarationSha256": digest(raw)})


def package_bound_records(projection_bytes, projection_pin, projection_sha):
    prepared = json.loads(Path("/run/posta-systemd-composition-prepared.json").read_bytes())
    records = {"projection": projection_bytes, "projection_pin": projection_pin,
               "role_policy": Path(GATE._PAIR.POLICY_PATH).read_bytes(),
               "integrity_manifest": Path("/opt/posta-supervisor/lib/posta-supervisor-v2-integrity.json").read_bytes()}
    roles = {}
    for role, service, fact in (
        ("application", "posta-application", prepared["application"]),
        ("coordinator", "posta-intake-coordinator", prepared),
    ):
        selection = Path(f"/etc/posta/intake/{service}-release-selection.json").read_bytes()
        installed = fact["install"]
        manifest = (Path(installed["releaseDir"]) / "release-manifest.json").read_bytes()
        require(digest(selection) == installed["selectionSha256"] and
                digest(manifest) == fact["build"]["manifestSha256"] and
                installed["fixtureOnly"] is False, "package or installed selection drift")
        records[role + "_selection"], records[role + "_manifest"] = selection, manifest
        roles[role] = {"selectionSha256": digest(selection), "manifestSha256": digest(manifest)}
    records["declaration"] = encode({
        "protocol": GATE._PAIR.DECLARATION, "version": 1, "mode": "CLOSED", "projectionSha256": projection_sha,
        "policy": {"profile": "RoleProfileV2", "version": 5, "rolePolicySha256": digest(records["role_policy"]),
                   "integrityManifestSha256": digest(records["integrity_manifest"])},
        **roles,
    })
    records["declaration_pin"] = declaration_pin(records["declaration"])
    return records


def provision(projection_bytes, projection_pin, projection_sha):
    records = package_bound_records(projection_bytes, projection_pin, projection_sha)
    CONTROL.mkdir(mode=0o700)
    for name, raw in records.items():
        write_record(name, raw)
    return records


def observe_child(projection):
    args = [PYTHON, "-I", "-B", str(SCRIPT)]
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
        try:
            if not select.select([child.stdout], [], [], 10)[0]:
                raise RuntimeError("holder did not complete post-exec reproof")
            ready = child.stdout.readline()
            if ready != b"POSTA_CLOSED_E2_FDS_READY\n":
                raise RuntimeError(child.communicate(timeout=4)[1].decode("ascii"))
            proc = Path(f"/proc/{child.pid}")
            argv = (proc / "cmdline").read_bytes().split(b"\0")[:-1]
            require(argv[:-1] == [value.encode() for value in (*args, "--holder")] and
                    len(GATE._PAIR._hash(argv[-1].decode("ascii"))) == 64, "observed wrong exec")
            require(os.path.samefile(proc / "exe", PYTHON) and
                    {entry.name for entry in (proc / "fd").iterdir()} == {"0", "1", "2", "4", "9"},
                    "unexpected executable or inherited descriptor")
            for role, number in (("source", 9), ("target", 4)):
                file = projection[role]["file"]
                descriptor = proc / "fd" / str(number)
                require(os.readlink(descriptor) == file["path"] and
                        all(str(getattr(descriptor.stat(), key)) == file[name] for name, key in GATE._STAMP.items()),
                        f"wrong original inode attached to FD{number}")
                flags = next(line.split()[1] for line in (proc / "fdinfo" / str(number)).read_text().splitlines()
                             if line.startswith("flags:"))
                require(int(flags, 8) & os.O_ACCMODE == os.O_RDONLY, "child holds writable descriptor")
            stdout, stderr = child.communicate(b"\n", timeout=4)
            require(child.returncode == 0 and not stdout and not stderr, "holder exit was not clean")
        finally:
            if child.poll() is None:
                child.kill()


def exercise_negatives(records, projection):
    attempted = []

    def audit(event, args):
        if event == "open" and isinstance(args[0], str) and (".sqlite" in args[0] or "spool" in args[0]):
            attempted.append((args[0], args[2]))

    sys.addaudithook(audit)

    def refuses(reason, *, no_open=False):
        attempted.clear()
        try:
            with GATE.closed_e2_originals_fixture():
                raise RuntimeError(f"invalid native input accepted: {reason}")
        except (OSError, ValueError) as error:
            require(reason in str(error), f"wrong refusal: {error}")
        if no_open:
            require(not attempted, f"invalid protected input reached original files: {attempted}")
        require(not any("spool" in path or flags & os.O_ACCMODE for path, flags in attempted),
                "pre-open attempted a spool or writable open")

    replace_record("projection", records["projection"].replace(b'"mode":"CLOSED"', b'"mode":"OTHER"'))
    refuses("projection pin mismatch", no_open=True)
    replace_record("projection", records["projection"])
    alt = json.loads(records["projection_pin"])
    alt["projectionSha256"] = "e" * 64
    replace_record("projection_pin", (json.dumps(alt, separators=(",", ":")) + "\n").encode("ascii"))
    refuses("offline CLOSED E2 pair unavailable", no_open=True)
    replace_record("projection_pin", records["projection_pin"])

    declaration = json.loads(records["declaration"])
    declaration["application"], declaration["coordinator"] = declaration["coordinator"], declaration["application"]
    swapped = encode(declaration)
    replace_record("declaration", swapped)
    replace_record("declaration_pin", declaration_pin(swapped))
    for name in ("selection", "manifest"):
        replace_record("application_" + name, records["coordinator_" + name])
        replace_record("coordinator_" + name, records["application_" + name])
    refuses("offline CLOSED E2 pair unavailable", no_open=True)
    for name in ("declaration", "declaration_pin", "application_selection", "application_manifest",
                 "coordinator_selection", "coordinator_manifest"):
        replace_record(name, records[name])

    verify_original = GATE._verify_original
    replaced = False

    def replace_during_open(directory, name, fd, record):
        nonlocal replaced
        verify_original(directory, name, fd, record)
        if name == "candidate-main.sqlite" and not replaced:
            replaced = True
            replace_record("declaration_pin", records["declaration_pin"])

    with patch.object(GATE, "_verify_original", side_effect=replace_during_open):
        refuses("protected control inputs changed during open")

    with GATE.closed_e2_originals_fixture() as (originals, control):
        require({path for path, _ in attempted} <= {"selected-source.sqlite", "candidate-main.sqlite"},
                "fixture opened a file outside the original E2 pair")
        code = """import importlib.util,sys
spec=importlib.util.spec_from_file_location('closed_e2_inverted',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
m.exec_closed_e2_holder_fixture(int(sys.argv[2]),int(sys.argv[3]),sys.argv[4])
"""
        inverted = subprocess.run([PYTHON, "-I", "-B", "-c", code, str(SCRIPT),
                                   str(originals["target"]), str(originals["source"]), control],
                                  pass_fds=tuple(originals.values()), stdin=subprocess.DEVNULL,
                                  capture_output=True, timeout=10, check=False)
        require(inverted.returncode == 1 and not inverted.stdout and b"original inode or stamp mismatch" in inverted.stderr,
                "inverted fixed descriptors reached readiness")
        replace_record("declaration_pin", records["declaration_pin"])
        replaced_after_open = subprocess.run(
            [PYTHON, "-I", "-B", "-c", code, str(SCRIPT), str(originals["source"]), str(originals["target"]), control],
            pass_fds=tuple(originals.values()), stdin=subprocess.DEVNULL, capture_output=True, timeout=10, check=False)
        require(replaced_after_open.returncode == 1 and not replaced_after_open.stdout and
                b"protected controls differ after exec" in replaced_after_open.stderr,
                "post-exec holder accepted a replaced protected pin inode")

    target = Path(projection["target"]["file"]["path"])
    late_sidecar = target.with_name(target.name + "-shm")
    read_control = GATE._read_control
    projection_reads = 0

    def add_sidecar_during_reauth(directory, name, limit):
        nonlocal projection_reads
        result = read_control(directory, name, limit)
        if name == "projection":
            projection_reads += 1
            if projection_reads == 2:
                late_sidecar.symlink_to("missing-fixture-file")
        return result

    try:
        with patch.object(GATE, "_read_control", side_effect=add_sidecar_during_reauth):
            refuses("original has a sidecar")
    finally:
        if late_sidecar.is_symlink():
            late_sidecar.unlink()

    sidecar = target.with_name(target.name + "-wal")
    sidecar.symlink_to("missing-fixture-file")
    try:
        refuses("original has a sidecar")
    finally:
        sidecar.unlink()

    directory = target.parent
    relocated = directory.with_name("candidate-moved")
    directory.rename(relocated)
    directory.symlink_to(relocated, target_is_directory=True)
    try:
        refuses("Not a directory", no_open=True)
    finally:
        directory.unlink()
        relocated.rename(directory)

    renamed = target.with_name("original-candidate.sqlite")
    target.rename(renamed)
    try:
        target.symlink_to(renamed)
        refuses("Too many levels of symbolic links")
        target.unlink()
        target.hardlink_to(renamed)
        refuses("original requires a sealed read-only descriptor")
        target.unlink()
        shutil.copyfile(renamed, target)
        target.chmod(0o600)
        refuses("original requires a sealed read-only descriptor")
        target.chmod(0o444)
        require(digest(target.read_bytes()) == projection["target"]["file"]["sha256"], "test copy is not byte-identical")
        refuses("original inode or stamp mismatch")
    finally:
        if target.exists() or target.is_symlink():
            target.unlink()
        renamed.rename(target)


def main():
    wire = json.loads(sys.stdin.buffer.read(32769))
    projection_raw = wire["projection"].encode("ascii")
    projection = json.loads(projection_raw)
    records = provision(projection_raw, wire["projectionPin"].encode("ascii"), wire["projectionSha256"])
    observe_child(projection)
    exercise_negatives(records, projection)
    for role in ("source", "target"):
        file = projection[role]["file"]
        require(digest(Path(file["path"]).read_bytes()) == file["sha256"], "an original's bytes changed")
    print(json.dumps({"fixtureOnly": True, "scopeAvailable": False, "selectionActive": False,
                      "installedCoordinator": False, "sqliteOpenedByGate": False, "send": False,
                      "originalFds": {"source": 9, "target": 4}, "originalInodesVerifiedAfterExec": True,
                      "pinOrPairRefusedBeforeDbOpen": True, "noSpoolOpen": True, "fdInversionRefused": True,
                      "protectedInodeReplacementRefused": True,
                      "lateSidecarRefused": True,
                      "copySymlinkHardlinkModeAndSidecarRefused": True}, sort_keys=True))


if __name__ == "__main__":
    main()
