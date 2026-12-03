#!/usr/bin/python3
"""Supervisor verification of the selected isolated ingress receiver."""
import base64
import grp
import hashlib
import os
import pwd
import stat
import types

BASE = '/opt/posta/libexec/posta-intake-coordinator-openat.py'
LAUNCHER = '/opt/posta/libexec/posta-operational-receiver-openat.py'
UNIT = '/etc/systemd/system/posta-receiver.service'
SOCKET_UNIT = '/etc/systemd/system/posta-receiver.socket'
SOCKET_PATH = '/run/posta-public-intake/http.sock'
SELECTION = '/etc/posta/intake/posta-receiver-release-selection.json'
RELEASES = '/opt/posta/releases/operational-receiver'


def _fail():
    raise RuntimeError('receiver release unavailable')


def _file_identity(info):
    return (info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode)


class ReceiverReleaseVerifier:
    """A fixed wrapper over the already captured supervisor release module."""

    def __new__(cls, *, read_protected, manifest, captured, base_release_module):
        raw = captured.get(BASE)
        if (not isinstance(raw, bytes) or
                manifest.get('sources', {}).get(BASE) != hashlib.sha256(raw).hexdigest()):
            _fail()
        launcher = types.ModuleType('posta_receiver_release_primitives')
        launcher.__file__ = BASE
        exec(compile(raw, BASE, 'exec'), launcher.__dict__)
        launcher.__file__ = LAUNCHER
        launcher.RELEASES_ROOT = RELEASES
        launcher.FIXED_LAUNCHER = LAUNCHER
        launcher.FIXED_UNIT = UNIT
        launcher.RELEASE_PROTOCOL = 'POSTA_RECEIVER_RELEASE_V1'
        launcher.SELECTION_PROTOCOL = 'POSTA_RECEIVER_RELEASE_SELECTION_V1'

        class Implementation(base_release_module.ReleaseVerifier):
            def __init__(self):
                self.selection_path = SELECTION
                self.listener_identity = None
                socket_raw = captured.get(SOCKET_UNIT)
                if (not isinstance(socket_raw, bytes) or
                        manifest.get('fragments', {}).get(SOCKET_UNIT) != hashlib.sha256(socket_raw).hexdigest()):
                    _fail()
                self.socket_unit_digest = hashlib.sha256(socket_raw).hexdigest()
                super().__init__(launcher=launcher, read_protected=read_protected,
                                 manifest=manifest, captured=captured)
                self._verify_socket_unit()

            def _load_helper_contracts(self):
                return {}

            def _verify_socket_unit(self):
                content, identity = self._open_read(SOCKET_UNIT, 1024 * 1024)
                if (hashlib.sha256(content).hexdigest() != self.socket_unit_digest
                        or identity[2] != 0 or identity[3] != 0
                        or stat.S_IMODE(identity[4]) != 0o644 or identity[5] != 1):
                    _fail()

            def _verify_listener(self, pid, uid, gid):
                self._socket_fd(pid, 3)
                descriptor = os.stat(self._proc_path(pid, 'fd/3'))
                edge = os.lstat(SOCKET_PATH)
                if (not stat.S_ISSOCK(edge.st_mode) or (edge.st_uid, edge.st_gid) != (uid, gid)
                        or stat.S_IMODE(edge.st_mode) != 0o600):
                    _fail()
                current = _file_identity(edge)
                if self.listener_identity is None:
                    self.listener_identity = current
                if self.listener_identity != current:
                    _fail()
                # Socket activation passes a host-network Unix listener into
                # the receiver's private network namespace.
                with open('/proc/net/unix', encoding='ascii') as table:
                    rows = table.read().splitlines()[1:]
                matches = [line.split(None, 7) for line in rows]
                matches = [row for row in matches if len(row) == 8 and row[6] == str(descriptor.st_ino)]
                if (len(matches) != 1 or matches[0][4] != '0001' or matches[0][5] != '01'
                        or int(matches[0][3], 16) & 0x10000 == 0 or matches[0][7] != SOCKET_PATH):
                    _fail()

            def verify_receiver_process(self, pid, *, starting=False):
                if type(pid) is not int or pid <= 1:
                    _fail()
                self._refresh_release()
                self._verify_socket_unit()
                start = self._proc_stat(pid)[1]
                uid = pwd.getpwnam('posta-receiver').pw_uid
                gid = grp.getgrnam('posta-receiver').gr_gid
                if self._proc_status_ids(pid) != (uid, gid):
                    _fail()
                self._verify_listener(pid, uid, gid)
                if starting:
                    self._verify_python_process(pid)
                else:
                    artifacts = self._release['artifacts']
                    for fd, name in ((19, 'bin/node'), (20, 'app/intake-coordinator-context.mjs'),
                                     (21, 'app/intake-loader.mjs'), (22, 'app/intake-bootstrap.mjs')):
                        artifact = artifacts[name]
                        actual, _ = self._hashed_fd(pid, fd, artifact['sha256'], artifact['size'])
                        if actual != artifact['identity']:
                            _fail()
                    executable = self._open_proc_exe(pid)
                    try:
                        if base_release_module._identity(os.fstat(executable)) != artifacts['bin/node']['identity']:
                            _fail()
                    finally:
                        os.close(executable)
                    self._socket_fd(pid, 32)
                    loader = artifacts['app/intake-loader.mjs']
                    _, value = self._hashed_fd(pid, 21, loader['sha256'], loader['size'])
                    argv = ['/proc/self/fd/19', '--no-addons', '--permission', '--allow-worker',
                            '--allow-fs-read=/proc/self/fd/20', '--allow-fs-read=/proc/self/fd/22',
                            '--experimental-loader=data:text/javascript;base64,' + base64.b64encode(value).decode('ascii'),
                            '--import=posta:intake-bootstrap', '--input-type=module',
                            "--eval=import 'posta:intake-entry';"]
                    if self._proc_cmdline(pid) != argv:
                        _fail()
                if self._proc_stat(pid)[1] != start:
                    _fail()
                self._verify_socket_unit()
                self._refresh_release()
                return True

        return Implementation()
