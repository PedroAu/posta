#!/usr/bin/python3
"""Build the content-addressed application release using the Node 22 trust root.

The coordinator's release verifier and filesystem publication primitives are
reused in a private module instance. The application bundle has its own
protocol, paths and builtin policy because Express requires HTTP and CommonJS.
"""
import importlib.util
import json
import os
from pathlib import Path
import platform
import stat
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    'posta_application_release_primitives', ROOT / 'scripts/package-intake-coordinator-release.py'
)
BUILD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BUILD)

BUILD_ROOT = Path('/var/lib/posta-application-release-build')
BUILD.BUILD_ROOT = BUILD_ROOT
BUILD.SOURCE_NODE = BUILD_ROOT / 'inputs/node'
BUILD.SOURCE_BUNDLE = BUILD_ROOT / 'inputs/posta-operational-application.mjs'
BUILD.OUTPUT_ROOT = BUILD_ROOT / 'releases'
BUILD.BUILDER_IDENTITY = Path('/etc/posta/intake/posta-application-release-builder-identity.json')
BUILD.IDENTITY_PROTOCOL = 'POSTA_APPLICATION_RELEASE_BUILDER_IDENTITY_V1'
BUILD.LAUNCHER.RELEASE_PROTOCOL = 'POSTA_APPLICATION_RELEASE_V1'
BUILD.LAUNCHER.FIXTURE_RELEASE_PROTOCOL = 'POSTA_APPLICATION_RELEASE_FIXTURE_V1'

REQUIRE_BUILTINS = frozenset((
    'async_hooks', 'buffer', 'crypto', 'fs', 'node:buffer', 'node:crypto',
    'node:events', 'node:fs', 'node:http', 'node:net', 'node:path',
    'node:querystring', 'node:util', 'node:zlib', 'os', 'path', 'stream',
    'string_decoder', 'tty', 'url', 'util',
))
IMPORT_BUILTINS = frozenset(('node:buffer', 'node:crypto',
                             'node:fs', 'node:net', 'node:util'))
BUILD.ALLOWED_BUILTINS = REQUIRE_BUILTINS | IMPORT_BUILTINS


def _banner():
    return "import {requireBuiltin as require} from 'posta:application-require';\n"


