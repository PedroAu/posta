"""Policy 11 lot S3: launcher-side primitives for the fd 35 writer handoff pair.

S2 QA P3s on the launcher side. The Node port (operational-owner-ses-writer-
handoff.mjs) only accepts a connected SOCK_SEQPACKET listed in its OWN
/proc/net/unix, so the pair must be created inside the sender's network
namespace, and whoever receives the writer end must verify who created it.

- create_handoff_pair(): run by the sender's launcher inside the sender unit
  (PrivateNetwork=yes), in the very process that then execs Node, so
  SO_PEERCRED on both ends names the sender's pid. Both ends must be listed in
  this namespace's /proc/self/net/unix as connected seqpackets; the Node end is
  nonblocking.
- install_node_end(): dup2 the Node end onto fd 35 (never over a live fd).
- verify_handoff_peer(): for the receiver of the writer end (the supervisor
  broker in S4, or the writer itself through its uid/gid check). SO_PEERCRED
  must equal the sender's (pid, uid, gid) and the pid's start time, read before
  and after, must equal the pinned one, so a recycled pid is refused.

For a socketpair Linux records the creator's credentials on both ends at
creation time; SO_PEERCRED never names a later holder. Binding the writer end
to the writer process is the supervisor's check
(posta_owner_ses_writer_verifier.verify_writer_peer).

Not wired: the inert policy 11 launcher (posta-owner-ses-supervised-openat.py)
stays byte-identical; lot S4 composes these primitives.

Lot S4b-3a adds the sender's side of broker protocol V2 (`send_writer_end`): the
launcher sends the writer end to the supervisor handoff receiver
(scripts/posta_supervisor_owner_ses_handoff.py) with one SCM_RIGHTS, closes its
own copy, attests it with `closed`, and returns only after `ready`. The receiver
checks the creator, the pid start time and that the writer end is gone from the
sender; the sender never proceeds without `ready`.
"""
import array
import fcntl
import json
import os
from pathlib import Path
import re
import socket
import stat
import struct
import sys

NODE_FD = 35
PEERCRED = struct.Struct('3i')
HANDOFF_PROTOCOL = 'POSTA_SUPERVISOR_OWNER_SES_PAIR_V2'
HANDOFF_SOCKET = '/run/posta-supervisor/owner-ses-handoff.sock'
HANDOFF_LIMIT = 4096
HANDOFF_TIMEOUT = 20.0


def _fail():
    raise RuntimeError('owner SES handoff pair unavailable')


def listed_seqpackets(text):
    """Inodes of connected (03) SOCK_SEQPACKET (0005) Unix sockets in a /proc/net/unix view."""
    lines = text.split('\n')
    if not lines or not lines[0].startswith('Num '):
        _fail()
    found = set()
    for line in lines[1:]:
        fields = line.split()
        if len(fields) >= 7 and fields[4] == '0005' and fields[5] == '03' and fields[6].isdigit():
            found.add(int(fields[6]))
    return found


def peer_identity(sock):
    if (not isinstance(sock, socket.socket) or sock.family != socket.AF_UNIX
            or sock.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_SEQPACKET):
        _fail()
    return PEERCRED.unpack(sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, PEERCRED.size))


def starttime(pid, proc='/proc'):
    if type(pid) is not int or pid <= 1:
        _fail()
    try:
        raw = Path(proc, str(pid), 'stat').read_text('ascii')
    except (OSError, UnicodeError):
        _fail()
    fields = raw[raw.rfind(')') + 2:].split()
    if len(fields) < 20 or not fields[19].isdigit():
        _fail()
    return int(fields[19])


