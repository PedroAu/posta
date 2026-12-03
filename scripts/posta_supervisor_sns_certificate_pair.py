#!/usr/bin/python3
"""Supervisor-owned SNS certificate socketpair for a separately pinned profile.

Not selected by legacy/V7 manifests. The certificate service/profile must exist
before production composition can construct this broker. Control peers are
SO_PEERCRED authenticated; data socketpair credentials identify the creator,
so data peers are instead pinned by pidfd, process identity and FD33 inode.
"""
import array
import grp
import json
import os
import re
import select
import secrets
import socket
import stat
import struct
import time

PROTOCOL = 'POSTA_SUPERVISOR_SNS_CERTIFICATE_PAIR_V1'
DIRECTORY = '/run/posta-supervisor'
SOCKET = DIRECTORY + '/sns-certificate-pair.sock'
CHANNEL_FD = 33
LIMIT = 4096
ROLE_UNITS = {'coordinator': 'posta-intake-coordinator.service', 'certificate': 'posta-sns-certificate.service'}


def _fail():
    raise RuntimeError('supervisor certificate pair unavailable')


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii') + b'\n'


def _pairs(items):
    value = {}
    for name, item in items:
        if name in value:
            _fail()
        value[name] = item
    return value


def _parse(raw):
    if type(raw) is not bytes or not 0 < len(raw) <= LIMIT:
        _fail()
    try:
        value = json.loads(raw.decode('ascii'), object_pairs_hook=_pairs, parse_constant=lambda _: _fail())
    except (ValueError, UnicodeError):
        _fail()
    if type(value) is not dict or _canonical(value) != raw:
        _fail()
    return value


def _edge(info):
    return info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode


