"""0.2.1: kernel restrictions for a single disposable Unix sender, not the SES profile."""
import ctypes as c
import errno
import fcntl
import os
from pathlib import Path
import resource
import socket
import stat

lib = c.CDLL('libseccomp.so.2')
libc = c.CDLL(None, use_errno=True)
ALLOW = 0x7fff0000
DENY = 0x00050000 | errno.EPERM
EQUAL = 4


class Comparison(c.Structure):
    _fields_ = [('index', c.c_uint), ('op', c.c_int),
                ('value', c.c_uint64), ('other', c.c_uint64)]


lib.seccomp_init.argtypes = [c.c_uint32]
lib.seccomp_init.restype = c.c_void_p
lib.seccomp_rule_add_array.argtypes = [c.c_void_p, c.c_uint32, c.c_int, c.c_uint,
                                       c.POINTER(Comparison)]
lib.seccomp_syscall_resolve_name.argtypes = [c.c_char_p]
lib.seccomp_load.argtypes = [c.c_void_p]
lib.seccomp_release.argtypes = [c.c_void_p]
lib.seccomp_release.restype = None


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def install(gate, control, output, *, setup, fail_seal=False):
    # Default deny on the native architecture. No process creation, descriptor
    # import/export, file opens, rings or async workers, even during setup.
    ctx = lib.seccomp_init(DENY)
    require(ctx, 'filter allocation')

    def permit(name, *conditions):
        number = lib.seccomp_syscall_resolve_name(name.encode())
        if number < 0:
            return  # absent on this architecture, never granted
        args = (Comparison * len(conditions))(
            *(Comparison(index, EQUAL, value, 0) for index, value in conditions))
        require(lib.seccomp_rule_add_array(ctx, ALLOW, number, len(args), args) == 0, name)

    try:
        for name in ('brk', 'munmap', 'mremap', 'madvise', 'futex', 'clock_gettime',
                     'getrandom', 'rt_sigreturn', 'rt_sigprocmask', 'rt_sigaction',
                     'getpid', 'gettid', 'exit', 'exit_group', 'close', 'poll', 'ppoll',
                     'select', 'pselect6', 'newfstatat', 'fstat', 'statx'):
            permit(name)
        permit('mmap', (4, 0xffffffffffffffff))
        permit('read', (0, 0))
        for fd in (1, 2):
            permit('write', (0, fd))
        if setup:
            # The controlled setup creates the outbound endpoint itself.
            permit('socket', (0, socket.AF_UNIX),
                   (1, socket.SOCK_SEQPACKET | socket.SOCK_CLOEXEC), (2, 0))
            permit('connect', (0, output))
            permit('seccomp')
            permit('prctl', (0, 38), (1, 1))  # PR_SET_NO_NEW_PRIVS
            permit('prctl', (0, 39))          # PR_GET_NO_NEW_PRIVS
            permit('fcntl', (1, fcntl.F_GETFD))
        for fd in (control, output):
            # Connected writes do not take an ancillary buffer or destination.
            permit('sendto', (0, fd), (4, 0), (5, 0))
        permit('recvfrom', (0, control))
        permit('recvfrom', (0, output))
        permit('fcntl', (0, gate), (1, fcntl.F_SETLK))
        if fail_seal:
            raise RuntimeError('simulated second filter failure')
        require(lib.seccomp_load(ctx) == 0, 'kernel rejected filter')
    finally:
        lib.seccomp_release(ctx)


def denied(operation):
    try:
        operation()
    except OSError as error:
        require(error.errno == errno.EPERM, 'unexpected probe error')
        return
    raise RuntimeError('custody restriction missing')


def open_output(gate, control, *, fail_seal=False):
    require(__debug__ and os.environ.get('NODE_ENV') == 'test', 'fixture only')
    require(len(os.listdir('/proc/self/task')) == 1, 'unexpected thread')
    status = dict(line.split(':', 1) for line in Path('/proc/self/status').read_text().splitlines())
    require(all(int(status[key], 16) == 0 for key in ('CapEff', 'CapPrm', 'CapAmb')), 'capabilities')
    require(libc.prctl(38, 1, 0, 0, 0) == 0 and libc.prctl(39, 0, 0, 0, 0) == 1, 'privileges')
    require(libc.prctl(4, 0, 0, 0, 0) == 0 and libc.prctl(3, 0, 0, 0, 0) == 0, 'dumpable')
    # listdir itself owns a transient descriptor, closed when it returns.
    inherited = {int(n) for n in os.listdir('/proc/self/fd') if os.path.exists('/proc/self/fd/' + n)}
    require(inherited == {0, 1, 2, gate, control.fileno()}, 'descriptor inventory')
    require(all(stat.S_ISFIFO(os.fstat(fd).st_mode) for fd in (0, 1, 2)), 'control pipes')
    require(len({os.fstat(fd).st_ino for fd in (0, 1, 2)}) == 3, 'pipe alias')
    slot = next(n for n in range(3, 6) if n not in inherited)
    # No other free slot during trusted setup. Existing higher descriptors
    # stay valid; the sender is single-threaded and cannot raise this limit.
    resource.setrlimit(resource.RLIMIT_NOFILE, (slot + 1, slot + 1))
    ring = lib.seccomp_syscall_resolve_name(b'io_uring_setup')
    install(gate, control.fileno(), slot, setup=True)
    output = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    try:
        fd = output.fileno()
        require(fd == slot, 'unexpected output descriptor')
        output.connect('observer.sock')
        install(gate, control.fileno(), fd, setup=False, fail_seal=fail_seal)

        # Refuse the profile unless all probes are actually denied by the kernel.
        denied(lambda: os.dup(fd))
        denied(lambda: fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 10))
        denied(lambda: socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET))
        denied(lambda: socket.send_fds(control, [b'copy'], [fd]))
        denied(lambda: socket.send_fds(output, [b'copy'], [fd]))
        require(ring >= 0 and libc.syscall(ring, 0, 0) == -1 and c.get_errno() == errno.EPERM, 'ring')
        def forbidden_fork():
            if os.fork() == 0:
                os._exit(1)
        denied(forbidden_fork)
        return output
    except BaseException:
        output.close()
        raise
