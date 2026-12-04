"""Supervisor-owned spool peer monitor; no authority, admission or grants.

This unselected component assumes the profile's pinned structural verifier is
itself authenticated by the selected supervisor release. It accepts no Node
assertion or caller callback as evidence. Integration must bind this exact
monitor into one supervisor event loop before any V5 mode/runtime response.
"""
import array
import json
import os
import re
import secrets
import select
import socket
import struct
import time

PROTOCOL = 'POSTA_SPOOL_CLOSED_PEER_V1'
ROLES = ('spoolAuthority', 'spoolWitness')
CREDENTIAL = struct.Struct('3i')
MAX_FRAME = 256


def _fail():
    raise RuntimeError('closed spool peer monitor unavailable')


def _close_received_rights(ancillary):
    # recvmsg can install descriptors even on a rejected/truncated message.
    # Close every delivered right before treating ancillary data as invalid.
    for level, kind, payload in ancillary:
        if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
            rights = array.array('i')
            rights.frombytes(payload[:len(payload) - len(payload) % rights.itemsize])
            for fd in rights:
                os.close(fd)


def _pairs(items):
    value = {}
    for key, item in items:
        if key in value:
            _fail()
        value[key] = item
    return value


def _encode(value):
    raw = json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True, allow_nan=False).encode('ascii') + b'\n'
    if not 0 < len(raw) <= MAX_FRAME - 2:
        _fail()
    return struct.pack('!H', len(raw)) + raw