def _external_imports(raw):
    try:
        meta = json.loads(raw.decode('utf8'), object_pairs_hook=BUILD._pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise BUILD._unavailable() from error
    BUILD._require(isinstance(meta, dict) and set(meta) == {'inputs', 'outputs'})
    BUILD._require(isinstance(meta['inputs'], dict) and isinstance(meta['outputs'], dict)
                   and len(meta['outputs']) == 1)
    BUILD._require(all(not name.startswith(('<data', 'data:', 'file:', 'http:', 'https:'))
                       for name in meta['inputs']))
    static = set()
    for name, record in tuple(meta['inputs'].items()) + tuple(meta['outputs'].items()):
        BUILD._require(isinstance(record, dict) and isinstance(record.get('imports', []), list))
        for item in record.get('imports', []):
            BUILD._require(isinstance(item, dict) and isinstance(item.get('path'), str)
                           and isinstance(item.get('kind'), str))
            BUILD._require(item['kind'] != 'dynamic-import')
            if item.get('external') is True:
                if item['path'] == '<runtime>' and name in meta['inputs']:
                    # Esbuild marks Express' dynamic view loader this way. The
                    # runtime require wrapper rejects all non-builtin names.
                    continue
                if item['kind'] == 'import-statement':
                    BUILD._require(item['path'] in IMPORT_BUILTINS)
                    static.add(item['path'])
                elif item['kind'] == 'require-call':
                    BUILD._require(item['path'] in REQUIRE_BUILTINS)
                else:
                    raise BUILD._unavailable()
    return tuple(sorted(static))


def _loader_source(imports):
    source = BUILD._loader_source(imports)
    allowed = json.dumps(sorted(REQUIRE_BUILTINS), separators=(',', ':'))
    require_module = (
        "import {createRequire} from 'node:module';\n"
        "const base=createRequire('/proc/self/fd/20');\n"
        f"const allowed=new Set({allowed});\n"
        "export function requireBuiltin(name){if(typeof name!=='string'||!allowed.has(name))"
        "throw new Error('application module unavailable');return base(name)}\n"
    )
    declaration = b"const ENTRY='posta:intake-entry';\n"
    BUILD._require(source.count(declaration) == 1)
    source = source.replace(declaration, declaration + b"const REQUIRE='posta:application-require';\n")
    resolve = b"if(specifier===ENTRY)return{url:ENTRY,shortCircuit:true};\n"
    BUILD._require(source.count(resolve) == 1)
    source = source.replace(resolve, resolve +
        b"if(specifier===REQUIRE&&context.parentURL===ENTRY)return{url:REQUIRE,shortCircuit:true};\n"
        b"if(specifier==='node:module'&&context.parentURL===REQUIRE)return nextResolve(specifier,context);\n")
    remove = (
        b"if(specifier==='node:sqlite'&&context.parentURL===ENTRY)return{url:SQLITE,shortCircuit:true};\n",
        b"if(specifier==='node:sqlite'&&context.parentURL===SQLITE)return nextResolve(specifier,context);\n",
    )
    for line in remove:
        BUILD._require(source.count(line) == 1)
        source = source.replace(line, b'')
    old = b"if(BUILTINS.has(url)||url==='node:sqlite')return nextLoad(url,context);"
    BUILD._require(source.count(old) == 1)
    source = source.replace(old, b"if(BUILTINS.has(url)||url==='node:module')return nextLoad(url,context);")
    require_load = ("if(url===REQUIRE)return{format:'module',shortCircuit:true,source:" +
                    json.dumps(require_module) + "};\n").encode('ascii')
    load = b"export async function load(url,context,nextLoad){\n"
    BUILD._require(source.count(load) == 1)
    source = source.replace(load, load + require_load)
    lines = source.splitlines(keepends=True)
    sqlite_lines = [line for line in lines if line.startswith(b'if(url===SQLITE)')]
    BUILD._require(len(sqlite_lines) == 1)
    source = b''.join(line for line in lines if not line.startswith(b'if(url===SQLITE)'))
    return source


def _bundle_entry(entry, expected_owner, workspace):
    entry, workspace = Path(entry), Path(workspace)
    before = entry.lstat()
    BUILD._require(stat.S_ISREG(before.st_mode) and before.st_uid == expected_owner
                   and before.st_nlink == 1 and not stat.S_IMODE(before.st_mode) & 0o022)
    BUILD._require(BUILD.ESBUILD.is_file() and workspace.is_dir() and not workspace.is_symlink())
    output = workspace / 'bundle.mjs'
    metafile = workspace / 'bundle-metafile.json'
    result = subprocess.run(
        [str(BUILD.ESBUILD), str(entry), '--bundle', '--platform=node', '--target=node22',
         '--format=esm', '--packages=bundle', '--legal-comments=none', '--minify-syntax',
         '--log-level=error', '--banner:js=' + _banner(),
         f'--metafile={metafile}', f'--outfile={output}'],
        cwd=ROOT, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        timeout=60, check=False, env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC',
                                      'NODE_PATH': str(ROOT / 'node_modules')},
    )
    BUILD._require(result.returncode == 0 and result.stdout == b'' and result.stderr == b'')
    bundle = BUILD._read_regular(output, 32 * 1024 * 1024, (os.geteuid(),), (0o600, 0o644))
    meta = BUILD._read_regular(metafile, 4 * 1024 * 1024, (os.geteuid(),), (0o600, 0o644))
    BUILD._require(BUILD._same(before, entry.lstat()))
    imports = _external_imports(meta)
    return bundle, _loader_source(imports)


def _bootstrap_source():
    # The builder's closed probe has no FD7. Suppress its expected exception
    # after the loader marker, while normal runtime retains normal error handling.
    return (BUILD_ORIGINAL_BOOTSTRAP() +
            b"if(process.env.POSTA_INTAKE_LOADER_PROBE_FD){"
            b"process.on('uncaughtException',()=>process.exit(1));"
            b"process.on('unhandledRejection',()=>process.exit(1));}\n")


BUILD_ORIGINAL_BOOTSTRAP = BUILD._bootstrap_source
BUILD._bootstrap_source = _bootstrap_source
BUILD._bundle_entry = _bundle_entry


def build_candidate():
    if sys.platform != 'linux' or platform.machine() == '':
        raise BUILD._unavailable()
    return BUILD.build_candidate()


if __name__ == '__main__':
    if len(sys.argv) != 1:
        sys.exit(1)
    try:
        print(json.dumps(build_candidate(), sort_keys=True, separators=(',', ':')))
    except BaseException:
        sys.exit(1)
