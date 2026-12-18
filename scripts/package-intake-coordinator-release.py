#!/usr/bin/python3
"""Build a CLOSED, content-addressed intake coordinator release candidate."""

import hashlib
import importlib.util
import json
import os
import ctypes
import fcntl
from pathlib import Path
import platform
import re
import shutil
import stat
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
LAUNCHER_PATH = ROOT / "scripts" / "posta_intake_coordinator_openat.py"
SPEC = importlib.util.spec_from_file_location("posta_intake_launcher_schema", LAUNCHER_PATH)
LAUNCHER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(LAUNCHER)
# Lote E7: the source commit rides inside the measured bootstrap artifact.
STAMP_SPEC = importlib.util.spec_from_file_location("posta_source_stamp", ROOT / "scripts" / "posta_source_stamp.py")
SOURCE_STAMP = importlib.util.module_from_spec(STAMP_SPEC)
STAMP_SPEC.loader.exec_module(SOURCE_STAMP)

BUILD_ROOT = Path("/var/lib/posta-intake-release-build")
SOURCE_NODE = BUILD_ROOT / "inputs/node"
SOURCE_BUNDLE = BUILD_ROOT / "inputs/intake-coordinator-context.mjs"
OUTPUT_ROOT = BUILD_ROOT / "releases"
ESBUILD = ROOT / "node_modules" / "esbuild" / "bin" / "esbuild"
NODE_TRUST = Path("/etc/posta/intake/posta-node22-runtime-trust.json")
BUILDER_IDENTITY = Path("/etc/posta/intake/posta-intake-release-builder-identity.json")
TRUST_PROTOCOL = "POSTA_INTAKE_NODE22_RUNTIME_TRUST_V1"
IDENTITY_PROTOCOL = "POSTA_INTAKE_RELEASE_BUILDER_IDENTITY_V1"
RELEASE_PREFIX = "sha256-"
MANIFEST = "release-manifest.json"
RENAME_NOREPLACE = 1
RUNTIME_MARKER = b"POSTA_INTAKE_BUNDLE_LOADED_V1\n"
ALLOWED_BUILTINS = frozenset(("node:crypto", "node:fs", "node:path", "node:sqlite", "node:util"))
FORBIDDEN_IDENTIFIERS = frozenset((
    "eval", "Function", "AsyncFunction", "GeneratorFunction", "WebAssembly",
    "getBuiltinModule", "createRequire", "require", "constructor", "binding",
    "_linkedBinding", "dlopen", "loadExtension", "allowExtension",
))
FORBIDDEN_STRING_NAMES = FORBIDDEN_IDENTIFIERS - {"binding", "_linkedBinding", "dlopen"}
CAPABILITY_FIELDS = ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")
STABLE = ("st_dev", "st_ino", "st_uid", "st_gid", "st_mode", "st_nlink", "st_size", "st_mtime_ns", "st_ctime_ns")


def _unavailable():
    return RuntimeError("intake coordinator release unavailable")


def _require(value):
    if not value:
        raise _unavailable()


def _sha256(value):
    return hashlib.sha256(value).hexdigest()


def _canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def _pairs(items):
    result = {}
    for key, value in items:
        _require(key not in result)
        result[key] = value
    return result


def _strict_json(value):
    try:
        parsed = json.loads(value.decode("ascii"), object_pairs_hook=_pairs)
    except Exception as error:
        raise _unavailable() from error
    _require(_canonical(parsed) == value)
    return parsed


def _read_regular(path, limit, owners, modes):
    path = Path(path)
    before = path.lstat()
    _require(
        stat.S_ISREG(before.st_mode)
        and before.st_uid in owners
        and before.st_nlink == 1
        and stat.S_IMODE(before.st_mode) in modes
        and 0 < before.st_size <= limit
    )
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        opened = os.fstat(fd)
        _require((opened.st_dev, opened.st_ino) == (before.st_dev, before.st_ino))
        value = b""
        while len(value) < opened.st_size:
            chunk = os.read(fd, opened.st_size - len(value))
            _require(chunk)
            value += chunk
        after = os.fstat(fd)
        _require(
            (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns)
            == (opened.st_dev, opened.st_ino, opened.st_size, opened.st_mtime_ns, opened.st_ctime_ns)
        )
        return value
    finally:
        os.close(fd)


