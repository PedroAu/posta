#!/usr/bin/python3
"""Install the pinned receiver and socket units without starting either."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]


def _module(name, path):
    specification = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(module)
    return module


RECEIVER = _module('posta_receiver_packager', ROOT / 'scripts/package-operational-receiver-release.py')
INSTALL = _module('posta_receiver_install_primitives', ROOT / 'scripts/install-intake-coordinator-release.py')
INSTALL.PACKAGER = RECEIVER.BUILD
INSTALL.LAUNCHER = RECEIVER.BUILD.LAUNCHER
INSTALL.LAUNCHER.SELECTION_PROTOCOL = 'POSTA_RECEIVER_RELEASE_SELECTION_V1'
INSTALL.LAUNCHER.FIXTURE_SELECTION_PROTOCOL = 'POSTA_RECEIVER_RELEASE_SELECTION_FIXTURE_V1'
INSTALL.CANDIDATE_RELEASES = RECEIVER.BUILD.OUTPUT_ROOT
INSTALL.CANDIDATE_LAUNCHER = RECEIVER.BUILD_ROOT / 'inputs/posta-operational-receiver-openat.py'
INSTALL.CANDIDATE_UNIT = RECEIVER.BUILD_ROOT / 'inputs/posta-receiver.service'
INSTALL.RELEASES_ROOT = Path('/opt/posta/releases/operational-receiver')
INSTALL.FIXED_LAUNCHER = Path('/opt/posta/libexec/posta-operational-receiver-openat.py')
INSTALL.FIXED_UNIT = Path('/etc/systemd/system/posta-receiver.service')
INSTALL.SELECTION = Path('/etc/posta/intake/posta-receiver-release-selection.json')
INSTALL.BUILDER_IDENTITY = RECEIVER.BUILD.BUILDER_IDENTITY
INSTALL.EXPECTED_LAUNCHER_SHA256 = '820c5e1dd52c36bc01bb14443d093f451df921a29b1235e48f41629265e65f22'
INSTALL.EXPECTED_UNIT_SHA256 = 'a753a4edce3c21069f66571bbf740d6021b74ddcdb6b97195c85632c86ff0aed'
EXPECTED_SOCKET_SHA256 = '75bfae8182e5c980ebd2d2e36dc409614e1cf174c1a69962289416ea944201b5'
SOCKET_SOURCE = RECEIVER.BUILD_ROOT / 'inputs/posta-receiver.socket'
SOCKET_UNIT = Path('/etc/systemd/system/posta-receiver.socket')
SOCKET_PIN = Path('/etc/posta/intake/posta-receiver-socket-sha256')


def _assert_own_control_plane(launcher, unit, ingress_proof_fixture=False):
    # Accept only this service's own pins: never the shared installer's
    # coordinator unit variants, nor its marker-gated fixture digest.
    INSTALL._require(INSTALL._sha256(launcher) == INSTALL.EXPECTED_LAUNCHER_SHA256
                     and INSTALL._sha256(unit) == INSTALL.EXPECTED_UNIT_SHA256)


INSTALL._assert_production_control_plane = _assert_own_control_plane


def install():
    INSTALL._require(INSTALL._root_linux_context() and len(sys.argv) == 1)
    _, identity = RECEIVER.BUILD._read_fixed_root_owned(
        INSTALL.BUILDER_IDENTITY, 4096, (0o444,), RECEIVER.BUILD._strict_identity
    )
    socket_bytes = RECEIVER.BUILD._read_regular(SOCKET_SOURCE, 1024 * 1024, (identity['uid'],), (0o644,))
    INSTALL._require(hashlib.sha256(socket_bytes).hexdigest() == EXPECTED_SOCKET_SHA256)
    for path in (SOCKET_UNIT, SOCKET_PIN):
        descriptor = RECEIVER.BUILD._open_parent_chain(path, (0,))
        try:
            INSTALL._require(os.fstat(descriptor).st_uid == 0)
        finally:
            os.close(descriptor)
    INSTALL._ensure_exact_file(SOCKET_UNIT, socket_bytes, 0o644, 0, lambda _name: None, 'socket-unit')
    INSTALL._ensure_exact_file(SOCKET_PIN, (EXPECTED_SOCKET_SHA256 + '\n').encode('ascii'),
                               0o444, 0, lambda _name: None, 'socket-pin')
    return INSTALL.install()


if __name__ == '__main__':
    try:
        print(json.dumps(install(), sort_keys=True, separators=(',', ':')))
    except BaseException:
        sys.exit(1)
