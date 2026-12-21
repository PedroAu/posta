"""Policy 11 lot S4b-4 prerequisite: prove two unix sockets are the two ends of ONE socketpair (lab only, INERT).

Wired by the real policy 11 (lot S4b-4a): the supervisor entry pins this file
and the writer session passes `paired_for_pid` to HandoffReceiver as its
`pair_proof`; nothing else imports it. It answers one question with the kernel's own data:
what is the peer inode of this unix socket inode (NETLINK_SOCK_DIAG,
unix_diag_req with UDIAG_SHOW_PEER, attribute UNIX_DIAG_PEER)? That closes the
design risk "the fd 35 pairing is not proven": the sender's fd 35 and the
writer end held by the supervisor are one pair iff each one's peer is the
other, and the peer is alive iff the attribute is present and non-zero. Real
kernels (Linux 6.x, Docker) answer a SEQPACKET/STREAM pair whose other end was
closed with UNIX_DIAG_PEER = 0, not with a missing attribute; both mean "no
live peer" and return None here.

Namespace (the part S4b-4 must respect). sock_diag looks sockets up in the
network namespace the NETLINK socket was created in, and a unix socket keeps
the namespace of its creator even after SCM_RIGHTS hands it to another
process. The sender lives in its own netns, so a query from the supervisor's
netns finds neither end (ENOENT is refused here, never read as "no peer").
Ways to ask from the right namespace:

* `describe`/`peer_inode(inode)`: the CALLER's current netns (a helper already
  inside the sender's netns).
* `*_for_pid(..., pid, pinned_start)` and `paired_for_pid(node, writer, pid,
  pinned_start)`: the supervisor's way. `pinned_start` is the sender start time
  the supervisor already pins (`sender['start']`, field 22 of /proc/<pid>/stat).
  The helper opens `os.pidfd_open(pid)` FIRST, then re-reads the start time and
  refuses a mismatch, then enters the netns THROUGH THE PIDFD with
  setns(pidfd, CLONE_NEWNET) in a short-lived worker THREAD (setns affects only
  the calling thread, so the supervisor's own namespace never changes). The pidfd
  is bound to the process it was opened for: a pid recycled before pidfd_open is
  caught by the start time, one recycled after leaves the pidfd on the dead
  original and setns refuses it. Re-opening /proc/<pid>/ns/net would NOT defend
  against reuse (the second open names whoever holds the pid then).
* `*_in_netns(..., netns_fd)`: an already pinned netns descriptor.

Requirements on the supervisor host: CAP_SYS_ADMIN (setns into another netns),
the setns syscall (Linux 3.0; a pidfd as the target needs 5.8, pidfd_open 5.3)
and Python 3.9+. CPython before 3.12 has no os.setns, so a libc fallback is
used ONLY when os.setns is missing: exactly one `ctypes.CDLL(None,
use_errno=True)`, one lookup of the name 'setns' and `get_errno`. Every failure
(no capability, no syscall, bad descriptor, dead process) is UnixDiagError and
means refuse.

Call site (S4b-4a): HandoffReceiver._on_closed, after the existing fd 35 / listed
checks and BEFORE `ready` is sent:

    paired_for_pid(node, writer, sender['pid'], sender['start'])

False or any UnixDiagError revokes custody (like every other check there).

`paired` also requires UNIX_DIAG_SHUTDOWN == 0 on both ends: a pair that either
side already shut down is not the open handoff channel.

stdlib only (`ctypes` solely for the setns fallback above). Every malformed or
short reply, a reply from a non-kernel port, a wrong sequence, a wrong inode or
a duplicated attribute is refused with `UnixDiagError`.
"""
import ctypes
import errno
import os
import socket
import struct
import threading

AF_UNIX = 1
AF_NETLINK = 16
NETLINK_SOCK_DIAG = 4
SOCK_DIAG_BY_FAMILY = 20
NLMSG_ERROR = 2
NLM_F_REQUEST = 1
UDIAG_SHOW_PEER = 0x04
UNIX_DIAG_PEER = 2
UNIX_DIAG_SHUTDOWN = 6
UDIAG_SHOW_SHUTDOWN = 0x10
CLONE_NEWNET = 0x40000000
ENOENT = 2
NO_COOKIE = 0xFFFFFFFF
ALL_STATES = 0xFFFFFFFF
RECV_BYTES = 8192
TIMEOUT_SECONDS = 5