def _read_regular_at(parent_fd, name, limit, owners, modes):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent_fd)
    try:
        before = os.fstat(fd)
        _require(
            stat.S_ISREG(before.st_mode)
            and before.st_uid in owners
            and before.st_nlink == 1
            and stat.S_IMODE(before.st_mode) in modes
            and 0 < before.st_size <= limit
        )
        value = b""
        while len(value) < before.st_size:
            chunk = os.read(fd, before.st_size - len(value))
            _require(chunk)
            value += chunk
        after = os.fstat(fd)
        edge = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
        _require(_same(before, after) and _same(after, edge))
        return value
    finally:
        os.close(fd)


def _strict_trust(value):
    parsed = _strict_json(value)
    _require(
        tuple(parsed) == ("major", "protocol", "sha256", "version")
        and parsed["version"] == 1
        and parsed["protocol"] == TRUST_PROTOCOL
        and parsed["major"] == 22
        and isinstance(parsed["sha256"], list)
        and parsed["sha256"] == sorted(set(parsed["sha256"]))
        and 0 < len(parsed["sha256"]) <= 32
        and all(isinstance(item, str) and LAUNCHER.HASH.fullmatch(item) for item in parsed["sha256"])
    )
    return parsed


def _strict_identity(value):
    parsed = _strict_json(value)
    _require(
        tuple(parsed) == ("gid", "groups", "protocol", "uid", "version")
        and parsed["version"] == 1
        and parsed["protocol"] == IDENTITY_PROTOCOL
        and isinstance(parsed["uid"], int)
        and isinstance(parsed["gid"], int)
        and parsed["uid"] > 0
        and parsed["gid"] > 0
        and isinstance(parsed["groups"], list)
        and parsed["groups"] == sorted(set(parsed["groups"]))
        and 0 < len(parsed["groups"]) <= 32
        and all(isinstance(item, int) and item > 0 for item in parsed["groups"])
    )
    return parsed


def _same(left, right):
    return all(getattr(left, field) == getattr(right, field) for field in STABLE)


def _parse_linux_status(value):
    try:
        text = value.decode("ascii")
    except UnicodeDecodeError as error:
        raise _unavailable() from error
    fields = {}
    wanted = {"Uid", "Gid", "Groups", "NoNewPrivs", *CAPABILITY_FIELDS}
    for line in text.splitlines():
        if ":" not in line:
            continue
        name, item = line.split(":", 1)
        if name in wanted:
            _require(name not in fields)
            fields[name] = item.strip()
    _require(set(fields) == wanted)
    try:
        uids = tuple(int(item, 10) for item in fields["Uid"].split())
        gids = tuple(int(item, 10) for item in fields["Gid"].split())
        groups = tuple(int(item, 10) for item in fields["Groups"].split())
        capabilities = tuple(int(fields[name], 16) for name in CAPABILITY_FIELDS)
        no_new_privileges = int(fields["NoNewPrivs"], 10)
    except ValueError as error:
        raise _unavailable() from error
    _require(len(uids) == 4 and len(gids) == 4)
    return uids, gids, groups, capabilities, no_new_privileges


def _validate_linux_build_status(value, identity):
    uids, gids, groups, capabilities, no_new_privileges = _parse_linux_status(value)
    _require(
        uids == (identity["uid"],) * 4
        and gids == (identity["gid"],) * 4
        and tuple(sorted(groups)) == tuple(identity["groups"])
        and not any(capabilities)
        and no_new_privileges == 1
    )


