"""Disposable F1a launcher. Exercise the real bridge, CAS and FD6 supervisor."""
from contextlib import ExitStack
import ctypes
import errno
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import secrets
import select
import shutil
import signal as signals
import socket
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[2]


def module(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'scripts' / (name + '.py'))
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


native = module('posta_main_receipt_activation_v3_fixture')
bridge = module('posta-receipt-binding-peer-fixture')
closed = module('posta-closed-e2-pair-openat-fixture')
protocol = bridge.PROTOCOL
wire = protocol.canonical
require = native._require


class Denied(Exception):
    pass


def pair(stack):
    return tuple(stack.enter_context(endpoint) for endpoint in socket.socketpair())


def launch(stack, directory, operation, *, selected_snapshot=None):
    scope = operation['scope']
    pid = os.getpid()
    launcher = dict(pid=pid, startTime=bridge.process_start(pid),
                    bootId=Path('/proc/sys/kernel/random/boot_id').read_text().strip())
    boot = directory.parent / 'native-launch-bootstrap'
    with os.fdopen(os.open(boot, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o400), 'wb') as stream:
        stream.write(wire(dict(protocol=protocol.OPERATION_BOOTSTRAP, launcher=launcher, **operation)))
        stream.flush()
        os.fsync(stream.fileno())
    activation = os.open(str(directory) + '.activation', native._e2._DIR_FLAGS)
    stack.callback(os.close, activation)
    profile = dict(activationDirectory=native._pick(native._e2._stamp(os.fstat(activation)), native._PIN),
                   leaseSlot=24, profileSha256=operation['profileSha256'], leaseProfile=native._CUSTODY)
    boot_fd = os.open(boot, native._e2._FLAGS)
    stack.callback(os.close, boot_fd)
    election, incoming = pair(stack)
    sentinel, life = pair(stack)
    supervisor, channel = pair(stack)
    signal, reply = pair(stack)
    # Duplicate every source before mapping the fixed slots in the child.
    mapping = (life.fileno(), channel.fileno(), activation, boot_fd, reply.fileno())
    remap = """
import os, sys, fcntl
sources = [int(s) for s in sys.argv[1].split(',')]
copies = [fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 64) for fd in sources]
for fd in sources: os.close(fd)
for src, dst in zip(copies, (3, 6, 7, 8, 9)): os.dup2(src, dst)
os.execv(sys.executable, [sys.executable, '-I', '-B', *sys.argv[2:]])
"""
    mode = '--selected-snapshot-bootstrap' if selected_snapshot is not None else '--compound-bootstrap'
    proc = subprocess.Popen([sys.executable, '-I', '-B', '-c', remap, ','.join(map(str, mapping)),
                             bridge.__file__, wire(scope).decode(), wire(profile).decode(), mode],
                            stdin=incoming, stdout=subprocess.PIPE, pass_fds=mapping)
    stack.callback(bridge.stop, proc)
    for peer in (incoming, life, channel, reply):
        peer.close()
    require(select.select([proc.stdout], [], [], 8)[0])
    ready = protocol.parse_frame(proc.stdout.readline(protocol.LIMIT + 1))
    require(ready['protocol'] == bridge.READY_PROTOCOL and ready['scope'] == scope and
            ready['supervisorEnabled'] is True and ready['instance'] == operation['instance'] and
            ready['compoundSeed'] == operation['seed'] and
            ready['compound'] == native._pick(operation, ('binding', 'profileSha256', 'predecessor')))
    pinned = [sentinel, supervisor]
    children = (proc.pid, ready['authorityPid'], ready['supervisorPid'])
    if selected_snapshot is not None:
        selected_snapshot.update(supervisorPid=ready['supervisorPid'],
                                 supervisorStart=bridge.process_start(ready['supervisorPid']),
                                 nodePid=pid, nodeStart=launcher['startTime'],
                                 channelIno=str(os.fstat(supervisor.fileno()).st_ino))
    require(len(set(children)) == 3)
    handles = {}
    for child, parent in zip(children, (pid, proc.pid, proc.pid)):
        fd = os.pidfd_open(child)
        stack.callback(os.close, fd)
        require(protocol.process_identity(child)[0] == parent)
        handles[child] = fd
        pinned.append(fd)

    def check(op='observeBinding'):
        require(not select.select(pinned, [], [], 0)[0])
        request = dict(protocol=protocol.PROTOCOL, op=op, challenge=secrets.token_hex(16), scope=scope)
        election.sendall(wire({**request, **({'binding': operation['binding']} if op == 'electBinding' else {})}))
        require(select.select([proc.stdout], [], [], 3)[0])
        require(proc.stdout.readline(protocol.LIMIT + 1) == wire(dict(**request, transport='RESPONSE_RECEIVED',
                                                                  state='ELECTED', winner=operation['binding'])))
        return not select.select(pinned, [], [], 0)[0]

    def complete():
        request = dict(protocol='POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_COMPLETE_V1',
                       instance=operation['instance'], bindingSha256=operation['binding']['bindingSha256'])
        signal.settimeout(5)
        signal.sendall(wire(request))
        signal.shutdown(socket.SHUT_WR)
        with signal.makefile('rb') as stream:
            ack = wire(dict(**request, accepted=True))
            require(stream.read(len(ack)) == ack)
            secret = stream.read(protocol.LIMIT + 1)
            require(len(secret) == (32 if selected_snapshot is not None else 0))
            if selected_snapshot is not None:
                return secret

    require(check('electBinding'))
    return check, complete, (sentinel, supervisor, election, proc.stdout), launcher, handles[ready['authorityPid']]


