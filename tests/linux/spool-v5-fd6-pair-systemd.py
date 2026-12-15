"""Story 0.2.1. Private V5 policy 9 trial. Never select runtime or grant."""
from hashlib import sha256
import importlib.util
import json
import os
from pathlib import Path
import select
import signal
import socket
import stat
import sys
import threading
import time
import uuid

ROOT = Path('/fixture')
FIXTURE = 'spool-v5-fd6-systemd'
FIXTURE_PIN = '1bafd4670597fc3697e4a67869474be2d7353022a9a58bfbfcd1100bfeffba35'
PINS = {
    'posta_spool_closed_pair_peer': 'c15277f6a1b1908571e506ca542100366e63c2279fe56474a2a6478ee2240a78',
    'posta_supervisor_spool_closed_pair': '39b3f979d20d7caf56d0a184e17fd1c751ec707258ee1bec647a88b1233f74bf',
    'posta-spool-authority-unix-peer': 'c71ac4c19c49bec433429e0a2b462bc03103761bb426085d24e798fe87b18cbc',
    'posta-spool-witness-observe-peer': '625cffce4fd8bb6a10440db0b4d9fd6f16e089336e16af7d29b7eb16d29f1730',
}
PRE_OFFER = ('seal-replaced', 'alias', 'wrong-generation')
CASES = ('runtime', 'spool', 'crossed', 'missing-witness', *PRE_OFFER)
HELPERS = (
    (29, 34, 'posta-spool-authority-unix-peer', 'intake-coordinator-spool-authority-channel'),
    (30, 36, 'posta-spool-witness-observe-peer', 'intake-coordinator-spool-witness-channel'),
)


def fixture():
    # Import only the independently pinned diagnostic harness. Override fixture
    # configuration before loading the supervisor, launcher or any peer source.
    path = ROOT / (FIXTURE + '.py')
    assert __debug__ and sys.flags.isolated and sys.dont_write_bytecode
    assert Path('/.dockerenv').exists() and os.statvfs(ROOT).f_flag & os.ST_RDONLY
    assert stat.S_ISREG(path.lstat().st_mode) and sha256(path.read_bytes()).hexdigest() == FIXTURE_PIN
    spec = importlib.util.spec_from_file_location(FIXTURE, path)
    harness = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(harness)
    harness.ENTRY = Path(__file__)
    original = tuple(harness.SOURCES)
    harness.SOURCES.update(PINS)
    harness.SOURCES[FIXTURE] = FIXTURE_PIN
    harness.manifest = harness.validate_sources()
    for key, name in zip(('launcher', 'population', 'base', 'spool', 'wire', 'adapter'), original, strict=True):
        setattr(harness, key, harness.load(name))
    return harness


f = fixture()
broker = f.load('posta_supervisor_spool_closed_pair')
peer = f.load('posta_spool_closed_pair_peer')


def identity(path):
    info = path.stat()
    return info.st_dev, info.st_ino


def slots(proc):
    return {int(p.name) for p in (proc / 'fd').iterdir()}


class Profile(f.LauncherProfile):
    spool_closed_policy_version = 9
    acquiring = False
    channel_pin = None

    def verify_starting_process(self, pid, *, processes):
        if not self.acquiring:
            super().verify_starting_process(pid, processes=processes)
            fd = identity(Path(f'/proc/{pid}/fd/6'))
            if self.channel_pin is None:
                self.channel_pin = fd
            assert fd == self.channel_pin
            return True
        assert processes == (pid,) and self._proc_stat(pid)[0] == 1
        self._proc_status_ids(pid)
        proc = Path('/proc') / str(pid)
        assert (proc / 'exe').samefile(f.PYTHON)
        assert (proc / 'cmdline').read_bytes().split(b'\0') == [
            f.PYTHON.encode(), b'-I', b'-B', bytes(f.ENTRY), f.UNIT.encode(), b'']
        assert identity(proc / 'fd/6') == self.channel_pin
        assert (proc / 'fd/3').samefile(broker.DIRECTORY)
        assert f'Pid:\t{os.getpid()}' in (proc / 'fdinfo/4').read_text().splitlines()
        assert stat.S_ISSOCK((proc / 'fd/5').stat().st_mode)
        pair = self.spool_closed_pair
        expected = set(range(7))
        if pair._receipt is not None:
            expected.update(range(64, 68))
            assert tuple(identity(proc / f'fd/{fd}') for fd in range(64, 68)) == pair.identities
        if slots(proc) != expected:
            if slots(proc) == expected | {28} and identity(proc / 'fd/28') == self.channel_pin:
                self.rejected = 'alias'
            raise RuntimeError('unexpected acquisition descriptors')
        return True