def _assert_production_build_context(identity):
    _require(
        sys.platform == "linux"
        and os.getuid() == identity["uid"]
        and os.geteuid() == identity["uid"]
        and os.getgid() == identity["gid"]
        and os.getegid() == identity["gid"]
        and tuple(sorted(os.getgroups())) == tuple(identity["groups"])
    )
    fd = os.open("/proc/self/status", os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        value = b""
        while len(value) <= 65_536:
            chunk = os.read(fd, 65_537 - len(value))
            if not chunk:
                break
            value += chunk
        _require(0 < len(value) <= 65_536)
        _validate_linux_build_status(value, identity)
    finally:
        os.close(fd)


def _open_parent_chain(path, final_owners):
    path = Path(path)
    _require(path.is_absolute() and path.name and "\x00" not in str(path))
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        _require(info.st_uid == 0 and not stat.S_IMODE(info.st_mode) & 0o022)
        for part in path.parent.parts[1:]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
            child_info = os.fstat(child)
            _require(
                stat.S_ISDIR(child_info.st_mode)
                and child_info.st_uid in ({0} | set(final_owners))
                and not stat.S_IMODE(child_info.st_mode) & 0o022
            )
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def _read_fixed_root_owned(path, limit, modes, parser):
    parent_fd = _open_parent_chain(path, (0,))
    fd = None
    try:
        fd = os.open(Path(path).name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent_fd)
        before = os.fstat(fd)
        _require(stat.S_ISREG(before.st_mode) and before.st_uid == 0 and before.st_nlink == 1 and stat.S_IMODE(before.st_mode) in modes and 0 < before.st_size <= limit)
        value = b""
        while len(value) < before.st_size:
            chunk = os.read(fd, before.st_size - len(value))
            _require(chunk)
            value += chunk
        after = os.fstat(fd)
        edge = os.stat(Path(path).name, dir_fd=parent_fd, follow_symlinks=False)
        _require(_same(before, after) and _same(after, edge))
        return value, parser(value)
    finally:
        if fd is not None:
            os.close(fd)
        os.close(parent_fd)


def _sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _write_exclusive(path, value, mode):
    parent_fd = os.open(Path(path).parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    fd = None
    try:
        fd = os.open(Path(path).name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=parent_fd)
        offset = 0
        while offset < len(value):
            count = os.write(fd, value[offset:])
            _require(count > 0)
            offset += count
        os.fchmod(fd, mode)
        os.fsync(fd)
    finally:
        if fd is not None:
            os.close(fd)
        os.close(parent_fd)


def _remove_owned_temporary(path):
    if path is None or not path.exists():
        return
    for directory in (path / "app", path / "bin", path):
        if directory.exists() and not directory.is_symlink():
            os.chmod(directory, 0o700)
    shutil.rmtree(path)


def _strict_esbuild_metafile(value):
    try:
        parsed = json.loads(value.decode("utf-8"), object_pairs_hook=_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise _unavailable() from error
    _require(isinstance(parsed, dict) and set(parsed) == {"inputs", "outputs"})
    _require(isinstance(parsed["inputs"], dict) and isinstance(parsed["outputs"], dict) and len(parsed["outputs"]) == 1)
    _require(all(not re.match(r"^(?:data|file|https?):", name) and not name.startswith("<data") for name in parsed["inputs"]))
    records = tuple(parsed["inputs"].values()) + tuple(parsed["outputs"].values())
    external = set()
    for record in records:
        _require(isinstance(record, dict))
        imports = record.get("imports", [])
        _require(isinstance(imports, list))
        for item in imports:
            _require(isinstance(item, dict) and isinstance(item.get("path"), str) and isinstance(item.get("kind"), str))
            if item.get("external") is True:
                _require(item.get("kind") == "import-statement" and item["path"] in ALLOWED_BUILTINS)
                external.add(item["path"])
    return parsed, tuple(sorted(external))


def _javascript_policy_tokens(value):
    try:
        source = value.decode("utf-8")
    except UnicodeDecodeError as error:
        raise _unavailable() from error
    tokens = []
    index = 0
    length = len(source)
    while index < length:
        char = source[index]
        if char.isspace():
            index += 1
            continue
        if source.startswith("//", index):
            end = source.find("\n", index + 2)
            index = length if end < 0 else end + 1
            continue
        if source.startswith("/*", index):
            end = source.find("*/", index + 2)
            _require(end >= 0)
            index = end + 2
            continue
        if char in ("'", '"', "`"):
            quote = char
            start = index
            index += 1
            escaped = False
            while index < length:
                current = source[index]
                if escaped:
                    escaped = False
                    index += 1
                    continue
                if current == "\\":
                    escaped = True
                    index += 1
                    continue
                if current == quote:
                    index += 1
                    break
                index += 1
            else:
                raise _unavailable()
            raw = source[start:index]
            tokens.append(("string", raw))
            continue
        if char.isalpha() or char in "_$":
            start = index
            index += 1
            while index < length and (source[index].isalnum() or source[index] in "_$"):
                index += 1
            tokens.append(("identifier", source[start:index]))
            continue
        tokens.append(("punct", char))
        index += 1
    return tuple(tokens)


def _strict_source_policy(bundle_bytes):
    tokens = _javascript_policy_tokens(bundle_bytes)
    for kind, value in tokens:
        if kind == "identifier":
            _require(value not in FORBIDDEN_IDENTIFIERS)
        elif kind == "string":
            _require(not any(re.search(rf"\b{re.escape(name)}\b", value) for name in FORBIDDEN_STRING_NAMES))
            if value.startswith("`") and "${" in value:
                compact = re.sub(r"[^A-Za-z_]", "", value)
                _require(not any(name in compact for name in FORBIDDEN_STRING_NAMES | {"import"}))
    for index, token in enumerate(tokens[:-1]):
        if token == ("identifier", "import") and tokens[index + 1] == ("punct", "("):
            raise _unavailable()
        if token in (("identifier", "process"), ("identifier", "globalThis"), ("identifier", "module")) and tokens[index + 1] == ("punct", "["):
            raise _unavailable()
    return None


def _loader_source(builtins):
    _require(tuple(builtins) == tuple(sorted(set(builtins))) and set(builtins).issubset(ALLOWED_BUILTINS))
    allowed = json.dumps(list(builtins), separators=(",", ":"))
    return (
        "import{readFileSync,writeSync}from'node:fs';\n"
        "const ENTRY='posta:intake-entry';\n"
        "const BOOT='posta:intake-bootstrap';\n"
        "const FDROOT=process.platform==='linux'?'/proc/self/fd':'/dev/fd';\n"
        "const SQLITE='posta:intake-sqlite';\n"
        "const MARKER='POSTA_INTAKE_BUNDLE_LOADED_V1\\n';\n"
        f"const BUILTINS=new Set({allowed});\n"
        "export async function resolve(specifier,context,nextResolve){\n"
        "if(specifier===ENTRY)return{url:ENTRY,shortCircuit:true};\n"
        "if(specifier===BOOT)return{url:BOOT,shortCircuit:true};\n"
        "if(specifier==='node:fs'&&(context.parentURL==='file:///proc/self/fd/21'||context.parentURL==='file:///dev/fd/21'))return nextResolve(specifier,context);\n"
        "if(specifier==='node:sqlite'&&context.parentURL===ENTRY)return{url:SQLITE,shortCircuit:true};\n"
        "if(specifier==='node:sqlite'&&context.parentURL===SQLITE)return nextResolve(specifier,context);\n"
        "if(BUILTINS.has(specifier)&&context.parentURL===ENTRY)return nextResolve(specifier,context);\n"
        "throw new Error('intake module unavailable');}\n"
        "export async function load(url,context,nextLoad){\n"
        "if(url===ENTRY){const source=readFileSync(FDROOT+'/20','utf8');const fd=process.env.POSTA_INTAKE_LOADER_PROBE_FD;if(fd!==undefined){if(!/^(?:[3-9]|[1-9][0-9]{1,2})$/.test(fd))throw new Error('intake probe unavailable');writeSync(Number(fd),MARKER);delete process.env.POSTA_INTAKE_LOADER_PROBE_FD;}return{format:'module',shortCircuit:true,source};}\n"
        "if(url===BOOT)return{format:'module',shortCircuit:true,source:readFileSync(FDROOT+'/22','utf8')};\n"
        "if(BUILTINS.has(url)||url==='node:sqlite')return nextLoad(url,context);\n"
        "if(url===SQLITE)return{format:'module',shortCircuit:true,source:\"import{DatabaseSync as RealDatabaseSync}from'node:sqlite';export class DatabaseSync extends RealDatabaseSync{constructor(location,options={}){if(options===null||Array.isArray(options)||typeof options!=='object')throw new Error('sqlite options unavailable');super(location,{...options,allowExtension:false})}loadExtension(){throw new Error('sqlite extension unavailable')}enableLoadExtension(){throw new Error('sqlite extension unavailable')}}\"};\n"
        "throw new Error('intake module unavailable');}\n"
    ).encode("ascii")


def _bootstrap_source():
    return (
        "const names=['dlopen','getBuiltinModule','binding','_linkedBinding'];\n"
        "for(const name of names)Object.defineProperty(process,name,{value:undefined,writable:false,configurable:false,enumerable:false});\n"
        "for(const name of names)if(process[name]!==undefined)throw new Error('intake bootstrap unavailable');\n"
    ).encode("ascii")


def _assert_self_contained_bundle(bundle_bytes, metafile_bytes):
    _metadata, builtins = _strict_esbuild_metafile(metafile_bytes)
    _strict_source_policy(bundle_bytes)
    return builtins


def _bundle_entry(entry, expected_owner, workspace):
    entry = Path(entry)
    workspace = Path(workspace)
    _require(ESBUILD.is_file() and workspace.is_dir() and not workspace.is_symlink())
    entry_before = entry.lstat()
    _require(stat.S_ISREG(entry_before.st_mode) and entry_before.st_uid == expected_owner and entry_before.st_nlink == 1)
    entry_bytes = _read_regular(entry, LAUNCHER.ARTIFACTS["app/intake-coordinator-context.mjs"][1], (expected_owner,), (0o444,))
    _strict_source_policy(entry_bytes)
    output = workspace / "bundle.mjs"
    metafile = workspace / "bundle-metafile.json"
    result = subprocess.run(
        [
            str(ESBUILD), str(entry), "--bundle", "--platform=node", "--target=node22",
            "--format=esm", "--packages=bundle", "--legal-comments=none",
            "--minify-syntax", "--log-level=error", f"--metafile={metafile}", f"--outfile={output}",
        ],
        cwd=ROOT,
        check=False,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=60,
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "TZ": "UTC"},
    )
    _require(result.returncode == 0 and result.stdout == b"" and result.stderr == b"")
    bundle_bytes = _read_regular(output, LAUNCHER.ARTIFACTS["app/intake-coordinator-context.mjs"][1], (os.geteuid(),), (0o600, 0o644))
    metafile_bytes = _read_regular(metafile, 4 * 1024 * 1024, (os.geteuid(),), (0o600, 0o644))
    entry_after = entry.lstat()
    _require(_same(entry_before, entry_after))
    builtins = _assert_self_contained_bundle(bundle_bytes, metafile_bytes)
    return bundle_bytes, _loader_source(builtins)


def _run_closed_fd_runtime(node_path, bundle_path, loader_path, bootstrap_path):
    prefix = "/proc/self/fd" if sys.platform == "linux" else "/dev/fd"
    source_fds = [os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC) for path in (bundle_path, loader_path, bootstrap_path)]
    probe_read, probe_write = os.pipe()
    passed = []
    process = None
    try:
        passed = [fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 64) for fd in (*source_fds, probe_write)]
        environment = {
            "PATH": "/usr/bin:/bin", "LC_ALL": "C", "TZ": "UTC",
            "NODE_ENV": "production", "NODE_NO_WARNINGS": "1",
            "POSTA_INTAKE_LOADER_PROBE_FD": str(passed[-1]),
        }
        helper = (
            "import base64,os,sys\n"
            "node,prefix=sys.argv[1:3]\n"
            "sources=tuple(int(value) for value in sys.argv[3:6])\n"
            "for source,target in zip(sources,(20,21,22)):os.dup2(source,target,inheritable=True)\n"
            "for source in sources:\n"
            "  if source not in (20,21,22):os.close(source)\n"
            "loader_size=os.fstat(21).st_size\n"
            "if not 0 < loader_size <= 65536:raise RuntimeError('loader unavailable')\n"
            "loader_bytes=os.pread(21,loader_size,0)\n"
            "if len(loader_bytes)!=loader_size:raise RuntimeError('loader unavailable')\n"
            "loader_url='data:text/javascript;base64,'+base64.b64encode(loader_bytes).decode('ascii')\n"
            "arguments=(node,'--no-addons','--permission','--allow-worker',f'--allow-fs-read={prefix}/20',f'--allow-fs-read={prefix}/21',f'--allow-fs-read={prefix}/22',f'--experimental-loader={loader_url}','--import=posta:intake-bootstrap','--input-type=module','--eval=import \\\'posta:intake-entry\\\';')\n"
            "os.execve(node,arguments,os.environ)\n"
        )
        process = subprocess.Popen(
            [sys.executable, "-I", "-c", helper, str(node_path), prefix, *(str(fd) for fd in passed[:3])],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=environment, pass_fds=tuple(passed),
        )
        for fd in passed:
            os.close(fd)
        passed = []
        os.close(probe_write)
        probe_write = None
        try:
            stdout, stderr = process.communicate(timeout=15)
        except subprocess.TimeoutExpired as error:
            process.kill()
            process.communicate()
            raise _unavailable() from error
        marker = b""
        while len(marker) <= len(RUNTIME_MARKER):
            chunk = os.read(probe_read, len(RUNTIME_MARKER) + 1 - len(marker))
            if not chunk:
                break
            marker += chunk
        _require(process.returncode == 1 and stdout == b"" and stderr == b"" and marker == RUNTIME_MARKER)
    finally:
        for fd in passed:
            try: os.close(fd)
            except OSError: pass
        for fd in source_fds:
            try: os.close(fd)
            except OSError: pass
        if probe_write is not None:
            try: os.close(probe_write)
            except OSError: pass
        try: os.close(probe_read)
        except OSError: pass


