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
"""
import fcntl
import os
from pathlib import Path
import socket
import struct
import sys

NODE_FD = 35
PEERCRED = struct.Struct('3i')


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
