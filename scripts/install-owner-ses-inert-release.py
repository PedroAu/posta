#!/usr/bin/python3
"""Install the policy 11 INERT owner SES sender without starting the service.

Pins the supervised launcher, the inert unit and the FD34 pair peer, and
installs the peer (0444) with its digest credential before the selection is
published. The real SES sender keeps its own installer (install-owner-ses-release.py).
"""
import importlib.util
import json
import os
from pathlib import Path
import stat
import sys

ROOT = Path(__file__).resolve().parents[1]


def _module(name, path):
    specification = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(module)
    return module


INERT = _module('posta_owner_ses_inert_packager', ROOT / 'scripts/package-owner-ses-inert-release.py')
INSTALL = _module('posta_owner_ses_inert_install_primitives', ROOT / 'scripts/install-intake-coordinator-release.py')
INSTALL.PACKAGER = INERT.BUILD
INSTALL.LAUNCHER = INERT.BUILD.LAUNCHER
INSTALL.LAUNCHER.SELECTION_PROTOCOL = 'POSTA_OWNER_SES_RELEASE_SELECTION_V1'
INSTALL.LAUNCHER.FIXTURE_SELECTION_PROTOCOL = 'POSTA_OWNER_SES_RELEASE_SELECTION_FIXTURE_V1'
INSTALL.CANDIDATE_RELEASES = INERT.BUILD.OUTPUT_ROOT
INSTALL.CANDIDATE_LAUNCHER = INERT.BUILD_ROOT / 'inputs/posta-owner-ses-supervised-openat.py'
INSTALL.CANDIDATE_UNIT = INERT.BUILD_ROOT / 'inputs/posta-owner-ses.service'
INSTALL.RELEASES_ROOT = Path('/opt/posta/releases/operational-owner-ses')
INSTALL.FIXED_LAUNCHER = Path('/opt/posta/libexec/posta-owner-ses-supervised-openat.py')
INSTALL.FIXED_UNIT = Path('/etc/systemd/system/posta-owner-ses.service')
INSTALL.SELECTION = Path('/etc/posta/intake/posta-owner-ses-release-selection.json')
INSTALL.BUILDER_IDENTITY = INERT.BUILD.BUILDER_IDENTITY
INSTALL.EXPECTED_LAUNCHER_SHA256 = '037f1c75521b68d9eb308cb7fe05cd3b4c4f4928042b99b42e8f1aa735cd87ab'
INSTALL.EXPECTED_UNIT_SHA256 = 'e20093a2b5f3e10085d41a45149eb7ab0ab4879d6500dd20847959bb6f2afdb2'
INSTALL.EXPECTED_PEER_SHA256 = '8dc389ded00186b7dbba9f70514dcd67930a8050c270d812bd58b2433f3778fb'

CANDIDATE_PEER = INERT.BUILD_ROOT / 'inputs/posta_owner_ses_pair_peer.py'
PEER = Path('/opt/posta/libexec/posta_owner_ses_pair_peer.py')
PEER_DIGEST = Path('/etc/posta/intake/posta-owner-ses-pair-peer-sha256')


def _assert_inert_control_plane(launcher, unit, ingress_proof_fixture=False):
    # Accept only the supervised launcher and the inert unit: never the sender's
    # unsupervised pair, the shared installer's unit variants or its fixture digest.
    # The shared installer passes its fixture flag as a third argument; it never widens these pins.
    INSTALL._require(INSTALL._sha256(launcher) == INSTALL.EXPECTED_LAUNCHER_SHA256
                     and INSTALL._sha256(unit) == INSTALL.EXPECTED_UNIT_SHA256)


# Restrict this private module instance to the inert sender, even if the shared
# installer later accepts additional coordinator service variants.
INSTALL._assert_production_control_plane = _assert_inert_control_plane


def _install_peer(peer_bytes, peer, digest, owner, boundary=lambda _name: None):
    """The peer is pinned by digest; an existing different file is refused, never replaced."""
    INSTALL._require(INSTALL._sha256(peer_bytes) == INSTALL.EXPECTED_PEER_SHA256)
    INSTALL._ensure_exact_file(Path(peer), peer_bytes, 0o444, owner, boundary, 'peer-fsynced')
    INSTALL._ensure_exact_file(Path(digest), (INSTALL._sha256(peer_bytes) + '\n').encode('ascii'),
                               0o400, owner, boundary, 'peer-digest-fsynced')


def install():
    INSTALL._require(INSTALL._root_linux_context() and len(sys.argv) == 1)
    _identity_bytes, identity = INERT.BUILD._read_fixed_root_owned(
        INSTALL.BUILDER_IDENTITY, 4096, (0o444,), INERT.BUILD._strict_identity)
    peer_bytes = INERT.BUILD._read_regular(CANDIDATE_PEER, 1024 * 1024, (identity['uid'],), (0o555,))
    for path in (PEER, PEER_DIGEST):
        descriptor = INERT.BUILD._open_parent_chain(path.parent / 'child', (0,))
        try:
            info = os.fstat(descriptor)
            INSTALL._require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not stat.S_IMODE(info.st_mode) & 0o022)
        finally:
            os.close(descriptor)
    _install_peer(peer_bytes, PEER, PEER_DIGEST, 0)
    return INSTALL.install()


if __name__ == '__main__':
    try:
        print(json.dumps(install(), sort_keys=True, separators=(',', ':')))
    except BaseException:
        sys.exit(1)
