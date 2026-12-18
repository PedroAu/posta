#!/usr/bin/python3
"""Supervisor-owned FD34 socketpair for the policy 11 owner SES sender (E1).

Only policy 11 constructs this broker. The supervisor is the sole creator of
the pair: it keeps one end and hands the other to the sender launcher, which
installs it at FD34 before the selected Node release starts.

E1 (lab) is INERT by construction. The broker never reads from or writes to
either end of the data pair, so no job, permit or proof can ever reach the
sender over FD34. The veto until the first write (E2) and any real transport
are out of scope here and absent from this module.

The control peer is SO_PEERCRED authenticated. Socketpair credentials name
the creator (this supervisor), so the sender is pinned by pidfd, unit
identity, release digest and FD34 inode. A second descriptor of the same
socket anywhere in the sender, a swapped FD34 or a dead sender revokes the
pair and fails the generation.
"""
import array
import grp
import json
import os
import re
import secrets
import select
import socket
import stat
import struct
import time

PROTOCOL = 'POSTA_SUPERVISOR_OWNER_SES_PAIR_V1'
DIRECTORY = '/run/posta-supervisor'
SOCKET = DIRECTORY + '/owner-ses-pair.sock'
GROUP = 'posta-owner-ses-channel'
CHANNEL_FD = 34
LIMIT = 4096
ROLE = 'sender'
UNIT = 'posta-owner-ses.service'
POLICY_VERSION = 11


def _fail():
    raise RuntimeError('supervisor owner SES pair unavailable')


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


def descriptors_for(pid, identity):
    """Every FD number of ``pid`` that refers to the socket inode ``identity``."""
    found = []
    directory = f'/proc/{pid}/fd'
    for name in os.listdir(directory):
        if not name.isdecimal():
            _fail()
        try:
            info = os.stat(directory + '/' + name)
        except FileNotFoundError:
            continue
        if stat.S_ISSOCK(info.st_mode) and (info.st_dev, info.st_ino) == identity:
            found.append(int(name))
    return sorted(found)


