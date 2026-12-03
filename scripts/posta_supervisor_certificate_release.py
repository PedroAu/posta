#!/usr/bin/python3
"""Verify the pinned, single-process SNS certificate service."""
import grp
import hashlib
import os
import pwd
import re
import stat

SERVICE = '/opt/posta/libexec/posta-sns-certificate-service.py'
TRANSPORT = '/opt/posta/libexec/posta_sns_certificate_transport.py'
PAIR = '/opt/posta/libexec/posta_sns_certificate_pair_peer.py'
CONFIG = '/etc/posta/intake/posta-sns-certificate-config.json'
UNIT = '/etc/systemd/system/posta-sns-certificate.service'
SELECTION = '/etc/posta/intake/posta-intake-coordinator-release-selection.json'
PINS = {
    '/etc/posta/intake/posta-sns-certificate-service-sha256': SERVICE,
    '/etc/posta/intake/posta-sns-certificate-transport-sha256': TRANSPORT,
    '/etc/posta/intake/posta-sns-certificate-pair-sha256': PAIR,
    '/etc/posta/intake/posta-sns-certificate-config-sha256': CONFIG,
}


def _fail():
    raise RuntimeError('certificate release unavailable')


class CertificateReleaseVerifier:
    def __new__(cls, *, read_protected, manifest, captured, base_release_module):
        if not callable(read_protected) or not isinstance(manifest, dict) or not isinstance(captured, dict):
            _fail()

        class Implementation(base_release_module.ReleaseVerifier):
            def __init__(self):
                self._closed = False
                self.read_protected = read_protected
                self._expected = {}
                for path, group in [(SERVICE, 'sources'), (TRANSPORT, 'sources'),
                                    (PAIR, 'sources'), (CONFIG, 'sources'),
                                    *((path, 'sources') for path in PINS), (UNIT, 'fragments')]:
                    raw = captured.get(path)
                    digest = manifest.get(group, {}).get(path)
                    if not isinstance(raw, bytes) or digest != hashlib.sha256(raw).hexdigest():
                        _fail()
                    self._expected[path] = (raw, digest)
                for path, target in PINS.items():
                    if self._expected[path][0] != (self._expected[target][1] + '\n').encode('ascii'):
                        _fail()
                self.artifact_sha256 = self._expected[SERVICE][1]
                self._selection_raw, self._selection_identity = self._open_read(SELECTION, 4096)
                selection = base_release_module._parse_json(self._selection_raw)
                python_hash = selection.get('pythonSha256') if isinstance(selection, dict) else None
                if not isinstance(python_hash, str) or re.fullmatch('[a-f0-9]{64}', python_hash) is None:
                    _fail()
                self._selection = {'value': {'pythonSha256': python_hash}}
                self._check_files()

            def _check_files(self):
                for path, (expected, digest) in self._expected.items():
                    raw, identity = self._open_read(path, 1024 * 1024)
                    if (raw != expected or hashlib.sha256(raw).hexdigest() != digest
                            or identity[2] != 0 or identity[3] != 0 or identity[5] != 1
                            or identity[4] & 0o022):
                        _fail()
                    if path in (SERVICE, TRANSPORT, PAIR) and stat.S_IMODE(identity[4]) != 0o444:
                        _fail()
                    if path == UNIT and stat.S_IMODE(identity[4]) != 0o644:
                        _fail()
                if self._open_read(SELECTION, 4096) != (self._selection_raw, self._selection_identity):
                    _fail()

            def verify_certificate_process(self, pid, *, starting=False):
                if type(pid) is not int or pid <= 1 or type(starting) is not bool:
                    _fail()
                self._check_files()
                start = self._proc_stat(pid)[1]
                uid = pwd.getpwnam('posta-sns-certificate').pw_uid
                gid = grp.getgrnam('posta-sns-certificate').gr_gid
                if self._proc_status_ids(pid) != (uid, gid):
                    _fail()
                self._verify_python_executable(pid)
                if self._proc_cmdline(pid) != ['/usr/bin/python3', '-I', '-B', SERVICE]:
                    _fail()
                if not starting:
                    self._socket_fd(pid, 33)
                if self._proc_stat(pid)[1] != start:
                    _fail()
                self._check_files()
                return True

            def close(self):
                self._closed = True

        return Implementation()
