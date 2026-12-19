#!/usr/bin/python3
"""Build the policy 11 INERT owner SES sender release (lab only, never an SES release).

The entry may not import anything: the esbuild metafile must list exactly the
entry itself as input and no import record anywhere. Unlike the real sender
packager (package-owner-ses-release.py) this one does not go through the SDK
packagers, so it inherits no builtin allow list and no ``_external_imports``.
"""
import importlib.util
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    'posta_owner_ses_inert_coordinator_packager', ROOT / 'scripts/package-intake-coordinator-release.py'
)
BUILD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BUILD)
# Same fixed host paths as the sender: both are alternatives for posta-owner-ses.service.
BUILD_ROOT = Path('/var/lib/posta-owner-ses-release-build')
BUILD.BUILD_ROOT = BUILD_ROOT
BUILD.SOURCE_NODE = BUILD_ROOT / 'inputs/node'
BUILD.SOURCE_BUNDLE = BUILD_ROOT / 'inputs/posta-operational-owner-ses-inert.mjs'
BUILD.OUTPUT_ROOT = BUILD_ROOT / 'releases'
BUILD.BUILDER_IDENTITY = Path('/etc/posta/intake/posta-owner-ses-release-builder-identity.json')
BUILD.IDENTITY_PROTOCOL = 'POSTA_OWNER_SES_RELEASE_BUILDER_IDENTITY_V1'
BUILD.LAUNCHER.RELEASE_PROTOCOL = 'POSTA_OWNER_SES_RELEASE_V1'
BUILD.LAUNCHER.FIXTURE_RELEASE_PROTOCOL = 'POSTA_OWNER_SES_RELEASE_FIXTURE_V1'


def _inert_metafile(raw):
    """Refuse any metafile that is not the lone, import-free entry. Returns the (empty) builtin list."""
    try:
        meta = json.loads(raw.decode('utf8'), object_pairs_hook=BUILD._pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise BUILD._unavailable() from error
    BUILD._require(isinstance(meta, dict) and set(meta) == {'inputs', 'outputs'}
                   and isinstance(meta['inputs'], dict) and isinstance(meta['outputs'], dict)
                   and len(meta['inputs']) == 1 and len(meta['outputs']) == 1)
    BUILD._require(all('node_modules' not in name for name in meta['inputs']))
    for record in tuple(meta['inputs'].values()) + tuple(meta['outputs'].values()):
        BUILD._require(isinstance(record, dict) and record.get('imports', []) == [])
    return ()


_BUNDLE_ENTRY = BUILD._bundle_entry
_BOOTSTRAP_SOURCE = BUILD._bootstrap_source


def _bundle_entry(entry, expected_owner, workspace):
    result = _BUNDLE_ENTRY(entry, expected_owner, workspace)
    _inert_metafile((Path(workspace) / 'bundle-metafile.json').read_bytes())
    return result


def _bootstrap_source():
    # The builder's closed probe has no role environment, so the inert entry
    # reports "unavailable" on stderr; the probe demands a silent exit 1. Only
    # the probe sets this variable; the service never does.
    return (_BOOTSTRAP_SOURCE() +
            b"if(process.env.POSTA_INTAKE_LOADER_PROBE_FD){process.stderr.write=()=>true;}\n")


BUILD._bundle_entry = _bundle_entry
BUILD._bootstrap_source = _bootstrap_source


if __name__ == '__main__':
    if len(sys.argv) != 1:
        sys.exit(1)
    try:
        print(json.dumps(BUILD.build_candidate(), sort_keys=True, separators=(',', ':')))
    except BaseException:
        sys.exit(1)