class Binding:
    """Call the original seal for every broker check. No runtime verifier."""
    def __init__(self, server, pair):
        self.server, self.closed_pair = server, pair
        self.profile = server.profile
        self.seal = self.profile.seal
        self.owner = self.seal.authenticated_starting_owner
        assert type(self.seal) is f.population.AuthenticatedStartingOwner
        assert self.owner[6:] == (f.manifest, f.launcher.FIXED_UNIT)
        assert self.owner[:4] == server.startup_owner

    def launcher_process_population(self, pid):
        p, s, pair = self.profile, self.server, self.closed_pair
        if p.seal is not self.seal:
            p.rejected = 'seal-replaced'
            raise RuntimeError('replaced startup seal')
        assert type(pair) is broker.SupervisorSpoolClosedPair and p.spool_closed_pair is pair
        assert p.spool_closed_verifier is self and s.profile is pair.profile is p
        if not s.generation == pair.generation == s.closed_launcher_identity['localGeneration']:
            p.rejected = 'wrong-generation'
            raise RuntimeError('different generation')
        assert pair.before == s.before and pair.stop is s.stop and pair.pin is s.pin
        assert pair.peer == s.peer and pid == s.peer[0] and s.startup_owner == self.owner[:4]
        assert not s.closed and s.mode_phase == 'launcher' and s.scope is None
        assert select.select([s.channel], [], [s.channel], 0) == ([], [], [])
        assert self.seal.authenticated_starting_owner == self.owner
        return (pid,)

    def verify_bootstrap_topology(self, pair):
        # An inventory of just the two spool helpers cannot satisfy the full
        # five-process profile. Never export an A endpoint from this fixture.
        assert pair is self.closed_pair and pair.acked
        assert self.profile.check() and self.profile.identity() == self.server.before
        peers = inspect_peers(self.server, pair)
        assert peers == inspect_peers(self.server, pair)
        if set(peers) != {29, 30}:
            self.blocked = 'missing-witness'
            assert set(peers) == {29} and peers[29][2] == pair.identities[1]
        elif tuple(peers[n][2] for n in (29, 30)) != pair.identities[1::2]:
            self.blocked = 'crossed'
            assert tuple(peers[n][2] for n in (29, 30)) == pair.identities[1::2][::-1]
        else:
            self.blocked = 'partial-topology'
        return False


def helper_argv(python):
    return [f'/proc/self/fd/{python}', '-I', '-B', f'/proc/self/fd/{python+1}']


def helper(spec, endpoint):
    slot, python, source, role = spec
    os.dup2(endpoint, slot)
    os.dup2(os.open(f.PYTHON, os.O_RDONLY), python)
    os.dup2(os.open(ROOT / (source + '.py'), os.O_RDONLY), python + 1)
    argv = helper_argv(python)
    os.execve(argv[0], argv, dict(NODE_ENV='production', POSTA_PROCESS_ROLE=role,
                                 INVOCATION_ID=os.environ['INVOCATION_ID']))


