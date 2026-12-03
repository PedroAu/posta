#!/usr/bin/python3
"""Generation-owned scope transport. No domain payloads or caller identities."""
import grp
import json
import os
import re
import secrets
import socket
import stat
import struct

PROTOCOL = 'POSTA_SUPERVISOR_OPERATION_SCOPE_V1'
DIRECTORY = '/run/posta-supervisor'
SOCKET = DIRECTORY + '/operation-scope.sock'
KINDS = frozenset(('auth-session', 'consent-grant', 'schedule-operation', 'reconcile-committed', 'reconcile-uncommitted', 'recovery-barrier'))
RECOVERY_KINDS = frozenset(('reconcile-committed', 'reconcile-uncommitted', 'recovery-barrier'))
LIMIT = 4096


def _fail():
    raise RuntimeError('supervisor operation scope unavailable')


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii') + b'\n'


def _pairs(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            _fail()
        value[key] = item
    return value


def _hex(value, size):
    return isinstance(value, str) and re.fullmatch('[0-9a-f]{' + str(size) + '}', value) is not None


class OperationScopeServer:
    """One authenticated coordinator connection for the entire dirty generation."""
    def __init__(self, *, bootstrap, profile, generation, before, pin, stop):
        self.bootstrap, self.profile = bootstrap, profile
        self.generation, self.before, self.pin, self.stop = generation, before, pin, stop
        self.listener = self.channel = None
        self.peer = self.owner = self.material = self.scope = None
        self.active_kind = None
        self.completed = False
        self.mode_required = getattr(profile, 'application_verifier', None) is not None
        self.mode_phase = None
        self.startup_owner = None
        self.clock_sampler = None
        self.seen = set()
        self.kinds = RECOVERY_KINDS if getattr(profile, 'recovery_request_bytes', None) is not None else KINDS
        self.closed = False
        info = os.lstat(DIRECTORY)
        if not stat.S_ISDIR(info.st_mode) or (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (0, 0, 0o755):
            _fail()
        self.directory_identity = (info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode)
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
        try:
            # A residual socket is never unlinked as a substitute for recovery.
            listener.bind(SOCKET)
            os.chown(SOCKET, 0, grp.getgrnam('posta-intake-coordinator').gr_gid)
            os.chmod(SOCKET, 0o660)
            self.socket_identity = os.lstat(SOCKET)
            listener.listen(1)
            listener.setblocking(False)
            self.listener = listener
        except BaseException:
            listener.close()
            raise

    def _check_transport_path(self):
        info = os.lstat(DIRECTORY)
        if (info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode) != self.directory_identity:
            _fail()
        info = os.lstat(SOCKET)
        if (info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode) != tuple(getattr(self.socket_identity, x) for x in ('st_dev', 'st_ino', 'st_uid', 'st_gid', 'st_mode')):
            _fail()

    def _check(self):
        if self.closed or self.stop.is_set() or self.pin.check() is not True or self.bootstrap.identity() != self.before:
            _fail()
        self._check_transport_path()
        roles = self.bootstrap.inspect_allowlisted_generation(self.before, require_all=True, profile=self.profile)
        matches = [role for role in roles if role[0] == 'posta-intake-coordinator.service']
        if len(matches) != 1 or self.peer is None or matches[0][1] != self.peer[0]:
            _fail()
        role = matches[0]
        verifier = self.profile.release_verifier
        if verifier._proc_status_ids(role[1]) != self.peer[1:]:
            _fail()
        owner = (role[1], verifier._proc_stat(role[1])[1], role[2], role[3])
        if getattr(self, 'startup_owner', None) is not None and owner != self.startup_owner:
            _fail()
        material = verifier.operation_scope_material(role[1])
        request = getattr(self.profile, 'recovery_material_request', None)
        if request is not None and any(material.get(key) != request[key] for key in
                ('installationId', 'generationId', 'epochId', 'storeId', 'mainDev', 'mainIno')):
            _fail()
        if self.owner is not None and (owner != self.owner or material != self.material):
            _fail()
        if self.closed or self.stop.is_set() or self.bootstrap.identity() != self.before:
            _fail()
        self.owner, self.material = owner, material
        return dict(material, localGeneration=self.generation, bootId=self.before[0],
                    supervisorInvocationId=self.before[1], coordinatorInvocationId=role[2])

    def _launcher_identity(self):
        if self.closed or self.stop.is_set() or self.pin.check() is not True or self.bootstrap.identity() != self.before:
            _fail()
        self._check_transport_path()
        self.bootstrap.inspect_allowlisted_generation(self.before, require_all=False, profile=self.profile)
        unit = 'posta-intake-coordinator.service'
        props = self.profile._properties(unit)
        verifier = self.profile.release_verifier
        pid = int(props['MainPID'])
        if (self.peer != (pid, *verifier._proc_status_ids(pid))
                or not _hex(props['InvocationID'], 32)
                or props['ControlGroup'] != '/system.slice/system-posta.slice/' + unit
                or props['ActiveState'] not in ('active', 'activating')):
            _fail()
        start = verifier._proc_stat(pid)[1]
        # This phase precedes helper fork and Node exec. It cannot issue a scope.
        verifier.verify_starting_process(pid, processes=(pid,))
        owner = (pid, start, props['InvocationID'], props['ControlGroup'])
        if (verifier._proc_stat(pid)[1] != start or self.profile._properties(unit) != props
                or self.stop.is_set() or self.bootstrap.identity() != self.before or self.pin.check() is not True):
            _fail()
        self.startup_owner = owner
        return dict(localGeneration=self.generation, bootId=self.before[0],
                    supervisorInvocationId=self.before[1], coordinatorInvocationId=props['InvocationID'],
                    releaseSha256=verifier._selection['value']['manifestSha256'])

    def _mode(self, value, *, converged):
        if (set(value) != {'protocol', 'op', 'phase', 'requestId'} or self.scope is not None
                or value.get('phase') not in ('launcher', 'runtime')):
            _fail()
        phase = value['phase']
        prior = getattr(self, 'mode_phase', None)
        if phase == 'launcher':
            if prior is not None or not getattr(self, 'mode_required', False):
                _fail()
            identity = self._launcher_identity()
        else:
            if (not converged or prior == 'runtime'
                    or (getattr(self, 'mode_required', False) and prior != 'launcher')):
                _fail()
            identity = self._check()
        recovery = self.kinds == RECOVERY_KINDS
        digest = getattr(self.profile, 'recovery_request_sha256', None)
        if (recovery and not _hex(digest, 64)) or (not recovery and digest is not None):
            _fail()
        self.mode_phase = phase
        response = dict(value, mode='recovery' if recovery else 'normal',
                        recoveryRequestSha256=digest, identity=identity)
        if getattr(self.profile, 'diagnostics_verifier', None) is not None:
            response.update(protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_V2',
                            providerDiagnosticsConfigured=not recovery)
        self._send(response)

    def _sample_clock(self):
        if self.clock_sampler is None:
            factory = getattr(self.profile, 'clock_sampler_class', None)
            if not callable(factory):
                _fail()
            self.clock_sampler = factory()
        return self.clock_sampler.sample()

    def _clock(self, value, *, converged):
        if (set(value) != {'protocol', 'op', 'requestId'} or not converged
                or getattr(self, 'mode_phase', None) != 'runtime' or self.scope is not None
                or self.kinds == RECOVERY_KINDS):
            _fail()
        identity = self._check()
        try:
            snapshot = self._sample_clock()
        except (OSError, RuntimeError, ValueError, AttributeError):
            snapshot = None
        self._send(dict(value, identity=identity, available=snapshot is not None, clock=snapshot))

    def _send(self, value):
        raw = _canonical(value)
        if len(raw) > LIMIT or self.channel.send(raw) != len(raw):
            _fail()

    def _request(self, raw, *, converged=True):
        try:
            value = json.loads(raw.decode('ascii'), object_pairs_hook=_pairs, parse_constant=lambda _: _fail())
        except (ValueError, UnicodeError):
            _fail()
        if not isinstance(value, dict) or _canonical(value) != raw or value.get('protocol') != PROTOCOL:
            _fail()
        if not _hex(value.get('requestId'), 32) or value['requestId'] in self.seen:
            _fail()
        # Bound memory; a generation must be administratively retired before
        # this ceiling. Never forget a request and permit replay.
        if len(self.seen) >= 65536:
            _fail()
        self.seen.add(value['requestId'])
        if value.get('op') == 'mode':
            return self._mode(value, converged=converged)
        if value.get('op') == 'clock':
            return self._clock(value, converged=converged)
        if (not converged or not _hex(value.get('operationId'), 64)
                or (getattr(self, 'mode_required', False) and getattr(self, 'mode_phase', None) != 'runtime')):
            _fail()
        identity = self._check()
        if value.get('op') == 'begin':
            if set(value) != {'protocol', 'op', 'requestId', 'operationId', 'operationKind'} or self.scope is not None or value['operationKind'] not in self.kinds:
                _fail()
            self.scope = {'scopeId': secrets.token_hex(32), 'operationId': value['operationId']}
            self.active_kind = value['operationKind']
            self._send(dict(value, **self.scope, identity=identity))
        elif value.get('op') == 'end':
            if set(value) != {'protocol', 'op', 'requestId', 'operationId', 'scopeId'} or self.scope is None or any(value[key] != self.scope[key] for key in self.scope):
                _fail()
            if self.kinds == RECOVERY_KINDS:
                self.pin.record_result(self.active_kind,
                    'barrier-installed' if self.active_kind == 'recovery-barrier' else 'reconciled')
            self._send(dict(value, ended=True))
            self.scope = None
            if self.kinds == RECOVERY_KINDS:
                self.completed = True
                self.stop.set()
        else:
            _fail()

    def poll(self, *, converged):
        if self.closed:
            _fail()
        try:
            channel, _ = self.listener.accept()
        except BlockingIOError:
            channel = None
        if channel is not None:
            if self.channel is not None:
                channel.close()
                _fail()
            channel.setblocking(False)
            self.peer = struct.unpack('3i', channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
            self.channel = channel
        if self.channel is None or (not converged and not getattr(self, 'mode_required', False)):
            return
        try:
            raw = self.channel.recv(LIMIT + 1)
        except BlockingIOError:
            if converged:
                self._check()
            return
        # Partial frames, multiple frames, EOF and oversize are uncertainty.
        if not raw or len(raw) > LIMIT or raw.count(b'\n') != 1 or not raw.endswith(b'\n'):
            _fail()
        self._request(raw, converged=converged)

    def close(self):
        if self.closed:
            return
        self.closed = True
        try:
            if self.channel is not None:
                try:
                    if self.scope is not None:
                        try:
                            self._send(dict(protocol=PROTOCOL, op='revoke', reason='supervisor-unavailable', **self.scope))
                        except (OSError, RuntimeError):
                            pass
                finally:
                    self.channel.close()
        finally:
            if self.listener is not None:
                self.listener.close()
        # Keep the socket pathname until RuntimeDirectory teardown. A new
        # supervisor still cannot claim the exclusive dirty ledger.
