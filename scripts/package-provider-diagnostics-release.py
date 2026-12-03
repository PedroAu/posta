#!/usr/bin/python3
"""Build a separate Node 22 release for read-only provider diagnostics."""
import importlib.util
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    'posta_diagnostics_application_packager', ROOT / 'scripts/package-operational-application-release.py'
)
APP = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(APP)
BUILD = APP.BUILD
BUILD_ROOT = Path('/var/lib/posta-provider-diagnostics-release-build')
BUILD.BUILD_ROOT = BUILD_ROOT
BUILD.SOURCE_NODE = BUILD_ROOT / 'inputs/node'
BUILD.SOURCE_BUNDLE = BUILD_ROOT / 'inputs/posta-operational-provider-diagnostics.mjs'
BUILD.OUTPUT_ROOT = BUILD_ROOT / 'releases'
BUILD.BUILDER_IDENTITY = Path('/etc/posta/intake/posta-provider-diagnostics-release-builder-identity.json')
BUILD.IDENTITY_PROTOCOL = 'POSTA_PROVIDER_DIAGNOSTICS_RELEASE_BUILDER_IDENTITY_V1'
BUILD.LAUNCHER.RELEASE_PROTOCOL = 'POSTA_PROVIDER_DIAGNOSTICS_RELEASE_V1'
BUILD.LAUNCHER.FIXTURE_RELEASE_PROTOCOL = 'POSTA_PROVIDER_DIAGNOSTICS_RELEASE_FIXTURE_V1'

# The SDK's Node build contains a process credential provider, even though the
# diagnostics entry supplies fixed temporary credentials. Node permission mode
# denies subprocess creation; this list only controls module resolution.
APP.REQUIRE_BUILTINS = frozenset((
    'node:child_process', 'node:crypto', 'node:fs', 'node:fs/promises',
    'node:http', 'node:http2', 'node:https', 'node:os', 'node:path',
    'node:stream', 'node:util',
))
APP.IMPORT_BUILTINS = frozenset((
    'node:async_hooks', 'node:crypto', 'node:fs', 'node:fs/promises',
    'node:http', 'node:net', 'node:os', 'node:path', 'node:process',
    'node:stream', 'node:util', 'node:zlib',
))
BUILD.ALLOWED_BUILTINS = APP.REQUIRE_BUILTINS | APP.IMPORT_BUILTINS


def _external_imports(raw):
    try:
        meta = json.loads(raw.decode('utf8'), object_pairs_hook=BUILD._pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise BUILD._unavailable() from error
    BUILD._require(isinstance(meta, dict) and set(meta) == {'inputs', 'outputs'}
                   and isinstance(meta['inputs'], dict) and isinstance(meta['outputs'], dict)
                   and len(meta['outputs']) == 1)
    BUILD._require(all(not name.startswith(('<data', 'data:', 'file:', 'http:', 'https:'))
                       for name in meta['inputs']))
    static = set()
    for source, record in tuple(meta['inputs'].items()) + tuple(meta['outputs'].items()):
        BUILD._require(isinstance(record, dict) and isinstance(record.get('imports', []), list))
        for item in record.get('imports', []):
            BUILD._require(isinstance(item, dict) and isinstance(item.get('path'), str)
                           and isinstance(item.get('kind'), str))
            path, kind = item['path'], item['kind']
            if kind == 'dynamic-import' and item.get('external') is not True:
                BUILD._require(path in meta['inputs'])
            if item.get('external') is True:
                if path == '<runtime>' and source in meta['inputs']:
                    continue
                if kind in ('import-statement', 'dynamic-import'):
                    BUILD._require(path in APP.IMPORT_BUILTINS)
                    static.add(path)
                elif kind == 'require-call':
                    BUILD._require(path in APP.REQUIRE_BUILTINS)
                else:
                    raise BUILD._unavailable()
    return tuple(sorted(static))


APP._external_imports = _external_imports
BUILD._bundle_entry = APP._bundle_entry


if __name__ == '__main__':
    if len(sys.argv) != 1:
        sys.exit(1)
    try:
        print(json.dumps(BUILD.build_candidate(), sort_keys=True, separators=(',', ':')))
    except BaseException:
        sys.exit(1)
