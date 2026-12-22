"""Lot S4b-3a: custody of fds 35-38 with real processes (lab only, nothing wired).

Controller = the "supervisor": the real HandoffReceiver and the real
WriterBroker/VetoOwner (scripts/posta_supervisor_owner_ses_veto.py), a real
arbitration lock file and ledger. Sender = a real process in its OWN network
namespace (`unshare -n`, or `unshare -Urn` when not root) that creates the
handoff pair there, installs the Node end at fd 35 and hands the writer end to
the receiver. Writer = a real process running a COPY of
scripts/posta-owner-ses-writer-openat.py in which only the four path/uid
constants differ (checked), which connects to the broker, receives the fds,
opens fd 37 itself, closes the rest and execs a stub with the writer's argv.

Docker (from the repository root), network none; the netns needs SYS_ADMIN:
  docker run --rm --init --network none --cap-add SYS_PTRACE --cap-add SYS_ADMIN \
    -v "$PWD:/w:ro" -w /tmp node:26.14.0-bookworm \
    python3 -I -B /w/tests/linux/owner_ses_custody.py run custody
  (uid 1000: add --user 1000:1000 --tmpfs /tmp:rw,mode=1777 -e HOME=/tmp)
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / 'scripts'
PYTHON = '/usr/bin/python3'
SCENARIOS = ('custody', 'second-connection', 'unarmed', 'wrong-peer', 'sender-leak', 'sender-foreign',
             'launcher-refuses-extra-fds', 'node-permission')
IDENTITY = {'installationId': 'fixture', 'generationId': 'generation', 'epochId': 'epoch',
            'attemptId': '22222222-2222-4222-8222-222222222222', 'jobId': '11111111-1111-4111-8111-111111111111'}
HEAD = '7' * 64

SENDER = r'''
import importlib.util, os, socket, sys, array
mode, pair_path, handoff_path, supervisor_uid, drop, extra = sys.argv[1:7]
node_args = sys.argv[7:]
if int(drop):
    os.setgroups([]); os.setgid(int(drop)); os.setuid(int(drop))
if mode == 'node':
    # systemd brings `lo` up in a PrivateNetwork=yes namespace; a bare `unshare -n` leaves it down and the
    # kernel then prints no IPv4 route table at all. Do what systemd does (we own this userns).
    import fcntl, struct
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    fcntl.ioctl(probe, 0x8914, struct.pack('16sH22x', b'lo', 0x1 | 0x8 | 0x40))
    probe.close()
spec = importlib.util.spec_from_file_location('pair', pair_path)
pair = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pair)
node, writer = pair.create_handoff_pair()
pair.install_node_end(node, 35)
if mode == 'good':
    pair.send_writer_end(writer, path=handoff_path, supervisor_uid=int(supervisor_uid))
elif mode == 'node':
    pair.send_writer_end(writer, path=handoff_path, supervisor_uid=int(supervisor_uid))
    import json
    node, script, *roots = node_args
    argv = [node, '--no-addons', '--permission'] + ['--allow-fs-read=' + p for p in json.loads(extra)]
    argv += ['--allow-fs-read=' + p for p in roots] + [script]
    os.execv(node, argv)
elif mode == 'foreign':
    writer.close()
    pair.send_writer_end(socket.socket(fileno=int(extra)), path=handoff_path, supervisor_uid=int(supervisor_uid))
elif mode == 'leak':
    node_info, writer_info = os.fstat(35), os.fstat(writer.fileno())
    handoff, closed = pair.handoff_frames(node_info.st_ino, writer_info.st_ino)
    channel = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    channel.connect(handoff_path)
    channel.sendmsg([handoff], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [writer.fileno()]))])
    channel.send(closed)  # ...while the sender still holds its own copy of the writer end
    try:
        answer = channel.recv(4096)
    except OSError:
        answer = b''
    sys.stdout.write('leak-answer %d\n' % len(answer)); sys.stdout.flush()
sys.stdout.write('sender-done\n'); sys.stdout.flush()
sys.stdin.read()
'''
STUB = 'import sys\nsys.stdin.read()\n'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


VETO = load('custody_veto', SCRIPTS / 'posta_supervisor_owner_ses_veto.py')
HANDOFF = load('custody_handoff', SCRIPTS / 'posta_supervisor_owner_ses_handoff.py')
VERIFIER = load('custody_verifier', SCRIPTS / 'posta_owner_ses_writer_verifier.py')
DIAG = load('custody_diag', SCRIPTS / 'posta_unix_diag.py')
PYTHON_SHA = hashlib.sha256(Path(os.path.realpath(PYTHON)).read_bytes()).hexdigest()


def identity(info):
    return (info.st_dev, info.st_ino)


def holders(pid, wanted):
    """{identity: [fd numbers]} of pid's descriptors for the wanted identities."""
    found = {item: [] for item in wanted}
    directory = f'/proc/{pid}/fd'
    for name in os.listdir(directory):
        try:
            info = os.stat(directory + '/' + name)
        except OSError:
            continue
        if identity(info) in found and int(name) >= 0:
            found[identity(info)].append(int(name))
    return {item: sorted(fds) for item, fds in found.items()}