def wait_exec(pid, slot, python, source, deadline):
    # The channel is idle. Require the exec-specific argv, source and exact
    # post-exec descriptor set while the child is sleeping, not just a fork.
    proc = Path('/proc') / str(pid)
    argv = [os.fsencode(s) for s in helper_argv(python) + ['']]
    while time.monotonic() < deadline:
        if os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT):
            raise RuntimeError('helper exited before rendezvous')
        if ((proc / 'cmdline').read_bytes().split(b'\0') == argv
                and (proc / 'stat').read_text().rsplit(')', 1)[1].split()[0] == 'S'
                and slots(proc) == {0, 1, 2, slot, python, python+1}
                and (proc / f'fd/{python}').samefile(f.PYTHON)
                and (proc / f'fd/{python+1}').samefile(source)):
            return
        time.sleep(0.005)
    raise RuntimeError('helper exec deadline')


def launch_helper(spec, endpoint, deadline):
    read_fd, write_fd = os.pipe2(os.O_CLOEXEC)
    try:
        pid = os.fork()
        if pid == 0:
            try:
                os.close(read_fd)
                helper(spec, endpoint)
            finally:
                os.write(write_fd, b'!')
                os._exit(127)
    finally:
        os.close(write_fd)
    try:
        if not select.select([read_fd], [], [], max(0, deadline-time.monotonic()))[0] or os.read(read_fd, 1):
            raise RuntimeError('helper exec unavailable')
        wait_exec(pid, spec[0], spec[1], ROOT / (spec[2] + '.py'), deadline)
        return pid
    except BaseException:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
        raise
    finally:
        os.close(read_fd)


def inspect_peers(server, pair):
    parent = server.peer[0]
    members = f.population._members()
    assert len(members) in (2, 3) and parent in members
    proc = Path('/proc') / str(parent)
    assert (proc / 'exe').samefile(f.PYTHON)
    assert (proc / 'cmdline').read_bytes().split(b'\0') == [
        f.PYTHON.encode(), b'-I', b'-B', bytes(f.ENTRY), f.UNIT.encode(), b'']
    assert server.profile._proc_status_ids(parent) == server.peer[1:]
    assert server.profile._properties(f.UNIT)['InvocationID'] == pair.owner[2]
    assert slots(proc) == {0, 1, 2, 6, 29, 30}
    assert identity(proc / 'fd/6') == server.profile.channel_pin
    assert server.profile._proc_stat(parent) == (1, pair.owner[1])
    assert tuple(identity(proc / f'fd/{n}') for n in (29, 30)) == pair.identities[::2]
    seen = {}
    for pid in set(members) - {parent}:
        proc = Path('/proc') / str(pid)
        start, ppid, uids, gids, _ = f.population._process(pid)
        assert ppid == parent and uids == gids == (f.UID,) * 4
        assert (proc / 'exe').samefile(f.PYTHON)
        descriptors = slots(proc)
        [(slot, python, source, role)] = [spec for spec in HELPERS if spec[0] in descriptors]
        assert descriptors == {0, 1, 2, slot, python, python+1}
        assert (proc / f'fd/{python}').samefile(f.PYTHON)
        assert (proc / f'fd/{python+1}').samefile(ROOT / (source + '.py'))
        assert (proc / 'cmdline').read_bytes().split(b'\0') == [os.fsencode(s) for s in helper_argv(python)+['']]
        env = (proc / 'environ').read_bytes().split(b'\0')
        assert f'POSTA_PROCESS_ROLE={role}'.encode() in env
        assert f'INVOCATION_ID={pair.owner[2]}'.encode() in env
        assert slot not in seen
        seen[slot] = (pid, start, identity(proc / f'fd/{slot}'))
    assert f.population._members() == members
    return seen


