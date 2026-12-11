"""Offline declaration verifier. Its two pins come from trusted fixture inputs."""

import hashlib
import json
import re


DECLARATION = "POSTA_MAIN_RECEIPT_CLOSED_PAIR_V1"
DECLARATION_PIN = "POSTA_MAIN_RECEIPT_CLOSED_PAIR_PIN_V1"
PROJECTION_PIN = "POSTA_MAIN_RECEIPT_CLOSED_PROJECTION_PIN_V1"
PROFILE = "RoleProfileV2"
POLICY_PATH = "/opt/posta-supervisor/lib/posta-role-policy-v2.json"
_HASH = re.compile(r"[0-9a-f]{64}")
_ROLES = {
    "application": ("POSTA_APPLICATION", "operational-application",
                    "posta-application.service", "posta-operational-application-openat.py"),
    "coordinator": ("POSTA_INTAKE_COORDINATOR", "operational-intake-coordinator",
                    "posta-intake-coordinator.service", "posta-intake-coordinator-openat.py"),
}
_ARTIFACTS = {
    "app/intake-bootstrap.mjs": ("0444", 64 * 1024),
    "app/intake-coordinator-context.mjs": ("0444", 32 * 1024 * 1024),
    "app/intake-loader.mjs": ("0444", 64 * 1024),
    "bin/node": ("0555", 256 * 1024 * 1024),
}
_POLICY_UNITS = {
    "posta-application.service", "posta-intake-coordinator.service", "posta-witness-observe.service",
    "posta-witness-egress-main.service", "posta-witness-egress-dlq.service",
}
_PYTHON = "/usr/bin/python3"
_COMMANDS = ("ExecStart", "ExecCondition", "ExecStartPre", "ExecStartPost",
             "ExecReload", "ExecStop", "ExecStopPost")


def _require(condition):
    if not condition:
        raise ValueError("offline CLOSED E2 pair unavailable")


def _unique_pairs(pairs):
    result = dict(pairs)
    _require(len(result) == len(pairs))
    return result


def _parse(raw, limit, *, sort_keys=True):
    _require(type(raw) is bytes and 0 < len(raw) <= limit)
    try:
        value = json.loads(raw.decode("ascii"), object_pairs_hook=_unique_pairs)
        canonical = (json.dumps(value, sort_keys=sort_keys, separators=(",", ":"),
                                allow_nan=False) + "\n").encode("ascii")
    except (UnicodeError, ValueError, RecursionError):
        raise ValueError("offline CLOSED E2 pair unavailable") from None
    _require(type(value) is dict and raw == canonical)
    return value


def _fields(value, *keys):
    _require(type(value) is dict and value.keys() == set(keys))


def _integer(value, expected):
    return type(value) is int and value == expected


def _digest(raw):
    return hashlib.sha256(raw).hexdigest()


def _hash(value):
    _require(type(value) is str and _HASH.fullmatch(value))
    return value


def _pin(raw, protocol, digest_field, *, sort_keys=True):
    value = _parse(raw, 512, sort_keys=sort_keys)
    _fields(value, "protocol", "version", digest_field)
    if not sort_keys:
        _require(tuple(value) == ("protocol", "version", digest_field))
    _require(value["protocol"] == protocol and _integer(value["version"], 1))
    return _hash(value[digest_field])


def _release(role, pin, selection_raw, manifest_raw, policy, integrity):
    protocol, root, unit, launcher = _ROLES[role]
    launcher = "/opt/posta/libexec/" + launcher
    unit_path = "/etc/systemd/system/" + unit
    _fields(pin, "selectionSha256", "manifestSha256")
    selection = _parse(selection_raw, 4096)
    manifest = _parse(manifest_raw, 65536)
    _require(_digest(selection_raw) == _hash(pin["selectionSha256"]) and
             _digest(manifest_raw) == _hash(pin["manifestSha256"]))
    _fields(selection, "launcherSha256", "manifestSha256", "protocol", "pythonSha256",
            "releaseDir", "unitSha256", "version")
    _require(selection["protocol"] == protocol + "_RELEASE_SELECTION_V1" and
             _integer(selection["version"], 1) and selection["manifestSha256"] == pin["manifestSha256"] and
             selection["releaseDir"] == f"/opt/posta/releases/{root}/sha256-{pin['manifestSha256']}")
    _require(_hash(selection["launcherSha256"]) == policy["artifacts"].get(launcher) ==
             integrity["sources"].get(launcher) and
             _hash(selection["unitSha256"]) == policy["fragments"].get(unit) ==
             integrity["fragments"].get(unit_path) and unit in policy["units"])
    commands = policy["units"][unit]
    _fields(commands, *_COMMANDS)
    _require(commands["ExecStart"] == [{"path": _PYTHON, "argv": [_PYTHON, "-I", "-B", launcher],
                                       "ignoreFailure": False}] and
             commands["ExecStart"][0]["ignoreFailure"] is False and
             all(commands[name] == [] for name in _COMMANDS[1:]))

    _fields(manifest, "artifacts", "builderGid", "builderUid", "protocol",
            "requiredOwnerUid", "runtimeArchitecture", "runtimePlatform", "version")
    _require(manifest["protocol"] == protocol + "_RELEASE_V1" and _integer(manifest["version"], 1) and
             _integer(manifest["requiredOwnerUid"], 0) and manifest["runtimePlatform"] == "linux" and
             manifest["runtimeArchitecture"] in ("aarch64", "x86_64") and
             all(type(manifest[key]) is int and 0 < manifest[key] < 2**32
                 for key in ("builderUid", "builderGid")))
    artifacts = manifest["artifacts"]
    _fields(artifacts, *_ARTIFACTS)
    for name, (mode, limit) in _ARTIFACTS.items():
        artifact = artifacts[name]
        _fields(artifact, "mode", "sha256", "size")
        _require(artifact["mode"] == mode and type(artifact["size"]) is int and 0 < artifact["size"] <= limit)
        _hash(artifact["sha256"])
    return manifest["runtimeArchitecture"], _hash(selection["pythonSha256"])


