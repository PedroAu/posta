#!/usr/bin/env python3
"""Trusted RoleProfileV2 adapter for the operational supervisor.

The legacy supervisor remains the default.  This module is selected only by
the separately pinned V2 entrypoint after that entrypoint has verified the
V2 integrity manifest.  It deliberately contains no release selection logic
and never reads a profile name from argv or the environment.
"""
import base64
import hashlib
import json
import grp
import os
import pwd
import re
import socket
import stat
import subprocess
import sys
import time
from pathlib import Path


PROFILE = "RoleProfileV2"
POLICY_VERSION = 4
APPLICATION_POLICY_VERSION = 5
DIAGNOSTICS_POLICY_VERSION = 6
INGRESS_POLICY_VERSION = 7
CERTIFICATE_POLICY_VERSION = 8
INGRESS_PROOF_POLICY_VERSION = 9
OWNER_LAUNCHER_POLICY_VERSION = 10
# Policy 11 (lote E1, lab only) = policy 10 + the owner SES sender unit and the
# supervisor-created FD34 pair. The sender is INERT in E1: its sandbox has no
# network (PrivateNetwork=yes, AF_UNIX only), the supervisor never writes to
# FD34, and the veto until the first write and the SES transport (E2) are absent.
OWNER_SES_POLICY_VERSION = 11
OWNER_SES_UNIT = 'posta-owner-ses.service'
# Real policy 11 (lot S4b-4a): the TLS writer is an OPTIONAL generation unit. It
# exists only between the dispatch and the outcome of the generation's one
# attempt, is never counted by `require_all`, and any writer cgroup the writer
# session does not expect fails the generation.
OWNER_SES_WRITER_UNIT = 'posta-owner-ses-writer.service'
OWNER_SESSION_PROFILE = 'owner-session-v5'
OWNER_LOGIN_LIMIT_PATH = '/var/lib/posta-owner-login-limit/owner-login-limit.sqlite3'
CERTIFICATE_UNIT = "posta-sns-certificate.service"
DIAGNOSTICS_UNIT = "posta-provider-diagnostics.service"
APPLICATION_UNIT = 'posta-application.service'
RECEIVER_UNIT = 'posta-receiver.service'
GENERATION_SLICE = "system-posta.slice"
GENERATION_SLICE_PATH = "/sys/fs/cgroup/system.slice/system-posta.slice"
GENERATION_PREFIX = "/system.slice/system-posta.slice/"

UNITS = (
    "posta-intake-coordinator.service",
    "posta-witness-observe.service",
    "posta-witness-egress-main.service",
    "posta-witness-egress-dlq.service",
)

ROLE_IDENTITIES = {
    "posta-intake-coordinator.service": ("posta-intake-coordinator", "posta-intake-coordinator"),
    "posta-witness-observe.service": ("posta-witness-observer", "posta-witness-observer"),
    "posta-witness-egress-main.service": ("posta-witness-egress-main", "posta-witness-egress-main"),
    "posta-witness-egress-dlq.service": ("posta-witness-egress-dlq", "posta-witness-egress-dlq"),
    APPLICATION_UNIT: ('posta-application', 'posta-application'),
    DIAGNOSTICS_UNIT: ('posta-provider-diagnostics', 'posta-provider-diagnostics'),
    RECEIVER_UNIT: ('posta-receiver', 'posta-receiver'),
    CERTIFICATE_UNIT: ('posta-sns-certificate', 'posta-sns-certificate'),
    OWNER_SES_UNIT: ('posta-owner-ses', 'posta-owner-ses'),
    OWNER_SES_WRITER_UNIT: ('posta-owner-ses-writer', 'posta-owner-ses-writer'),
}

SANDBOX = {
    # Enforced here, not trusted from the release: any sender unit with a
    # network namespace or an IP address family fails closed. The v11 sender
    # also has no D-Bus and no systemd-resolved socket.
    OWNER_SES_UNIT: {
        'UMask': '0077', 'CapabilityBoundingSet': '', 'ReadWritePaths': '',
        'InaccessiblePaths': '-/var/lib/posta-intake-coordinator -/var/lib/posta-coordinator -/opt/posta/data -/etc/posta/intake -/run/dbus -/run/systemd/resolve',
        'PrivateTmp': 'yes', 'PrivateDevices': 'yes', 'ProtectControlGroups': 'yes',
        'PrivateNetwork': 'yes', 'ProtectHome': 'yes', 'ProtectSystem': 'strict',
        'NoNewPrivileges': 'yes', 'RestrictAddressFamilies': 'AF_UNIX',
    },
    # The writer: IPv4 to the pinned SES addresses only, AF_UNIX for its launcher, no AF_INET6.
    OWNER_SES_WRITER_UNIT: {
        'UMask': '0077', 'CapabilityBoundingSet': '', 'ReadWritePaths': '',
        'InaccessiblePaths': '-/var/lib/posta-intake-coordinator -/var/lib/posta-coordinator -/opt/posta/data -/etc/posta/intake -/opt/posta/releases',
        'PrivateTmp': 'yes', 'PrivateDevices': 'yes', 'ProtectControlGroups': 'yes',
        'PrivateNetwork': 'no', 'ProtectHome': 'yes', 'ProtectSystem': 'strict',
        'NoNewPrivileges': 'yes', 'RestrictAddressFamilies': 'AF_UNIX AF_INET',
    },
    CERTIFICATE_UNIT: {
        "UMask": "0077", "CapabilityBoundingSet": "", "ReadWritePaths": "",
        "InaccessiblePaths": "-/var/lib/posta-intake-coordinator -/var/lib/posta-coordinator -/opt/posta/data -/etc/posta/intake",
        "PrivateTmp": "yes", "PrivateDevices": "yes", "ProtectControlGroups": "yes",
        "PrivateNetwork": "no", "ProtectHome": "yes", "ProtectSystem": "strict",
        "NoNewPrivileges": "yes", "RestrictAddressFamilies": "AF_UNIX AF_INET AF_INET6",
    },
    RECEIVER_UNIT: {
        'UMask': '0077', 'CapabilityBoundingSet': '', 'ReadWritePaths': '',
        'InaccessiblePaths': '-/var/lib/posta-intake-coordinator -/var/lib/posta-coordinator -/opt/posta/data -/etc/posta/intake',
        'PrivateTmp': 'yes', 'PrivateDevices': 'yes', 'ProtectControlGroups': 'yes',
        'PrivateNetwork': 'yes', 'ProtectHome': 'yes', 'ProtectSystem': 'strict',
        'NoNewPrivileges': 'yes', 'RestrictAddressFamilies': 'AF_UNIX',
    },
    DIAGNOSTICS_UNIT: {
        'UMask': '0077', 'CapabilityBoundingSet': '', 'ReadWritePaths': '',
        'InaccessiblePaths': '-/var/lib/posta-intake-coordinator -/var/lib/posta-coordinator -/opt/posta/data -/etc/posta/intake',
        'PrivateTmp': 'yes', 'PrivateDevices': 'yes', 'ProtectControlGroups': 'yes',
        'PrivateNetwork': 'no', 'ProtectHome': 'yes', 'ProtectSystem': 'strict',
        'NoNewPrivileges': 'yes', 'RestrictAddressFamilies': 'AF_UNIX AF_INET AF_INET6',
    },
    APPLICATION_UNIT: {
        'UMask': '0077', 'CapabilityBoundingSet': '', 'ReadWritePaths': '',
        'InaccessiblePaths': '-/var/lib/posta-intake-coordinator -/var/lib/posta-coordinator -/opt/posta/data -/etc/posta/intake',
        'PrivateTmp': 'yes', 'PrivateDevices': 'yes', 'ProtectControlGroups': 'yes',
        'PrivateNetwork': 'no', 'ProtectHome': 'yes', 'ProtectSystem': 'strict',
        'NoNewPrivileges': 'yes', 'RestrictAddressFamilies': 'AF_UNIX AF_INET',
    },
    "posta-intake-coordinator.service": {
        "UMask": "0077",
        "CapabilityBoundingSet": "",
        "ReadWritePaths": "/var/lib/posta-intake-coordinator",
        "InaccessiblePaths": "-/opt/posta/data -/var/lib/posta-coordinator -/run/credentials/posta-intake-sqs-source.service",
        "PrivateTmp": "yes",
        "PrivateDevices": "yes",
        "ProtectControlGroups": "yes",
        "PrivateNetwork": "yes",
        "ProtectHome": "yes",
        "ProtectSystem": "strict",
        "NoNewPrivileges": "yes",
        "RestrictAddressFamilies": "AF_UNIX",
    },
    "posta-witness-observe.service": {
        "UMask": "0077",
        "CapabilityBoundingSet": "",
        "ReadWritePaths": "",
        "InaccessiblePaths": "-/opt/posta/data -/var/lib/posta-coordinator -/var/lib/posta-intake-coordinator -/run/credentials/posta-intake-coordinator.service",
        "PrivateTmp": "yes",
        "PrivateDevices": "yes",
        "ProtectControlGroups": "yes",
        "PrivateNetwork": "yes",
        "ProtectHome": "yes",
        "ProtectSystem": "strict",
        "NoNewPrivileges": "yes",
        "RestrictAddressFamilies": "AF_UNIX",
    },
    "posta-witness-egress-main.service": {
        "UMask": "0077",
        "CapabilityBoundingSet": "",
        "ReadWritePaths": "",
        "InaccessiblePaths": "-/opt/posta/data -/var/lib/posta-coordinator -/var/lib/posta-intake-coordinator -/run/credentials/posta-intake-coordinator.service",
        "PrivateTmp": "yes",
        "PrivateDevices": "yes",
        "ProtectControlGroups": "yes",
        "PrivateNetwork": "no",
        "ProtectHome": "yes",
        "ProtectSystem": "strict",
        "NoNewPrivileges": "yes",
        "RestrictAddressFamilies": "AF_UNIX AF_INET AF_INET6",
    },
    "posta-witness-egress-dlq.service": {
        "UMask": "0077",
        "CapabilityBoundingSet": "",
        "ReadWritePaths": "",
        "InaccessiblePaths": "-/opt/posta/data -/var/lib/posta-coordinator -/var/lib/posta-intake-coordinator -/run/credentials/posta-intake-coordinator.service",
        "PrivateTmp": "yes",
        "PrivateDevices": "yes",
        "ProtectControlGroups": "yes",
        "PrivateNetwork": "no",
        "ProtectHome": "yes",
        "ProtectSystem": "strict",
        "NoNewPrivileges": "yes",
        "RestrictAddressFamilies": "AF_UNIX AF_INET AF_INET6",
    },
}

