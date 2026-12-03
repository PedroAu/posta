#!/usr/bin/python3
"""Build the isolated socket-activated ingress receiver release."""
import importlib.util
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    'posta_receiver_release_primitives', ROOT / 'scripts/package-operational-application-release.py'
)
APP = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(APP)
BUILD = APP.BUILD
BUILD_ROOT = Path('/var/lib/posta-receiver-release-build')
BUILD.BUILD_ROOT = BUILD_ROOT
BUILD.SOURCE_NODE = BUILD_ROOT / 'inputs/node'
BUILD.SOURCE_BUNDLE = BUILD_ROOT / 'inputs/posta-operational-receiver.mjs'
BUILD.OUTPUT_ROOT = BUILD_ROOT / 'releases'
BUILD.BUILDER_IDENTITY = Path('/etc/posta/intake/posta-receiver-release-builder-identity.json')
BUILD.IDENTITY_PROTOCOL = 'POSTA_RECEIVER_RELEASE_BUILDER_IDENTITY_V1'
BUILD.LAUNCHER.RELEASE_PROTOCOL = 'POSTA_RECEIVER_RELEASE_V1'
BUILD.LAUNCHER.FIXTURE_RELEASE_PROTOCOL = 'POSTA_RECEIVER_RELEASE_FIXTURE_V1'
# The receiver uses node:http directly for the inherited listener.
APP.IMPORT_BUILTINS = APP.IMPORT_BUILTINS | {'node:http'}
BUILD.ALLOWED_BUILTINS = APP.REQUIRE_BUILTINS | APP.IMPORT_BUILTINS


if __name__ == '__main__':
    if len(sys.argv) != 1:
        sys.exit(1)
    try:
        print(json.dumps(BUILD.build_candidate(), sort_keys=True, separators=(',', ':')))
    except BaseException:
        sys.exit(1)
