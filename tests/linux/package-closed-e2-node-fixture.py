"""Stage a Node22 denial-only bundle using the existing fixture packager."""

import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import hashlib


ROOT = Path("/workspace")
ROOT_RELEASE = Path("/opt/posta/releases/closed-e2-node-fixture")
TOOLS = Path("/run/posta-closed-e2-service-tools")
ENTRY = "posta-intake-closed-e2-preopen-service.py"
UNIT = Path("/etc/systemd/system/posta-intake-closed-e2-node.service")
BUILD = Path("/run/posta-closed-e2-node-build")
AUTHORITY = Path("/run/posta-closed-e2-service-authority")
BUILDER = 23001

# The mandatory probes are prepended at load time to the verified FD20 source.
# They therefore execute with the same virtual parent and loader as the real
# entry, without relaxing the ordinary bundle's prohibition on dynamic imports.
LOADER = b"""import{readFileSync}from'node:fs';
const ENTRY='posta:intake-entry';
const BOOT='posta:intake-bootstrap';
const BUILTINS=new Set(['node:fs','node:crypto','node:util']);
const deny=()=>{throw new Error('closed E2 module unavailable')};
export function resolve(name,context,next){
 if(name===ENTRY||name===BOOT)return{url:name,shortCircuit:true};
 if(BUILTINS.has(name)&&context.parentURL===ENTRY)return next(name,context);
 return deny();
}
const proof=`
if(typeof require!=='undefined'||['getBuiltinModule','binding','_linkedBinding','dlopen'].some(name=>{
 const descriptor=Object.getOwnPropertyDescriptor(process,name);
 return !descriptor||descriptor.value!==undefined||descriptor.configurable||descriptor.writable;
}))throw new Error('CLOSED E2 bootstrap unavailable');
for(const specifier of ['node:sqlite','sqlite','posta:intake-sqlite','node:module',
 'node:worker_threads','node:net','net','node:http','node:child_process','file:///not-a-module.node']){
 let refused=false;
 try{await import(specifier)}catch(error){
  if(error.message!=='closed E2 module unavailable')throw error;
  refused=true;
 }
 if(!refused)throw new Error('CLOSED E2 selected loader admitted a forbidden module');
}
console.log(JSON.stringify({protocol:'POSTA_CLOSED_E2_LOADER_DENIAL_V1',pid:process.pid,sqliteRefused:true}));
`;
export function load(url,context,next){
 if(url===ENTRY)return{format:'module',shortCircuit:true,source:proof+'\\n'+readFileSync('/proc/self/fd/20','utf8')};
 if(url===BOOT)return{format:'module',shortCircuit:true,source:readFileSync('/proc/self/fd/22','utf8')};
 if(BUILTINS.has(url))return next(url,context);
 return deny();
}
"""


def installation(role=None):
    installer = ("install-operational-application-release.py" if role == "application"
                 else "install-intake-coordinator-release.py")
    spec = importlib.util.spec_from_file_location(
        "posta_candidate_fixture_install", ROOT / "scripts" / installer)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.INSTALL if role == "application" else module


def build_directory(role):
    return BUILD if role is None else BUILD.with_name("posta-closed-e2-paired-build-" + role)


def build_candidate(role=None, inspection=False):
    builder = installation(role).PACKAGER
    directory = build_directory(role)

    def closed_loader(builtins):
        builder._require(builtins == ("node:crypto", "node:fs", "node:util"))
        return LOADER

    if inspection and role == "coordinator":
        # The inspection bundle only receives a no-argument factory for the pinned read-only FD4.
        default_loader = builder._loader_source

        def inspection_loader(builtins):
            builder._require("node:sqlite" in builtins)
            source = default_loader(builtins)
            start = source.index(b"if(url===SQLITE)")
            end = source.index(b"\n", start)
            wrapper = ("import{DatabaseSync}from'node:sqlite';"
                       "export function openSelectedReadOnly(){return new DatabaseSync('/proc/self/fd/4',"
                       "{readOnly:true,allowExtension:false})}")
            return source[:start] + ("if(url===SQLITE)return{format:'module',shortCircuit:true,source:" +
                                    json.dumps(wrapper) + "};").encode("ascii") + source[end:]
        builder._loader_source = inspection_loader
    elif role != "application":
        builder.ALLOWED_BUILTINS = frozenset(("node:fs", "node:crypto", "node:util"))
        builder._loader_source = closed_loader
    return builder.build_candidate_test_fixture(directory, directory / "node", directory / "entry.mjs",
                                                directory / "node-trust.json", BUILDER)