def restrict(target):
    libc = ctypes.CDLL(None, use_errno=True)
    require(libc.prctl(39, 0, 0, 0, 0) == 1 and libc.syscall(444, 0, 0, 1) >= 3)
    rights = ctypes.c_uint64(closed.LANDLOCK_WRITE_RIGHTS)
    fd = libc.syscall(444, ctypes.byref(rights), ctypes.sizeof(rights), 0)
    require(fd >= 0)
    try:
        require(libc.syscall(446, fd, 0) == 0)
    finally:
        os.close(fd)
    for path in (target, '/proc/self/fd/4'):
        try:
            opened = os.open(path, os.O_RDWR)
        except OSError as error:
            require(error.errno in (errno.EPERM, errno.EACCES))
        else:
            os.close(opened)
            raise ValueError('writable MAIN')


def replace_process(streams, launcher, operation, target):
    # Retain the read-only originals, the flock description and only the
    # socket/pipe endpoints needed to keep the bridge and sentinel alive.
    copies = [fcntl.fcntl(stream.fileno(), fcntl.F_DUPFD_CLOEXEC, 64) for stream in streams]
    for src, dst in zip(copies, (3, 6, 8, 10)):
        os.dup2(src, dst, inheritable=True)
    keep = {0, 1, 2, 3, 4, 6, 8, 9, 10, 24}
    for fd in map(int, os.listdir('/proc/self/fd')):
        if fd not in keep and os.path.lexists(f'/proc/self/fd/{fd}'):
            os.close(fd)
    for fd in (4, 9, 24):
        os.set_inheritable(fd, True)
    closed.check_writable_resources(keep)
    restrict(target)
    closed.check_writable_resources(keep)
    node = shutil.which('node')
    entry = ROOT / 'tests/helpers/receipt-native-post-exec.mjs'
    argv = [node, '--no-addons', '--permission', '--allow-fs-read=' + str(entry),
            '--allow-fs-read=/proc/self/stat', '--allow-fs-read=/proc/self/fdinfo/4',
            '--allow-fs-read=/proc/self/fdinfo/24', str(entry)]
    # Only public comparisons survive. Do not transfer the operation seed
    # or the supervisor's review session id to the post-exec process.
    public = native._pick(operation, ('scope', 'binding', 'instance'))
    os.execve(node, argv, {'POSTA_NATIVE_RECEIPT_TEST': json.dumps(dict(launcher=launcher, **public))})