def _validate_node22_runtime(node_path, node_bytes, bundle_path, bundle_bytes, loader_path, loader_bytes, bootstrap_path, bootstrap_bytes):
    environment = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "TZ": "UTC", "NODE_ENV": "production", "NODE_NO_WARNINGS": "1"}

    def run(arguments, expected=0, output_limit=4096):
        result = subprocess.run(
            [str(node_path), *arguments], check=False, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15, env=environment,
        )
        _require(result.returncode == expected and len(result.stdout) <= output_limit and len(result.stderr) <= output_limit and result.stderr == b"")
        return result.stdout

    version = run(["--version"])
    match = re.fullmatch(rb"v(22\.[0-9]+\.[0-9]+)\n", version)
    _require(match is not None)
    versions = _strict_json(run(["--input-type=module", "--eval", "process.stdout.write(JSON.stringify({modules:process.versions.modules,node:process.versions.node})+'\\n')"]))
    _require(tuple(versions) == ("modules", "node") and versions["node"] == match.group(1).decode("ascii") and isinstance(versions["modules"], str) and versions["modules"].isdigit())
    _require(run(["--check", str(bundle_path)]) == b"")
    _run_closed_fd_runtime(node_path, bundle_path, loader_path, bootstrap_path)
    _require(_read_regular(node_path, LAUNCHER.ARTIFACTS["bin/node"][1], (os.geteuid(),), (0o555,)) == node_bytes)
    _require(_read_regular(bundle_path, LAUNCHER.ARTIFACTS["app/intake-coordinator-context.mjs"][1], (os.geteuid(),), (0o444,)) == bundle_bytes)
    _require(_read_regular(loader_path, LAUNCHER.ARTIFACTS["app/intake-loader.mjs"][1], (os.geteuid(),), (0o444,)) == loader_bytes)
    _require(_read_regular(bootstrap_path, LAUNCHER.ARTIFACTS["app/intake-bootstrap.mjs"][1], (os.geteuid(),), (0o444,)) == bootstrap_bytes)