ROLE_SANDBOX_PROPERTIES = tuple(SANDBOX[UNITS[0]])
SERVICE_PROPERTIES = (
    "MainPID", "ControlPID", "ControlGroup", "InvocationID", "ActiveState", "Restart",
    "LoadState", "FragmentPath", "DropInPaths", "NeedDaemonReload", "User", "Group", "Slice",
    *ROLE_SANDBOX_PROPERTIES,
)

_HASH = re.compile(r"^[0-9a-f]{64}$")
_PID = re.compile(r"^[1-9][0-9]*$")
_FD = re.compile(r"^[0-9]+$")


def _unavailable():
    return RuntimeError("supervisor unavailable")


def _require(value):
    if not value:
        raise _unavailable()


def sandbox_property_matches(key, observed, expected):
    if key == "RestrictAddressFamilies":
        if not isinstance(observed, str) or not isinstance(expected, str):
            return False
        actual, allowed = observed.split(), expected.split()
        return (bool(actual) and len(actual) == len(set(actual))
                and len(allowed) == len(set(allowed)) and set(actual) == set(allowed))
    return observed == expected


def _strict_object(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError("duplicate key")
        value[key] = item
    return value


def _valid_digest(value):
    return isinstance(value, str) and _HASH.fullmatch(value) is not None and value != "0" * 64


def _valid_abs_path(value):
    if not isinstance(value, str) or not value.startswith("/") or os.path.normpath(value) != value:
        return False
    parts = value[1:].split("/")
    return bool(parts) and all(re.fullmatch(r"[A-Za-z0-9._-]+", item) for item in parts)


def _canonical_hook(entry):
    _require(isinstance(entry, dict) and set(entry) == {"path", "argv", "ignoreFailure"})
    path, argv, ignored = entry["path"], entry["argv"], entry["ignoreFailure"]
    _require(_valid_abs_path(path) and isinstance(argv, list) and 1 <= len(argv) <= 32)
    _require(argv[0] == path and all(isinstance(item, str) and item for item in argv))
    _require(ignored is False)
    return (path, tuple(argv), False)


def _validate_helpers(helpers):
    _require(isinstance(helpers, dict) and set(helpers) == {"authority", "witness"})
    checked = {}
    for kind, value in helpers.items():
        _require(isinstance(value, dict) and set(value) == {
            "parentUnit", "uid", "gid", "argv", "fdSet", "sourceFd", "source", "sha256"
        })
        _require(value["parentUnit"] == "posta-intake-coordinator.service")
        _require(isinstance(value["uid"], int) and not isinstance(value["uid"], bool) and value["uid"] > 0)
        _require(isinstance(value["gid"], int) and not isinstance(value["gid"], bool) and value["gid"] > 0)
        argv = value["argv"]
        _require(isinstance(argv, list) and 1 <= len(argv) <= 16 and all(isinstance(item, str) and item for item in argv))
        fd_set = value["fdSet"]
        _require(isinstance(fd_set, list) and fd_set and all(isinstance(item, int) and item >= 0 for item in fd_set))
        _require(fd_set == sorted(set(fd_set)))
        _require(isinstance(value["sourceFd"], int) and value["sourceFd"] in fd_set)
        _require(_valid_abs_path(value["source"]) and _valid_digest(value["sha256"]))
        expected = {
            "authority": ("/opt/posta/libexec/posta-authority-v2-dispatch-unix-peer.py",
                          ["/proc/self/fd/24", "-I", "-B", "/proc/self/fd/25"],
                          [0, 1, 2, 23, 24, 25], 25),
            "witness": ("/opt/posta/libexec/posta-witness-observe-peer.py",
                        ["/proc/self/fd/26", "-I", "-B", "/proc/self/fd/27"],
                        [0, 1, 2, 24, 26, 27], 27),
        }[kind]
        _require(value["source"] == expected[0] and argv == expected[1]
                 and fd_set == expected[2] and value["sourceFd"] == expected[3])
        checked[kind] = {
            "parentUnit": value["parentUnit"],
            "uid": value["uid"], "gid": value["gid"],
            "argv": tuple(argv), "fdSet": tuple(fd_set),
            "sourceFd": value["sourceFd"],
            "source": value["source"], "sha256": value["sha256"],
        }
    return checked


class RoleProfileV2:
    """Profile object passed explicitly by the pinned V2 entrypoint."""

    profile = PROFILE
    policy_version = POLICY_VERSION
    generation_slice = GENERATION_SLICE
    generation_slice_path = GENERATION_SLICE_PATH
    allowed_generation_units = UNITS
    configured_generation_units = UNITS
    # Allowed and configured, never required: empty for policies 4 to 10.
    optional_generation_units = ()
    role_unit_identity = ROLE_IDENTITIES

    def __init__(self, *, chain_verifier, ledger, release_verifier=None):
        _require(callable(chain_verifier))
        _require(ledger is not None)
        self._verify_chain = chain_verifier
        self.ledger = ledger
        self.release_verifier = release_verifier
        self.policy_digest = None
        self.application_verifier = None
        self.application_owner = None
        self.launcher_mode_sent = False
        self.diagnostics_verifier = None
        self.diagnostics_owner = None
        self.receiver_verifier = None
        self.receiver_owner = None
        self.ingress_pair = None
        self.certificate_verifier = None
        self.certificate_owner = None
        self.certificate_pair = None
        self.owner_launcher = None
        self.owner_session_profile = None
        self.owner_limit_path = None
        self.owner_ses_verifier = None
        self.owner_ses_owner = None
        self.owner_ses_pair = None
        self.owner_ses_writer_verifier = None
        self.owner_ses_session = None

    def enable_application(self, verifier):
        _require(self.application_verifier is None and callable(getattr(verifier, 'verify_application_process', None)))
        self.application_verifier = verifier
        self.allowed_generation_units = (*UNITS, APPLICATION_UNIT)
        self.configured_generation_units = self.allowed_generation_units
        self.release_verifier.domain_enabled = True

    def enable_diagnostics(self, verifier):
        _require(self.application_verifier is not None and self.diagnostics_verifier is None
                 and callable(getattr(verifier, 'verify_diagnostics_process', None)))
        self.diagnostics_verifier = verifier
        self.allowed_generation_units = (*UNITS, APPLICATION_UNIT, DIAGNOSTICS_UNIT)
        self.configured_generation_units = self.allowed_generation_units
        self.release_verifier.diagnostics_enabled = True

    def enable_recovery(self):
        _require(getattr(self, 'recovery_request_bytes', None) is not None)
        self.allowed_generation_units = UNITS
        self.release_verifier.recovery_only = True

    def enable_ingress(self, verifier):
        _require(self.diagnostics_verifier is not None and self.receiver_verifier is None
                 and callable(getattr(verifier, 'verify_receiver_process', None)))
        self.receiver_verifier = verifier
        self.ingress_policy_version = INGRESS_POLICY_VERSION
        self.allowed_generation_units = (*UNITS, APPLICATION_UNIT, DIAGNOSTICS_UNIT, RECEIVER_UNIT)
        self.configured_generation_units = self.allowed_generation_units
        self.release_verifier.ingress_enabled = True

    def enable_certificate(self, verifier):
        _require(self.receiver_verifier is not None and self.certificate_verifier is None
                 and callable(getattr(verifier, 'verify_certificate_process', None)))
        self.certificate_verifier = verifier
        self.certificate_policy_version = CERTIFICATE_POLICY_VERSION
        self.allowed_generation_units = (*UNITS, APPLICATION_UNIT, DIAGNOSTICS_UNIT, RECEIVER_UNIT, CERTIFICATE_UNIT)
        self.configured_generation_units = self.allowed_generation_units
        self.release_verifier.certificate_enabled = True

    def enable_owner_launcher(self, launcher, *, session_profile, limit_path):
        """Policy 10: attach the pinned V5 owner launcher to the policy 9 composition.

        The profile name and limiter path are the manifest constants; V4 is not
        a valid value here, and no request or unit can supply either one.
        """
        _require(self.owner_launcher is None and getattr(self, 'ingress_proof', None) is not None
                 and self.receiver_verifier is not None and self.certificate_verifier is not None)
        _require(getattr(launcher, 'V5', None) == OWNER_SESSION_PROFILE == session_profile
                 and limit_path == OWNER_LOGIN_LIMIT_PATH
                 and callable(getattr(launcher, 'select_owner_profile_from_anchor', None))
                 and callable(getattr(launcher, 'select_owner_negotiation', None)))
        self.owner_launcher = launcher
        self.owner_session_profile = session_profile
        self.owner_limit_path = limit_path

    def enable_owner_ses(self, verifier):
        """Policy 11 (E1): select the inert owner SES sender over the policy 10 composition.

        The verifier must measure the sender release; the FD34 pair is created
        only by the supervisor broker. Nothing here enables a transport.
        """
        _require(getattr(self, 'owner_launcher', None) is not None and self.owner_ses_verifier is None
                 and self.certificate_verifier is not None and self.receiver_verifier is not None
                 and getattr(self, 'ingress_proof', None) is not None
                 and callable(getattr(verifier, 'verify_sender_process', None))
                 and getattr(verifier, 'channel_fd', None) == 34)
        self.owner_ses_verifier = verifier
        self.owner_ses_policy_version = OWNER_SES_POLICY_VERSION
        self.allowed_generation_units = (*UNITS, APPLICATION_UNIT, DIAGNOSTICS_UNIT, RECEIVER_UNIT,
                                         CERTIFICATE_UNIT, OWNER_SES_UNIT)
        self.configured_generation_units = self.allowed_generation_units

    def owner_login_negotiation(self, anchor_bytes, selection, *, clock_sampler):
        """Derive the profile from the pinned anchor, then create the FD9 charged pair.

        Returns the V5-only negotiation (holding the supervisor end) and the
        application end the handoff maps to FD9. A V4 anchor, a recovery-only
        generation or a profile other than the manifest constant is refused
        before any socket exists.
        """
        launcher = self.owner_launcher
        _require(launcher is not None and not getattr(self.release_verifier, 'recovery_only', False))
        try:
            profile = launcher.select_owner_profile_from_anchor(anchor_bytes, selection)
        except Exception:
            raise _unavailable() from None
        _require(profile == self.owner_session_profile == OWNER_SESSION_PROFILE)
        application, supervisor = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            negotiation = launcher.select_owner_negotiation(
                profile, selection, clock_sampler=clock_sampler, channel=supervisor,
                limit_path=self.owner_limit_path, anchor_bytes=anchor_bytes)
        except BaseException:
            application.close()
            supervisor.close()
            raise _unavailable() from None
        return negotiation, application

    def enable_owner_ses_writer(self, verifier, *, veto_module, handoff_module, unix_diag, session_class):
        """Real policy 11 (S4b-4a): the v11 sender plus the optional TLS writer unit.

        The sender verifier must be the v11 one (it measures fd 35). The veto
        owner, the writer broker and the handoff receiver are built per
        generation by `session_class` (the bootstrap constructs it next to the
        FD34 broker); this only records the pinned modules.
        """
        _require(self.owner_ses_verifier is not None and self.owner_ses_writer_verifier is None
                 and getattr(self.owner_ses_verifier, 'handoff_fd', None) == 35
                 and callable(getattr(verifier, 'verify_writer_process', None))
                 and callable(getattr(verifier, 'verify_writer_peer', None))
                 and all(callable(getattr(veto_module, name, None)) for name in
                         ('ArbitrationOwner', 'AttemptLedger', 'VetoOwner', 'WriterBroker'))
                 and callable(getattr(handoff_module, 'HandoffReceiver', None))
                 and callable(getattr(unix_diag, 'paired_for_pid', None)) and callable(session_class))
        self.owner_ses_writer_verifier = verifier
        self.owner_ses_veto_module = veto_module
        self.owner_ses_handoff_module = handoff_module
        self.owner_ses_unix_diag = unix_diag
        self.owner_ses_session_class = session_class
        self.allowed_generation_units = (*UNITS, APPLICATION_UNIT, DIAGNOSTICS_UNIT, RECEIVER_UNIT,
                                         CERTIFICATE_UNIT, OWNER_SES_UNIT, OWNER_SES_WRITER_UNIT)
        self.configured_generation_units = self.allowed_generation_units
        self.optional_generation_units = (OWNER_SES_WRITER_UNIT,)

    def verify_chain(self):
        """Run the already-pinned V2 source/manifest verifier."""
        result = self._verify_chain()
        _require(result is not None)
        return result

    def load_policy(self, payload=None):
        """Validate policy bytes captured by the V2 entrypoint.

        Production callers pass the already captured bytes.  A missing
        payload is rejected rather than reopening a mutable pathname.
        """
        # capture_chain already verifies each digest, reopens every path
        # and rechecks the manifest. Use this one authenticated snapshot for
        # both policy and artifacts, never a cache across inspections.
        captured = self._verify_chain()
        _require(isinstance(captured, tuple) and len(captured) == 2)
        manifest, files = captured
        _require(isinstance(manifest, dict) and isinstance(files, dict))
        raw_for_digest = None
        if payload is None:
            role_policy = manifest.get("rolePolicy")
            path = role_policy.get("path") if isinstance(role_policy, dict) else None
            raw = files.get(path) if isinstance(path, str) else None
            _require(isinstance(raw, (bytes, bytearray)))
            raw_for_digest = raw
            try:
                payload = json.loads(bytes(raw).decode("ascii"), object_pairs_hook=_strict_object)
            except (UnicodeError, ValueError, TypeError):
                raise _unavailable() from None
        if raw_for_digest is not None:
            self.policy_digest = hashlib.sha256(bytes(raw_for_digest)).hexdigest()
        _require(isinstance(payload, dict) and set(payload) == {
            "version", "profile", "units", "helpers", "artifacts", "fragments"
        })
        if getattr(self, 'ingress_proof', None) is not None:
            _require(self.certificate_verifier is not None and self.receiver_verifier is not None)
        if getattr(self, 'owner_launcher', None) is not None:
            _require(getattr(self, 'ingress_proof', None) is not None)
        if getattr(self, 'owner_ses_verifier', None) is not None:
            _require(getattr(self, 'owner_launcher', None) is not None)
        expected_version = OWNER_SES_POLICY_VERSION if getattr(self, 'owner_ses_verifier', None) is not None else OWNER_LAUNCHER_POLICY_VERSION if getattr(self, 'owner_launcher', None) is not None else INGRESS_PROOF_POLICY_VERSION if getattr(self, 'ingress_proof', None) is not None else CERTIFICATE_POLICY_VERSION if self.certificate_verifier is not None else INGRESS_POLICY_VERSION if self.receiver_verifier is not None else DIAGNOSTICS_POLICY_VERSION if self.diagnostics_verifier is not None else APPLICATION_POLICY_VERSION if self.application_verifier is not None else POLICY_VERSION
        _require(payload["version"] == expected_version and payload["profile"] == PROFILE)
        units = payload["units"]
        _require(isinstance(units, dict) and set(units) == set(self.configured_generation_units))
        checked_units = {}
        required_artifacts = set()
        hooks = ("ExecStart", "ExecCondition", "ExecStartPre", "ExecStartPost",
                 "ExecReload", "ExecStop", "ExecStopPost")
        for unit in self.configured_generation_units:
            raw = units[unit]
            _require(isinstance(raw, dict) and set(raw) == set(hooks))
            checked = {}
            for hook in hooks:
                entries = raw[hook]
                _require(isinstance(entries, list) and len(entries) <= 4)
                _require(hook != "ExecStart" or len(entries) == 1)
                checked[hook] = tuple(_canonical_hook(item) for item in entries)
                for path, argv, _ignored in checked[hook]:
                    for item in (path, *argv[1:]):
                        if item.startswith("/opt/"):
                            required_artifacts.add(item)
            checked_units[unit] = checked
        artifacts = payload["artifacts"]
        _require(isinstance(artifacts, dict) and set(artifacts) == required_artifacts)
        checked_artifacts = {}
        for path, digest in artifacts.items():
            _require(_valid_abs_path(path) and _valid_digest(digest))
            checked_artifacts[path] = digest
        fragments = payload["fragments"]
        _require(isinstance(fragments, dict) and set(fragments) == set(self.configured_generation_units) | {
            "posta-coordinator-supervisor.service", "posta-authority-v2-dispatch.service",
            "posta-witness-observe.socket", "posta-witness-egress-main.socket",
            "posta-witness-egress-dlq.socket",
        } | ({'posta-receiver.socket'} if self.receiver_verifier is not None else set()))
        _require(all(_valid_digest(value) for value in fragments.values()))
        checked_helpers = _validate_helpers(payload["helpers"])
        # The helper source path and digest must be the same root-pinned bytes
        # captured by the V2 entrypoint; policy text alone is not provenance.
        sources = manifest.get("sources")
        _require(isinstance(sources, dict))
        pinned_fragments = manifest.get("fragments")
        _require(isinstance(pinned_fragments, dict))
        for path, digest in checked_artifacts.items():
            _require(sources.get(path) == digest and isinstance(files.get(path), bytes))
            _require(hashlib.sha256(files[path]).hexdigest() == digest)
        for unit, digest in fragments.items():
            path = "/etc/systemd/system/" + unit
            _require(pinned_fragments.get(path) == digest and isinstance(files.get(path), bytes))
            _require(hashlib.sha256(files[path]).hexdigest() == digest)
        for spec in checked_helpers.values():
            _require(sources.get(spec["source"]) == spec["sha256"])
            _require(isinstance(files.get(spec["source"]), (bytes, bytearray)))
            _require(hashlib.sha256(bytes(files[spec["source"]])).hexdigest() == spec["sha256"])
        return {
            "units": checked_units,
            "helpers": checked_helpers,
            "artifacts": checked_artifacts,
            "fragments": dict(fragments),
        }

    @staticmethod
    def _properties(unit):
        _require(unit in (*UNITS, APPLICATION_UNIT, DIAGNOSTICS_UNIT, RECEIVER_UNIT, CERTIFICATE_UNIT, OWNER_SES_UNIT,
                          OWNER_SES_WRITER_UNIT))
        result = subprocess.run(
            ["/usr/bin/systemctl", "--system", "show", "--all",
             "--property=" + ",".join(SERVICE_PROPERTIES), unit],
            check=True, capture_output=True, text=True, timeout=10,
            env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
        ).stdout.splitlines()
        _require(result and all("=" in line for line in result))
        props = dict(line.split("=", 1) for line in result)
        _require(len(props) == len(result) and set(props) == set(SERVICE_PROPERTIES))
        return props

    def activation_ids_ready(self, population):
        """Schedule a strict scan after credential drop and the Node exec boundary."""
        allowed = set(self.allowed_generation_units)
        _require(allowed - set(self.optional_generation_units) <= set(population) <= allowed)
        # The coordinator authenticates the supervisor through a transient
        # systemctl child before sending its launcher request. While blocked
        # waiting for the response it cannot fork that child mid-inspection.
        pending = getattr(self, 'launcher_request_pending', None)
        if not self.launcher_mode_sent and pending is not None and not pending():
            return False
        for unit, processes in population.items():
            # The coordinator first authenticates its single launcher. After
            # that handshake, the launchers run short-lived setup processes
            # while pairing, before the coordinator forks its two helpers.
            if self.launcher_mode_sent:
                if unit == UNITS[0] and len(processes) != 3:
                    return False
                if unit in (APPLICATION_UNIT, DIAGNOSTICS_UNIT) and len(processes) != 1:
                    return False
            user, group = ROLE_IDENTITIES[unit]
            uid, gid = pwd.getpwnam(user).pw_uid, grp.getgrnam(group).gr_gid
            _require(uid > 0 and gid > 0 and processes)
            for pid in processes:
                try:
                    if (_proc_ids(pid, "Uid:") != (uid,) * 4
                            or _proc_ids(pid, "Gid:") != (gid,) * 4):
                        return False
                except FileNotFoundError:
                    # A setup process disappeared between the cgroup and proc
                    # reads. This population cannot count as a stable sample.
                    return False
            # PID sets alone can straddle exec. This only schedules the scan,
            # which still authenticates the complete release and process tree.
            if self.launcher_mode_sent and unit in (UNITS[0], APPLICATION_UNIT, DIAGNOSTICS_UNIT):
                if sum(_proc_exe(pid).endswith("/node") for pid in processes) != 1:
                    return False
        return True

    def capture_role_batch(self, units):
        """Bind one systemctl response to the exact members of one slice scan."""
        _require(isinstance(units, tuple) and units and len(set(units)) == len(units))
        _require(set(units).issubset(self.allowed_generation_units))
        result = subprocess.run(
            ["/usr/bin/systemctl", "--system", "show", "--all", "--no-pager",
             "--property=Id," + ",".join(SERVICE_PROPERTIES), *units],
            check=True, capture_output=True, text=True, timeout=10,
            env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
        )
        captured = {}
        for block in result.stdout.rstrip("\n").split("\n\n"):
            lines = block.splitlines()
            _require(lines and all("=" in line for line in lines))
            props = dict(line.split("=", 1) for line in lines)
            _require(len(props) == len(lines) and set(props) == {"Id", *SERVICE_PROPERTIES})
            unit = props.pop("Id")
            _require(unit in units and unit not in captured)
            captured[unit] = props
        _require(set(captured) == set(units))

        def inspect(unit, **kwargs):
            _require(unit in captured)
            return self._inspect_role(unit, captured[unit], **kwargs)
        return inspect

    @staticmethod
    def _effective_commands(unit):
        hooks = ("ExecStart", "ExecCondition", "ExecStartPre", "ExecStartPost",
                 "ExecReload", "ExecStop", "ExecStopPost")
        suffix = "".join(ch if ch.isascii() and ch.isalnum() else f"_{ord(ch):02x}" for ch in unit)
        lines = subprocess.run(
            ["/usr/bin/busctl", "--system", "--json=short", "get-property",
             "org.freedesktop.systemd1", "/org/freedesktop/systemd1/unit/" + suffix,
             "org.freedesktop.systemd1.Service", *hooks],
            check=True, capture_output=True, text=True, timeout=10,
            env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
        ).stdout.splitlines()
        _require(len(lines) == len(hooks))
        observed = {}
        try:
            for hook, line in zip(hooks, lines):
                value = json.loads(line, object_pairs_hook=_strict_object)
                _require(isinstance(value, dict) and value.get("type") == "a(sasbttttuii)" and set(value) == {"type", "data"})
                entries = value["data"]
                _require(isinstance(entries, list) and len(entries) <= 4)
                checked = []
                for entry in entries:
                    _require(isinstance(entry, list) and len(entry) == 10 and isinstance(entry[0], str))
                    _require(isinstance(entry[1], list) and all(isinstance(item, str) for item in entry[1]))
                    _require(entry[2] is False)
                    checked.append((entry[0], tuple(entry[1]), False))
                observed[hook] = tuple(checked)
        except (ValueError, TypeError):
            raise _unavailable() from None
        return observed

    def role_identity(self, unit, *, cgroup_processes, stopping=False,
                      allow_starting=False, policy=None):
        _require(sys_platform_linux_root())
        _require(unit in self.allowed_generation_units and isinstance(cgroup_processes, frozenset) and cgroup_processes)
        _require(all(isinstance(pid, int) and not isinstance(pid, bool) and pid > 1 for pid in cgroup_processes))
        return self._inspect_role(unit, self._properties(unit), cgroup_processes=cgroup_processes,
                                  stopping=stopping, allow_starting=allow_starting, policy=policy)

    def _inspect_role(self, unit, props, *, cgroup_processes, stopping, allow_starting, policy):
        _require(sys_platform_linux_root())
        _require(unit in self.allowed_generation_units and isinstance(cgroup_processes, frozenset) and cgroup_processes)
        _require(all(isinstance(pid, int) and not isinstance(pid, bool) and pid > 1 for pid in cgroup_processes))
        try:
            main_pid = int(props["MainPID"], 10)
            control_pid = int(props["ControlPID"], 10)
        except (KeyError, ValueError):
            raise _unavailable() from None
        expected_user, expected_group = ROLE_IDENTITIES[unit]
        expected_cgroup = GENERATION_PREFIX + unit
        states = ("active", "activating", "deactivating") if stopping else ("active", "activating")
        sandbox = SANDBOX[unit]
        _require(
            props["ControlGroup"] == expected_cgroup
            and props["Restart"] == "no"
            and props["LoadState"] == "loaded"
            and props["FragmentPath"] == "/etc/systemd/system/" + unit
            and props["DropInPaths"] == ""
            and props["NeedDaemonReload"] == "no"
            and props["User"] == expected_user
            and props["Group"] == expected_group
            and props["Slice"] == GENERATION_SLICE
            and props["ActiveState"] in states
            and re.fullmatch(r"[0-9a-f]{32}", props["InvocationID"]) is not None
        )
        for key, expected in sandbox.items():
            _require(sandbox_property_matches(key, props[key], expected))
        _require(isinstance(policy, dict) and isinstance(policy.get("units"), dict))
        _require(self._effective_commands(unit) == policy["units"][unit])
        if allow_starting and main_pid > 1 and unit in (
                APPLICATION_UNIT, DIAGNOSTICS_UNIT, "posta-intake-coordinator.service"):
            command = _proc_cmdline(main_pid)
            phase = ('launcher' if command == list(policy["units"][unit]["ExecStart"][0][1])
                     else 'node' if command[:1] == ["/proc/self/fd/19"] else 'transitional')
            print(f'activation unit={unit} phase={phase} processes={len(cgroup_processes)}',
                  file=sys.stderr, flush=True)
        if unit == OWNER_SES_WRITER_UNIT:
            return self._inspect_owner_ses_writer(unit, props, main_pid=main_pid, control_pid=control_pid,
                                                  cgroup_processes=cgroup_processes, policy=policy,
                                                  expected_cgroup=expected_cgroup)
        if unit == OWNER_SES_UNIT:
            return self._inspect_owner_ses(unit, props, main_pid=main_pid, control_pid=control_pid,
                                           cgroup_processes=cgroup_processes, allow_starting=allow_starting,
                                           policy=policy, expected_cgroup=expected_cgroup)
        if unit in (APPLICATION_UNIT, DIAGNOSTICS_UNIT, RECEIVER_UNIT, CERTIFICATE_UNIT):
            verifier = self.certificate_verifier if unit == CERTIFICATE_UNIT else self.application_verifier if unit == APPLICATION_UNIT else self.receiver_verifier if unit == RECEIVER_UNIT else self.diagnostics_verifier
            _require(verifier is not None)
            _require(main_pid > 1 and control_pid == 0 and cgroup_processes == frozenset((main_pid,)))
            _require(_proc_cgroup(main_pid).count('0::' + expected_cgroup) == 1)
            starting = not bool(getattr(self.certificate_pair, 'established', False)) if unit == CERTIFICATE_UNIT else _proc_cmdline(main_pid) == list(policy['units'][unit]['ExecStart'][0][1])
            _require(not starting or allow_starting)
            verify_process = verifier.verify_certificate_process if unit == CERTIFICATE_UNIT else verifier.verify_receiver_process if unit == RECEIVER_UNIT else verifier.verify_application_process
            _require(verify_process(main_pid, starting=starting) is True)
            if starting:
                return None
            owner = (main_pid, _proc_starttime(main_pid), props['InvocationID'])
            prior_owner = self.certificate_owner if unit == CERTIFICATE_UNIT else self.application_owner if unit == APPLICATION_UNIT else self.receiver_owner if unit == RECEIVER_UNIT else self.diagnostics_owner
            _require(prior_owner is None or owner == prior_owner)
            if unit == CERTIFICATE_UNIT:
                self.certificate_owner = owner
            elif unit == APPLICATION_UNIT:
                self.application_owner = owner
            elif unit == RECEIVER_UNIT:
                self.receiver_owner = owner
            else:
                self.diagnostics_owner = owner
            return (unit, main_pid, props['InvocationID'], expected_cgroup, cgroup_processes)
        # Type=simple exposes the pinned Python launcher as MainPID while it
        # is still opening the release and forking the two peer helpers.  This
        # is a bounded observation only: the trusted release verifier must
        # authenticate the selected launcher and every process currently
        # present in the cgroup.  A caller cannot turn this into a generic
        # "Python is good enough" bypass by omitting the verifier.
        # Once exec has replaced the launcher, use the complete Node/helper
        # verification below even before all other roles have converged. The
        # argv comparison selects the verifier; it does not authenticate a PID.
        if (allow_starting and unit == "posta-intake-coordinator.service"
                and props["ActiveState"] in ("active", "activating")
                and main_pid > 1 and control_pid == 0
                and _proc_cmdline(main_pid) == list(policy["units"][unit]["ExecStart"][0][1])):
            _require(main_pid in cgroup_processes)
            _require(_proc_cgroup(main_pid).count("0::" + expected_cgroup) == 1)
            self._verify_release_starting(main_pid, cgroup_processes)
            return None
        if allow_starting and props["ActiveState"] == "activating" and main_pid == 0 and control_pid > 1:
            _require(cgroup_processes == frozenset((control_pid,)))
            _require(_proc_cgroup(control_pid).count("0::" + expected_cgroup) == 1)
            return None
        _require(main_pid > 1 and control_pid == 0 and cgroup_processes.__contains__(main_pid))
        if unit == "posta-intake-coordinator.service":
            _require(len(cgroup_processes) == 3)
            _require(policy is not None)
            _require(self.release_verifier is not None)
            self._validate_coordinator_helpers(main_pid, cgroup_processes, policy)
        else:
            _require(cgroup_processes == frozenset((main_pid,)))
        _require(_proc_cgroup(main_pid).count("0::" + expected_cgroup) == 1)
        return (unit, main_pid, props["InvocationID"], expected_cgroup, frozenset(cgroup_processes))

    def _inspect_owner_ses(self, unit, props, *, main_pid, control_pid, cgroup_processes,
                           allow_starting, policy, expected_cgroup):
        """Policy 11 sender: one process, measured release, FD34 from the broker only.

        While the pinned Python launcher still runs (before Node exec) only the
        launcher is checked and only before convergence. Once Node runs, the
        complete release check applies and the supervisor's pair must already
        be established; a sender holding any other FD34 is refused.
        """
        verifier = self.owner_ses_verifier
        _require(verifier is not None and unit == OWNER_SES_UNIT)
        _require(main_pid > 1 and control_pid == 0 and cgroup_processes == frozenset((main_pid,)))
        _require(_proc_cgroup(main_pid).count('0::' + expected_cgroup) == 1)
        starting = _proc_cmdline(main_pid) == list(policy['units'][unit]['ExecStart'][0][1])
        _require(not starting or allow_starting)
        if not starting:
            _require(getattr(self.owner_ses_pair, 'established', False) is True)
        _require(verifier.verify_sender_process(main_pid, starting=starting) is True)
        if starting:
            return None
        pair = self.owner_ses_pair
        _require(getattr(pair, 'data_identity', None) is not None
                 and _proc_fd_identity(main_pid, 34) == pair.data_identity)
        owner = (main_pid, _proc_starttime(main_pid), props['InvocationID'])
        _require(self.owner_ses_owner is None or owner == self.owner_ses_owner)
        self.owner_ses_owner = owner
        return (unit, main_pid, props['InvocationID'], expected_cgroup, cgroup_processes)

    def _inspect_owner_ses_writer(self, unit, props, *, main_pid, control_pid, cgroup_processes, policy,
                                  expected_cgroup):
        """Policy 11 writer: present only while the session expects its one attempt.

        One process, the unit's MainPID, pinned (pid, start, InvocationID) at
        dispatch. Before the broker hands its descriptors over it is the
        launcher (argv and fds 0-2 plus the broker socket); afterwards it is the
        writer. Any other writer cgroup, including one after the outcome, fails.
        """
        verifier = self.owner_ses_writer_verifier
        session = self.owner_ses_session
        _require(verifier is not None and session is not None and unit == OWNER_SES_WRITER_UNIT
                 and session.writer_expected() is True)
        _require(main_pid > 1 and control_pid == 0 and cgroup_processes == frozenset((main_pid,)))
        _require(_proc_cgroup(main_pid).count('0::' + expected_cgroup) == 1)
        _require(session.writer_owner() == (main_pid, _proc_starttime(main_pid), props['InvocationID']))
        launcher = _proc_cmdline(main_pid) == list(policy['units'][unit]['ExecStart'][0][1])
        _require(not launcher or session.launcher_phase() is True)
        _require(verifier.verify_writer_process(main_pid, launcher=launcher) is True)
        return (unit, main_pid, props['InvocationID'], expected_cgroup, cgroup_processes)

    def _validate_coordinator_helpers(self, main_pid, processes, policy):
        helpers = policy.get("helpers") if isinstance(policy, dict) else None
        _require(isinstance(helpers, dict) and set(helpers) == {"authority", "witness"})
        helper_pids = set(processes) - {main_pid}
        _require(len(helper_pids) == 2)
        expected_uids = {item["uid"] for item in helpers.values()}
        _require(len(expected_uids) == 1)
        # Pin the complete set before inspecting any member. A helper may be
        # replaced while the other helper is still being verified.
        starts = {pid: _proc_starttime(pid) for pid in (main_pid, *sorted(helper_pids))}
        self._validate_coordinator_main(main_pid)
        # Both peers and both observations share one nonrenewable budget.
        deadline = time.monotonic() + 1
        for kind, spec in helpers.items():
            matches = [pid for pid in helper_pids if _proc_parent(pid) == main_pid]
            _require(matches)
            match = None
            for pid in matches:
                if (_proc_cmdline(pid) == list(spec["argv"])
                        and self._helper_fd_set(kind, pid, deadline) == set(spec["fdSet"])
                        and _proc_exe(pid).split("/")[-1].startswith("python3")
                        and _proc_fd_digest(pid, spec["sourceFd"]) == spec["sha256"]):
                    match = pid
                    break
            _require(match is not None)
            _require(_proc_uid(match) == spec["uid"])
            _require(_proc_gid(match) == spec["gid"])
            self._verify_release_helper(kind, match, spec["sourceFd"], deadline)
            helper_pids.remove(match)
        _require(not helper_pids)
        final_starts = {pid: _proc_starttime(pid) for pid in starts}
        final_parents = {pid: _proc_parent(pid) for pid in starts if pid != main_pid}
        _require(final_starts == starts and all(parent == main_pid for parent in final_parents.values()))

    def _helper_fd_set(self, kind, pid, deadline):
        if self.release_verifier is None:
            return _proc_fd_set(pid)
        return self.release_verifier.helper_fd_set(kind, pid, deadline=deadline)

    def _verify_release_main(self, main_pid):
        verifier = self.release_verifier
        _require(verifier is not None and callable(getattr(verifier, "verify_main_process", None)))
        try:
            result = verifier.verify_main_process(main_pid, required_fds=(19, 20, 21, 22, 25))
        except (OSError, RuntimeError, TypeError, ValueError):
            raise _unavailable() from None
        _require(result is True)

    def _verify_release_starting(self, main_pid, processes):
        """Authenticate the selected Python launcher during its short phase.

        The verifier is constructed by the pinned V2 entrypoint from the
        existing release-selection capture.  It owns the launcher/executable
        and argv checks as well as partial helper pinning; this profile only
        supplies the observed process set and refuses any verifier that does
        not explicitly implement the starting-phase contract.
        """
        verifier = self.release_verifier
        _require(verifier is not None and callable(getattr(verifier, "verify_starting_process", None)))
        _require(isinstance(processes, frozenset) and main_pid in processes)
        try:
            result = verifier.verify_starting_process(
                main_pid, processes=tuple(sorted(processes)),
            )
        except (OSError, RuntimeError, TypeError, ValueError):
            raise _unavailable() from None
        _require(result is True)

    def _verify_release_helper(self, kind, pid, source_fd, deadline):
        verifier = self.release_verifier
        # Direct helper validation remains a test seam; production role_identity
        # rejects a missing verifier before reaching this method.
        if verifier is None:
            return
        _require(callable(getattr(verifier, "verify_helper_process", None)))
        try:
            result = verifier.verify_helper_process(kind, pid, source_fd=source_fd, deadline=deadline)
        except (OSError, RuntimeError, TypeError, ValueError):
            raise _unavailable() from None
        _require(result is True)

    def _validate_coordinator_main(self, main_pid):
        self._verify_release_main(main_pid)
        _require(_proc_exe(main_pid).split("/")[-1] == "node")
        expected_fds = {0, 1, 2, 3, 4, 5, 6, 19, 20, 21, 22, 23, 24, 25}
        if self.application_verifier is not None and not getattr(self.release_verifier, 'recovery_only', False):
            expected_fds.add(7)
            _require(_proc_fd_socket(main_pid, 7))
        if self.diagnostics_verifier is not None and not getattr(self.release_verifier, 'recovery_only', False):
            _require(_proc_fd_socket(main_pid, 8))
        if getattr(self.release_verifier, "main_checkpoint_v2", False):
            expected_fds.add(9)
        _require(_proc_fd_set(main_pid) >= expected_fds)
        node_info = _proc_fd_identity(main_pid, 19)
        exe_info = _proc_exe_identity(main_pid)
        _require(node_info == exe_info)
        _require(_proc_fd_regular_owned(main_pid, 19, executable=True))
        for fd_number in (5, 20, 21, 22, 25):
            _require(_proc_fd_regular_owned(main_pid, fd_number))
        for fd_number in (6, 23, 24):
            _require(_proc_fd_socket(main_pid, fd_number))
        loader = base64.b64encode(_proc_fd_data(main_pid, 21)).decode("ascii")
        expected = [
            "/proc/self/fd/19", "--no-addons", "--permission", "--allow-worker",
            "--allow-fs-read=/proc/self/fd/3",
            "--allow-fs-read=/proc/self/fd/4",
            "--allow-fs-read=/proc/self/fd/5",
            "--allow-fs-read=/proc/self/fdinfo/6",
            *(("--allow-fs-read=/proc/self/fdinfo/7",) if self.application_verifier is not None and not getattr(self.release_verifier, 'recovery_only', False) else ()),
            *(("--allow-fs-read=/proc/self/fdinfo/8",) if self.diagnostics_verifier is not None and not getattr(self.release_verifier, 'recovery_only', False) else ()),
            *(("--allow-fs-read=/proc/self/fdinfo/33",) if self.certificate_verifier is not None and not getattr(self.release_verifier, 'recovery_only', False) else ()),
            *(("--allow-fs-read=/proc/self/fd/9", "--allow-fs-read=/var/lib/posta-main-checkpoint-migration") if getattr(self.release_verifier, "main_checkpoint_v2", False) else ()),
            "--allow-fs-read=/etc/posta/intake/posta-intake-main-anchor.sha256",
            "--allow-fs-read=/proc/sys/kernel/random/boot_id",
            "--allow-fs-read=/var/lib/posta-intake-coordinator",
            "--allow-fs-read=/run/credentials/posta-intake-coordinator.service",
            "--allow-fs-read=/proc/self/fdinfo/23",
            "--allow-fs-read=/proc/self/fdinfo/24",
            "--allow-fs-read=/proc/self/fd/25",
            "--allow-fs-read=/proc/self/fd/20",
            "--allow-fs-read=/proc/self/fd/21",
            "--allow-fs-read=/proc/self/fd/22",
            "--allow-fs-write=/proc/self/fd/3",
            "--allow-fs-write=/proc/self/fd/4",
            "--allow-fs-write=/var/lib/posta-intake-coordinator/main.sqlite-wal",
            "--allow-fs-write=/var/lib/posta-intake-coordinator/main.sqlite-shm",
            "--allow-fs-write=/var/lib/posta-intake-coordinator/spool.sqlite-wal",
            "--allow-fs-write=/var/lib/posta-intake-coordinator/spool.sqlite-shm",
            "--experimental-loader=data:text/javascript;base64," + loader,
            "--import=posta:intake-bootstrap", "--input-type=module",
            "--eval=import 'posta:intake-entry';",
        ]
        _require(_proc_cmdline(main_pid) == expected)

    def verify_host(self, expected, *, proc_root=Path("/proc"), user_lookup=pwd.getpwnam,
                    group_lookup=grp.getgrnam):
        """Verify the exact V2 role process sets observed by the slice scan."""
        _require(isinstance(expected, dict) and set(expected).issubset(set(self.allowed_generation_units)))
        _require(callable(user_lookup) and callable(group_lookup))
        expected_uids = {}
        expected_gids = {}
        for unit in self.configured_generation_units:
            user, group = ROLE_IDENTITIES[unit]
            entry = user_lookup(user)
            _require(isinstance(entry.pw_uid, int) and entry.pw_uid > 0)
            _require(entry.pw_uid not in expected_uids)
            expected_uids[entry.pw_uid] = unit
            gid = group_lookup(group).gr_gid
            _require(type(gid) is int and gid > 0 and gid not in expected_gids.values())
            expected_gids[unit] = gid
        observed = {}
        for unit, value in expected.items():
            _require(isinstance(value, dict))
            _require(value.get("cgroup") == GENERATION_PREFIX + unit)
            _require(isinstance(value.get("pids"), frozenset) and value["pids"])
            for pid in value["pids"]:
                _require(_PID.fullmatch(str(pid)) is not None)
                uid = _proc_uid(int(pid), proc_root=proc_root)
                _require(expected_uids.get(uid) == unit)
                _require(_proc_gid(int(pid), proc_root=proc_root) == expected_gids[unit])
                _require(_proc_cgroup(int(pid), proc_root=proc_root).count("0::" + value["cgroup"]) == 1)
                _require(int(pid) in value["pids"])
                observed[int(pid)] = unit
        expected_pids = {pid for value in expected.values() for pid in value["pids"]}
        _require(set(observed) == expected_pids)

        def scan():
            found = {}
            try:
                names = os.listdir(proc_root)
            except OSError:
                raise _unavailable() from None
            for name in names:
                if not _PID.fullmatch(name):
                    continue
                pid = int(name, 10)
                try:
                    uids = _proc_ids(pid, "Uid:", proc_root=proc_root)
                    if not set(uids).intersection(expected_uids):
                        continue
                    _require(len(set(uids)) == 1)
                    uid = uids[0]
                    cgroup = _proc_cgroup(pid, proc_root=proc_root)
                except FileNotFoundError:
                    # A process can disappear between the directory scan and
                    # the proc leaf read. The second scan closes that race.
                    continue
                unit = expected_uids.get(uid)
                if unit is None:
                    continue
                value = expected.get(unit)
                _require(value is not None and pid in value["pids"])
                _require(_proc_gid(pid, proc_root=proc_root) == expected_gids[unit])
                _require(cgroup.count("0::" + value["cgroup"]) == 1)
                _require(pid not in found)
                found[pid] = unit
            _require(set(found) == expected_pids)
            return found

        first = scan()
        second = scan()
        _require(first == second)
        return True


def sys_platform_linux_root():
    return sys.platform == "linux" and os.geteuid() == 0


def _proc_path(pid, leaf, proc_root=Path("/proc")):
    return Path(proc_root) / str(pid) / leaf


def _proc_status(pid, proc_root=Path("/proc")):
    try:
        return _proc_path(pid, "status", proc_root).read_text(encoding="ascii")
    except FileNotFoundError:
        raise
    except (OSError, UnicodeError):
        raise _unavailable() from None


def _proc_ids(pid, label, *, proc_root=Path("/proc")):
    _require(label in ("Uid:", "Gid:"))
    matches = [line for line in _proc_status(pid, proc_root).splitlines() if line.startswith(label)]
    _require(len(matches) == 1)
    fields = matches[0].split()
    _require(len(fields) == 5 and fields[0] == label)
    try:
        values = tuple(int(item, 10) for item in fields[1:])
    except ValueError:
        raise _unavailable() from None
    _require(all(0 <= value <= 2 ** 32 - 1 for value in values))
    return values


def _proc_uid(pid, *, proc_root=Path("/proc")):
    values = _proc_ids(pid, "Uid:", proc_root=proc_root)
    _require(len(set(values)) == 1)
    return values[0]


def _proc_gid(pid, *, proc_root=Path("/proc")):
    values = _proc_ids(pid, "Gid:", proc_root=proc_root)
    _require(len(set(values)) == 1)
    return values[0]


def _proc_parent(pid, *, proc_root=Path("/proc")):
    for line in _proc_status(pid, proc_root).splitlines():
        if line.startswith("PPid:"):
            fields = line.split()
            _require(len(fields) == 2 and _PID.fullmatch(fields[1]) is not None)
            return int(fields[1], 10)
    raise _unavailable()


def _proc_cmdline(pid, *, proc_root=Path("/proc")):
    try:
        raw = _proc_path(pid, "cmdline", proc_root).read_bytes()
    except OSError:
        raise _unavailable() from None
    _require(raw and raw.endswith(b"\0") and len(raw) <= 65536)
    return raw[:-1].split(b"\0") and [item.decode("utf-8") for item in raw[:-1].split(b"\0")]


def _proc_fd_set(pid, *, proc_root=Path("/proc")):
    try:
        names = os.listdir(_proc_path(pid, "fd", proc_root))
    except OSError:
        raise _unavailable() from None
    _require(all(_FD.fullmatch(name) for name in names))
    return {int(name, 10) for name in names}


def _proc_exe(pid, *, proc_root=Path("/proc")):
    try:
        value = os.readlink(_proc_path(pid, "exe", proc_root))
    except OSError:
        raise _unavailable() from None
    _require(value.startswith("/") and os.path.normpath(value) == value)
    return value


def _proc_starttime(pid, *, proc_root=Path("/proc")):
    try:
        raw = _proc_path(pid, "stat", proc_root).read_text(encoding="ascii")
    except (OSError, UnicodeError):
        raise _unavailable() from None
    close = raw.rfind(")")
    _require(close > 0)
    fields = raw[close + 2:].split()
    # Field 22 in /proc/<pid>/stat; the suffix starts at field 3.
    # An exited child can retain both its PID and start time until waitpid.
    _require(len(fields) > 19 and fields[0] in ("R", "S", "D", "T", "t", "I", "W")
             and re.fullmatch(r"[0-9]+", fields[19]) is not None)
    return int(fields[19], 10)


def _proc_fd_digest(pid, fd_number, *, proc_root=Path("/proc")):
    _require(isinstance(fd_number, int) and fd_number >= 0)
    path = _proc_path(pid, "fd", proc_root) / str(fd_number)
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_CLOEXEC)
    except OSError:
        raise _unavailable() from None
    try:
        return hashlib.sha256(_proc_fd_data_from_descriptor(descriptor)).hexdigest()
    finally:
        os.close(descriptor)


