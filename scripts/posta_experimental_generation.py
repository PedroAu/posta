"""Synthetic generation process binding, not an operational supervisor.

The caller must already own a delegated cgroup and durable synthetic dirty
record. This code is test-only; it has no access to the Posta installation or
AWS, and cannot authorize HTTP ACK, queue deletion, or sending. A pidfd and
periodic checks detect some failures, not continuous physical fencing.
"""
import contextlib
import ctypes
import fcntl
import json
import os
from pathlib import Path
import re
import select
import socket
import signal
import stat
import struct
import subprocess
import sys
import time
import uuid


class ChildExited(RuntimeError):
    """A pinned child exited; caller must still validate exit and drain."""


def _require(value):
    if not value:
        raise RuntimeError('experimental generation unavailable')


def _unit_identity(unit, *, stopping=False):
    result = subprocess.run(['/usr/bin/systemctl', '--system', 'show', '--all',
        '--property=MainPID,ControlGroup,InvocationID,ActiveState,Delegate,Restart', unit],
        capture_output=True, text=True, check=True, timeout=5,
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'})
    lines = result.stdout.splitlines()
    _require(all('=' in line for line in lines))
    value = dict(line.split('=', 1) for line in lines)
    _require(len(value) == len(lines) and set(value) == {'MainPID', 'ControlGroup', 'InvocationID', 'ActiveState', 'Delegate', 'Restart'})
    stopping_now = stopping() if callable(stopping) else stopping
    _require(isinstance(stopping_now, bool))
    states = ('activating', 'active', 'deactivating') if stopping_now else ('activating', 'active')
    _require(value['MainPID'] == str(os.getpid()) and value['ActiveState'] in states
             and value['Delegate'] == 'yes' and value['Restart'] == 'no'
             and re.fullmatch('[0-9a-f]{32}', value['InvocationID']) is not None)
    _require(Path('/proc/self/cgroup').read_text().splitlines() == ['0::' + value['ControlGroup']])
    return value


def _record(fd, expected):
    st = os.fstat(fd)
    _require(stat.S_ISREG(st.st_mode) and st.st_uid == 0 and st.st_nlink == 1 and st.st_mode & 0o077 == 0)
    data = os.pread(fd, 4097, 0)
    _require(len(data) <= 4096 and json.loads(data) == expected)
    return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def _process_starttime(pid):
    value = Path('/proc', str(pid), 'stat').read_text(encoding='ascii')
    # The parenthesized command can contain spaces or parentheses; the last
    # closing parenthesis precedes field 3. Starttime is field 22.
    prefix, sep, tail = value.rpartition(')')
    _require(sep and prefix.startswith(str(pid) + ' ('))
    fields = tail.split()
    _require(len(fields) >= 20 and fields[19].isascii() and fields[19].isdecimal())
    return fields[19]


class SyntheticGeneration:
    """Supervise a synthetic Node coordinator in an already-created cgroup.

    Only start from a Linux systemd fixture with NODE_ENV=test. The local
    record and unit are NOT independent authority. A compromised root, kernel,
    systemd, child or its dependencies remains outside this test's model.
    """
    def __init__(self, *, unit, generation, group, marker, uid, gid, node, entry, gate, scratch, channel):
        _require(sys.platform == 'linux' and os.geteuid() == 0 and os.environ.get('NODE_ENV') == 'test')
        fixture_unit = re.fullmatch(r'posta-generation-fixture-[0-9a-f]{32}\.service', unit) is not None
        bootstrap_unit = unit == 'posta-coordinator-supervisor.service'
        if bootstrap_unit:
            try: valid_generation = str(uuid.UUID(generation)) == generation
            except (ValueError, TypeError, AttributeError): valid_generation = False
            _require(Path(marker) == Path('/var/lib/posta-supervisor/generation.dirty'))
        else:
            valid_generation = re.fullmatch(r'[0-9a-f]{32}', generation) is not None
        _require((fixture_unit or bootstrap_unit) and valid_generation
                 and isinstance(uid, int) and isinstance(gid, int) and uid > 0 and gid > 0)
        self.unit, self.generation = unit, generation
        self.identity = _unit_identity(unit)
        expected_group = Path('/sys/fs/cgroup') / self.identity['ControlGroup'].lstrip('/') / 'posta-generation'
        _require(Path(group) == expected_group and channel.fileno() > 2)
        self.group = expected_group
        self.group_fd = os.open(group, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        self.marker_fd = -1
        self.proc = None
        self.owns_child = False
        self.pidfd = -1
        self.closed = False
        self.released = False
        self.gate = None
        self.gate_state_fd = -1
        try:
            self.group_stat = os.fstat(self.group_fd)
            self.marker_path = Path(marker)
            self.marker_fd = os.open(marker, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
            self.expected_record = ({'v': 1, 'generation': generation, 'invocation': self.identity['InvocationID'],
                                     'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip()}
                                    if bootstrap_unit else {'generation': generation, 'invocation': self.identity['InvocationID'], 'dirty': True})
            self.marker_stat = _record(self.marker_fd, self.expected_record)
            self.uid, self.gid = uid, gid
            self._check_pins()
            _require((self.group / 'cgroup.procs').read_text().strip() == '' and not self._populated())
            for path in (node, entry, gate, scratch): _require(Path(path).is_absolute())
            self._spawn_gated(node, entry, gate, scratch, channel, uid, gid)
            self.pidfd = os.pidfd_open(self.proc.pid)
            self.starttime = _process_starttime(self.proc.pid)
            self.check()
            self.gate.settimeout(10)
            _require(self.gate.recv(1) == b'R')
            self.check()
        except BaseException:
            self._abort()
            raise

    def _spawn_gated(self, node, entry, gate, scratch, channel, uid, gid):
        fd = channel.fileno()
        self.gate, child_gate = socket.socketpair()
        with contextlib.ExitStack() as owned:
            owned.callback(child_gate.close)
            gate_fd = child_gate.fileno()
            self.gate_state_fd = os.memfd_create('posta-synthetic-gate', os.MFD_CLOEXEC)
            _require(os.write(self.gate_state_fd, b'G') == 1)
            os.fchmod(self.gate_state_fd, 0o400)
            fcntl.flock(self.gate_state_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            # A distinct, read-only description is necessary: dup() shares
            # flock ownership and an O_RDWR child could forge the state.
            child_state = os.open('/proc/self/fd/' + str(self.gate_state_fd), os.O_RDONLY | os.O_CLOEXEC)
            owned.callback(os.close, child_state)
            parent_pid = os.getpid()
            parent_pidfd = os.pidfd_open(parent_pid)
            owned.callback(os.close, parent_pidfd)
            def enter_group_and_drop():
                # Runs in the new single-threaded child before exec. The root
                # supervisor owns this group; a failure prevents the exec.
                (self.group / 'cgroup.procs').write_text('0')
                os.setgroups([]); os.setgid(gid); os.setuid(uid)
                # PR_SET_PDEATHSIG must be set after dropping IDs, which can
                # clear it. Recheck PPID to close the setup race.
                libc = ctypes.CDLL(None, use_errno=True)
                if libc.prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != parent_pid: os._exit(1)
            self.proc = subprocess.Popen(['/usr/bin/python3', '-I', '-B', str(gate), str(node), str(entry)], cwd=str(Path(entry).parents[2]),
                    env={'PATH': '/usr/bin:/bin', 'NODE_ENV': 'test', 'TMPDIR': str(scratch),
                         'NODE_CHANNEL_FD': str(fd), 'NODE_CHANNEL_SERIALIZATION_MODE': 'json', 'POSTA_FIXTURE_GATE_FD': str(gate_fd),
                         'POSTA_FIXTURE_STATE_FD': str(child_state), 'POSTA_FIXTURE_PARENT_FD': str(parent_pidfd),
                         'POSTA_FIXTURE_PARENT_PID': str(parent_pid)},
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    close_fds=True, pass_fds=(fd, gate_fd, child_state, parent_pidfd), preexec_fn=enter_group_and_drop)
            self.owns_child = True

    def release(self, stop_requested, *, after_send=None):
        try:
            _require(not self.released and callable(stop_requested) and (after_send is None or callable(after_send)) and stop_requested() is False)
            self.check()
            _require(stop_requested() is False)
            self.gate.sendall(b'G')
            if after_send is not None: after_send()  # synthetic fault injection only
            # The child is still blocked by our exclusive flock. If the stop
            # callback ran while sendall was in progress, persist cancellation
            # before releasing that lock.
            if stop_requested(): self.cancel_release()
            fcntl.flock(self.gate_state_fd, fcntl.LOCK_UN)
            self.gate.close(); self.gate = None
            _require(stop_requested() is False)
            self.released = True
        except BaseException:
            self._abort()
            raise

    def cancel_release(self):
        # Called by the synthetic supervisor's signal handler. A completed X
        # write before the child's state read makes the child refuse execution.
        if self.gate_state_fd >= 0:
            _require(os.pwrite(self.gate_state_fd, b'X', 0) == 1)

    def _check_pins(self, *, stopping=False):
        current_unit = _unit_identity(self.unit, stopping=stopping)
        # A systemd stop changes ActiveState but may not change invocation,
        # supervisor PID, cgroup, delegation or restart policy.
        _require(all(current_unit[key] == self.identity[key] for key in
                     ('MainPID', 'ControlGroup', 'InvocationID', 'Delegate', 'Restart')))
        actual = os.stat(self.group, follow_symlinks=False)
        _require(stat.S_ISDIR(actual.st_mode) and (actual.st_dev, actual.st_ino) == (self.group_stat.st_dev, self.group_stat.st_ino))
        # No nested cgroups are expected. Merely reading cgroup.procs would
        # miss processes moved to descendants. Root and the kernel remain
        # trusted; this bounded observation is not a continuous host fence.
        for name in os.listdir(self.group_fd):
            entry = os.stat(name, dir_fd=self.group_fd, follow_symlinks=False)
            _require(not stat.S_ISDIR(entry.st_mode) and not stat.S_ISLNK(entry.st_mode))
        current = os.stat(self.marker_path, follow_symlinks=False)
        _require((current.st_dev, current.st_ino) == (self.marker_stat[0], self.marker_stat[1])
                 and _record(self.marker_fd, self.expected_record) == self.marker_stat)

    def check(self, *, stopping=False):
        try:
            return self._observe(stopping=stopping)
        except ChildExited:
            stop_requested = stopping() if callable(stopping) else stopping
            if stop_requested is not True: self._abort()
            raise
        except BaseException:
            self._abort()
            raise

    def _observe(self, *, stopping=False):
        _require(not self.closed and self.proc is not None and self.pidfd >= 0)
        self._check_pins(stopping=stopping)
        poll = select.poll(); poll.register(self.pidfd, select.POLLIN)
        def check_alive():
            events = poll.poll(0)
            if events and any(mask & (select.POLLIN | select.POLLHUP) for _, mask in events): raise ChildExited('synthetic child exited')
            _require(not events)
            if self.proc.poll() is not None: raise ChildExited('synthetic child exited')
        check_alive()
        pid = self.proc.pid
        try:
            membership = Path('/proc', str(pid), 'cgroup').read_text().splitlines()
            status = dict(line.split(':', 1) for line in Path('/proc', str(pid), 'status').read_text().splitlines() if ':' in line)
        except FileNotFoundError:
            check_alive()
            raise
        _require(membership == ['0::' + self.identity['ControlGroup'] + '/posta-generation'])
        _require(_process_starttime(pid) == self.starttime)
        if status['State'].strip().split()[0] in ('Z', 'X'): check_alive()
        _require(status['State'].strip().split()[0] not in ('T', 't', 'Z', 'X') and
                 status['PPid'].strip() == str(os.getpid()) and status['Uid'].split() == [str(self.uid)] * 4
                 and status['Gid'].split() == [str(self.gid)] * 4 and status['Groups'].strip() == '')
        members = (self.group / 'cgroup.procs').read_text().splitlines()
        if members != [str(pid)]: check_alive()
        _require(members == [str(pid)])
        self._check_pins(stopping=stopping)
        check_alive()
        return {'observed': True, 'admission': False, 'ack': False}

    def authenticate_child_connection(self, listener):
        """Pin one child-created connection; no admission or continuous fence."""
        peer = None
        try:
            _require(self.released and isinstance(listener, socket.socket))
            self.check()
            listener.settimeout(5)
            peer, _ = listener.accept()
            peer.settimeout(5)
            credentials = struct.Struct('3i')
            expected = (self.proc.pid, self.uid, self.gid)
            _require(credentials.unpack(peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, credentials.size)) == expected)
            peer.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            self.check()
            challenge = os.urandom(32)
            deadline = time.monotonic() + 5
            peer.sendall(challenge)
            received = bytearray()
            while len(received) < len(challenge):
                remaining = deadline - time.monotonic()
                _require(remaining > 0)
                peer.settimeout(remaining)
                part, ancillary, flags, _ = peer.recvmsg(len(challenge) - len(received), socket.CMSG_SPACE(credentials.size), socket.MSG_CMSG_CLOEXEC)
                _require(part and not flags & socket.MSG_CTRUNC and len(ancillary) == 1)
                level, kind, value = ancillary[0]
                _require(level == socket.SOL_SOCKET and kind == socket.SCM_CREDENTIALS and credentials.unpack(value) == expected)
                received.extend(part)
            _require(bytes(received) == challenge)
            self.check()
            return {'authenticated': True, 'admission': False, 'ack': False}
        except BaseException:
            self._abort()
            raise
        finally:
            if peer is not None: peer.close()

    def _populated(self):
        fd = os.open('cgroup.events', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=self.group_fd)
        try: data = os.read(fd, 4097)
        finally: os.close(fd)
        _require(len(data) <= 4096)
        rows = [line.split() for line in data.decode('ascii').splitlines()]
        _require(all(len(row) == 2 for row in rows) and len({row[0] for row in rows}) == len(rows))
        state = dict(rows).get('populated')
        _require(state in ('0', '1'))
        return state == '1'

    def _abort(self):
        if self.closed: return
        if self.owns_child:
            # Kill the whole group even if the direct child already exited:
            # descendants may have retained resources. Failure is uncertain.
            try:
                kill_fd = os.open('cgroup.kill', os.O_WRONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=self.group_fd)
                try: _require(os.write(kill_fd, b'1') == 1)
                finally: os.close(kill_fd)
            except (OSError, RuntimeError):
                if self.proc is not None and self.proc.poll() is None: self.proc.kill()
            if self.proc is not None and self.proc.poll() is None:
                try: self.proc.wait(timeout=5)
                except subprocess.TimeoutExpired: pass
            deadline = time.monotonic() + 5
            try:
                while self._populated() and time.monotonic() < deadline: time.sleep(.05)
            except (OSError, RuntimeError, UnicodeError): pass
        if self.gate is not None: self.gate.close(); self.gate = None
        if self.gate_state_fd >= 0: os.close(self.gate_state_fd); self.gate_state_fd = -1
        if self.pidfd >= 0: os.close(self.pidfd); self.pidfd = -1
        if self.marker_fd >= 0: os.close(self.marker_fd); self.marker_fd = -1
        if self.group_fd >= 0: os.close(self.group_fd); self.group_fd = -1
        self.closed = True

    def stop(self, *, stopping=False):
        try:
            _require(type(stopping) is bool)
            _require(not self.closed and self.proc is not None and self.pidfd >= 0)
            # systemd KillMode=control-group may have already signalled the
            # child. Its exit status is necessary but not evidence of drain;
            # the caller must independently validate the child completion.
            self._check_pins(stopping=stopping)
            status = self.proc.poll()
            if status is None:
                try: self._observe(stopping=stopping)
                except ChildExited:
                    if not stopping: raise
                if self.proc.poll() is None: self.proc.send_signal(signal.SIGTERM)
            else:
                _require(stopping and status == 0)
            _require(self.proc.wait(timeout=5) == 0)
            self._check_pins(stopping=stopping)
            _require((self.group / 'cgroup.procs').read_text().strip() == '' and not self._populated())
            return {'stopped': True, 'admission': False, 'ack': False}
        finally:
            self._abort()