def _rename_no_replace(source, destination, fixture_only):
    _require(source.parent == destination.parent)
    if fixture_only:
        _require(not destination.exists() and not destination.is_symlink())
        os.rename(source, destination)
        return
    _require(sys.platform == "linux")
    parent_fd = os.open(source.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        renameat2 = getattr(libc, "renameat2", None)
        _require(renameat2 is not None)
        result = renameat2(parent_fd, os.fsencode(source.name), parent_fd, os.fsencode(destination.name), RENAME_NOREPLACE)
        if result != 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error), str(destination))
    finally:
        os.close(parent_fd)


def _manifest(values, identity, fixture_only, runtime_platform, runtime_architecture):
    return {
        "version": 1,
        "protocol": LAUNCHER.FIXTURE_RELEASE_PROTOCOL if fixture_only else LAUNCHER.RELEASE_PROTOCOL,
        "requiredOwnerUid": 0,
        "runtimePlatform": runtime_platform.lower(),
        "runtimeArchitecture": runtime_architecture.lower(),
        "builderUid": identity["uid"],
        "builderGid": identity["gid"],
        "artifacts": {
            name: {"mode": f"{LAUNCHER.ARTIFACTS[name][0]:04o}", "sha256": _sha256(value), "size": len(value)}
            for name, value in sorted(values.items())
        },
    }