def supervisor(case):
    profile = Profile()
    args = dict(bootstrap=profile, profile=profile, generation=str(uuid.uuid4()),
                before=profile.identity(), pin=profile, stop=threading.Event())
    server = f.adapter.closed_scope_server(f.base, f.spool, f.wire)(**args)
    pair = None
    try:
        f.wait_for(server.launcher_request_pending)
        profile.seal = f.population.AuthenticatedStartingOwner(profile=profile, peer=server.peer)
        pair = profile.spool_closed_pair = broker.SupervisorSpoolClosedPair(**args)
        server.poll(converged=False)
        assert server.mode_phase == 'launcher' and server.closed_launcher_mode == 'recovery'
        # Synchronize on the bootstrap connection. The coordinator is now
        # waiting for an offer and has finished all its pre-acquire checks.
        assert select.select([pair.listener], [], [], 10)[0]
        profile.acquiring = True
        # Binding creation revalidates the seal, so an extra FD fails here.
        try:
            profile.spool_closed_verifier = Binding(server, pair)
            if case == 'seal-replaced':
                profile.seal = f.population.AuthenticatedStartingOwner(profile=profile, peer=server.peer)
            if case == 'wrong-generation':
                pair.generation = str(uuid.uuid4())

            def step():
                pair.poll()
                return pair.acked
            f.wait_for(step)
        except RuntimeError:
            assert case in PRE_OFFER and profile.rejected == case
            assert not pair.offered and not pair.endpoints
            return
        assert case not in PRE_OFFER
        assert pair.owner == profile.spool_closed_verifier.owner[:7] and pair.transferred
        assert pair.control is pair.listener is None
        f.wait_for(server.launcher_request_pending)
        receipt = pair._resolve_receipt(profile.spool_closed_verifier)
        assert receipt.phase == 'created' and receipt.identities == pair.identities
        endpoints = tuple(pair.endpoints)
        try:
            pair.take_supervisor_channels()
            raise AssertionError('partial inventory permitted a handoff')
        except RuntimeError as exc:
            assert str(exc) == 'closed spool pair unavailable'
            assert pair.closed and all(s.fileno() == -1 for s in endpoints)
            reason = case if case in ('crossed', 'missing-witness') else 'partial-topology'
            assert profile.spool_closed_verifier.blocked == reason
            assert receipt.phase == 'created' and receipt.monitor is None
        try:
            server.poll(converged=False)
            raise AssertionError('incomplete profile accepted')
        except RuntimeError as exc:
            assert str(exc) == 'supervisor operation scope unavailable'
            assert server.closed and server.scope is None and server.mode_phase == 'launcher'
    finally:
        if pair:
            pair.close()
        server.close()
        assert server.listener.fileno() == server.channel.fileno() == -1


