#!/usr/bin/python3
"""Unselected V5 spool socketpair bootstrap; no grant or authority.

Only a separately pinned profile may construct this server. The offer is not
runtime convergence: four endpoints remain owned until structural verification
and explicit handoff to the supervisor's single-reader monitor.
"""
import array
import grp
import json
import os
import re
import select
import socket
import stat
import struct
import time

PROTOCOL = 'POSTA_SPOOL_CLOSED_PAIR_V1'
DIRECTORY = '/run/posta-supervisor'
SOCKET = DIRECTORY + '/spool-closed-pair.sock'
LIMIT = 4096
CREDENTIAL = struct.Struct('3i')


def _fail():
    raise RuntimeError('closed spool pair unavailable')


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True, allow_nan=False).encode('ascii') + b'\n'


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
    result = {}
    for key, value in items:
        if key in result:
            _fail()
        result[key] = value
    return result


def _parse(raw):
    if type(raw) is not bytes or not 1 < len(raw) <= LIMIT:
        _fail()
    try:
        value = json.loads(raw.decode('ascii'), object_pairs_hook=_pairs, parse_constant=lambda _: _fail())
    except (UnicodeError, ValueError, RecursionError):
        _fail()
    if type(value) is not dict or _canonical(value) != raw:
        _fail()
    return value


def _edge(info):
    return (info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode)


class _OriginalPairReceipt:
    """Internal evidence tied to the four original live socket objects."""
    def __init__(self, owner, generation, endpoints, identities):
        self.owner = owner
        self.generation = generation
        self.pairs = ((endpoints[0], endpoints[1]), (endpoints[2], endpoints[3]))
        self.filenos = tuple(endpoint.fileno() for endpoint in endpoints)
        self.identities = identities
        self.phase = 'created'
        self.monitor_consumed = False
        self.monitor = None