NLMSGHDR = struct.Struct('=IHHII')       # len, type, flags, seq, pid
DIAG_REQ = struct.Struct('=BBHIIIII')    # family, protocol, pad, states, ino, show, cookie[2]
DIAG_MSG = struct.Struct('=BBBBIII')     # family, type, state, pad, ino, cookie[2]
NLATTR = struct.Struct('=HH')            # len, type
SEQUENCE = 0x504F5354


class UnixDiagError(RuntimeError):
    """The kernel's answer is missing, malformed or not about the asked socket."""


def _fail(reason):
    raise UnixDiagError(reason)


def build_request(inode, seq=SEQUENCE):
    if type(inode) is not int or not 0 < inode <= 0xFFFFFFFF:
        _fail('inode')
    body = DIAG_REQ.pack(AF_UNIX, 0, 0, ALL_STATES, inode, UDIAG_SHOW_PEER | UDIAG_SHOW_SHUTDOWN, NO_COOKIE, NO_COOKIE)
    return NLMSGHDR.pack(NLMSGHDR.size + len(body), SOCK_DIAG_BY_FAMILY, NLM_F_REQUEST, seq, 0) + body


def parse_detail(data, inode, seq=SEQUENCE):
    """(peer inode or None, shutdown mask or None) in one sock_diag reply for `inode`."""
    if not isinstance(data, (bytes, bytearray)) or len(data) < NLMSGHDR.size:
        _fail('short')
    length, kind, _flags, reply_seq, _port = NLMSGHDR.unpack_from(data)
    if length != len(data) or length < NLMSGHDR.size or reply_seq != seq:
        _fail('header')
    if kind == NLMSG_ERROR:
        if length < NLMSGHDR.size + 4:
            _fail('short')
        error = struct.unpack_from('=i', data, NLMSGHDR.size)[0]
        _fail('no-such-socket' if error == -ENOENT else 'kernel-error')
    if kind != SOCK_DIAG_BY_FAMILY or length < NLMSGHDR.size + DIAG_MSG.size:
        _fail('type')
    family, _type, _state, _pad, reported, _c0, _c1 = DIAG_MSG.unpack_from(data, NLMSGHDR.size)
    if family != AF_UNIX or reported != inode:
        _fail('wrong-socket')
    offset = NLMSGHDR.size + DIAG_MSG.size
    peer = None
    shutdown = None
    while offset < length:
        if length - offset < NLATTR.size:
            _fail('attribute')
        size, attribute = NLATTR.unpack_from(data, offset)
        if size < NLATTR.size or offset + size > length:
            _fail('attribute')
        if attribute == UNIX_DIAG_PEER:
            if peer is not None or size != NLATTR.size + 4:
                _fail('peer-attribute')
            peer = struct.unpack_from('=I', data, offset + NLATTR.size)[0]
        elif attribute == UNIX_DIAG_SHUTDOWN:
            if shutdown is not None or size != NLATTR.size + 1:
                _fail('shutdown-attribute')
            shutdown = data[offset + NLATTR.size]
        offset += (size + 3) & ~3
    return (peer or None), shutdown  # peer 0 is a released end (sock_i_ino of a closed socket)


def parse_reply(data, inode, seq=SEQUENCE):
    """The peer inode in one sock_diag reply for `inode`, or None when the socket has no live peer."""
    return parse_detail(data, inode, seq)[0]


def _open_netlink():
    channel = socket.socket(AF_NETLINK, socket.SOCK_DGRAM, NETLINK_SOCK_DIAG)
    channel.settimeout(TIMEOUT_SECONDS)
    return channel


def describe(inode, *, opener=_open_netlink):
    """(peer inode or None, shutdown mask) of unix socket `inode` in the CURRENT netns."""
    request = build_request(inode)
    try:
        channel = opener()
    except OSError:
        _fail('netlink')
    try:
        try:
            if channel.sendto(request, (0, 0)) != len(request):
                _fail('send')
            data, address = channel.recvfrom(RECV_BYTES)
        except OSError:
            _fail('netlink')
    finally:
        channel.close()
    if address is None or tuple(address)[:1] != (0,) or len(data) >= RECV_BYTES:
        _fail('not-kernel')
    return parse_detail(data, inode)


def peer_inode(inode, *, opener=_open_netlink):
    """Peer inode of unix socket `inode` in the CURRENT netns; None when it has no peer or the peer is closed."""
    return describe(inode, opener=opener)[0]