def _strict_manifest(value, fixture_only):
    parsed = _strict_json(value)
    _require(
        tuple(parsed) == ("artifacts", "builderGid", "builderUid", "protocol", "requiredOwnerUid", "runtimeArchitecture", "runtimePlatform", "version")
        and parsed["protocol"] == (LAUNCHER.FIXTURE_RELEASE_PROTOCOL if fixture_only else LAUNCHER.RELEASE_PROTOCOL)
        and parsed["version"] == 1
        and parsed["requiredOwnerUid"] == 0
        and isinstance(parsed["builderUid"], int)
        and isinstance(parsed["builderGid"], int)
        and parsed["builderUid"] > 0
        and parsed["builderGid"] > 0
        and tuple(parsed["artifacts"]) == tuple(sorted(LAUNCHER.ARTIFACTS))
    )
    for name, (mode, limit) in LAUNCHER.ARTIFACTS.items():
        artifact = parsed["artifacts"][name]
        _require(
            tuple(artifact) == ("mode", "sha256", "size")
            and artifact["mode"] == f"{mode:04o}"
            and LAUNCHER.HASH.fullmatch(artifact["sha256"])
            and 0 < artifact["size"] <= limit
        )
    return parsed


def verify_candidate(root, expected_owner, fixture_only, identity):
    root = Path(root)
    _require(root.is_absolute() and not root.is_symlink() and root.resolve() == root and re.fullmatch(r"sha256-[a-f0-9]{64}", root.name))
    parent_fd = _open_parent_chain(root, (expected_owner,))
    root_fd = None
    directories = []
    try:
        root_fd = os.open(root.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent_fd)
        info = os.fstat(root_fd)
        edge = os.stat(root.name, dir_fd=parent_fd, follow_symlinks=False)
        _require(_same(info, edge) and stat.S_ISDIR(info.st_mode) and info.st_uid == expected_owner and stat.S_IMODE(info.st_mode) == 0o555)
        _require(set(os.listdir(root_fd)) == {"app", "bin", MANIFEST})
        manifest_bytes = _read_regular_at(root_fd, MANIFEST, 65_536, (expected_owner,), (0o444,))
        manifest = _strict_manifest(manifest_bytes, fixture_only)
        launcher_manifest = LAUNCHER._strict_manifest(manifest_bytes, sys.platform if fixture_only else "linux", platform.machine(), fixture_only)
        _require(launcher_manifest == manifest and root.name == RELEASE_PREFIX + _sha256(manifest_bytes))
        _require(manifest["builderUid"] == identity["uid"] and manifest["builderGid"] == identity["gid"])
        for directory in ("app", "bin"):
            directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=root_fd)
            directories.append(directory_fd)
            directory_info = os.fstat(directory_fd)
            directory_edge = os.stat(directory, dir_fd=root_fd, follow_symlinks=False)
            _require(_same(directory_info, directory_edge) and directory_info.st_uid == expected_owner and stat.S_IMODE(directory_info.st_mode) == 0o555)
            _require(set(os.listdir(directory_fd)) == {Path(name).name for name in LAUNCHER.ARTIFACTS if Path(name).parent.name == directory})
        by_name = {"app": directories[0], "bin": directories[1]}
        for relative, (mode, limit) in LAUNCHER.ARTIFACTS.items():
            path = Path(relative)
            value = _read_regular_at(by_name[path.parent.name], path.name, limit, (expected_owner,), (mode,))
            expected = manifest["artifacts"][relative]
            _require(len(value) == expected["size"] and _sha256(value) == expected["sha256"])
        final_edge = os.stat(root.name, dir_fd=parent_fd, follow_symlinks=False)
        _require(_same(info, os.fstat(root_fd)) and _same(info, final_edge))
        return {"releaseDir": str(root), "releaseId": root.name, "manifestSha256": _sha256(manifest_bytes), "fixtureOnly": fixture_only}
    finally:
        for fd in directories:
            os.close(fd)
        if root_fd is not None:
            os.close(root_fd)
        os.close(parent_fd)