class SpoolClosedPeerMonitor:
    """A29/A30 are exclusively owned by this monitor and never read by Node."""
    @classmethod
    def from_original_pair(cls, *, profile, pair, generation, stop):
        """Transfer the original A ends and assume ownership in one failure scope."""
        channels = None
        try:
            channels = pair.take_supervisor_channels()
            return cls(profile=profile, pair=pair, channels=channels,
                       generation=generation, stop=stop)
        except BaseException:
            # take_supervisor_channels clears pair.endpoints on success. The
            # pair no longer lists A as owned endpoints, including constructor
            # errors raised before the monitor records self.channels.
            try:
                if channels is not None:
                    for channel in channels.values():
                        channel.close()
            finally:
                pair.close()
            raise

    def __init__(self, *, profile, pair, channels, generation, stop):
        if (type(channels) is not dict or set(channels) != set(ROLES) or
                any(not isinstance(channels[role], socket.socket) for role in ROLES) or
                channels[ROLES[0]].fileno() == channels[ROLES[1]].fileno() or
                getattr(profile, 'spool_closed_verifier', None) is None or
                getattr(profile, 'spool_closed_pair', None) is not pair):
            _fail()
        identities = [(os.fstat(channels[role].fileno()).st_dev, os.fstat(channels[role].fileno()).st_ino) for role in ROLES]
        if len(set(identities)) != 2:
            _fail()
        self.profile, self.pair, self.generation, self.stop = profile, pair, generation, stop
        self.channels = dict(channels)
        self.state = {role: 'unverified' for role in ROLES}
        self.pending = None
        self.closed = False
        self.used_nonces = set()
        try:
            for channel in self.channels.values():
                if channel.family != socket.AF_UNIX or channel.type & socket.SOCK_STREAM != socket.SOCK_STREAM:
                    _fail()
                channel.setblocking(False)
                channel.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            pair._consume_monitor_receipt(profile.spool_closed_verifier, channels, generation, self)
        except BaseException:
            self._revoke()
            raise

    def _revoke(self):
        self.closed = True
        self.pending = None
        for role in ROLES:
            self.state[role] = 'revoked'
        error = None
        try:
            for channel in self.channels.values():
                try:
                    channel.close()
                except BaseException as caught:
                    if error is None:
                        error = caught
        finally:
            try:
                self.pair.close()
            except BaseException as caught:
                if error is None:
                    error = caught
        if error is not None:
            raise error

    def close(self):
        if not self.closed:
            self._revoke()

    def _fresh(self):
        if self.closed or self.stop.is_set() or self.profile.spool_closed_verifier.closed_generation != self.generation:
            _fail()
        self.pair._check_monitor_receipt(self.profile.spool_closed_verifier, self.generation, self)
        # Captured concrete verifier owns release/process/FD checks. It must
        # re-pin the helper and descriptor identities on every invocation.
        peers = self.profile.spool_closed_verifier.verified_spool_peers()
        if type(peers) is not dict or set(peers) != set(ROLES):
            _fail()
        for peer in peers.values():
            if (type(peer) is not tuple or len(peer) != 3 or
                    any(type(item) is not int or item <= 0 for item in peer)):
                _fail()
        return peers

    def _check_idle(self):
        idle = [self.channels[role] for role in ROLES if self.state[role] in ('unverified', 'idle')]
        if idle and select.select(idle, [], idle, 0)[0:3:2] != ([], []):
            _fail()

    def assert_idle(self):
        try:
            self._fresh()
            self._check_idle()
            if self.pending is not None or any(self.state[role] != 'idle' for role in ROLES):
                _fail()
            self._fresh()
            self._check_idle()
            return True
        except BaseException:
            self._revoke()
            raise

    def start_probe(self, role):
        try:
            if role not in ROLES or self.pending is not None or self.state[role] not in ('unverified', 'idle'):
                _fail()
            peers = self._fresh()
            self._check_idle()
            nonce = secrets.token_hex(16)
            if nonce in self.used_nonces or len(self.used_nonces) >= 65536:
                _fail()
            self.used_nonces.add(nonce)
            request = {'protocol': PROTOCOL, 'op': 'probe', 'role': role, 'nonce': nonce}
            frame = _encode(request)
            credentials = CREDENTIAL.pack(os.getpid(), os.getuid(), os.getgid())
            channel = self.channels[role]
            if channel.sendmsg([frame], [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, credentials)]) != len(frame):
                _fail()
            self.state[role] = 'probing'
            self.pending = {'role': role, 'peer': peers[role], 'nonce': nonce,
                            'deadline': time.monotonic() + 15, 'bytes': bytearray()}
        except BaseException:
            self._revoke()
            raise

    def poll(self):
        try:
            peers = self._fresh()
            # Idle bytes, EOF and HUP take priority over any pending response.
            self._check_idle()
            if self.pending is None:
                return
            item = self.pending
            role, channel = item['role'], self.channels[item['role']]
            if peers[role] != item['peer'] or time.monotonic() >= item['deadline']:
                _fail()
            data = item['bytes']
            total = 2 + struct.unpack('!H', data[:2])[0] if len(data) >= 2 else None
            maximum = (total - len(data) + 1) if total is not None else 3 - len(data)
            try:
                chunk, ancillary, flags, _ = channel.recvmsg(maximum, socket.CMSG_SPACE(CREDENTIAL.size) + socket.CMSG_SPACE(64 * array.array('i').itemsize), socket.MSG_CMSG_CLOEXEC)
            except BlockingIOError:
                return
            _close_received_rights(ancillary)
            if (not chunk or flags & (socket.MSG_CTRUNC | socket.MSG_TRUNC) or len(ancillary) != 1 or
                    ancillary[0][:2] != (socket.SOL_SOCKET, socket.SCM_CREDENTIALS) or
                    len(ancillary[0][2]) != CREDENTIAL.size or CREDENTIAL.unpack(ancillary[0][2]) != item['peer']):
                _fail()
            data.extend(chunk)
            if len(data) < 2:
                return
            length = struct.unpack('!H', data[:2])[0]
            if not 1 <= length <= MAX_FRAME - 2 or len(data) > 2 + length:
                _fail()
            if len(data) < 2 + length:
                return
            try:
                value = json.loads(bytes(data[2:]).decode('ascii'), object_pairs_hook=_pairs,
                                   parse_constant=lambda _: _fail())
            except (ValueError, UnicodeError, RecursionError):
                _fail()
            expected = {'protocol': PROTOCOL, 'op': 'observed', 'role': role, 'nonce': item['nonce']}
            if value != expected or _encode(value) != bytes(data):
                _fail()
            # Readiness even without bytes (EOF) fails; EAGAIN is only a
            # momentary observation, and idle must be checked again later.
            if select.select([channel], [], [channel], 0)[0:3:2] != ([], []):
                _fail()
            if self._fresh()[role] != item['peer']:
                _fail()
            self.state[role] = 'idle'
            self.pending = None
            self._check_idle()
        except BaseException:
            self._revoke()
            raise