def stage(role=None, *, activated=False, inspection=False, revision=False):
    if revision and (role != "application" or not activated or inspection):
        raise RuntimeError("revision is an isolated application fixture only")
    release_root = ROOT_RELEASE if role is None else ROOT_RELEASE.with_name("closed-e2-paired-" + role)
    launcher = TOOLS / (ENTRY if role is None else "paired-" + role + ".py")
    unit = UNIT if role is None else UNIT.with_name("posta-closed-e2-paired-" + role + ".service")
    entry = ("posta-closed-e2-paired-application.mjs" if role == "application"
             else "posta-intake-closed-e2-node-service.mjs")
    selection_path = AUTHORITY / ("node-selection.json" if role is None else "paired-" + role + "-selection.json")
    if activated:
        if role not in ("coordinator", "application"):
            raise RuntimeError("activated role required")
        release_root = ROOT_RELEASE.with_name("activated-e2-" + role)
        launcher = TOOLS / ("activated-" + role + ".py")
        unit = UNIT.with_name("posta-activated-e2-" + role + ".service")
        selection_path = AUTHORITY / ("activated-" + role + "-selection.json")
        if role == "coordinator":
            entry = "posta-activated-e2-coordinator-fixture.mjs"
        if inspection:
            entry = "posta-selected-inspection-" + role + ".mjs"
        if revision:
            entry = "posta-selected-revision-application.mjs"
    directory = build_directory(role)
    directory.mkdir(mode=0o700)
    os.chown(directory, BUILDER, BUILDER)
    trust = Path("/etc/posta/intake/posta-node22-runtime-trust.json")
    for name, original, mode in (
        ("entry.mjs", ROOT / "scripts" / entry, 0o444),
        *([(name, ROOT / "scripts" / name, 0o444) for name in
           ("posta-activated-e2-adoption.mjs", "posta-activated-e2-boundary.mjs")]
          if activated and role == "coordinator" else []),
        ("posta-closed-e2-paired-observation.mjs", ROOT / "scripts/posta-closed-e2-paired-observation.mjs", 0o444),
        ("posta-closed-e2-topology.mjs", ROOT / "scripts/posta-closed-e2-topology.mjs", 0o444),
        ("node", Path("/fixture-deps/node"), 0o555),
        ("node-trust.json", trust, 0o444),
    ):
        target = directory / name
        shutil.copyfile(original, target)
        os.chown(target, BUILDER, BUILDER)
        target.chmod(mode)
    built = subprocess.run(["/usr/bin/setpriv", f"--reuid={BUILDER}", f"--regid={BUILDER}", "--clear-groups",
                            "--no-new-privs", "/usr/bin/python3", "-I", "-B", __file__,
                            "--build-inspection" if inspection else "--build", *([role] if role else [])],
                           env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "NODE_ENV": "test", "POSTA_TEST_SLICE": "1"},
                           capture_output=True, text=True, timeout=20)
    if built.returncode:
        raise RuntimeError(built.stderr)
    fact = json.loads(built.stdout)
    release_root.mkdir(mode=0o755)
    install = installation(role)
    layout = {"releases_root": release_root, "launcher": launcher, "unit": unit,
              "python": Path("/usr/bin/python3").resolve(), "selection": selection_path}
    installed = install._install(Path(fact["releaseDir"]), launcher, unit, layout, 0, True,
                                 {"uid": BUILDER, "gid": BUILDER})
    selection = layout["selection"].read_bytes()
    manifest = json.loads((Path(installed["releaseDir"]) / "release-manifest.json").read_bytes())
    node_sha = hashlib.sha256(Path("/fixture-deps/node").read_bytes()).hexdigest()
    if (manifest["artifacts"]["bin/node"]["sha256"] != node_sha or node_sha not in json.loads(trust.read_bytes())["sha256"] or
            hashlib.sha256(selection).hexdigest() != installed["selectionSha256"]):
        raise RuntimeError("installed Node selection provenance mismatch")
    return {"selection": selection, "manifestSha256": fact["manifestSha256"]}


if __name__ == "__main__":
    arguments = sys.argv[1:]
    role = arguments[-1] if arguments and arguments[-1] in ("application", "coordinator") else None
    if role:
        arguments.pop()
    if arguments in (["--build"], ["--build-inspection"]) and os.geteuid() == BUILDER:
        print(json.dumps(build_candidate(role, arguments == ["--build-inspection"]), sort_keys=True))
    elif arguments in ([], ["--activated"], ["--inspection"], ["--revision"]) and os.geteuid() == 0 and Path("/.dockerenv").exists():
        result = stage(role, activated=bool(arguments), inspection=arguments == ["--inspection"],
                       revision=arguments == ["--revision"])
        print(json.dumps({"selection": result["selection"].decode("ascii"),
                          "manifestSha256": result["manifestSha256"]}, sort_keys=True))
    else:
        raise RuntimeError("isolated candidate packaging required")