def _materialize_fixture_candidate(output_root, values, identity, runtime_platform, runtime_architecture, boundary=lambda _name: None):
    output_root = Path(output_root).resolve()
    info = output_root.lstat()
    _require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and not stat.S_IMODE(info.st_mode) & 0o022)
    manifest_bytes = _canonical(_manifest(values, identity, True, runtime_platform, runtime_architecture))
    destination = output_root / (RELEASE_PREFIX + _sha256(manifest_bytes))
    if destination.exists():
        return verify_candidate(destination, os.geteuid(), True, identity)
    temporary = Path(tempfile.mkdtemp(prefix=".posta-intake-release-", dir=output_root))
    try:
        for directory in ("app", "bin"):
            os.mkdir(temporary / directory, 0o700)
        boundary("directories-created")
        for relative, value in values.items():
            _write_exclusive(temporary / relative, value, LAUNCHER.ARTIFACTS[relative][0])
        _write_exclusive(temporary / MANIFEST, manifest_bytes, 0o444)
        boundary("artifacts-fsynced")
        for directory in ("app", "bin"):
            os.chmod(temporary / directory, 0o555)
            _sync_directory(temporary / directory)
        os.chmod(temporary, 0o555)
        _sync_directory(temporary)
        boundary("release-fsynced")
        _rename_no_replace(temporary, destination, True)
        temporary = None
        boundary("release-renamed-before-directory-fsync")
        _sync_directory(output_root)
        boundary("release-published")
        return verify_candidate(destination, os.geteuid(), True, identity)
    except BaseException:
        raise
    finally:
        _remove_owned_temporary(temporary)