def main():
    protocol.fixture_required()
    require(os.geteuid() == os.getegid() == 23101 and Path('/.dockerenv').is_file() and
            os.environ['POSTA_NATIVE_F1A_TEST'] == '1' and native._isolated())
    data = json.loads(sys.stdin.buffer.readline(32769))
    target = Path(os.readlink('/proc/self/fd/4'))
    require(target.parents[2] == Path('/tmp') and target.parent.name == 'candidate')
    op = data['operation']
    snapshot = json.loads(data['projection'])
    mode = data['mode']
    require(mode in ('live', 'denied', 'genesis-mismatch', 'authority-exit'))
    require(op['predecessor'] == snapshot['target']['head'] and
            op['scope'] == native._pick(snapshot['target']['identity'], native._SCOPE))

    def observe(name):
        request = dict(op=name, challenge=secrets.token_hex(16), instance=op['instance'],
                       handoverSha256=snapshot['handoverSha256'])
        print(json.dumps(request), flush=True)
        response = json.loads(sys.stdin.buffer.readline(4097))
        if response == dict(**request, head=op['predecessor'], remoteState='UNKNOWN'):
            raise Denied(name)
        require(response == dict(**request, head=op['predecessor'], remoteState='CONFIRMED'))
        return response['head']

    def authenticate():
        expected = json.loads(data['projection'])
        if mode == 'genesis-mismatch':
            head = expected['target']['head']
            head['commitment'] = ('1' if head['commitment'][0] == '0' else '0') + head['commitment'][1:]
        payload = dict(projection=expected, publicKey=data['publicKey'], limits=data['limits'])
        result = subprocess.run(['node', ROOT / 'tests/helpers/receipt-native-head-check.mjs'],
                                input=wire(payload), stdout=subprocess.PIPE, timeout=25, pass_fds=(4, 24))
        if mode == 'genesis-mismatch':
            require(result.returncode == 65 and not result.stdout)
            raise Denied('genesis-mismatch')
        result.check_returncode()
        head = json.loads(result.stdout)['head']
        require(head == op['predecessor'])
        return head

    with ExitStack() as stack:
        check, complete, streams, launcher, authority_fd = launch(stack, target.parent, op)
        publish = native.prepare_publication(
            raw=data['projection'].encode('ascii'), sha256=data['sha256'], originals=str(target.parents[2]),
            backup=data['backup'], instance=op['instance'], key=bytes([58]) * 32,
            lease_fd=24, source_fd=9, main_fd=4, backup_fd=5, check=check,
            expected=(op['profileSha256'], data['intentSha256'], op['binding']['bindingSha256']),
            authenticate=authenticate, observe=observe)
        try:
            verify = publish()
        except Denied as failure:
            require((mode, str(failure)) in [('denied', 'observeHead'), ('genesis-mismatch', 'genesis-mismatch')])
            try:
                publish()
            except ValueError:
                print(json.dumps(dict(outcome=mode, pid=os.getpid(), retryRejected=True)), flush=True)
                return
            raise RuntimeError('reused publication')
        verify()
        complete()
        if mode == 'authority-exit':
            signals.pidfd_send_signal(authority_fd, signals.SIGTERM)
            require(select.select([authority_fd], [], [], 3)[0])
            try:
                verify()
            except ValueError:
                print(json.dumps(dict(outcome=mode, pid=os.getpid(), authorityExited=True, hello=False)), flush=True)
                return
            raise RuntimeError('lost authority admitted')
        require(mode == 'live')
        verify()
        replace_process(streams, launcher, op, target)


if __name__ == '__main__':
    main()
