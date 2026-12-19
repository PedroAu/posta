#!/usr/bin/python3
"""Install the diagnostics release without starting the service."""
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


DIAGNOSTICS = _module('posta_diagnostics_packager', ROOT / 'scripts/package-provider-diagnostics-release.py')
INSTALL = _module('posta_diagnostics_install_primitives', ROOT / 'scripts/install-intake-coordinator-release.py')
INSTALL.PACKAGER = DIAGNOSTICS.BUILD
INSTALL.LAUNCHER = DIAGNOSTICS.BUILD.LAUNCHER
INSTALL.LAUNCHER.SELECTION_PROTOCOL = 'POSTA_PROVIDER_DIAGNOSTICS_RELEASE_SELECTION_V1'
INSTALL.LAUNCHER.FIXTURE_SELECTION_PROTOCOL = 'POSTA_PROVIDER_DIAGNOSTICS_RELEASE_SELECTION_FIXTURE_V1'
INSTALL.CANDIDATE_RELEASES = DIAGNOSTICS.BUILD.OUTPUT_ROOT
INSTALL.CANDIDATE_LAUNCHER = DIAGNOSTICS.BUILD_ROOT / 'inputs/posta-provider-diagnostics-openat.py'
INSTALL.CANDIDATE_UNIT = DIAGNOSTICS.BUILD_ROOT / 'inputs/posta-provider-diagnostics.service'
INSTALL.RELEASES_ROOT = Path('/opt/posta/releases/operational-provider-diagnostics')
INSTALL.FIXED_LAUNCHER = Path('/opt/posta/libexec/posta-provider-diagnostics-openat.py')
INSTALL.FIXED_UNIT = Path('/etc/systemd/system/posta-provider-diagnostics.service')
INSTALL.SELECTION = Path('/etc/posta/intake/posta-provider-diagnostics-release-selection.json')
INSTALL.BUILDER_IDENTITY = DIAGNOSTICS.BUILD.BUILDER_IDENTITY
INSTALL.EXPECTED_LAUNCHER_SHA256 = '24d6737e466e25b6131ca7a161ee22d4fe5b488e88477c4d0d9aec02326c4fde'
INSTALL.EXPECTED_UNIT_SHA256 = '942f47e424e2b553733646bf672aa5364d15a6fcd4332a6e0d2be34c21cf28dd'


def _assert_own_control_plane(launcher, unit, ingress_proof_fixture=False):
    # Accept only this service's own pins: never the shared installer's
    # coordinator unit variants, nor its marker-gated fixture digest.
    INSTALL._require(INSTALL._sha256(launcher) == INSTALL.EXPECTED_LAUNCHER_SHA256
                     and INSTALL._sha256(unit) == INSTALL.EXPECTED_UNIT_SHA256)


INSTALL._assert_production_control_plane = _assert_own_control_plane


if __name__ == '__main__':
    try:
        print(json.dumps(INSTALL.install(), sort_keys=True, separators=(',', ':')))
    except BaseException:
        sys.exit(1)