class SupervisorCertificatePair:
    def __init__(self, *, bootstrap, profile, generation, before, pin, stop):
        if (os.geteuid() != 0 or getattr(profile, 'certificate_policy_version', None) != 8 or
                getattr(profile, 'recovery_request_bytes', None) is not None or
                not callable(getattr(getattr(profile, 'certificate_verifier', None), 'verify_certificate_process', None))):
            _fail()
        self.bootstrap, self.profile, self.generation = bootstrap, profile, generation
        self.before, self.pin, self.stop = before, pin, stop
        self.listener = None
        self.controls = []
        self.roles = {}
        self.pair = None
        self.closed = False
        self.established = False
        self.deadline = time.monotonic() + 20
        self.session = secrets.token_hex(32)
        self.directory_identity = _edge(os.lstat(DIRECTORY))
        if self.directory_identity[2:] != (0, 0, stat.S_IFDIR | 0o755):
            _fail()
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
        try:
            # Residual sockets are not silently removed on a new generation.
            listener.bind(SOCKET)
            os.chown(SOCKET, 0, grp.getgrnam('posta-sns-certificate-channel').gr_gid)
            os.chmod(SOCKET, 0o660)
            self.socket_identity = _edge(os.lstat(SOCKET))
            listener.listen(2)
            listener.setblocking(False)
            self.listener = listener
        except BaseException:
            listener.close()
            raise

    def _fresh(self):
        if (self.closed or self.stop.is_set() or self.pin.check() is not True or self.bootstrap.identity() != self.before or
                _edge(os.lstat(DIRECTORY)) != self.directory_identity or _edge(os.lstat(SOCKET)) != self.socket_identity):
            _fail()

    def _common(self, converged):
        self._fresh()
        self.bootstrap.inspect_allowlisted_generation(self.before, require_all=converged, profile=self.profile)
        if self.stop.is_set() or self.bootstrap.identity() != self.before:
            _fail()

    def _owner(self, role, peer, *, starting=False):
        unit = ROLE_UNITS[role]
        props = self.profile._properties(unit)
        verifier = self.profile.release_verifier if role == 'coordinator' else self.profile.certificate_verifier
        if (not isinstance(props.get('MainPID'), str) or re.fullmatch('[1-9][0-9]*', props['MainPID']) is None or
                int(props['MainPID']) != peer[0] or peer[1] <= 0 or
                verifier._proc_status_ids(peer[0]) != peer[1:] or
                re.fullmatch('[a-f0-9]{32}', props.get('InvocationID', '')) is None or
                props.get('ControlGroup') != '/system.slice/system-posta.slice/' + unit or
                props.get('ActiveState') not in ('active', 'activating') or props.get('Restart') != 'no'):
            _fail()
        start = verifier._proc_stat(peer[0])[1]
        if starting:
            if role == 'coordinator':
                if verifier.verify_starting_process(peer[0], processes=(peer[0],)) is not True:
                    _fail()
            elif verifier.verify_certificate_process(peer[0], starting=True) is not True:
                _fail()
        release = verifier._selection['value']['manifestSha256'] if role == 'coordinator' else verifier.artifact_sha256
        if not isinstance(release, str) or re.fullmatch('[a-f0-9]{64}', release) is None:
            _fail()
        if self.profile._properties(unit) != props or verifier._proc_stat(peer[0])[1] != start:
            _fail()
        return peer[0], start, props['InvocationID'], props['ControlGroup'], *peer[1:], release

    def _check_role(self, role, record):
        if self._owner(role, record['peer']) != record['owner']:
            _fail()
        poller = select.poll()
        poller.register(record['pidfd'], select.POLLIN | select.POLLERR | select.POLLHUP)
        if poller.poll(0):
            _fail()
        if record['acked']:
            info = os.stat(f"/proc/{record['peer'][0]}/fd/{CHANNEL_FD}")
            if not stat.S_ISSOCK(info.st_mode) or (info.st_dev, info.st_ino) != record['data_identity']:
                _fail()
            with open(f"/proc/{record['peer'][0]}/fdinfo/{CHANNEL_FD}", encoding='ascii') as stream:
                flags = [line.split(':', 1)[1].strip() for line in stream if line.startswith('flags:')]
            if len(flags) != 1 or not int(flags[0], 8) & os.O_NONBLOCK:
                _fail()

    def _send(self, record, op, *, descriptor=None):
        raw = _canonical(dict(protocol=PROTOCOL, op=op, role=record['role'], requestId=record['requestId'],
                              session=self.session, localGeneration=self.generation,
                              bootId=self.before[0], supervisorInvocationId=self.before[1],
                              peerInvocationId=record['owner'][2], peerArtifactSha256=record['owner'][-1], fd=CHANNEL_FD))
        ancillary = [] if descriptor is None else [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [descriptor]))]
        if record['socket'].sendmsg([raw], ancillary) != len(raw):
            _fail()

    def _request(self, record, raw):
        value = _parse(raw)
        if record.get('role') is None:
            if (set(value) != {'protocol','op','role','requestId'} or value['protocol'] != PROTOCOL or value['op'] != 'acquire' or
                    value['role'] not in ROLE_UNITS or value['role'] in self.roles or
                    not isinstance(value['requestId'], str) or re.fullmatch('[a-f0-9]{32}', value['requestId']) is None):
                _fail()
            role = value['role']
            owner = self._owner(role, record['peer'], starting=True)
            record.update(role=role, owner=owner, requestId=value['requestId'], pidfd=os.pidfd_open(record['peer'][0], 0), acked=False)
            self.roles[role] = record
            self._check_role(role, record)
            if len(self.roles) == 2:
                self._fresh()
                self.pair = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC | socket.SOCK_NONBLOCK)
                for index, name in enumerate(('coordinator','certificate')):
                    member = self.roles[name]
                    self._check_role(name, member)
                    self._fresh()
                    info = os.fstat(self.pair[index].fileno())
                    member['data_identity'] = (info.st_dev, info.st_ino)
                    self._send(member, 'descriptor', descriptor=self.pair[index].fileno())
        else:
            if (set(value) != {'protocol','op','requestId','session','fd'} or value['protocol'] != PROTOCOL or
                    value['op'] != 'installed' or value['requestId'] != record['requestId'] or value['session'] != self.session or
                    type(value['fd']) is not int or value['fd'] != CHANNEL_FD or record['acked'] or self.pair is None):
                _fail()
            record['acked'] = True
            self._check_role(record['role'], record)
            if all(member['acked'] for member in self.roles.values()):
                for role, member in self.roles.items():
                    self._check_role(role, member)
                    self._fresh()
                    self._send(member, 'ready')
                self.established = True
                for member in self.roles.values():
                    member['socket'].close()
                self.controls.clear()

    def poll(self, *, converged):
        try:
            self._common(converged)
            if not self.established and time.monotonic() >= self.deadline:
                _fail()
            if self.established:
                for role, member in self.roles.items():
                    self._check_role(role, member)
                return
            try:
                channel, _ = self.listener.accept()
            except BlockingIOError:
                channel = None
            if channel is not None:
                if len(self.controls) >= 2:
                    channel.close(); _fail()
                channel.setblocking(False)
                peer = struct.unpack('3i', channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
                self.controls.append(dict(socket=channel, peer=peer, buffer=b'', pidfd=-1))
            for record in list(self.controls):
                if self.established:
                    break
                try:
                    data = record['socket'].recv(LIMIT + 1)
                except BlockingIOError:
                    continue
                if not data:
                    _fail()
                record['buffer'] += data
                if len(record['buffer']) > LIMIT:
                    _fail()
                if b'\n' in record['buffer']:
                    if record['buffer'].count(b'\n') != 1 or not record['buffer'].endswith(b'\n'):
                        _fail()
                    raw, record['buffer'] = record['buffer'], b''
                    self._request(record, raw)
            for role, record in self.roles.items():
                self._check_role(role, record)
        except BaseException:
            self.close()
            raise

    def check_after_role_inspection(self):
        """Called by FD6 only after its full generation/host inspection."""
        try:
            self._fresh()
            if not self.established or set(self.roles) != set(ROLE_UNITS):
                _fail()
            for role, member in self.roles.items():
                self._check_role(role, member)
            self._fresh()
            return True
        except BaseException:
            self.close()
            raise

    def close(self):
        if self.closed:
            return
        self.closed = True
        # Retained parent endpoints can revoke both descendants. A child exit
        # alone would not produce EOF while these copies remain open.
        if self.pair is not None:
            for channel in self.pair:
                try: channel.shutdown(socket.SHUT_RDWR)
                except OSError: pass
                channel.close()
        for record in self.controls:
            record['socket'].close()
        for record in self.roles.values():
            if record['pidfd'] >= 0:
                os.close(record['pidfd']); record['pidfd'] = -1
        if self.listener is not None:
            self.listener.close()
            try:
                if _edge(os.lstat(SOCKET)) == self.socket_identity:
                    os.unlink(SOCKET)
            except FileNotFoundError:
                pass
