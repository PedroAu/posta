#!/usr/bin/python3
"""Build an isolated Node 22 single-owner sender, never an application release."""
import importlib.util
import json
from pathlib import Path
import sys


ROOT = Path(__file__).resolve().parents[1]
# Keep a private instance of the SDK packager and its builtin restrictions.
# In particular the sender does not gain a database handle or SQLite imports.
SPEC = importlib.util.spec_from_file_location(
    'posta_owner_ses_sdk_package', ROOT / 'scripts/package-provider-diagnostics-release.py'
)
SDK = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SDK)
BUILD = SDK.BUILD
BUILD_ROOT = Path('/var/lib/posta-owner-ses-release-build')
BUILD.BUILD_ROOT = BUILD_ROOT
BUILD.SOURCE_NODE = BUILD_ROOT / 'inputs/node'
BUILD.SOURCE_BUNDLE = BUILD_ROOT / 'inputs/posta-operational-owner-ses.mjs'
BUILD.OUTPUT_ROOT = BUILD_ROOT / 'releases'
BUILD.BUILDER_IDENTITY = Path('/etc/posta/intake/posta-owner-ses-release-builder-identity.json')
BUILD.IDENTITY_PROTOCOL = 'POSTA_OWNER_SES_RELEASE_BUILDER_IDENTITY_V1'
BUILD.LAUNCHER.RELEASE_PROTOCOL = 'POSTA_OWNER_SES_RELEASE_V1'
BUILD.LAUNCHER.FIXTURE_RELEASE_PROTOCOL = 'POSTA_OWNER_SES_RELEASE_FIXTURE_V1'


def _external_imports(raw):
    result = SDK._external_imports(raw)
    meta = json.loads(raw.decode('utf8'), object_pairs_hook=BUILD._pairs)
    names = tuple('/' + name for name in meta['inputs'])
    for path in ('/server/delivery-core.mjs', '/server/intake/operational-owner-ses-channel.mjs',
                 '/server/intake/operational-owner-ses-first-write.mjs',
                 '/server/intake/operational-owner-ses-material.mjs', '/scripts/owner-ses-runtime.mjs'):
        BUILD._require(any(name.endswith(path) for name in names))
    for name in names:
        BUILD._require(not any(part in name for part in (
            '/server/operational-application.mjs', '/server/intake/operational-domain-coordinator.mjs',
            '/server/operational-provider-diagnostics.mjs', '/server/intake/operational-provider-diagnostics-material.mjs',
            '/tests/', '/@aws-sdk/client-sns/', '/@aws-sdk/client-sqs/', '/@aws-sdk/client-dynamodb/',
        )))
    return result


SDK.APP._external_imports = _external_imports


if __name__ == '__main__':
    if len(sys.argv) != 1:
        sys.exit(1)
    try:
        print(json.dumps(BUILD.build_candidate(), sort_keys=True, separators=(',', ':')))
    except BaseException:
        sys.exit(1)
