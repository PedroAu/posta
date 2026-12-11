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
const BUILTINS=new Set(['node:fs','node:crypto']);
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


def installation():
    spec = importlib.util.spec_from_file_location(
        "posta_candidate_fixture_install", ROOT / "scripts/install-intake-coordinator-release.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def build_candidate():
    builder = installation().PACKAGER
    builder.ALLOWED_BUILTINS = frozenset(("node:fs", "node:crypto"))

    def closed_loader(builtins):
        builder._require(builtins == ("node:crypto", "node:fs"))
        return LOADER

    builder._loader_source = closed_loader
    return builder.build_candidate_test_fixture(BUILD, BUILD / "node", BUILD / "entry.mjs",
                                                BUILD / "node-trust.json", BUILDER)


def stage():
    BUILD.mkdir(mode=0o700)
    os.chown(BUILD, BUILDER, BUILDER)
    trust = Path("/etc/posta/intake/posta-node22-runtime-trust.json")
    for name, original, mode in (
        ("entry.mjs", ROOT / "scripts/posta-intake-closed-e2-node-service.mjs", 0o444),
        ("node", Path("/fixture-deps/node"), 0o555),
        ("node-trust.json", trust, 0o444),
    ):
        target = BUILD / name
        shutil.copyfile(original, target)
        os.chown(target, BUILDER, BUILDER)
        target.chmod(mode)
    built = subprocess.run(["/usr/bin/setpriv", f"--reuid={BUILDER}", f"--regid={BUILDER}", "--clear-groups",
                            "--no-new-privs", "/usr/bin/python3", "-I", "-B", __file__, "--build"],
                           env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "NODE_ENV": "test", "POSTA_TEST_SLICE": "1"},
                           capture_output=True, text=True, timeout=20)
    if built.returncode:
        raise RuntimeError(built.stderr)
    fact = json.loads(built.stdout)
    ROOT_RELEASE.mkdir(mode=0o755)
    install = installation()
    layout = {"releases_root": ROOT_RELEASE, "launcher": TOOLS / ENTRY, "unit": UNIT,
              "python": Path("/usr/bin/python3").resolve(), "selection": AUTHORITY / "node-selection.json"}
    installed = install._install(Path(fact["releaseDir"]), TOOLS / ENTRY, UNIT, layout, 0, True,
                                 {"uid": BUILDER, "gid": BUILDER})
    selection = layout["selection"].read_bytes()
    manifest = json.loads((Path(installed["releaseDir"]) / "release-manifest.json").read_bytes())
    node_sha = hashlib.sha256(Path("/fixture-deps/node").read_bytes()).hexdigest()
    if (manifest["artifacts"]["bin/node"]["sha256"] != node_sha or node_sha not in json.loads(trust.read_bytes())["sha256"] or
            hashlib.sha256(selection).hexdigest() != installed["selectionSha256"]):
        raise RuntimeError("installed Node selection provenance mismatch")
    return {"selection": selection, "manifestSha256": fact["manifestSha256"]}


if __name__ == "__main__":
    if sys.argv[1:] == ["--build"] and os.geteuid() == BUILDER:
        print(json.dumps(build_candidate(), sort_keys=True))
    elif sys.argv[1:] == [] and os.geteuid() == 0 and Path("/.dockerenv").exists():
        result = stage()
        print(json.dumps({"selection": result["selection"].decode("ascii"),
                          "manifestSha256": result["manifestSha256"]}, sort_keys=True))
    else:
        raise RuntimeError("isolated candidate packaging required")
