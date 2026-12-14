#!/usr/bin/python3
"""Provision genuine F0 as the coordinator UID and exercise the candidate unit."""

from contextlib import ExitStack, contextmanager
import base64
import importlib.util
import json
import os
from pathlib import Path
import select
import shutil
import subprocess
import sys
import tempfile
import time


ROOT = Path("/workspace")
BASE = Path("/run/posta-closed-e2-service-originals")
CONTROL = Path("/run/posta-closed-e2-service-controls")
TOOLS = Path("/run/posta-closed-e2-service-tools")
AUTH = Path("/run/posta-closed-e2-service-authority")
PIN = AUTH / "posta-closed-e2-service-pin"
UNIT = "posta-intake-closed-e2-preopen.service"
NODE_UNIT = "posta-intake-closed-e2-node.service"
NODE_RELEASES = Path("/opt/posta/releases/closed-e2-node-fixture")
PYTHON = "/usr/bin/python3"
ID = 23101
SOURCES = ("posta_main_receipt_closed_pair_fixture.py", "posta_main_receipt_closed_e2_openat_fixture.py",
           "posta-intake-closed-e2-preopen-service.py")
NODE_SOURCES = (*SOURCES, "posta_intake_coordinator_openat.py")
SPEC = importlib.util.spec_from_file_location("posta_preopen_fixture_provisioner", Path(__file__).with_name(
    "probe-operational-closed-e2-preopen.py"))
STAGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(STAGE)
encode, digest, require = STAGE.encode, STAGE.digest, STAGE.require


def run(*args, check=True, **kwargs):
    return subprocess.run(args, check=check, timeout=20, capture_output=True, text=True, **kwargs)


def protected_file(path, raw, mode=0o444):
    with path.open("xb") as stream:
        stream.write(raw)
        os.fchmod(stream.fileno(), mode)


def replace(path, raw):
    path.unlink()
    protected_file(path, raw)


def setup(*, node=False):
    BASE.mkdir(mode=0o700)
    os.chown(BASE, ID, ID)
    AUTH.mkdir(mode=0o700)
    TOOLS.mkdir(mode=0o555)
    CONTROL.mkdir(mode=0o550)
    os.chown(CONTROL, 0, ID)
    for name in NODE_SOURCES if node else SOURCES:
        mode = 0o555 if node and name == SOURCES[-1] else 0o444
        protected_file(TOOLS / name, (ROOT / "scripts" / name).read_bytes(), mode)
    unit = NODE_UNIT if node else UNIT
    unit_source = ROOT / "tests/fixtures/systemd" / unit
    protected_file(Path("/etc/systemd/system") / unit, unit_source.read_bytes(), 0o644)
    run("systemctl", "daemon-reload")


@contextmanager
def produce(*, coordinator=False, source=None, config=None):
    read_fd, write_fd = os.pipe()
    output = tempfile.TemporaryFile()
    args = ["/fixture-deps/node", "--experimental-test-isolation=none", "--test",
            "--test-name-pattern=projects the genuine offline",
            str(ROOT / "tests/main-checkpoint-receipt-migration-materializer.test.mjs")]
    env = dict(os.environ)
    if coordinator:
        args = ["/usr/bin/setpriv", f"--reuid={ID}", f"--regid={ID}", "--clear-groups", *args]
        env.update(TMPDIR=str(BASE), POSTA_TEST_SERVICE_CLOSED_E2_FD=str(write_fd),
                   POSTA_TEST_SERVICE_0018_SOURCE_FD=str(source), POSTA_TEST_SERVICE_0018_CONFIG_FD=str(config))
    else:
        env["POSTA_TEST_ROOT_0018_FD"] = str(write_fd)
    try:
        inherited = (write_fd, source, config) if coordinator else (write_fd,)
        child = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=output, stderr=output, pass_fds=inherited, env=env)
    except BaseException:
        os.close(read_fd)
        output.close()
        raise
    finally:
        os.close(write_fd)
    with child, os.fdopen(read_fd, "rb") as pipe, output:
        try:
            yield child, pipe, output
        finally:
            if child.poll() is None:
                child.kill()