def _proc_fd_data_from_descriptor(descriptor):
    value = bytearray()
    offset = 0
    while offset <= 16 * 1024 * 1024:
        chunk = os.pread(descriptor, min(65536, 16 * 1024 * 1024 + 1 - offset), offset)
        if not chunk:
            break
        value.extend(chunk)
        offset += len(chunk)
    _require(0 < offset <= 16 * 1024 * 1024)
    return bytes(value)


def _proc_fd_data(pid, fd_number, *, proc_root=Path("/proc")):
    _require(isinstance(fd_number, int) and fd_number >= 0)
    path = _proc_path(pid, "fd", proc_root) / str(fd_number)
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_CLOEXEC)
    except OSError:
        raise _unavailable() from None
    try:
        return _proc_fd_data_from_descriptor(descriptor)
    finally:
        os.close(descriptor)


def _proc_fd_identity(pid, fd_number, *, proc_root=Path("/proc")):
    try:
        return os.stat(_proc_path(pid, "fd", proc_root) / str(fd_number), follow_symlinks=True).st_dev, os.stat(_proc_path(pid, "fd", proc_root) / str(fd_number), follow_symlinks=True).st_ino
    except OSError:
        raise _unavailable() from None


def _proc_fd_stat(pid, fd_number, *, proc_root=Path("/proc")):
    _require(isinstance(fd_number, int) and fd_number >= 0)
    path = _proc_path(pid, "fd", proc_root) / str(fd_number)
    try:
        return os.stat(path, follow_symlinks=True)
    except OSError:
        raise _unavailable() from None