def create_handoff_pair(*, proc_net_unix='/proc/self/net/unix'):
    """(node_end, writer_end), both listed in the caller's network namespace."""
    if sys.platform != 'linux':
        _fail()
    node, writer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET | socket.SOCK_CLOEXEC)
    try:
        node.setblocking(False)
        inodes = {os.fstat(node.fileno()).st_ino, os.fstat(writer.fileno()).st_ino}
        listed = listed_seqpackets(Path(proc_net_unix).read_text('ascii'))
        own = (os.getpid(), os.getuid(), os.getgid())
        if len(inodes) != 2 or not inodes <= listed or peer_identity(node) != own or peer_identity(writer) != own:
            _fail()
        return node, writer
    except (OSError, ValueError):
        node.close()
        writer.close()
        _fail()
    except BaseException:
        node.close()
        writer.close()
        raise


def install_node_end(node, fd=NODE_FD):
    """Move the Node end onto `fd` (inheritable, nonblocking). Never clobbers."""
    if not isinstance(node, socket.socket) or node.getblocking() or type(fd) is not int or fd <= 2:
        _fail()
    try:
        os.fstat(fd)
    except OSError:
        pass
    else:
        _fail()
    os.dup2(node.fileno(), fd, inheritable=True)
    node.close()
    if not fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_NONBLOCK:
        os.close(fd)
        _fail()
    return fd


def verify_handoff_peer(sock, *, pid, uid, gid, start, proc='/proc'):
    """The receiver's check of the end it was given. Returns True or raises."""
    try:
        if starttime(pid, proc) != start or peer_identity(sock) != (pid, uid, gid) or starttime(pid, proc) != start:
            _fail()
    except (OSError, struct.error):
        _fail()
    return True


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii')


def handoff_frames(node_inode, writer_inode):
    """The two V2 messages the sender emits, in order."""
    return (_canonical({'fd': NODE_FD, 'nodeInode': node_inode, 'op': 'handoff', 'protocol': HANDOFF_PROTOCOL,
                        'role': 'sender', 'writerInode': writer_inode}),
            _canonical({'op': 'closed', 'protocol': HANDOFF_PROTOCOL, 'role': 'sender'}))


def send_writer_end(writer, *, node_fd=NODE_FD, path=HANDOFF_SOCKET, supervisor_uid=0, timeout=HANDOFF_TIMEOUT):
    """Hand the writer end to the supervisor and drop the sender's copy.

    Order: connect, `handoff` with the end, close the local copy, `closed`, wait
    for `ready`. `writer` is always closed here, success or not. Returns the
    session token of the `ready` frame."""
    channel = None
    try:
        if not isinstance(writer, socket.socket) or sys.platform != 'linux':
            _fail()
        node_info, writer_info = os.fstat(node_fd), os.fstat(writer.fileno())
        if not (stat.S_ISSOCK(node_info.st_mode) and stat.S_ISSOCK(writer_info.st_mode)
                and node_info.st_ino != writer_info.st_ino):
            _fail()
        edge = os.lstat(path)
        if not stat.S_ISSOCK(edge.st_mode) or edge.st_uid != supervisor_uid:
            _fail()
        channel = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET | socket.SOCK_CLOEXEC)
        channel.settimeout(timeout)
        channel.connect(path)
        if peer_identity(channel)[1] != supervisor_uid:
            _fail()
        handoff, closed = handoff_frames(node_info.st_ino, writer_info.st_ino)
        channel.sendmsg([handoff], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [writer.fileno()]))])
        writer.close()  # The sender keeps no copy of the writer end.
        channel.send(closed)
        body = channel.recv(HANDOFF_LIMIT + 1)
        try:
            ready = json.loads(body.decode('ascii'))
        except (ValueError, UnicodeError):
            _fail()
        if (type(ready) is not dict or _canonical(ready) != body or set(ready) != {'op', 'protocol', 'role', 'session'}
                or ready['op'] != 'ready' or ready['protocol'] != HANDOFF_PROTOCOL or ready['role'] != 'sender'
                or not isinstance(ready['session'], str) or re.fullmatch('[a-f0-9]{64}', ready['session']) is None):
            _fail()
        return ready['session']
    except (OSError, ValueError, struct.error):
        _fail()
    finally:
        if isinstance(writer, socket.socket):
            writer.close()
        if channel is not None:
            channel.close()