def coordinator(case):
    assert f.validate_sources() == f.manifest
    before = f.launcher._scope_supervisor_identity()
    fd = f.launcher._open_operation_scope()
    if fd != 6:
        assert not Path('/proc/self/fd/6').exists()
        os.dup2(fd, 6, inheritable=False)
        os.close(fd)
    with socket.socket(fileno=6) as channel:
        channel.settimeout(20)
        request = dict(protocol=f.wire.MAIN, op='mode', phase='launcher', requestId=uuid.uuid4().hex)
        channel.sendall(f.wire.canonical(request))
        reply = f.wire.parse_mode_response(channel.recv(4097), 'launcher', request['requestId'])
        assert reply['mode'] == 'recovery' and reply['recoveryRequestSha256'] == Profile.recovery_request_sha256
        identity = reply['identity']
        assert identity['releaseSha256'] == f.manifest
        assert identity['bootId'] == Path('/proc/sys/kernel/random/boot_id').read_text().strip()
        assert identity['coordinatorInvocationId'] == os.environ['INVOCATION_ID']
        assert identity['supervisorInvocationId'] == before[1] and f.launcher._scope_supervisor_identity() == before
        if case == 'alias':
            os.dup2(6, 28, inheritable=False)
        try:
            rights = peer.acquire_spool_closed_pair(f.launcher)
        except (ConnectionResetError, RuntimeError):
            assert case in PRE_OFFER
            assert channel.recv(4097) == b''
            return
        finally:
            if case == 'alias':
                os.close(28)
        assert case not in PRE_OFFER
        assert rights == (64, 65, 66, 67) and all(not os.get_inheritable(fd) for fd in rights)
        # The pinned decoder has consumed accepted AND terminal EOF. No
        # helper may start until this point. Parents keep passive A copies.
        assert f.launcher._scope_supervisor_identity() == before and f.validate_sources() == f.manifest
        children = []
        try:
            targets = rights[1::2]
            if case == 'crossed':
                targets = targets[::-1]
            deadline = time.monotonic() + 5
            for spec, endpoint in zip(HELPERS, targets, strict=True):
                if case == 'missing-witness' and spec[0] == 30:
                    continue
                children.append(launch_helper(spec, endpoint, deadline))
            os.dup2(rights[0], 29, inheritable=False)
            os.dup2(rights[2], 30, inheritable=False)
            for fd in rights:
                os.close(fd)
            # The parent cannot claim runtime. FD6 continues to use the exact
            # original codecs, with no helper or test-specific extra fields.
            second = dict(request, phase='runtime', requestId=uuid.uuid4().hex)
            if case == 'spool':
                second = dict(protocol=f.wire.SPOOL, op='begin', requestId=uuid.uuid4().hex,
                              operationId=os.urandom(32).hex(), operationKind='spool-recovery-barrier')
                assert f.spool.parse_request(f.wire.canonical(second), recovery_only=True) == second
            channel.sendall(f.wire.canonical(second))
            assert channel.recv(4097) == b''
        finally:
            for pid in children:
                os.kill(pid, signal.SIGTERM)
                assert os.waitpid(pid, 0) == (pid, signal.SIGTERM)
            for slot in (29, 30):
                os.close(slot)


def driver():
    assert os.geteuid() == 0 and not Path('/run/posta-supervisor').exists()
    f.run('groupadd', '--gid', str(f.UID), f.ACCOUNT)
    f.run('useradd', '--uid', str(f.UID), '--gid', f.ACCOUNT, '--no-create-home', '--no-log-init', f.ACCOUNT)
    for name in (f.SUP, f.UNIT):
        with (Path('/etc/systemd/system') / name).open('xb') as output:
            output.write(f.unit(name))
    f.run('systemctl', 'daemon-reload')
    previous = set()
    for case in CASES:
        f.CASE.write_text(case)
        try:
            f.run('systemctl', 'start', f.SUP)
            f.wait_for(lambda: Path(f.base.SOCKET).is_socket())
            f.run('systemctl', 'start', f.UNIT)
            for name in (f.UNIT, f.SUP):
                f.wait_for(lambda: f.run('systemctl', 'show', '-P', 'SubState', name) in ('failed', 'exited'))
                assert f.run('systemctl', 'show', '-P', 'Result', name) == 'success'
                invocation = f.run('systemctl', 'show', '-P', 'InvocationID', name)
                assert invocation and invocation not in previous
                previous.add(invocation)
        finally:
            f.run('systemctl', 'stop', f.UNIT, f.SUP)
        assert not Path(f.base.SOCKET).exists() and not Path(broker.SOCKET).exists()
        print(case, 'closed', flush=True)
    print(json.dumps(dict(cases=len(CASES), acceptedAndEOF=len(CASES)-len(PRE_OFFER), manifest=f.manifest,
                          grants=0, runtimeSelected=False, handoff=False, releaseSelected=False)))


if __name__ == '__main__':
    if sys.argv[1:] == ['driver']:
        driver()
    else:
        scenario = f.CASE.read_text()
        assert scenario in CASES
        if sys.argv[1:] == [f.SUP]:
            supervisor(scenario)
        elif sys.argv[1:] == [f.UNIT]:
            coordinator(scenario)
        else:
            raise RuntimeError('unknown role')