def build_candidate():
    output_root = OUTPUT_ROOT
    node = SOURCE_NODE
    bundle = SOURCE_BUNDLE
    _identity_bytes, identity = _read_fixed_root_owned(BUILDER_IDENTITY, 4096, (0o444,), _strict_identity)
    _assert_production_build_context(identity)
    _trust_bytes, trust = _read_fixed_root_owned(NODE_TRUST, 65_536, (0o444,), _strict_trust)
    node_bytes = _read_regular(node, LAUNCHER.ARTIFACTS["bin/node"][1], (identity["uid"],), (0o555,))
    _require(_sha256(node_bytes) in trust["sha256"])
    output_root = Path(output_root)
    _require(output_root.is_absolute() and not output_root.is_symlink() and output_root.resolve() == output_root)
    workspace = Path(tempfile.mkdtemp(prefix=".posta-intake-bundle-", dir=output_root))
    try:
        bundle_bytes, loader_bytes = _bundle_entry(bundle, identity["uid"], workspace)
    finally:
        shutil.rmtree(workspace)
    # Production releases are always stamped; a dirty or non-git tree refuses.
    try:
        bootstrap_bytes = SOURCE_STAMP.stamp_bootstrap(_bootstrap_source(), SOURCE_STAMP.source_state(ROOT))
    except SOURCE_STAMP.StampError as error:
        raise _unavailable() from error
    values = {
        "bin/node": node_bytes,
        "app/intake-bootstrap.mjs": bootstrap_bytes,
        "app/intake-coordinator-context.mjs": bundle_bytes,
        "app/intake-loader.mjs": loader_bytes,
    }
    info = output_root.lstat()
    _require(stat.S_ISDIR(info.st_mode) and info.st_uid == identity["uid"] and not stat.S_IMODE(info.st_mode) & 0o022)
    manifest_bytes = _canonical(_manifest(values, identity, False, "linux", platform.machine()))
    destination = output_root / (RELEASE_PREFIX + _sha256(manifest_bytes))
    if destination.exists():
        return verify_candidate(destination, identity["uid"], False, identity)
    temporary = Path(tempfile.mkdtemp(prefix=".posta-intake-release-", dir=output_root))
    try:
        for directory in ("app", "bin"):
            os.mkdir(temporary / directory, 0o700)
        for relative, value in values.items():
            _write_exclusive(temporary / relative, value, LAUNCHER.ARTIFACTS[relative][0])
        _write_exclusive(temporary / MANIFEST, manifest_bytes, 0o444)
        _validate_node22_runtime(
            temporary / "bin/node", node_bytes,
            temporary / "app/intake-coordinator-context.mjs", bundle_bytes,
            temporary / "app/intake-loader.mjs", loader_bytes,
            temporary / "app/intake-bootstrap.mjs", bootstrap_bytes,
        )
        for directory in ("app", "bin"):
            os.chmod(temporary / directory, 0o555)
            _sync_directory(temporary / directory)
        os.chmod(temporary, 0o555)
        _sync_directory(temporary)
        _rename_no_replace(temporary, destination, False)
        temporary = None
        _sync_directory(output_root)
        return verify_candidate(destination, identity["uid"], False, identity)
    finally:
        _remove_owned_temporary(temporary)


def build_candidate_test_fixture(output_root, node, bundle, trust_path, expected_uid, boundary=lambda _name: None, source_stamp=None):
    _require(os.environ.get("NODE_ENV") == "test" and os.environ.get("POSTA_TEST_SLICE") == "1")
    identity = {"uid": os.geteuid(), "gid": os.getegid()}
    trust = _strict_trust(_read_regular(trust_path, 65_536, (expected_uid,), (0o444,)))
    node_bytes = _read_regular(node, LAUNCHER.ARTIFACTS["bin/node"][1], (expected_uid,), (0o555,))
    _require(_sha256(node_bytes) in trust["sha256"])
    workspace = Path(tempfile.mkdtemp(prefix=".posta-intake-fixture-bundle-", dir=output_root))
    try:
        bundle_bytes, loader_bytes = _bundle_entry(bundle, expected_uid, workspace)
    finally:
        shutil.rmtree(workspace)
    bootstrap_bytes = _bootstrap_source()
    if source_stamp is not None:
        bootstrap_bytes = SOURCE_STAMP.stamp_bootstrap(bootstrap_bytes, source_stamp)
    return _materialize_fixture_candidate(
        output_root,
        {
            "bin/node": node_bytes,
            "app/intake-bootstrap.mjs": bootstrap_bytes,
            "app/intake-coordinator-context.mjs": bundle_bytes,
            "app/intake-loader.mjs": loader_bytes,
        },
        identity, sys.platform, platform.machine(), boundary,
    )


if __name__ == "__main__":
    if len(sys.argv) != 1:
        sys.exit(1)
    try:
        print(json.dumps(build_candidate(), sort_keys=True, separators=(",", ":")))
    except BaseException:
        sys.exit(1)