class SupervisorSpoolClosedPair:
    """One launcher, one offer, four ordered rights, no re-acquire."""
    def __init__(self, *, bootstrap, profile, generation, before, pin, stop):
        if os.geteuid() != 0 or getattr(profile, 'spool_closed_policy_version', None) != 9:
            _fail()
        self.bootstrap, self.profile, self.generation = bootstrap, profile, generation
        self.before, self.pin, self.stop = before, pin, stop
        self.listener = self.control = self.pidfd = None
        self.endpoints = []
        self.identities = ()
        self._receipt = None
        self.peer = self.owner = self.request_id = None
        self.closed = self.offered = self.acked = self.transferred = False
        self.deadline = time.monotonic() + 20
        self.directory_identity = _edge(os.lstat(DIRECTORY))
        if self.directory_identity[2:] != (0, 0, stat.S_IFDIR | 0o755):
            _fail()
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
        try:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            listener.bind(SOCKET)
            os.chown(SOCKET, 0, grp.getgrnam('posta-intake-coordinator').gr_gid)
            os.chmod(SOCKET, 0o660)
            self.socket_identity = _edge(os.lstat(SOCKET))
            listener.listen(1)
            listener.setblocking(False)
            self.listener = listener
        except BaseException:
            listener.close()
            raise

    def _fresh(self):
        if (self.closed or self.stop.is_set() or self.pin.check() is not True or
                self.bootstrap.identity() != self.before or
                _edge(os.lstat(DIRECTORY)) != self.directory_identity or
                _edge(os.lstat(SOCKET)) != self.socket_identity):
            _fail()

    def _owner(self, peer):
        unit = 'posta-intake-coordinator.service'
        props = self.profile._properties(unit)
        verifier = self.profile.release_verifier
        if (type(peer) is not tuple or len(peer) != 3 or
                not isinstance(props.get('MainPID'), str) or not props['MainPID'].isdigit() or
                int(props['MainPID']) != peer[0] or peer[1] <= 0 or peer[2] <= 0 or
                verifier._proc_status_ids(peer[0]) != peer[1:] or
                re.fullmatch('[a-f0-9]{32}', props.get('InvocationID', '')) is None or
                props.get('ControlGroup') != '/system.slice/system-posta.slice/' + unit or
                props.get('ActiveState') not in ('active', 'activating') or props.get('Restart') != 'no'):
            _fail()
        start = verifier._proc_stat(peer[0])[1]
        population = self.profile.spool_closed_verifier.launcher_process_population(peer[0])
        if (population != (peer[0],) or
                verifier.verify_starting_process(peer[0], processes=population) is not True):
            _fail()
        release = verifier._selection['value']['manifestSha256']
        if (not isinstance(release, str) or re.fullmatch('[a-f0-9]{64}', release) is None or
                verifier._proc_stat(peer[0])[1] != start or self.profile._properties(unit) != props):
            _fail()
        return (peer[0], start, props['InvocationID'], props['ControlGroup'], peer[1], peer[2], release)

    def _check_owner(self):
        self._fresh()
        if self.peer is None or self.owner != self._owner(self.peer):
            _fail()
        poller = select.poll()
        poller.register(self.pidfd, select.POLLIN | select.POLLERR | select.POLLHUP)
        if poller.poll(0):
            _fail()
        self._fresh()

    def _recv(self):
        raw, ancillary, flags, _ = self.control.recvmsg(LIMIT + 1, socket.CMSG_SPACE(CREDENTIAL.size) + socket.CMSG_SPACE(64 * array.array('i').itemsize), socket.MSG_CMSG_CLOEXEC)
        _close_received_rights(ancillary)
        if (not raw or len(raw) > LIMIT or flags & (socket.MSG_CTRUNC | socket.MSG_TRUNC) or
                len(ancillary) != 1 or ancillary[0][:2] != (socket.SOL_SOCKET, socket.SCM_CREDENTIALS) or
                len(ancillary[0][2]) != CREDENTIAL.size or CREDENTIAL.unpack(ancillary[0][2]) != self.peer):
            _fail()
        return _parse(raw)

    def _offer(self):
        self._check_owner()
        a29, b29 = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_NONBLOCK | socket.SOCK_CLOEXEC)
        self.endpoints = [a29, b29]
        a30, b30 = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_NONBLOCK | socket.SOCK_CLOEXEC)
        self.endpoints.extend((a30, b30))
        self.identities = tuple((os.fstat(endpoint.fileno()).st_dev, os.fstat(endpoint.fileno()).st_ino) for endpoint in self.endpoints)
        if len(set(self.identities)) != 4:
            _fail()
        for endpoint in self.endpoints:
            endpoint.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        self._receipt = _OriginalPairReceipt(self.owner, self.generation, self.endpoints, self.identities)
        raw = _canonical({'protocol': PROTOCOL, 'op': 'offer', 'requestId': self.request_id})
        fds = array.array('i', [endpoint.fileno() for endpoint in self.endpoints])
        credential = CREDENTIAL.pack(os.getpid(), os.getuid(), os.getgid())
        if self.control.sendmsg([raw], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, fds),
                                       (socket.SOL_SOCKET, socket.SCM_CREDENTIALS, credential)]) != len(raw):
            _fail()
        self._check_owner()
        self.offered = True

    def poll(self):
        try:
            self._fresh()
            if self.acked:
                return
            if time.monotonic() >= self.deadline:
                _fail()
            if self.control is None:
                try:
                    channel, _ = self.listener.accept()
                except BlockingIOError:
                    return
                channel.setblocking(False)
                channel.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
                self.control = channel
                self.peer = CREDENTIAL.unpack(channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIAL.size))
                self.owner = self._owner(self.peer)
                self.pidfd = os.pidfd_open(self.peer[0], 0)
            self._check_owner()
            try:
                value = self._recv()
            except BlockingIOError:
                return
            if not self.offered:
                if (set(value) != {'protocol', 'op', 'requestId'} or value['protocol'] != PROTOCOL or
                        value['op'] != 'acquire' or not isinstance(value['requestId'], str) or
                        re.fullmatch('[a-f0-9]{32}', value['requestId']) is None):
                    _fail()
                self.request_id = value['requestId']
                self._offer()
            else:
                if value != {'protocol': PROTOCOL, 'op': 'ack', 'requestId': self.request_id}:
                    _fail()
                self._check_owner()
                self.acked = True
                self.transferred = True
                accepted = _canonical({'protocol': PROTOCOL, 'op': 'accepted', 'requestId': self.request_id})
                credential = CREDENTIAL.pack(os.getpid(), os.getuid(), os.getgid())
                if self.control.sendmsg([accepted], [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, credential)]) != len(accepted):
                    _fail()
                self.control.close()
                self.control = None
                self.listener.close()
                self.listener = None
        except BaseException:
            self.close()
            raise

    def _resolve_receipt(self, verifier):
        receipt = self._receipt
        if (self.closed or getattr(self.profile, 'spool_closed_pair', None) is not self or
                verifier is not getattr(self.profile, 'spool_closed_verifier', None) or
                getattr(verifier, 'closed_pair', None) is not self or receipt is None or
                receipt.owner != self.owner or receipt.generation != self.generation or
                receipt.phase not in ('created', 'b_closed', 'handoff', 'monitor')):
            _fail()
        endpoints = tuple(item for pair in receipt.pairs for item in pair)
        for index, endpoint in enumerate(endpoints):
            if index in (1, 3) and receipt.phase in ('b_closed', 'handoff', 'monitor'):
                if endpoint.fileno() != -1:
                    _fail()
                continue
            if endpoint.fileno() != receipt.filenos[index]:
                _fail()
            info = os.fstat(endpoint.fileno())
            if ((info.st_dev, info.st_ino) != receipt.identities[index] or
                    endpoint.family != socket.AF_UNIX or
                    endpoint.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_STREAM or
                    os.get_blocking(endpoint.fileno()) or
                    endpoint.getsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED) != 1):
                _fail()
        return receipt

    def _consume_monitor_receipt(self, verifier, channels, generation, monitor):
        receipt = self._resolve_receipt(verifier)
        if (receipt.phase != 'handoff' or receipt.monitor_consumed or generation != receipt.generation or
                generation != self.generation or monitor is None or
                type(channels) is not dict or set(channels) != {'spoolAuthority', 'spoolWitness'} or
                channels['spoolAuthority'] is not receipt.pairs[0][0] or
                channels['spoolWitness'] is not receipt.pairs[1][0]):
            _fail()
        receipt.monitor_consumed = True
        receipt.monitor = monitor
        receipt.phase = 'monitor'

    def _check_monitor_receipt(self, verifier, generation, monitor):
        self._fresh()
        receipt = self._resolve_receipt(verifier)
        if (receipt.phase != 'monitor' or not receipt.monitor_consumed or
                receipt.monitor is not monitor or generation != self.generation or
                generation != receipt.generation):
            _fail()
        self._fresh()

    def take_supervisor_channels(self):
        """Transfer A ends only after the pinned verifier proves topology.

        There is deliberately no fallback when the concrete verifier is absent.
        The caller must bind the returned sockets to the single supervisor loop.
        """
        try:
            self._fresh()
            verifier = getattr(self.profile, 'spool_closed_verifier', None)
            if (not self.acked or len(self.endpoints) != 4 or verifier is None or
                    self._resolve_receipt(verifier).phase != 'created' or
                    verifier.verify_bootstrap_topology(self) is not True):
                _fail()
            poller = select.poll()
            poller.register(self.pidfd, select.POLLIN | select.POLLERR | select.POLLHUP)
            if poller.poll(0):
                _fail()
            self._fresh()
            a29, b29, a30, b30 = self.endpoints
            b29.close()
            b30.close()
            self._receipt.phase = 'b_closed'
            self._fresh()
            if (poller.poll(0) or
                    self._resolve_receipt(verifier).phase != 'b_closed' or
                    verifier.verify_bootstrap_topology(self) is not True):
                _fail()
            self._receipt.phase = 'handoff'
            self.endpoints = []
            return {'spoolAuthority': a29, 'spoolWitness': a30}
        except BaseException:
            self.close()
            raise

    def close(self):
        if self.closed:
            return
        self.closed = True
        error = None
        def close_one(closer):
            nonlocal error
            try:
                closer()
            except BaseException as caught:
                if error is None:
                    error = caught
        receipt = self._receipt
        monitor = (receipt.monitor if receipt is not None and receipt.monitor_consumed and
                   receipt.phase == 'monitor' and receipt.generation == self.generation else None)
        if monitor is not None and callable(getattr(monitor, 'close', None)):
            close_one(monitor.close)
        # The pair does not perform I/O after handoff. Its original receipt
        # still supplies a last-resort revocation path if the monitor or a
        # duplicate take fails after the A ends leave self.endpoints.
        endpoints = list(self.endpoints)
        if receipt is not None:
            endpoints.extend((receipt.pairs[0][0], receipt.pairs[1][0]))
        for endpoint in dict.fromkeys(endpoints):
            close_one(endpoint.close)
        self.endpoints.clear()
        if self.control is not None:
            close_one(self.control.close)
        if self.listener is not None:
            close_one(self.listener.close)
        if self.pidfd is not None:
            close_one(lambda: os.close(self.pidfd))
        if error is not None:
            raise error