def read_wire(pipe):
    require(select.select([pipe], [], [], 35)[0], "fixture producer did not publish data")
    raw = pipe.readline(32769)
    require(raw.endswith(b"\n") and len(raw) <= 32768, "missing or oversized fixture producer record")
    return json.loads(raw)


def staged_input(pipe, *, node=False):
    wire = read_wire(pipe)
    projection_raw = wire["projection"].encode("ascii")
    records = STAGE.package_bound_records(projection_raw, wire["projectionPin"].encode("ascii"), wire["projectionSha256"])
    for name, value in records.items():
        protected_file(CONTROL / (name + ".json"), value)
    trust = {"protocol": "POSTA_CLOSED_E2_SERVICE_PREOPEN_PIN_V1", "version": 1,
             "modules": {name: digest((TOOLS / name).read_bytes()) for name in SOURCES},
             "controls": {name: digest(value) for name, value in records.items()}}
    if node:
        staged = run(PYTHON, "-I", "-B", str(ROOT / "tests/linux/package-closed-e2-node-fixture.py"), check=False)
        require(staged.returncode == 0, staged.stderr)
        package = json.loads(staged.stdout)
        selection = package["selection"].encode("ascii")
        require((AUTH / "node-selection.json").read_bytes() == selection, "fixture installer selection did not persist")
        trust["protocol"] = "POSTA_CLOSED_E2_SERVICE_NODE_CAPSULE_V1"
        trust["modules"]["posta_intake_coordinator_openat.py"] = digest(
            (TOOLS / "posta_intake_coordinator_openat.py").read_bytes())
        trust["release"] = {"selectionSha256": digest(selection), "manifestSha256": package["manifestSha256"],
                            "projectionSha256": digest(projection_raw), "pairSha256": digest(records["declaration"])}
        capsule = encode(trust)
        protected_file(TOOLS / "node-capsule.json", capsule)
        protected_file(PIN, encode({"protocol": "POSTA_CLOSED_E2_SERVICE_NODE_BOOT_PIN_V1",
                                    "version": 1, "capsuleSha256": digest(capsule)}))
    else:
        protected_file(PIN, encode(trust))
    return records, json.loads(projection_raw)


def invoke():
    run("systemctl", "stop", UNIT, check=False)
    run("systemctl", "reset-failed", UNIT, check=False)
    result = run("systemctl", "start", UNIT, check=False)
    path = AUTH / "result.json"
    if not path.exists() or path.stat().st_size == 0:
        raise RuntimeError(result.stderr + run("journalctl", "--no-pager", "-n", "16", "-u", UNIT).stdout)
    payload = json.loads(path.read_bytes())
    return result.returncode, payload


def rejected(message, *, before_db=False):
    code, payload = invoke()
    require(code != 0 and message in payload.get("refused", "") and "readOnly" not in payload,
            f"incorrect candidate refusal: {code}, {payload}")
    if before_db:
        require(payload["originalOpens"] == 0, "invalid control reached an original database")


@contextmanager
def overlay_for_refusal(target, copy, uid, mode):
    shutil.copyfile(target, copy)
    os.chown(copy, uid, ID)
    copy.chmod(mode)
    run("mount", "--bind", str(copy), str(target))
    try:
        yield
    finally:
        run("umount", str(target))
        copy.unlink()


def verify_service(result, projection):
    state = dict(line.split("=", 1) for line in run(
        "systemctl", "show", "--property=User,Group,NoNewPrivileges,CapabilityBoundingSet,InvocationID,"
        "ExecMainStatus,PrivateNetwork,ReadOnlyPaths,InaccessiblePaths", UNIT).stdout.splitlines())
    require(state["User"] == state["Group"] == "posta-intake-coordinator" and state["NoNewPrivileges"] == "yes" and
            not state["CapabilityBoundingSet"].strip() and state["PrivateNetwork"] == "yes" and state["ExecMainStatus"] == "0" and
            set(state["ReadOnlyPaths"].split()) == {str(BASE), str(TOOLS), str(CONTROL)} and
            set(state["InaccessiblePaths"].split()) == {str(AUTH), "/var/lib/posta-intake-coordinator"} and
            result["invocation"] == state["InvocationID"], f"systemd candidate role policy did not match: {state}")
    require(result["fds"] == {"source": 9, "target": 4} and result["uid"] == result["gid"] == ID and
            result["readOnly"] is result["privateControlsProtected"] is True and
            result["scopeAvailable"] is result["selectionActive"] is result["sqliteOpened"] is result["send"] is False,
            "candidate reported unexpected open capability")
    for role in ("source", "target"):
        file = projection[role]["file"]
        require({key: file[key] for key in result["originals"][role]} == result["originals"][role],
                "candidate did not verify the sealed coordinator-owned inode")