def wait_for(check, what, timeout=15.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.01)
    raise AssertionError('timeout: ' + what)


class Rig:
    def __init__(self, userns=False):
        # `userns`: the sender runs under `unshare -Urn` even as root (it then owns its namespaces
        # and can raise `lo`, as systemd does); no uid drop is possible there.
        self.userns = userns
        self.root = os.getuid() == 0 and not userns
        self.dir = Path(tempfile.mkdtemp(prefix='posta-custody-'))
        os.chmod(self.dir, 0o755)
        self.sender_ids = (991, 991) if self.root else (os.getuid(), os.getgid())
        self.writer_ids = (990, 990) if self.root else (os.getuid(), os.getgid())
        self.launcher_uid = os.getuid()
        self.processes = []
        self.events = []
        self.proc = HANDOFF.LinuxProc()
        # The launcher under test is a copy where ONLY these constants differ.
        real = (SCRIPTS / 'posta-owner-ses-writer-openat.py').read_text()
        self.stub = self.dir / 'posta_owner_ses_tls_writer.py'
        self.stub.write_text(STUB)
        os.chmod(self.stub, 0o644)  # the writer's uid must read it whatever the umask (0077 under the supervisor)
        self.lock = self.dir / 'sender.lock'
        self.broker_path = self.dir / 'writer.sock'
        self.handoff_path = self.dir / 'handoff.sock'
        patched = real
        for name, value in (('BROKER', self.broker_path), ('ARBITRATION', self.lock), ('WRITER', self.stub)):
            patched, count = re.subn(rf"(?m)^{name} = '[^']*'$", f'{name} = {str(value)!r}', patched)
            assert count == 1, name
        patched, count = re.subn(r'supervisor_uid=0\)', f'supervisor_uid={os.getuid()})', patched)
        assert count == 1
        self.launcher = self.dir / 'posta-owner-ses-writer-openat.py'
        self.launcher.write_text(patched)
        os.chmod(self.launcher, 0o644)
        diff = [(a, b) for a, b in zip(real.splitlines(), patched.splitlines()) if a != b]
        assert len(diff) == 3 + (os.getuid() != 0), diff  # three paths, plus the supervisor uid when not root
        self.launcher_diff_lines = 4 if all(d[0].split(' = ')[0] in ('BROKER', 'ARBITRATION', 'WRITER') or 'supervisor_uid' in d[0] for d in diff) else -1
        self.ledger = self.dir / 'attempts'
        self.ledger.mkdir(mode=0o700)
        self.arbitration = VETO.ArbitrationOwner(str(self.lock), 'boot-1')
        self.owner = VETO.VetoOwner(
            installation=IDENTITY['installationId'], arbitration=self.arbitration,
            ledger=VETO.AttemptLedger(str(self.ledger)), supervisor={'generation': 'gen-1', 'bootId': 'boot-1',
                                                                      'invocation': 'inv-1'},
            generation_ok=lambda: True, sender_ok=lambda: True, writer_inactive=lambda: True,
            writer_proof=lambda pid: True, writer_contained=lambda armed: {'unit': 'inactive'},
            coverage=lambda: 'complete', pending=lambda: False)
        self.owner.reconcile()
        self.receiver = self.writer = self.sender = self.broker = None

    # ------------------------------------------------------------- sender
    def start_sender(self, mode='good', pass_fds=(), extra=-1, node_args=()):
        command = [PYTHON, '-I', '-B', '-c', SENDER, mode, str(SCRIPTS / 'posta_owner_ses_handoff_pair.py'),
                   str(self.handoff_path), '0', str(self.sender_ids[0] if self.root else 0), str(extra), *node_args]
        if self.root:
            command = ['unshare', '-n', *command]
        else:
            command = ['unshare', '-Urn', *command]
        self.sender = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                       stderr=subprocess.PIPE, pass_fds=pass_fds, text=True, cwd='/')
        self.processes.append(self.sender)
        # unshare execs in place: the pid and its start time are the sender's for good.
        self.sender_start = self.proc.start(self.sender.pid)
        return self.sender

    def make_receiver(self, **options):
        """Before the sender starts (it connects at once); the pin is read lazily."""
        ids = (os.getuid(), os.getgid()) if not self.root else self.sender_ids
        self.receiver = HANDOFF.HandoffReceiver(
            path=str(self.handoff_path), sender=lambda: {'pid': self.sender.pid, 'uid': ids[0], 'gid': ids[1],
                                                         'start': self.sender_start},
            # As root the kernel's sock_diag proof runs for real (setns into the sender netns needs
            # CAP_SYS_ADMIN in both user namespaces); unprivileged runs cover only the /proc checks.
            pair_proof=options.pop('pair_proof', DIAG.paired_for_pid if self.root else (lambda *_args: True)),
            trace=lambda *a: self.events.append(('receiver',) + a), **options)
        os.chmod(self.handoff_path, 0o666)
        return self.receiver

    def pump_receiver(self, until, timeout=15.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = self.receiver.poll()
            if until(state):
                return state
            time.sleep(0.005)
        raise AssertionError('receiver timeout, state ' + self.receiver.state)

    # ------------------------------------------------------------- writer
    def make_broker(self, writer_main=None, process_start=None):
        self.broker = VETO.WriterBroker(
            self.owner, path=str(self.broker_path), writer_ids=self.writer_ids, handoff=self.receiver.take_writer_end,
            writer_main=writer_main or (lambda: (self.writer.pid, self.proc.start(self.writer.pid))),
            process_start=process_start or self.proc.start,
            launcher_proof=lambda pid: pid == self.writer.pid,
            trace=lambda *a: self.events.append(('broker',) + a + ((self.broker.held, ) if a[0] == 'ready' else ())))
        os.chmod(self.broker_path, 0o666)
        return self.broker

    def spawn_writer(self):
        env = {'PATH': '/usr/bin:/bin', 'NODE_ENV': 'production', 'POSTA_INTAKE_ROLE': 'owner-ses-writer'}
        options = {'user': self.writer_ids[0], 'group': self.writer_ids[1], 'extra_groups': []} if self.root else {}
        self.writer = subprocess.Popen([PYTHON, '-I', '-B', str(self.launcher)], stdin=subprocess.PIPE,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, env=env, cwd='/',
                                       close_fds=True, **options)
        self.processes.append(self.writer)
        return self.writer

    def verifier(self):
        stub, launcher = str(self.stub), str(self.launcher)
        sender_ids, writer_ids = (os.getuid(), os.getgid()) if not self.root else self.sender_ids, self.writer_ids
        files = {VERIFIER.SOURCE: (b'writer', 0o100444), VERIFIER.LAUNCHER: (b'launcher', 0o100444),
                 VERIFIER.UNIT: (b'[Service]\n', 0o100644)}

        class Verifier(VERIFIER.OwnerSesWriterReleaseVerifier):
            argv = (PYTHON, '-I', '-B', stub)
            launcher_argv = (PYTHON, '-I', '-B', launcher)

            def _accounts(self):
                return writer_ids, sender_ids

        def read_protected(path, limit):
            raw, mode = files[path]
            return raw, (1, hash(path) & 0xffff, 0, 0, mode, 1, len(raw), 0, 0)
        manifest = {'sources': {path: hashlib.sha256(raw).hexdigest() for path, (raw, _m) in files.items()
                                if path != VERIFIER.UNIT},
                    'fragments': {VERIFIER.UNIT: hashlib.sha256(files[VERIFIER.UNIT][0]).hexdigest()}}
        captured = {path: raw for path, (raw, _m) in files.items()}
        return Verifier(read_protected=read_protected, manifest=manifest, captured=captured,
                        python_sha256=PYTHON_SHA)

    def cleanup(self):
        for process in self.processes:
            if process.poll() is None:
                try:
                    process.stdin.close()
                except (OSError, AttributeError, ValueError):
                    pass
                try:
                    process.wait(5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(5)
            for stream in (process.stdout, process.stderr):
                if stream is not None:
                    stream.close()
        for item in (self.broker, self.receiver):
            if item is not None:
                item.close()
        self.arbitration.close()
        shutil.rmtree(self.dir, ignore_errors=True)


def to_dispatched(rig, mutate_pid=None):
    """arm, then dispatch with a start callback that stages custody and spawns the writer."""
    attempt = rig.owner.arm({**IDENTITY, 'head': HEAD})
    captured = {}

    def start(attempt):
        rig.broker.stage(attempt)
        captured['identities'] = [identity(os.fstat(number)) for number in rig.broker.held]
        rig.spawn_writer()
        return mutate_pid if mutate_pid is not None else rig.writer.pid
    rig.owner.dispatch(attempt, start)
    return attempt, captured


def serve_until(rig, event, timeout=15.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = rig.broker.poll()
        if result == event:
            return result
        if result not in ('idle',):
            return result
        time.sleep(0.005)
    raise AssertionError('broker timeout')


def writer_table(pid):
    return sorted(int(name) for name in os.listdir(f'/proc/{pid}/fd'))


def wait_stable(pid, table, what, samples=10, timeout=15.0):
    """The process sleeps with exactly `table` for `samples` consecutive samples. A single sample can
    catch a transient descriptor (the launcher lists /proc/self/fd, the interpreter imports files)."""
    stable, deadline = 0, time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            same = writer_table(pid) == table and \
                Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()[0] == 'S'
        except OSError:
            same = False
        stable = stable + 1 if same else 0
        if stable == samples:
            return True
        time.sleep(0.01)
    raise AssertionError('timeout: ' + what)


def writer_started(rig):
    def check():
        try:
            argv = Path(f'/proc/{rig.writer.pid}/cmdline').read_bytes().split(b'\0')[:-1]
            return argv[-1:] == [str(rig.stub).encode()] and writer_table(rig.writer.pid) == [0, 1, 2, 35, 36, 37, 38]
        except OSError:
            return False
    wait_for(check, 'writer exec')
    # Interpreter start-up opens and closes files: wait for ten consecutive identical samples.
    stable = 0
    for _ in range(1000):
        try:
            same = writer_table(rig.writer.pid) == [0, 1, 2, 35, 36, 37, 38] and \
                Path(f'/proc/{rig.writer.pid}/stat').read_text().rsplit(')', 1)[1].split()[0] == 'S'
        except OSError:
            same = False
        stable = stable + 1 if same else 0
        if stable == 10:
            return
        time.sleep(0.01)
    raise AssertionError('writer not stable')


def scenario_custody(rig):
    rig.make_receiver()
    sender = rig.start_sender('good')
    rig.pump_receiver(lambda state: state == 'ready')
    result = {'senderNetns': Path(f'/proc/{sender.pid}/ns/net').readlink() != Path('/proc/self/ns/net').readlink()}
    node = identity(os.stat(f'/proc/{sender.pid}/fd/35'))
    rig.make_broker()
    attempt, captured = to_dispatched(rig)
    handoff_id, control_id, material_id = captured['identities']
    verifier = rig.verifier()
    # Launcher phase: argv is the launcher, descriptors are 0, 1, 2 and the broker connection.
    wait_stable(rig.writer.pid, [0, 1, 2, 3], 'launcher phase')
    assert Path(f'/proc/{rig.writer.pid}/cmdline').read_bytes().split(b'\0')[3:4] == [str(rig.launcher).encode()]
    result['launcherPhase'] = verifier.verify_writer_process(rig.writer.pid, launcher=True)
    result['supervisorHoldsBeforeAcquire'] = len(rig.broker.held)
    result['brokerEvent'] = serve_until(rig, 'acquired')
    writer_started(rig)
    pid = rig.writer.pid
    result['writerStarting'] = verifier.verify_writer_process(pid, starting=True)
    result['writerPeer'] = verifier.verify_writer_peer(pid, sender.pid)
    wanted = [node, handoff_id, control_id, material_id]
    senders = holders(sender.pid, wanted)
    mine = holders(os.getpid(), wanted)
    writer = holders(pid, wanted)
    result['senderNodeEnd'] = senders[node]
    result['senderHoldsWriterEnd'] = senders[handoff_id]
    result['writerFds'] = {'35': writer[handoff_id], '36': writer[control_id], '38': writer[material_id]}
    result['writerHoldsNodeEnd'] = writer[node]
    result['supervisorCopies'] = {'handoff': mine[handoff_id], 'control': mine[control_id],
                                  'material': mine[material_id], 'node': mine[node]}
    result['brokerHeld'] = list(rig.broker.held)
    ready = next(item for item in rig.events if item[:2] == ('broker', 'ready'))
    result['heldAtReady'] = list(ready[2])
    result['sentThenClosedThenReady'] = [item[1] for item in rig.events if item[0] == 'broker'
                                          and item[1] in ('staged', 'sent', 'closed', 'ready')]
    arbitration = os.stat(f'/proc/{pid}/fd/37')
    result['arbitrationFd37'] = [stat.S_ISREG(arbitration.st_mode),
                                 identity(arbitration) == identity(os.stat(rig.lock))]
    result['arbitrationAccessMode'] = int(re.search(r'flags:\s+(\d+)', Path(f'/proc/{pid}/fdinfo/37').read_text())
                                          .group(1), 8) & os.O_ACCMODE
    result['launcherDiffLines'] = rig.launcher_diff_lines
    result['writerArgv'] = Path(f'/proc/{pid}/cmdline').read_bytes().split(b'\0')[:-1] == [
        PYTHON.encode(), b'-I', b'-B', str(rig.stub).encode()]
    result['revoked'] = rig.owner.revoked
    result['attemptPhase'] = attempt.phase
    # Not proven here (risk 4 stays open): that the Node end and the writer end are the two ends of ONE pair
    # (bytes sent on the Node end arriving at the writer end). Only the inodes, owners and fd tables are checked.
    return result


def scenario_second_connection(rig):
    rig.make_receiver()
    rig.start_sender('good')
    rig.pump_receiver(lambda state: state == 'ready')
    rig.make_broker()
    attempt, captured = to_dispatched(rig)
    first = serve_until(rig, 'acquired')
    second = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    second.settimeout(5)
    second.connect(str(rig.broker_path))
    event = serve_until(rig, 'violation')
    try:
        received = second.recvmsg(512, socket.CMSG_SPACE(12))
        got = (received[0], received[1])
    except OSError:
        got = (b'', [])
    second.close()
    return {'first': first, 'event': event, 'secondGot': [got[0].decode(), len(got[1])], 'revoked': rig.owner.revoked,
            'forced': attempt.forced, 'held': list(rig.broker.held)}


def scenario_unarmed(rig):
    rig.make_receiver()
    rig.start_sender('good')
    rig.pump_receiver(lambda state: state == 'ready')
    rig.make_broker(writer_main=lambda: (os.getpid(), rig.proc.start(os.getpid())))
    writer = rig.spawn_writer()
    wait_stable(writer.pid, [0, 1, 2, 3], 'launcher connected')
    event = serve_until(rig, 'violation')
    code = writer.wait(10)
    return {'event': event, 'launcherExit': code, 'launcherStderr': writer.stderr.read().decode().strip(),
            'revoked': rig.owner.revoked, 'held': list(rig.broker.held)}


def scenario_wrong_peer(rig):
    rig.make_receiver()
    rig.start_sender('good')
    rig.pump_receiver(lambda state: state == 'ready')
    rig.make_broker()
    # The dispatched writer is pinned as the controller itself: the real launcher is another process.
    attempt, captured = to_dispatched(rig, mutate_pid=os.getpid())
    writer = rig.writer
    event = serve_until(rig, 'violation')
    code = writer.wait(10)
    return {'event': event, 'launcherExit': code, 'revoked': rig.owner.revoked, 'held': list(rig.broker.held),
            'forced': attempt.forced}


def scenario_sender_leak(rig):
    rig.make_receiver()
    rig.start_sender('leak')
    error = None
    try:
        rig.pump_receiver(lambda state: False, timeout=10)
    except HANDOFF.HandoffRefused as refused:
        error = str(refused)
    answer = rig.sender.stdout.readline().strip()
    return {'refused': error, 'state': rig.receiver.state, 'senderSawAnswer': answer}


def scenario_sender_foreign(rig):
    foreign, keep = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    rig.make_receiver()
    rig.start_sender('foreign', pass_fds=(foreign.fileno(),), extra=foreign.fileno())
    foreign.close()
    error = None
    try:
        rig.pump_receiver(lambda state: False, timeout=10)
    except HANDOFF.HandoffRefused as refused:
        error = str(refused)
    keep.close()
    return {'refused': error, 'state': rig.receiver.state}


def run_node(reads):
    """A fresh rig whose sender completes the handoff, then becomes `node --permission` with `reads`."""
    rig = Rig(userns=True)
    try:
        rig.make_receiver()
        node = shutil.which('node')
        script = str(ROOT / 'tests/linux/owner_ses_custody_node.mjs')
        rig.start_sender('node', extra=json.dumps(list(reads)),
                         node_args=(node, script, str(SCRIPTS), str(ROOT / 'server'), str(ROOT / 'tests/linux')))
        rig.pump_receiver(lambda state: state == 'ready')
        line = rig.sender.stdout.readline().strip()
        return json.loads(line) if line.startswith('{') else {'raw': line, 'stderr': rig.sender.stderr.read()[-300:]}
    finally:
        rig.cleanup()


def scenario_node_permission(rig):
    """The launcher's exact --allow-fs-read set lets the S2 no-network check and the handoff port work;
    dropping any one grant makes the matching check refuse (so the grants are not decoration)."""
    launcher = load('custody_sender_launcher', SCRIPTS / 'posta-owner-ses-v11-supervised-openat.py')
    reads = list(launcher.PERMISSION_READS)
    result = {'granted': run_node(reads)}
    result['withoutProcNetUnix'] = run_node([p for p in reads if p != '/proc/net/unix'])
    result['withoutProcSelfNet'] = run_node([p for p in reads if p != '/proc/self/net'])
    result['withoutFdinfo35'] = run_node([p for p in reads if p != '/proc/self/fdinfo/35'])
    result['withoutSysClassNet'] = run_node([p for p in reads if p != '/sys/class/net'])
    return result


def scenario_launcher_refuses_extra_fds(rig):
    """An inherited descriptor other than 0, 1 and 2: the launcher refuses before it connects."""
    rig.make_receiver()
    rig.start_sender('good')
    rig.pump_receiver(lambda state: state == 'ready')
    rig.make_broker(writer_main=lambda: (1, 1))
    extra = os.open(os.devnull, os.O_RDONLY)
    env = {'PATH': '/usr/bin:/bin', 'NODE_ENV': 'production', 'POSTA_INTAKE_ROLE': 'owner-ses-writer'}
    options = {'user': rig.writer_ids[0], 'group': rig.writer_ids[1], 'extra_groups': []} if rig.root else {}
    process = subprocess.Popen([PYTHON, '-I', '-B', str(rig.launcher)], stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, env=env, cwd='/',
                               pass_fds=(extra,), **options)
    rig.processes.append(process)
    os.close(extra)
    code = process.wait(10)
    return {'launcherExit': code, 'brokerConnections': rig.broker.connections, 'event': rig.broker.poll()}


EXPECTED = {
    'custody': {
        'senderNetns': True, 'launcherPhase': True, 'supervisorHoldsBeforeAcquire': 3, 'brokerEvent': 'acquired',
        'writerStarting': True, 'writerPeer': True, 'senderNodeEnd': [35], 'senderHoldsWriterEnd': [],
        'writerFds': {'35': [35], '36': [36], '38': [38]}, 'writerHoldsNodeEnd': [],
        'supervisorCopies': {'handoff': [], 'control': [], 'material': [], 'node': []}, 'brokerHeld': [],
        'heldAtReady': [], 'sentThenClosedThenReady': ['staged', 'sent', 'closed', 'ready'],
        'arbitrationFd37': [True, True], 'arbitrationAccessMode': 0, 'launcherDiffLines': 4, 'writerArgv': True,
        'revoked': False, 'attemptPhase': 'dispatched'},
    'second-connection': {'first': 'acquired', 'event': 'violation', 'secondGot': ['', 0], 'revoked': True,
                          'forced': 'writer-broker-second-connection', 'held': []},
    'unarmed': {'event': 'violation', 'launcherExit': 1, 'launcherStderr': '{"ownerSesWriterLauncher":"unavailable"}',
                'revoked': True, 'held': []},
    'wrong-peer': {'event': 'violation', 'launcherExit': 1, 'revoked': True, 'held': [],
                   'forced': 'writer-broker-peer'},
    'sender-leak': {'refused': 'custody', 'state': 'revoked', 'senderSawAnswer': 'leak-answer 0'},
    'sender-foreign': {'refused': 'wrong-creator', 'state': 'revoked'},
    'launcher-refuses-extra-fds': {'launcherExit': 1, 'brokerConnections': 0, 'event': 'idle'},
    'node-permission': {'granted': {'handoffPort': True, 'noNetwork': True},
                        'withoutProcNetUnix': {'handoffPort': 'refused', 'noNetwork': True},
                        'withoutProcSelfNet': {'handoffPort': True, 'noNetwork': 'refused'},
                        'withoutFdinfo35': {'handoffPort': 'refused', 'noNetwork': True},
                        'withoutSysClassNet': {'handoffPort': True, 'noNetwork': 'refused'}},
}
RUN = {'custody': scenario_custody, 'second-connection': scenario_second_connection, 'unarmed': scenario_unarmed,
       'wrong-peer': scenario_wrong_peer, 'sender-leak': scenario_sender_leak,
       'sender-foreign': scenario_sender_foreign, 'launcher-refuses-extra-fds': scenario_launcher_refuses_extra_fds,
       'node-permission': scenario_node_permission}


def run(name):
    rig = Rig()
    try:
        print(json.dumps({'scenario': name, **RUN[name](rig)}, sort_keys=True))
    finally:
        rig.cleanup()


def expected():
    print(json.dumps(EXPECTED, sort_keys=True))


def probe():
    """Exit 0 when `unshare -n` (root) or `unshare -Urn` works here, 3 otherwise."""
    command = ['unshare', '-n'] if os.getuid() == 0 else ['unshare', '-Urn']
    sys.exit(0 if subprocess.run([*command, 'true'], capture_output=True).returncode == 0 else 3)


if __name__ == '__main__':
    {'run': run, 'expected': expected, 'probe': probe}[sys.argv[1]](*sys.argv[2:])
