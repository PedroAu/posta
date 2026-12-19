#!/usr/bin/python3
"""Install an application release and selection without starting the unit."""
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


APP = _module('posta_application_packager', ROOT / 'scripts/package-operational-application-release.py')
INSTALL = _module('posta_application_install_primitives', ROOT / 'scripts/install-intake-coordinator-release.py')
INSTALL.PACKAGER = APP.BUILD
INSTALL.LAUNCHER = APP.BUILD.LAUNCHER
INSTALL.LAUNCHER.SELECTION_PROTOCOL = 'POSTA_APPLICATION_RELEASE_SELECTION_V1'
INSTALL.LAUNCHER.FIXTURE_SELECTION_PROTOCOL = 'POSTA_APPLICATION_RELEASE_SELECTION_FIXTURE_V1'
INSTALL.CANDIDATE_RELEASES = APP.BUILD.OUTPUT_ROOT
INSTALL.CANDIDATE_LAUNCHER = APP.BUILD_ROOT / 'inputs/posta-operational-application-openat.py'
INSTALL.CANDIDATE_UNIT = APP.BUILD_ROOT / 'inputs/posta-application.service'
INSTALL.RELEASES_ROOT = Path('/opt/posta/releases/operational-application')
INSTALL.FIXED_LAUNCHER = Path('/opt/posta/libexec/posta-operational-application-openat.py')
INSTALL.FIXED_UNIT = Path('/etc/systemd/system/posta-application.service')
INSTALL.SELECTION = Path('/etc/posta/intake/posta-application-release-selection.json')
INSTALL.BUILDER_IDENTITY = APP.BUILD.BUILDER_IDENTITY
INSTALL.EXPECTED_LAUNCHER_SHA256 = 'ff3a05f7f6fae48e526d6feb1161f1a492ce91e44856cd03a805b356e56cd6af'
INSTALL.EXPECTED_UNIT_SHA256 = '7773d0905f87fd6ce4c936d1513f9717d6d09ae451a6d69e3a0628293811fcbc'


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