def node_report():
    run("systemctl", "stop", NODE_UNIT, check=False)
    run("systemctl", "reset-failed", NODE_UNIT, check=False)
    report = AUTH / "result.json"
    report.unlink(missing_ok=True)
    errors = AUTH / "node-errors.log"
    errors.unlink(missing_ok=True)
    run("systemctl", "start", "--no-block", NODE_UNIT)
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        if report.exists():
            raw = report.read_bytes()
            if raw.endswith(b"\n"):
                try:
                    lines = [json.loads(line) for line in raw.splitlines()]
                except ValueError as error:
                    raise RuntimeError("unexpected selected Node report: " + raw[-2000:].decode(errors="replace")) from error
                if len(lines) >= 2 or (lines and "refused" in lines[0]):
                    return lines
        time.sleep(.05)
    tail = report.read_text() if report.exists() else ""
    stderr = errors.read_text() if errors.exists() else ""
    raise RuntimeError("selected Node candidate reported no observation: " + (tail + "\n" + stderr)[-4000:])


def verify_node(lines, projection):
    require(len(lines) == 2, f"expected two private Node events, got {lines}")
    denial, observation = lines
    pid = observation["pid"]
    require(type(pid) is int and pid > 1 and denial == {
        "protocol": "POSTA_CLOSED_E2_LOADER_DENIAL_V1", "pid": pid, "sqliteRefused": True},
        "same-process selected loader denial was not proven")
    state = dict(line.split("=", 1) for line in run("systemctl", "show",
        "--property=MainPID,ControlGroup,InvocationID,DropInPaths,FragmentPath,ProtectSystem,ReadOnlyPaths",
        NODE_UNIT).stdout.splitlines())
    proc = Path(f"/proc/{pid}")
    status = dict(line.split(":", 1) for line in (proc / "status").read_text().splitlines() if ":" in line)
    require(state["MainPID"] == str(pid) and state["ControlGroup"] == "/system.slice/" + NODE_UNIT and
            state["InvocationID"] == observation["invocation"] and state["DropInPaths"] == "" and
            state["FragmentPath"] == "/etc/systemd/system/" + NODE_UNIT and state["ProtectSystem"] == "strict" and
            set(state["ReadOnlyPaths"].split()) == {str(BASE), str(CONTROL), str(TOOLS), str(NODE_RELEASES)} and
            (proc / "cgroup").read_text().splitlines() == ["0::" + state["ControlGroup"]] and
            status["Uid"].split() == status["Gid"].split() == [str(ID)] * 4 and
            status["NoNewPrivs"].strip() == "1" and
            all(int(status[name], 16) == 0 for name in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")),
            "selected Node process role mismatch")
    require(observation["protocol"] == "POSTA_CLOSED_E2_NODE_OBSERVATION_V1" and observation["node"] == "v22.23.5" and
            observation["fixtureOnly"] is True and
            all(observation[key] is False for key in ("selectionActive", "scopeAvailable", "authorityCurrent", "sqliteOpened", "send")),
            "selected Node asserted an unexpected domain capability")
    for role, fd in (("source", 9), ("target", 4)):
        file = projection[role]["file"]
        descriptor = proc / "fd" / str(fd)
        flags = next(line.split()[1] for line in (proc / "fdinfo" / str(fd)).read_text().splitlines()
                     if line.startswith("flags:"))
        current = STAGE.GATE._stamp(descriptor.stat())
        require(os.path.samefile(descriptor, file["path"]) and os.readlink(descriptor) == file["path"] and
                int(flags, 8) & os.O_ACCMODE == os.O_RDONLY and
                all(file[key] == value for key, value in current.items()) and
                observation[role] == {"fd": fd, **{key: file[key] for key in ("dev", "ino", "sha256")}},
                "selected Node did not retain the original E2 read-only FD")
    selection = json.loads((AUTH / "node-selection.json").read_bytes())
    selected = Path(selection["releaseDir"])
    manifest_raw = (selected / "release-manifest.json").read_bytes()
    require(digest(manifest_raw) == selection["manifestSha256"], "observed wrong runtime manifest")
    artifacts = json.loads(manifest_raw)["artifacts"]
    for fd, name in ((19, "bin/node"), (20, "app/intake-coordinator-context.mjs"),
                     (21, "app/intake-loader.mjs"), (22, "app/intake-bootstrap.mjs")):
        descriptor = proc / "fd" / str(fd)
        require(os.path.samefile(descriptor, selected / name) and digest(descriptor.read_bytes()) == artifacts[name]["sha256"],
                f"observed wrong selected runtime FD{fd}")
    require(os.path.samefile(proc / "exe", proc / "fd/19"), "selected Node exec did not use FD19")
    loader = base64.b64encode((proc / "fd/21").read_bytes())
    argv = (proc / "cmdline").read_bytes().split(b"\0")[:-1]
    require(argv == [b"/proc/self/fd/19", b"--no-addons", b"--permission", b"--allow-worker",
                     b"--disable-warning=ExperimentalWarning", b"--allow-fs-read=/proc/self/fd/20",
                     b"--allow-fs-read=/proc/self/fd/22", b"--experimental-loader=data:text/javascript;base64," + loader,
                     b"--import=posta:intake-bootstrap", b"--input-type=module", b"--eval=import 'posta:intake-entry';"],
            "selected runtime permissions or loader argv mismatch")
    fds = {fd.name: os.readlink(fd) for fd in (proc / "fd").iterdir()}
    require(fds.get("0") == "/dev/null" and fds.get("1") == str(AUTH / "result.json") and
            fds.get("2") == str(AUTH / "node-errors.log") and
            all(target == "/dev/null" or target.startswith(("anon_inode:", "pipe:["))
                for fd, target in fds.items() if fd not in {"0", "1", "2", "4", "9", "19", "20", "21", "22"}),
            "selected Node has a forbidden extra descriptor")
    return {**observation, "sameProcessSqliteDenied": True, "execFd19Verified": True,
            "selectedRuntimeFds": [19, 20, 21, 22], "forbiddenCapabilitiesAbsent": True, "capsZero": True}


def rejected_node(reason, *, read_artifact=None):
    lines = node_report()
    require(len(lines) == 1 and reason in lines[0].get("refused", "") and lines[0].get("originalOpens") == 0,
            f"invalid Node candidate advanced or opened an original: {lines}")
    if read_artifact is not None:
        require(lines[0]["releaseReads"][-1:] == [read_artifact], "candidate did not attempt the selected mutated artifact")
    else:
        require(not lines[0]["releaseReads"], "invalid boot material reached selected artifacts")


def node_negatives():
    selection_path = AUTH / "node-selection.json"
    selection_raw = selection_path.read_bytes()
    selection = json.loads(selection_raw)
    selected = Path(selection["releaseDir"])
    for name in ("app/intake-loader.mjs", "app/intake-bootstrap.mjs"):
        artifact = selected / name
        original = artifact.read_bytes()
        replace(artifact, original + b"\n// unselected sentinel\n")
        rejected_node("candidate release disagrees with selected manifest", read_artifact=artifact.name)
        replace(artifact, original)

    capsule_path = TOOLS / "node-capsule.json"
    capsule = capsule_path.read_bytes()
    boot = PIN.read_bytes()
    mismatch = json.loads(capsule)
    mismatch["release"]["projectionSha256"] = mismatch["release"]["pairSha256"]
    wrong_crosslink = encode(mismatch)
    replace(capsule_path, wrong_crosslink)
    boot_fields = json.loads(boot)
    replace(PIN, encode({**boot_fields, "capsuleSha256": digest(wrong_crosslink)}))
    rejected_node("Node capsule does not bind the E2 projection and historical pair")
    replace(PIN, boot)
    alternate = json.loads(capsule)
    manifest = json.loads((selected / "release-manifest.json").read_bytes())
    name = "app/intake-bootstrap.mjs"
    bootstrap = (selected / name).read_bytes() + b"\n// coherent alternate release\n"
    manifest["artifacts"][name].update(sha256=digest(bootstrap), size=len(bootstrap))
    manifest_raw = encode(manifest)
    manifest_sha = digest(manifest_raw)
    alt_release = NODE_RELEASES / ("sha256-" + manifest_sha)
    shutil.copytree(selected, alt_release)
    replace(alt_release / name, bootstrap)
    replace(alt_release / "release-manifest.json", manifest_raw)
    alt_selection = encode({**selection, "releaseDir": str(alt_release), "manifestSha256": manifest_sha})
    alternate["release"].update(selectionSha256=digest(alt_selection), manifestSha256=manifest_sha)
    replace(selection_path, alt_selection)
    replace(capsule_path, encode(alternate))
    rejected_node("independent Node capsule pin mismatch")
    replace(selection_path, selection_raw)
    replace(capsule_path, capsule)


def config_descriptor(stack, record):
    conf = stack.enter_context(tempfile.TemporaryFile())
    conf.write(encode(record))
    conf.flush()
    config = os.open(f"/proc/self/fd/{conf.fileno()}", os.O_RDONLY | os.O_CLOEXEC)
    stack.callback(os.close, config)
    return config


def reject_donor_inputs(source, record):
    for altered, message in (
        ({**record, "donor": {**record["donor"], "sha256": "e" * 64}}, b"independent sealed 0018 donor hash mismatch"),
        ({**record, "oldHead": {**record["oldHead"], "commitment": "e" * 64}}, b"independently confirmed 0018 head mismatch"),
    ):
        with ExitStack() as stack:
            config = config_descriptor(stack, altered)
            child, pipe, output = stack.enter_context(produce(coordinator=True, source=source, config=config))
            require(select.select([pipe], [], [], 20)[0] and not pipe.read(1), "altered donor reached E2 publication")
            child.wait(timeout=5)
            output.seek(0)
            require(child.returncode != 0 and message in output.read(), "wrong donor refusal")


def replacement_projection(records, top):
    mutated = (json.dumps(top, separators=(",", ":")) + "\n").encode("ascii")
    projection_sha = digest(mutated)
    new_pin = json.loads(records["projection_pin"])
    new_pin["projectionSha256"] = projection_sha
    pair = json.loads(records["declaration"])
    pair["projectionSha256"] = projection_sha
    return {"projection": mutated, "projection_pin": (json.dumps(new_pin, separators=(",", ":")) + "\n").encode("ascii"),
            "declaration": encode(pair), "declaration_pin": STAGE.declaration_pin(encode(pair))}


def negatives(records, projection):
    for name in SOURCES[:2]:
        module = TOOLS / name
        original = module.read_bytes()
        replace(module, original + b"\nraise RuntimeError('unverified code executed')\n")
        rejected("service module hash mismatch", before_db=True)
        replace(module, original)

    top = json.loads(records["projection"])
    top["planSha256"] = "e" * 64
    changed = replacement_projection(records, top)
    for name, raw in changed.items():
        replace(CONTROL / (name + ".json"), raw)
    rejected("service controls differ from independent credential", before_db=True)
    moved = json.loads(records["projection"])
    for role in ("source", "target"):
        moved[role]["file"]["path"] = moved[role]["file"]["path"].replace(str(BASE), "/tmp/moved-e2")
    moved_records = replacement_projection(records, moved)
    for name, raw in moved_records.items():
        replace(CONTROL / (name + ".json"), raw)
    root_pin = PIN.read_bytes()
    repinned = json.loads(root_pin)
    repinned["controls"].update({name: digest(raw) for name, raw in moved_records.items()})
    replace(PIN, encode(repinned))
    rejected("unexpected original paths", before_db=True)
    replace(PIN, root_pin)
    for name in moved_records:
        replace(CONTROL / (name + ".json"), records[name])

    target = Path(projection["target"]["file"]["path"])
    copy = AUTH / "replacement-candidate.sqlite"
    for uid, mode, reason in ((ID, 0o444, "original inode or stamp mismatch"),
                              (0, 0o444, "original inode or stamp mismatch"),
                              (ID, 0o600, "original requires a sealed read-only descriptor")):
        with overlay_for_refusal(target, copy, uid, mode):
            rejected(reason)


def main():
    require(sys.argv[1:] in ([], ["--node"], ["--live-pair"], ["--live-pair-extra-fd"]), "unknown service probe mode")
    node = sys.argv[1:] == ["--node"]
    extra_fd = sys.argv[1:] == ["--live-pair-extra-fd"]
    live_pair = extra_fd or sys.argv[1:] == ["--live-pair"]
    setup(node=node)
    with ExitStack() as stack:
        root, upstream, admin_output = stack.enter_context(produce())
        output = admin_output
        try:
            record = read_wire(upstream)
            donor = record["donor"]
            source = os.open(donor["path"], os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
            stack.callback(os.close, source)
            require(str(os.fstat(source).st_ino) == donor["ino"] and str(os.fstat(source).st_dev) == donor["dev"],
                    "root sealed 0018 donor drifted before transfer")
            reject_donor_inputs(source, record)
            config = config_descriptor(stack, record)
            child, pipe, output = stack.enter_context(produce(coordinator=True, source=source, config=config))
            records, projection = staged_input(pipe, node=node)
            copied = projection["source"]["file"]
            require(copied["sha256"] == donor["sha256"] and copied["size"] == donor["size"] and
                    (copied["dev"], copied["ino"]) != (donor["dev"], donor["ino"]) and copied["uid"] == str(ID),
                    "genuine F0 source is not the role-owned pre-F0 donor snapshot copy")
            require(projection["source"]["head"] == record["oldHead"], "F0 failed to preserve confirmed donor head")
            child.communicate(b"\n", timeout=12)
            require(child.returncode == 0, "coordinator F0 producer did not finish before the candidate unit")
            root.communicate(b"\n", timeout=12)
            require(root.returncode == 0, "root donor failed sealed identity reproof")
            legacy = ("posta-coordinator-supervisor.service", "posta-intake-coordinator.service", "posta-application.service",
                      "posta-authority-v2-dispatch.service", "posta-witness-observe.service")
            require(all(run("systemctl", "show", "--property=MainPID", "--value", unit).stdout.strip() == "0"
                        for unit in legacy), "ordinary coordinator composition started")
            if live_pair:
                spec = importlib.util.spec_from_file_location("posta_live_pair_proof", Path(__file__).with_name(
                    "probe-operational-closed-e2-live-pair.py"))
                proof = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(proof)
                if extra_fd:
                    proof.verify_extra_fd(records, projection)
                else:
                    proof.verify(records, projection)
                return
            if node:
                result = verify_node(node_report(), projection)
                run("systemctl", "stop", NODE_UNIT)
                node_negatives()
                final = verify_node(node_report(), projection)
                run("systemctl", "stop", NODE_UNIT)
                require(final["source"] == result["source"] and final["target"] == result["target"],
                        "selected Node negatives changed the originals")
                print(json.dumps({**result, "unit": NODE_UNIT, "installedCoordinator": False,
                                  "mutatedArtifactsAndAlternateCapsuleRefusedBeforeOpen": True,
                                  "producersExitedBeforeUnit": True}, sort_keys=True))
                return
            code, result = invoke()
            require(code == 0, f"candidate pre-open failed: {result}")
            verify_service(result, projection)
            negatives(records, projection)
            code, final = invoke()
            require(code == 0 and final["originals"] == result["originals"], "candidate changed either final E2 seal")
            print(json.dumps({**result, "unit": UNIT, "capsZero": True, "coordinatorOwnedFromCreation": True,
                              "moduleAndResignedControlsRefusedBeforeOpen": True, "copyOwnerAndModeRefused": True,
                              "movedPathRefusedEvenWithMatchingPins": True,
                              "sourceAndTargetSealsUnchanged": True, "installedCoordinator": False,
                              "alteredDonorBytesAndHeadRefused": True, "producersExitedBeforeUnit": True,
                              "preF0DonorCopy": {"sha256": donor["sha256"], "oldHead": record["oldHead"],
                                  "donor": {key: donor[key] for key in ("dev", "ino", "uid")},
                                  "source": {key: copied[key] for key in ("dev", "ino", "uid")}}},
                             sort_keys=True))
        except BaseException:
            output.seek(0)
            print(output.read().decode(errors="replace"), file=sys.stderr)
            raise


if __name__ == "__main__":
    main()
