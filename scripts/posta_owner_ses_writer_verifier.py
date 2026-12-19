"""Policy 11 lot S3: supervisor-side process verifier for the owner SES TLS writer.

Same style as SupervisedOwnerSesReleaseVerifier (posta_supervisor_release_v2.py):
pinned bytes captured by the supervisor entry, live /proc checks without a path
cache, a (pid, start time) pin across calls and descriptor duplicates through
pidfd_getfd that are never read or written.

Available and tested only. It is NOT in sources_for_policy and no role profile
selects it: lot S4 wires it next to the veto owner. Nothing here enables the
writer or selects a transport.

Lot S4b-3a adds the launcher phase: between the unit start and the exec of the
writer, the process is the writer launcher (argv = the launcher, descriptors
exactly 0, 1, 2 and the one broker connection). The launcher bytes are pinned in
`manifest['sources']` next to the writer. The (pid, start time) pin is shared by
both phases: the launcher execs in place, so the pid and start time do not change.
"""
import ctypes
import hashlib
import os
import platform
import pwd
import re
import socket
import stat
import struct
import sys

ROLE = 'posta-owner-ses-writer'
SENDER_ROLE = 'posta-owner-ses'
COORDINATOR_ROLE = 'posta-intake-coordinator'
SOURCE = '/opt/posta/libexec/posta_owner_ses_tls_writer.py'
LAUNCHER = '/opt/posta/libexec/posta-owner-ses-writer-openat.py'
UNIT = '/etc/systemd/system/posta-owner-ses-writer.service'
HANDOFF_FD, CONTROL_FD, ARBITRATION_FD, ATTEMPT_FD = 35, 36, 37, 38
STARTING_FDS = (0, 1, 2, HANDOFF_FD, CONTROL_FD, ARBITRATION_FD, ATTEMPT_FD)
_HASH = re.compile(r'[0-9a-f]{64}')
_PEERCRED = struct.Struct('3i')


def _fail():
    raise RuntimeError('owner SES writer release unavailable')


def _pid(value):
    if type(value) is not int or value <= 1:
        _fail()
    return value