def _libc_setns(descriptor, flags):
    """setns(2) through libc, for CPython < 3.12 (no os.setns). Any failure is an OSError."""
    function = getattr(ctypes.CDLL(None, use_errno=True), 'setns', None)
    if function is None:
        raise OSError(errno.ENOSYS, 'setns')
    function.argtypes = [ctypes.c_int, ctypes.c_int]
    function.restype = ctypes.c_int
    ctypes.set_errno(0)
    if function(descriptor, flags) != 0:
        raise OSError(ctypes.get_errno() or errno.EPERM, 'setns')


def _enter_function(setns):
    if setns is not None:
        return setns
    return getattr(os, 'setns', None) or _libc_setns


def _describe_in_netns(inode, descriptor, setns, opener):
    if type(descriptor) is not int or descriptor < 0:
        _fail('setns-unavailable')
    enter = _enter_function(setns)
    outcome = []

    def work():
        try:
            try:
                enter(descriptor, CLONE_NEWNET)
            except OSError:
                outcome.append(UnixDiagError('setns'))
                return
            outcome.append(describe(inode, opener=opener))
        except BaseException as error:
            outcome.append(error)

    worker = threading.Thread(target=work, name='unix-diag-netns')
    worker.start()
    worker.join()
    if len(outcome) != 1:
        _fail('worker')
    result = outcome[0]
    if isinstance(result, UnixDiagError):
        raise result
    if isinstance(result, BaseException):
        raise UnixDiagError('worker') from result
    return result


def describe_in_netns(inode, netns_fd, *, setns=None, opener=_open_netlink):
    """`describe` asked from inside the netns named by the open descriptor `netns_fd`, in a worker thread."""
    return _describe_in_netns(inode, netns_fd, setns, opener)


def peer_inode_in_netns(inode, netns_fd, *, setns=None, opener=_open_netlink):
    return describe_in_netns(inode, netns_fd, setns=setns, opener=opener)[0]


def start_time(pid):
    """Field 22 of /proc/<pid>/stat (clock ticks since boot at process start)."""
    if type(pid) is not int or pid <= 0:
        _fail('pid')
    try:
        with open('/proc/%d/stat' % pid, 'rb') as stream:
            raw = stream.read(8192).decode('ascii')
        return int(raw[raw.rindex(')') + 2:].split()[19])
    except (OSError, ValueError, UnicodeError, IndexError):
        _fail('start-time')


def _pinned_pidfd(pid, pinned_start):
    """A pidfd of `pid` after proving the process it names started at `pinned_start`. Caller closes it."""
    if type(pinned_start) is not int or type(pid) is not int or pid <= 0:
        _fail('pid')
    try:
        descriptor = os.pidfd_open(pid)
    except (OSError, AttributeError):
        _fail('pidfd')
    try:
        # pidfd first, stat second: a pid recycled before pidfd_open shows a different start time here, and one
        # recycled after it leaves the pidfd on the dead original, which setns refuses (ESRCH).
        if start_time(pid) != pinned_start:
            _fail('start-time')
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def describe_for_pid(inode, pid, pinned_start, *, setns=None, opener=_open_netlink):
    """`describe` from inside the netns of process `pid`, entered through a pidfd bound to `pinned_start`."""
    descriptor = _pinned_pidfd(pid, pinned_start)
    try:
        return _describe_in_netns(inode, descriptor, setns, opener)
    finally:
        os.close(descriptor)


def peer_inode_for_pid(inode, pid, pinned_start, *, setns=None, opener=_open_netlink):
    return describe_for_pid(inode, pid, pinned_start, setns=setns, opener=opener)[0]


def paired(node, writer, *, query=describe):
    """True iff `node` and `writer` are the two live, un-shut-down ends of one socketpair.

    `query(inode)` returns (peer inode or None, shutdown mask or None). Each end's peer must be the other and
    both shutdown masks must be 0 (a shut-down pair is not the open handoff channel).
    """
    if type(node) is not int or type(writer) is not int or node == writer:
        _fail('inode')
    first = query(node)
    second = query(writer)
    return (first[0] is not None and second[0] is not None and first[0] == writer and second[0] == node
            and first[1] == 0 and second[1] == 0)


def paired_for_pid(node, writer, pid, pinned_start, *, setns=None, opener=_open_netlink):
    """`paired` evaluated in the netns of process `pid` (pinned by pidfd and start time), one pidfd for both ends."""
    descriptor = _pinned_pidfd(pid, pinned_start)
    try:
        return paired(node, writer, query=lambda inode: _describe_in_netns(inode, descriptor, setns, opener))
    finally:
        os.close(descriptor)
