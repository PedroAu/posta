#!/usr/bin/python3
"""Install the owner-test candidate without starting the service."""
import importlib.util
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]


def _module(name, path):
    specification = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(module)
    return module


OWNER = _module('posta_owner_packager', ROOT / 'scripts/package-owner-ses-release.py')
INSTALL = _module('posta_owner_install_primitives', ROOT / 'scripts/install-intake-coordinator-release.py')
INSTALL.PACKAGER = OWNER.BUILD
INSTALL.LAUNCHER = OWNER.BUILD.LAUNCHER
INSTALL.LAUNCHER.SELECTION_PROTOCOL = 'POSTA_OWNER_SES_RELEASE_SELECTION_V1'
INSTALL.LAUNCHER.FIXTURE_SELECTION_PROTOCOL = 'POSTA_OWNER_SES_RELEASE_SELECTION_FIXTURE_V1'
INSTALL.CANDIDATE_RELEASES = OWNER.BUILD.OUTPUT_ROOT
INSTALL.CANDIDATE_LAUNCHER = OWNER.BUILD_ROOT / 'inputs/posta-owner-ses-openat.py'
INSTALL.CANDIDATE_UNIT = OWNER.BUILD_ROOT / 'inputs/posta-owner-ses.service'
INSTALL.RELEASES_ROOT = Path('/opt/posta/releases/operational-owner-ses')
INSTALL.FIXED_LAUNCHER = Path('/opt/posta/libexec/posta-owner-ses-openat.py')
INSTALL.FIXED_UNIT = Path('/etc/systemd/system/posta-owner-ses.service')
INSTALL.SELECTION = Path('/etc/posta/intake/posta-owner-ses-release-selection.json')
INSTALL.BUILDER_IDENTITY = OWNER.BUILD.BUILDER_IDENTITY
INSTALL.EXPECTED_LAUNCHER_SHA256 = '0d7785d1dd4df05ed33d0dd2cf2f6bd53bd96e04a3adcdaa776d5482bcc7fe8d'
INSTALL.EXPECTED_UNIT_SHA256 = 'e9744a134a8db013f93a340bbb7867149a50dac671e14912ea7e9a7d282b4557'


def _assert_sender_control_plane(launcher, unit, ingress_proof_fixture=False):
    # The shared installer passes its ingress-proof fixture flag as a third
    # argument; the sender never widens its pins, so the flag is ignored.
    INSTALL._require(INSTALL._sha256(launcher) == INSTALL.EXPECTED_LAUNCHER_SHA256
                     and INSTALL._sha256(unit) == INSTALL.EXPECTED_UNIT_SHA256)


# Restrict this private module instance to the sender, even if the shared
# installer later accepts additional coordinator service variants.
INSTALL._assert_production_control_plane = _assert_sender_control_plane


if __name__ == '__main__':
    try:
        if len(sys.argv) != 1:
            raise ValueError
        print(json.dumps(INSTALL.install(), sort_keys=True, separators=(',', ':')))
    except BaseException:
        sys.exit(1)