def verify_closed_e2_pair_fixture(declaration, *, declaration_pin, projection_pin,
                                  application_selection, application_manifest,
                                  coordinator_selection, coordinator_manifest, role_policy, integrity_manifest):
    """Compare measured canonical records to pins. Never open a path or SQLite.

    The caller must supply the declaration and projection pins from separate
    trusted inputs. This function does not issue pins or attest their origin.
    """
    pair = _parse(declaration, 4096)
    _fields(pair, "protocol", "version", "mode", "projectionSha256", "application", "coordinator", "policy")
    pair_digest = _pin(declaration_pin, DECLARATION_PIN, "declarationSha256")
    projection_digest = _pin(projection_pin, PROJECTION_PIN, "projectionSha256", sort_keys=False)
    _require(pair["protocol"] == DECLARATION and _integer(pair["version"], 1) and pair["mode"] == "CLOSED" and
             _digest(declaration) == pair_digest and _hash(pair["projectionSha256"]) == projection_digest)

    policy_pin = pair["policy"]
    _fields(policy_pin, "profile", "version", "rolePolicySha256", "integrityManifestSha256")
    policy = _parse(role_policy, 65536)
    integrity = _parse(integrity_manifest, 65536)
    _fields(policy, "profile", "version", "units", "helpers", "artifacts", "fragments")
    _fields(integrity, "version", "profile", "policyVersion", "interpreter", "sources", "fragments", "rolePolicy")
    _require(policy_pin["profile"] == policy["profile"] == integrity["profile"] == PROFILE and
             all(_integer(value, 5) for value in (policy_pin["version"], policy["version"], integrity["policyVersion"])) and
             _integer(integrity["version"], 1) and
             _digest(role_policy) == _hash(policy_pin["rolePolicySha256"]) and
             _digest(integrity_manifest) == _hash(policy_pin["integrityManifestSha256"]) and
             integrity["rolePolicy"] == {"path": POLICY_PATH, "sha256": policy_pin["rolePolicySha256"]})
    _require(all(type(value) is dict for value in (policy["units"], policy["artifacts"], policy["fragments"],
                                                  integrity["sources"], integrity["fragments"])))
    _require(policy["units"].keys() == _POLICY_UNITS and
             type(policy["helpers"]) is dict and policy["helpers"].keys() == {"authority", "witness"})
    app_runtime = _release("application", pair["application"], application_selection, application_manifest, policy, integrity)
    main_runtime = _release("coordinator", pair["coordinator"], coordinator_selection, coordinator_manifest, policy, integrity)
    _fields(integrity["interpreter"], "path", "sha256")
    interpreter_path = integrity["interpreter"]["path"]
    _require(app_runtime == main_runtime and app_runtime[1] == _hash(integrity["interpreter"]["sha256"]) and
             type(interpreter_path) is str and re.fullmatch(r"/usr/bin/python3(?:\.[0-9]+)?", interpreter_path) and
             pair["application"]["selectionSha256"] != pair["coordinator"]["selectionSha256"] and
             pair["application"]["manifestSha256"] != pair["coordinator"]["manifestSha256"])
    return {"declarationSha256": pair_digest, "projectionSha256": projection_digest, "mode": "CLOSED",
            "profile": PROFILE, "policyVersion": 5, "fixtureOnly": True, "selectionActive": False,
            "authorityCurrent": False, "admission": False, "send": False, "productionReady": False}