def _proc_fd_regular_owned(pid, fd_number, *, executable=False, proc_root=Path("/proc")):
    info = _proc_fd_stat(pid, fd_number, proc_root=proc_root)
    _require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1)
    _require(not info.st_mode & 0o022)
    if executable:
        _require(info.st_mode & 0o111)
    return True


def _proc_fd_socket(pid, fd_number, *, proc_root=Path("/proc")):
    _require(stat.S_ISSOCK(_proc_fd_stat(pid, fd_number, proc_root=proc_root).st_mode))
    return True


def _proc_exe_identity(pid, *, proc_root=Path("/proc")):
    try:
        info = os.stat(_proc_path(pid, "exe", proc_root), follow_symlinks=True)
        return info.st_dev, info.st_ino
    except OSError:
        raise _unavailable() from None


def _proc_cgroup(pid, *, proc_root=Path("/proc")):
    try:
        return _proc_path(pid, "cgroup", proc_root).read_text(encoding="ascii")
    except FileNotFoundError:
        raise
    except (OSError, UnicodeError):
        raise _unavailable() from None


def make_role_profile(*, chain_verifier, ledger, release_verifier=None):
    return RoleProfileV2(
        chain_verifier=chain_verifier,
        ledger=ledger,
        release_verifier=release_verifier,
    )