class OwnerSesWriterReleaseVerifier:
    """Check the TLS writer's pinned source and unit, and its live process."""

    role_name = ROLE
    sender_role = SENDER_ROLE
    coordinator_role = COORDINATOR_ROLE
    source_path = SOURCE
    launcher_path = LAUNCHER
    unit_path = UNIT
    argv = ('/usr/bin/python3', '-I', '-B', SOURCE)
    launcher_argv = ('/usr/bin/python3', '-I', '-B', LAUNCHER)
    proc_root = '/proc'

    def __init__(self, *, read_protected, manifest, captured, python_sha256):
        if (not callable(read_protected) or not isinstance(manifest, dict) or not isinstance(captured, dict)
                or not isinstance(python_sha256, str) or _HASH.fullmatch(python_sha256) is None):
            _fail()
        self.read_protected, self.manifest, self.captured = read_protected, manifest, dict(captured)
        self.python_sha256 = python_sha256
        self._closed = False
        self._pins = self._load_pins()

    def close(self):
        self._closed = True

    # ---------------------------------------------------------------- pins
    def _open_read(self, path, limit):
        if self._closed:
            _fail()
        try:
            value = self.read_protected(path, limit)
        except (OSError, RuntimeError, TypeError, ValueError):
            _fail()
        if not isinstance(value, tuple) or len(value) != 2:
            _fail()
        raw, identity = value
        if not isinstance(raw, (bytes, bytearray)) or not isinstance(identity, tuple) or len(identity) < 6:
            _fail()
        return bytes(raw), identity

    def _load_pins(self):
        pins = {}
        for path, table, mode in ((self.source_path, 'sources', 0o444), (self.launcher_path, 'sources', 0o444),
                                  (self.unit_path, 'fragments', 0o644)):
            raw, identity = self._open_read(path, 1024 * 1024)
            measured = self.manifest.get(table)
            if (not isinstance(measured, dict) or self.captured.get(path) != raw
                    or measured.get(path) != hashlib.sha256(raw).hexdigest()
                    or stat.S_IMODE(identity[4]) != mode or identity[2:4] != (0, 0) or identity[5] != 1):
                _fail()
            pins[path] = identity
        return pins

    def _refresh(self):
        if self._load_pins() != self._pins:
            _fail()

    # ---------------------------------------------------------------- /proc
    def _proc(self, pid, name):
        return f'{self.proc_root}/{_pid(pid)}/{name}'

    def _proc_bytes(self, pid, name, limit=65536):
        try:
            with open(self._proc(pid, name), 'rb') as handle:
                raw = handle.read(limit + 1)
        except OSError:
            _fail()
        if not raw or len(raw) > limit:
            _fail()
        return raw

    def _starttime(self, pid):
        raw = self._proc_bytes(pid, 'stat', 8192).decode('ascii', 'replace')
        fields = raw[raw.rfind(')') + 2:].split()
        if len(fields) < 20 or not fields[19].isdigit():
            _fail()
        return int(fields[19])

    def _ids(self, pid):
        values = {}
        for line in self._proc_bytes(pid, 'status').decode('ascii', 'replace').splitlines():
            key, sep, value = line.partition(':')
            if sep and key in ('Uid', 'Gid'):
                parts = value.split()
                if len(parts) != 4 or not all(part.isdigit() for part in parts) or len(set(parts)) != 1:
                    _fail()
                values[key] = int(parts[0])
        if set(values) != {'Uid', 'Gid'}:
            _fail()
        return values['Uid'], values['Gid']

    def _cmdline(self, pid):
        raw = self._proc_bytes(pid, 'cmdline')
        if not raw.endswith(b'\0'):
            _fail()
        try:
            return tuple(part.decode('utf-8') for part in raw[:-1].split(b'\0'))
        except UnicodeDecodeError:
            _fail()

    def _account(self, name):
        try:
            entry = pwd.getpwnam(name)
        except KeyError:
            _fail()
        return entry.pw_uid, entry.pw_gid

    def _accounts(self):
        """(writer, sender) ids. Writer, sender and coordinator never share a uid or gid."""
        writer, sender, coordinator = (self._account(name) for name in
                                       (self.role_name, self.sender_role, self.coordinator_role))
        ids = (writer, sender, coordinator)
        if (min(min(pair) for pair in ids) <= 0 or len({pair[0] for pair in ids}) != 3
                or len({pair[1] for pair in ids}) != 3):
            _fail()
        return writer, sender

    def _fd_table(self, pid):
        try:
            names = os.listdir(self._proc(pid, 'fd'))
        except OSError:
            _fail()
        if not all(name.isdigit() for name in names):
            _fail()
        return tuple(sorted(int(name) for name in names))

    def _fd_stat(self, pid, fd):
        try:
            return os.stat(self._proc(pid, f'fd/{fd}'))
        except OSError:
            _fail()

    def _fd_flags(self, pid, fd):
        found = re.findall(rb'^flags:\s+([0-7]+)$', self._proc_bytes(pid, f'fdinfo/{fd}', 4096), re.MULTILINE)
        if len(found) != 1:
            _fail()
        return int(found[0], 8)

    def _unix_inodes(self, pid):
        inodes = set()
        for line in self._proc_bytes(pid, 'net/unix', 1 << 22).decode('ascii').splitlines()[1:]:
            fields = line.split()
            if len(fields) >= 7 and fields[6].isdigit():
                inodes.add(int(fields[6]))
        return inodes

    def _tcp_inodes(self, pid):
        inodes = set()
        for table in ('tcp', 'tcp6'):
            try:
                lines = self._proc_bytes(pid, f'net/{table}', 1 << 22).decode('ascii').splitlines()[1:]
            except RuntimeError:
                continue
            inodes.update(int(line.split()[9]) for line in lines if len(line.split()) > 9)
        return inodes

    def _verify_executable(self, pid):
        try:
            fd = os.open(self._proc(pid, 'exe'), os.O_RDONLY | os.O_CLOEXEC)
        except OSError:
            _fail()
        try:
            before = os.fstat(fd)
            if (not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_nlink != 1
                    or stat.S_IMODE(before.st_mode) not in (0o555, 0o755)):
                _fail()
            digest, offset = hashlib.sha256(), 0
            while offset < before.st_size:
                chunk = os.pread(fd, min(1 << 20, before.st_size - offset), offset)
                if not chunk:
                    _fail()
                digest.update(chunk)
                offset += len(chunk)
            after = os.fstat(fd)
            if (after.st_ino, after.st_dev, after.st_size, after.st_mtime_ns) != (
                    before.st_ino, before.st_dev, before.st_size, before.st_mtime_ns):
                _fail()
        finally:
            os.close(fd)
        if digest.hexdigest() != self.python_sha256:
            _fail()

    def _regular_read_only(self, pid, fd):
        info = self._fd_stat(pid, fd)
        if not stat.S_ISREG(info.st_mode) or self._fd_flags(pid, fd) & os.O_ACCMODE != os.O_RDONLY:
            _fail()
        return info

    def _socket(self, pid, fd):
        info = self._fd_stat(pid, fd)
        if not stat.S_ISSOCK(info.st_mode):
            _fail()
        return info

    # ---------------------------------------------------------------- process
    def verify_writer_process(self, pid, *, starting=False, launcher=False):
        """`launcher`: the unit's first phase, before the exec. argv is the
        launcher and the descriptors are exactly 0, 1, 2 and one AF_UNIX socket
        (the broker connection), and nothing else.
        `starting`: before the writer used anything, the inherited set exactly.
        Later: 0-2, control and arbitration; the handoff and attempt material
        until they are closed; at most one TCP socket (the single outbound one)."""
        pid = _pid(pid)
        if type(starting) is not bool or type(launcher) is not bool or (starting and launcher):
            _fail()
        self._refresh()
        start = self._starttime(pid)
        writer, _sender = self._accounts()
        if self._ids(pid) != writer or self._cmdline(pid) != tuple(self.launcher_argv if launcher else self.argv):
            _fail()
        self._verify_executable(pid)
        table = self._fd_table(pid)
        if launcher:
            broker = [fd for fd in table if fd > 2]
            if (table[:3] != (0, 1, 2) or len(broker) != 1
                    or self._socket(pid, broker[0]).st_ino not in self._unix_inodes(pid)):
                _fail()
            if self._starttime(pid) != start or self._ids(pid) != writer:
                _fail()
            current = (pid, start)
            if getattr(self, '_writer_pin', current) != current:
                _fail()
            self._writer_pin = current
            self._refresh()
            return True
        if starting:
            if table != STARTING_FDS:
                _fail()
        else:
            fixed = {0, 1, 2, CONTROL_FD, ARBITRATION_FD}
            optional = {HANDOFF_FD, ATTEMPT_FD}
            extra = set(table) - fixed - optional
            if not fixed <= set(table) or len(extra) > 1:
                _fail()
            if extra and self._socket(pid, extra.pop()).st_ino not in self._tcp_inodes(pid):
                _fail()
        self._socket(pid, CONTROL_FD)
        self._regular_read_only(pid, ARBITRATION_FD)
        if HANDOFF_FD in table:
            self._socket(pid, HANDOFF_FD)
        if ATTEMPT_FD in table:
            self._regular_read_only(pid, ATTEMPT_FD)
        if self._starttime(pid) != start or self._ids(pid) != writer:
            _fail()
        current = (pid, start)
        if getattr(self, '_writer_pin', current) != current:
            _fail()
        self._writer_pin = current
        self._refresh()
        return True

    @staticmethod
    def _duplicate(pid, fd):
        handle = os.pidfd_open(pid)
        try:
            libc = ctypes.CDLL(None, use_errno=True)
            wrapper = getattr(libc, 'pidfd_getfd', None)
            if wrapper is not None:
                duplicate = wrapper(handle, fd, 0)
            elif (sys.platform == 'linux' and platform.machine() in ('x86_64', 'aarch64')
                  and ctypes.sizeof(ctypes.c_long) == ctypes.sizeof(ctypes.c_void_p) == 8):
                duplicate = libc.syscall(ctypes.c_long(438), ctypes.c_int(handle), ctypes.c_int(fd), ctypes.c_uint(0))
            else:
                _fail()
        finally:
            os.close(handle)
        if duplicate < 0:
            _fail()
        return duplicate

    def _peer_of(self, pid, fd):
        """(inode, SO_PEERCRED) of a duplicate of pid's fd. Never read or written."""
        duplicate = self._duplicate(pid, fd)
        try:
            info = os.fstat(duplicate)
            if not stat.S_ISSOCK(info.st_mode):
                _fail()
            stream = socket.socket(fileno=duplicate)
            duplicate = -1
            with stream:
                if (stream.family != socket.AF_UNIX
                        or stream.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_SEQPACKET):
                    _fail()
                return info.st_ino, _PEERCRED.unpack(
                    stream.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, _PEERCRED.size))
        finally:
            if duplicate >= 0:
                os.close(duplicate)

    def _listed_in_namespace_of(self, pid):
        found = set()
        for line in self._proc_bytes(pid, 'net/unix', 1 << 22).decode('ascii').splitlines()[1:]:
            fields = line.split()
            if len(fields) >= 7 and fields[4] == '0005' and fields[5] == '03' and fields[6].isdigit():
                found.add(int(fields[6]))
        return found

    def verify_writer_peer(self, writer_pid, sender_pid):
        """Both fd 35 ends come from one pair the sender created in its own netns.

        SO_PEERCRED of both ends names the creating sender (pid, uid, gid), both
        inodes are connected seqpackets listed in the sender's /proc/<pid>/net/unix,
        and the sender's start time is unchanged around the inspection. Requires
        the writer to still hold fd 35 (before it read the frame)."""
        writer, sender = _pid(writer_pid), _pid(sender_pid)
        if writer == sender:
            _fail()
        try:
            _writer_ids, sender_ids = self._accounts()
            before = (self._starttime(sender), self._starttime(writer))
            if self._ids(sender) != sender_ids:
                _fail()
            self.verify_writer_process(writer)
            writer_end = self._peer_of(writer, HANDOFF_FD)
            sender_end = self._peer_of(sender, HANDOFF_FD)
            creator = (sender, *sender_ids)
            listed = self._listed_in_namespace_of(sender)
            if (writer_end[1] != creator or sender_end[1] != creator or writer_end[0] == sender_end[0]
                    or not {writer_end[0], sender_end[0]} <= listed
                    or (self._starttime(sender), self._starttime(writer)) != before):
                _fail()
            return True
        except (OSError, ValueError, AttributeError, struct.error):
            _fail()
