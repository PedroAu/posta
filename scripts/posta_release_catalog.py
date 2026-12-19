"""Releases that supervisor policy 11 selects, and where each one lives (lote E7).

Pure data shared by build-release-bundle.py (source side) and
verify-release-commits.py (host side). Host paths mirror the fixed values in
the install-*-release.py scripts; repo paths are relative to the checkout.
Nothing here is executed or trusted by the supervisor.
"""
POLICY = 11
BUNDLE_PROTOCOL = 'POSTA_RELEASE_BUNDLE_V1'
STAMPED_ARTIFACT = 'app/intake-bootstrap.mjs'
MANIFEST = 'release-manifest.json'

# Order is install order: coordinator first, sender last.
CATALOG = {
    'coordinator': {
        'packager': 'scripts/package-intake-coordinator-release.py',
        'entry': 'scripts/posta-intake-coordinator-context.mjs',
        'control': {
            'scripts/posta_intake_coordinator_openat.py': '/opt/posta/libexec/posta-intake-coordinator-openat.py',
            # Policy 9+ coordinator unit. Open item: the installer accepts it only
            # with the fixture marker (EXPECTED_* pins); see the E7 story section.
            'infra/aws/candidates/ingress-proof/posta-intake-coordinator.service': '/etc/systemd/system/posta-intake-coordinator.service',
        },
        'releasesRoot': '/opt/posta/releases/operational-intake-coordinator',
        'selection': '/etc/posta/intake/posta-intake-coordinator-release-selection.json',
    },
    'application': {
        'packager': 'scripts/package-operational-application-release.py',
        'entry': 'scripts/posta-operational-application.mjs',
        'control': {
            'scripts/posta-operational-application-openat.py': '/opt/posta/libexec/posta-operational-application-openat.py',
            'infra/aws/candidates/paired/posta-application.service': '/etc/systemd/system/posta-application.service',
        },
        'releasesRoot': '/opt/posta/releases/operational-application',
        'selection': '/etc/posta/intake/posta-application-release-selection.json',
    },
    'diagnostics': {
        'packager': 'scripts/package-provider-diagnostics-release.py',
        'entry': 'scripts/posta-operational-provider-diagnostics.mjs',
        'control': {
            'scripts/posta-provider-diagnostics-openat.py': '/opt/posta/libexec/posta-provider-diagnostics-openat.py',
            'infra/aws/candidates/paired/posta-provider-diagnostics.service': '/etc/systemd/system/posta-provider-diagnostics.service',
        },
        'releasesRoot': '/opt/posta/releases/operational-provider-diagnostics',
        'selection': '/etc/posta/intake/posta-provider-diagnostics-release-selection.json',
    },
    'receiver': {
        'packager': 'scripts/package-operational-receiver-release.py',
        'entry': 'scripts/posta-operational-receiver.mjs',
        'control': {
            'scripts/posta-operational-receiver-openat.py': '/opt/posta/libexec/posta-operational-receiver-openat.py',
            'infra/aws/candidates/ingress/posta-receiver.service': '/etc/systemd/system/posta-receiver.service',
            'infra/aws/candidates/ingress/posta-receiver.socket': '/etc/systemd/system/posta-receiver.socket',
        },
        'releasesRoot': '/opt/posta/releases/operational-receiver',
        'selection': '/etc/posta/intake/posta-receiver-release-selection.json',
    },
    'owner-ses': {
        # Policy 11 selects the INERT sender: its packager refuses any import, the launcher is the
        # supervised one and the FD34 pair peer travels with it (the installer pins all three).
        'packager': 'scripts/package-owner-ses-inert-release.py',
        'entry': 'scripts/posta-operational-owner-ses-inert.mjs',
        'control': {
            'scripts/posta-owner-ses-supervised-openat.py': '/opt/posta/libexec/posta-owner-ses-supervised-openat.py',
            'infra/aws/candidates/owner-ses-inert/posta-owner-ses.service': '/etc/systemd/system/posta-owner-ses.service',
            'scripts/posta_owner_ses_pair_peer.py': '/opt/posta/libexec/posta_owner_ses_pair_peer.py',
        },
        'releasesRoot': '/opt/posta/releases/operational-owner-ses',
        'selection': '/etc/posta/intake/posta-owner-ses-release-selection.json',
    },
}
