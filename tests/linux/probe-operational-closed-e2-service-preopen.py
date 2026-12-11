#!/usr/bin/python3
"""Provision genuine F0 as the coordinator UID and exercise the candidate unit."""

from contextlib import ExitStack, contextmanager
import importlib.util
import json
import os
from pathlib import Path
import select
import shutil
import subprocess
import sys
import tempfile


ROOT = Path("/workspace")
BASE = Path("/run/posta-closed-e2-service-originals")
CONTROL = Path("/run/posta-closed-e2-service-controls")
TOOLS = Path("/run/posta-closed-e2-service-tools")
AUTH = Path("/run/posta-closed-e2-service-authority")
PIN = AUTH / "posta-closed-e2-service-pin"
UNIT = "posta-intake-closed-e2-preopen.service"
ID = 23101
SOURCES = ("posta_main_receipt_closed_pair_fixture.py", "posta_main_receipt_closed_e2_openat_fixture.py",
           "posta-intake-closed-e2-preopen-service.py")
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


def setup():
    BASE.mkdir(mode=0o700)
    os.chown(BASE, ID, ID)
    AUTH.mkdir(mode=0o700)
    TOOLS.mkdir(mode=0o555)
    CONTROL.mkdir(mode=0o550)
    os.chown(CONTROL, 0, ID)
    for name in SOURCES:
        protected_file(TOOLS / name, (ROOT / "scripts" / name).read_bytes())
    unit_source = ROOT / "tests/fixtures/systemd" / UNIT
    protected_file(Path("/etc/systemd/system") / UNIT, unit_source.read_bytes(), 0o644)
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


def staged_input(pipe):
    wire = read_wire(pipe)
    projection_raw = wire["projection"].encode("ascii")
    records = STAGE.package_bound_records(projection_raw, wire["projectionPin"].encode("ascii"), wire["projectionSha256"])
    for name, value in records.items():
        protected_file(CONTROL / (name + ".json"), value)
    trust = {"protocol": "POSTA_CLOSED_E2_SERVICE_PREOPEN_PIN_V1", "version": 1,
             "modules": {name: digest((TOOLS / name).read_bytes()) for name in SOURCES},
             "controls": {name: digest(value) for name, value in records.items()}}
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
    setup()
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
            records, projection = staged_input(pipe)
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