class SupervisorOwnerSesPair:
    def __init__(self, *, bootstrap, profile, generation, before, pin, stop):
        if (os.geteuid() != 0 or getattr(profile, 'owner_ses_policy_version', None) != POLICY_VERSION or
                getattr(profile, 'recovery_request_bytes', None) is not None or
                getattr(getattr(profile, 'release_verifier', None), 'recovery_only', False) or
                not callable(getattr(getattr(profile, 'owner_ses_verifier', None), 'verify_sender_process', None))):
            _fail()
        self.bootstrap, self.profile, self.generation = bootstrap, profile, generation
        self.before, self.pin, self.stop = before, pin, stop
        self.listener = None
        self.control = None
        self.record = None
        self.pair = None
        self.data_identity = None
        self.closed = False
        self.established = False
        self.deadline = time.monotonic() + 20
        self.session = secrets.token_hex(32)
        self.directory_identity = _edge(os.lstat(DIRECTORY))
        if self.directory_identity[2:] != (0, 0, stat.S_IFDIR | 0o755):
            _fail()
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
        try:
            # A residual socket from an earlier generation is never removed here.
            listener.bind(SOCKET)
            os.chown(SOCKET, 0, grp.getgrnam(GROUP).gr_gid)
            os.chmod(SOCKET, 0o660)
            self.socket_identity = _edge(os.lstat(SOCKET))
            listener.listen(1)
            listener.setblocking(False)
            self.listener = listener
        except BaseException:
            listener.close()
            raise

    def _fresh(self):
        if (self.closed or self.stop.is_set() or self.pin.check() is not True or self.bootstrap.identity() != self.before or
                _edge(os.lstat(DIRECTORY)) != self.directory_identity or _edge(os.lstat(SOCKET)) != self.socket_identity):
            _fail()

    def _owner(self, peer, *, starting=False):
        props = self.profile._properties(UNIT)
        verifier = self.profile.owner_ses_verifier
        if (not isinstance(props.get('MainPID'), str) or re.fullmatch('[1-9][0-9]*', props['MainPID']) is None or
                int(props['MainPID']) != peer[0] or peer[1] <= 0 or
                verifier._proc_status_ids(peer[0]) != peer[1:] or
                re.fullmatch('[a-f0-9]{32}', props.get('InvocationID', '')) is None or
                props.get('ControlGroup') != '/system.slice/system-posta.slice/' + UNIT or
                props.get('ActiveState') not in ('active', 'activating') or props.get('Restart') != 'no'):
            _fail()
        start = verifier._proc_stat(peer[0])[1]
        if starting and verifier.verify_sender_process(peer[0], starting=True) is not True:
            _fail()
        release = verifier._selection['value']['manifestSha256']
        if not isinstance(release, str) or re.fullmatch('[a-f0-9]{64}', release) is None:
            _fail()
        if self.profile._properties(UNIT) != props or verifier._proc_stat(peer[0])[1] != start:
            _fail()
        return peer[0], start, props['InvocationID'], props['ControlGroup'], *peer[1:], release

    def _check(self):
        record = self.record
        if self._owner(record['peer']) != record['owner']:
            _fail()
        poller = select.poll()
        poller.register(record['pidfd'], select.POLLIN | select.POLLERR | select.POLLHUP)
        if poller.poll(0):
            _fail()
        if record['acked']:
            pid = record['peer'][0]
            info = os.stat(f'/proc/{pid}/fd/{CHANNEL_FD}')
            if not stat.S_ISSOCK(info.st_mode) or (info.st_dev, info.st_ino) != self.data_identity:
                _fail()
            with open(f'/proc/{pid}/fdinfo/{CHANNEL_FD}', encoding='ascii') as stream:
                flags = [line.split(':', 1)[1].strip() for line in stream if line.startswith('flags:')]
            if len(flags) != 1 or not int(flags[0], 8) & os.O_NONBLOCK:
                _fail()
            # Exactly one descriptor of the supervisor's pair, and only at FD34.
            if descriptors_for(pid, self.data_identity) != [CHANNEL_FD]:
                _fail()

    def _send(self, op, *, descriptor=None):
        record = self.record
        raw = _canonical(dict(protocol=PROTOCOL, op=op, role=ROLE, requestId=record['requestId'],
                              session=self.session, localGeneration=self.generation,
                              bootId=self.before[0], supervisorInvocationId=self.before[1],
                              peerInvocationId=record['owner'][2], peerArtifactSha256=record['owner'][-1],
                              fd=CHANNEL_FD))
        ancillary = [] if descriptor is None else [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [descriptor]))]
        if record['socket'].sendmsg([raw], ancillary) != len(raw):
            _fail()

    def _request(self, raw):
        value = _parse(raw)
        record = self.record
        if record.get('requestId') is None:
            if (set(value) != {'protocol', 'op', 'role', 'requestId'} or value['protocol'] != PROTOCOL or
                    value['op'] != 'acquire' or value['role'] != ROLE or
                    not isinstance(value['requestId'], str) or re.fullmatch('[a-f0-9]{32}', value['requestId']) is None):
                _fail()
            owner = self._owner(record['peer'], starting=True)
            record.update(owner=owner, requestId=value['requestId'], pidfd=os.pidfd_open(record['peer'][0], 0), acked=False)
            self._check()
            self._fresh()
            self.pair = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC | socket.SOCK_NONBLOCK)
            info = os.fstat(self.pair[1].fileno())
            self.data_identity = (info.st_dev, info.st_ino)
            self._check()
            self._fresh()
            # Only the sender's end leaves this process. pair[0] stays here, is
            # never read or written in E1, and exists to revoke the sender.
            self._send('descriptor', descriptor=self.pair[1].fileno())
            return
        if (set(value) != {'protocol', 'op', 'requestId', 'session', 'fd'} or value['protocol'] != PROTOCOL or
                value['op'] != 'installed' or value['requestId'] != record['requestId'] or
                value['session'] != self.session or type(value['fd']) is not int or
                value['fd'] != CHANNEL_FD or record['acked'] or self.pair is None):
            _fail()
        record['acked'] = True
        self._check()
        self._fresh()
        self._send('ready')
        self.established = True
        record['socket'].close()
        record['socket'] = None
        self.control = None
        # The listener stays bound (the peer re-checks its inode after
        # ``ready``) but is never accepted from again in this generation.

    def poll(self, *, converged):
        try:
            self._fresh()
            if self.established:
                # The cycle's full role inspection follows this call and
                # re-verifies the sender release; here only the pair pins.
                self._check()
                self._fresh()
                return
            self.bootstrap.inspect_allowlisted_generation(self.before, require_all=converged, profile=self.profile)
            if self.stop.is_set() or self.bootstrap.identity() != self.before:
                _fail()
            if time.monotonic() >= self.deadline:
                _fail()
            if self.control is None:
                try:
                    channel, _ = self.listener.accept()
                except BlockingIOError:
                    channel = None
                if channel is not None:
                    if self.record is not None:
                        channel.close()
                        _fail()
                    channel.setblocking(False)
                    peer = struct.unpack('3i', channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
                    self.control = channel
                    self.record = dict(socket=channel, peer=peer, buffer=b'', pidfd=-1, requestId=None, acked=False)
            if self.control is not None:
                try:
                    data = self.control.recv(LIMIT + 1)
                except BlockingIOError:
                    data = None
                if data is not None:
                    if not data:
                        _fail()
                    record = self.record
                    record['buffer'] += data
                    if len(record['buffer']) > LIMIT:
                        _fail()
                    if b'\n' in record['buffer']:
                        if record['buffer'].count(b'\n') != 1 or not record['buffer'].endswith(b'\n'):
                            _fail()
                        raw, record['buffer'] = record['buffer'], b''
                        self._request(raw)
            if self.record is not None and self.record.get('requestId') is not None:
                self._check()
        except BaseException:
            self.close()
            raise

    def close(self):
        if self.closed:
            return
        self.closed = True
        # The retained supervisor copies revoke the sender: shutdown makes its
        # FD34 observe EOF even though the sender still holds a reference.
        if self.pair is not None:
            for channel in self.pair:
                try:
                    channel.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                channel.close()
        if self.record is not None:
            if self.record.get('socket') is not None:
                self.record['socket'].close()
            if self.record['pidfd'] >= 0:
                os.close(self.record['pidfd'])
                self.record['pidfd'] = -1
        if self.listener is not None:
            self.listener.close()
            try:
                if _edge(os.lstat(SOCKET)) == self.socket_identity:
                    os.unlink(SOCKET)
            except FileNotFoundError:
                pass
