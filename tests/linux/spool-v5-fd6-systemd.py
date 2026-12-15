"""Pinned, disposable launcher-only FD6 fixture. No operational selector."""
from pathlib import Path
from hashlib import sha256
import importlib.util
import json
import os
import socket
import stat
import subprocess
import sys
import threading
import time
import uuid


ROOT = Path('/fixture')
ENTRY = ROOT / 'spool-v5-fd6-systemd.py'
PYTHON = '/usr/bin/python3'
UNIT = 'posta-intake-coordinator.service'
SUP = 'posta-coordinator-supervisor.service'
ACCOUNT = 'posta-intake-coordinator'
UID = 28631
CASE = Path('/run/v5-case')
CASES = ('runtime', 'main', 'spool', 'extra-pid', 'extra-fd')
SOURCES = {
    'posta_intake_coordinator_openat': '893569b52e1e4f37be4ac944cc909f56aee112d1aec9c6edff73bfa1bc875f3d',
    'posta_spool_closed_launcher_population': '3df2da8a086c6c3c9d4e6667c1e4dd5bd96ccca9953adcaa05267d0c0f8af7f6',
    'posta_supervisor_operation_scope': 'c4caf6e07dd1a3312c19827ab00d0f29fd8091d7c369f8f43e486ce301a7030e',
    'posta_spool_scope_protocol': 'd769cc5612c34e9fe649902f5506a2df1d6adfe35f70ec3813b9458a706a51b9',
    'posta_supervisor_spool_closed_v5': 'f3a0a51ee4f89f9e70fd24832089f163c421e3b2bef9e4e21d46d2c848ba7920',
    'posta_supervisor_spool_closed_scope': '015bd038ac9add885d9353f42af99aa5e8ce398bd8263cc00a7669a2d2bea4d7',
}
PYTHON_SHA = '2ceb9199570aaf34a254b9ea88b1d77f38530833e2a12688d002a59c905b51b2'


def digest(raw):
    return sha256(raw).hexdigest()


def unit(role):
    settings = ('RuntimeDirectory=posta-supervisor\nRuntimeDirectoryMode=0755'
                if role == SUP else f'Slice=system-posta.slice\nUser={ACCOUNT}\nGroup={ACCOUNT}\nCapabilityBoundingSet=')
    return f"""[Service]
Type=simple
RemainAfterExit=yes
Restart=no
NoNewPrivileges=yes
RestrictAddressFamilies=AF_UNIX
ProtectSystem=strict
{settings}
ExecStart={PYTHON} -I -B {ENTRY} {role}
""".encode()


def run(*args):
    return subprocess.run(args, check=True, text=True, capture_output=True, timeout=10).stdout.strip()


def validate_sources():
    assert Path('/.dockerenv').is_file() and Path('/proc/1/comm').read_text().strip() == 'systemd'
    assert not Path('/proc/net/route').read_text().splitlines()[1:]
    assert {p.parent.name for p in Path('/sys/class/net').glob('*/flags') if int(p.read_text(), 16) & 1} == {'lo'}
    assert os.statvfs(ROOT).f_flag & os.ST_RDONLY
    assert digest(Path(PYTHON).read_bytes()) == PYTHON_SHA
    for name, expected in SOURCES.items():
        path = ROOT / (name + '.py')
        assert stat.S_ISREG(path.lstat().st_mode) and digest(path.read_bytes()) == expected
    return digest(json.dumps([SOURCES, digest(ENTRY.read_bytes()), PYTHON_SHA, digest(unit(UNIT)),
                              digest(unit(SUP))], sort_keys=True).encode())


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def verify_units():
    pins = []
    for name in (UNIT, SUP):
        path = Path('/etc/systemd/system') / name
        info = path.lstat()
        assert info.st_uid == info.st_gid == 0 and info.st_mode == stat.S_IFREG | 0o644
        assert info.st_nlink == 1 and path.read_bytes() == unit(name)
        assert run('systemctl', 'show', '-P', 'FragmentPath', name) == str(path)
        assert run('systemctl', 'show', '-P', 'DropInPaths', name) == ''
        pins.append((info.st_dev, info.st_ino, info.st_ctime_ns))
    return tuple(pins)


class RecoveryOnly:
    """No normal services, runtime materials, or authority in this fixture."""
    def __getattr__(self, name):
        raise RuntimeError('normal service unavailable')


class LauncherProfile:
    """Fixture policy only. Authenticate this Python singleton and nothing else."""
    role_unit_identity = {UNIT: (ACCOUNT, ACCOUNT)}
    diagnostics_verifier = receiver_verifier = certificate_verifier = RecoveryOnly()
    recovery_request_bytes = b'closed launcher fixture only'
    recovery_request_sha256 = digest(recovery_request_bytes)

    def __init__(self):
        self.release_verifier = self
        self.launcher = launcher
        self.pins = verify_units()
        self._selection = dict(value=dict(manifestSha256=manifest, unitSha256=digest(unit(UNIT))),
                               unitIdentity=self.pins[0])
        self.start = launcher._scope_supervisor_identity()
        assert self.start[:2] == (os.getpid(), os.environ['INVOCATION_ID'])
        self.seal = self.rejected = None

    def _refresh_release(self):
        assert validate_sources() == manifest and verify_units() == self.pins

    def check(self):
        self._refresh_release()
        return True

    def identity(self):
        assert launcher._scope_supervisor_identity() == self.start
        return Path('/proc/sys/kernel/random/boot_id').read_text().strip(), self.start[1]

    def _properties(self, name):
        assert name == UNIT
        return population._properties()

    def _proc_stat(self, pid):
        tick, parent, *_ = population._process(pid)
        return parent, tick

    def _proc_status_ids(self, pid):
        _, _, uids, gids, _ = population._process(pid)
        assert uids == gids == (UID,) * 4
        return UID, UID

    def verify_starting_process(self, pid, *, processes):
        assert processes == (pid,) and self._proc_stat(pid)[0] == 1
        self._proc_status_ids(pid)
        proc = Path('/proc') / str(pid)
        assert (proc / 'exe').samefile(PYTHON)
        assert (proc / 'cmdline').read_bytes().split(b'\0') == [
            PYTHON.encode(), b'-I', b'-B', bytes(ENTRY), UNIT.encode(), b'']
        if {int(p.name) for p in (proc / 'fd').iterdir()} != {0, 1, 2, 6}:
            self.rejected = 'extra-fd'
            raise RuntimeError('unexpected launcher descriptors')
        assert stat.S_ISSOCK((proc / 'fd/6').stat().st_mode)
        return True

    def load_policy(self):
        return manifest, self.pins

    def role_identity(self, name, *, cgroup_processes, allow_starting, policy):
        assert name == UNIT and allow_starting and policy == self.load_policy()
        assert cgroup_processes == frozenset((int(self._properties(name)['MainPID']),))
        if tuple(sorted(cgroup_processes)) != population._members():
            self.rejected = 'extra-pid'
            raise RuntimeError('unexpected launcher population')
        self.verify_starting_process(next(iter(cgroup_processes)), processes=tuple(cgroup_processes))
        # The startup-only contract expects no runtime role.
        return None

    def inspect_allowlisted_generation(self, before, *, require_all, profile):
        assert not require_all and profile is self and self.identity() == before
        assert type(self.seal) is population.AuthenticatedStartingOwner
        owner = self.seal.authenticated_starting_owner
        assert owner[6] == manifest and owner[7] == launcher.FIXED_UNIT


def wait_for(predicate):
    deadline = time.monotonic() + 15
    while not predicate():
        if time.monotonic() >= deadline:
            raise RuntimeError('fixture deadline')
        time.sleep(0.025)


def supervisor(case):
    profile = LauncherProfile()
    server_type = adapter.closed_scope_server(base, spool, wire)
    server = server_type(bootstrap=profile, profile=profile, generation=str(uuid.uuid4()),
                         before=profile.identity(), pin=profile, stop=threading.Event())
    try:
        wait_for(server.launcher_request_pending)
        pid = server.peer[0]
        if case == 'extra-pid':
            assert len(population._members()) == 2
        if case == 'extra-fd':
            assert os.path.samefile(f'/proc/{pid}/fd/6', f'/proc/{pid}/fd/29')
        try:
            profile.seal = population.AuthenticatedStartingOwner(profile=profile, peer=server.peer)
        except RuntimeError:
            if case not in ('extra-pid', 'extra-fd') or profile.rejected != case:
                raise
            assert server.scope is None and server.mode_phase is None
            return
        assert case not in ('extra-pid', 'extra-fd')
        server.poll(converged=False)
        assert server.mode_phase == 'launcher' and server.closed_launcher_mode == 'recovery'
        # Wait for the launcher's last systemctl subprocess to finish before
        # inspecting the singleton again. The second frame is still unread.
        wait_for(server.launcher_request_pending)
        assert server.startup_owner == profile.seal.authenticated_starting_owner[:4]
        try:
            server.poll(converged=False)
        except RuntimeError as error:
            assert str(error) == 'supervisor operation scope unavailable'
            assert server.closed and server.scope is None and server.mode_phase == 'launcher'
        else:
            raise AssertionError('pre-convergence request not rejected')
    finally:
        server.close()
        assert server.listener.fileno() == server.channel.fileno() == -1


def coordinator(case):
    before = launcher._scope_supervisor_identity()
    fd = launcher._open_operation_scope()
    if fd != 6:
        assert not Path('/proc/self/fd/6').exists()
        os.dup2(fd, 6, inheritable=False)
        os.close(fd)
    with socket.socket(fileno=6) as channel:
        channel.settimeout(15)
        extra = None
        if case == 'extra-pid':
            extra = os.fork()
            if not extra:
                channel.close()
                time.sleep(20)
                os._exit(1)
        elif case == 'extra-fd':
            os.dup2(6, 29, inheritable=False)
        try:
            request = dict(protocol=wire.MAIN, op='mode', phase='launcher', requestId=uuid.uuid4().hex)
            channel.sendall(wire.canonical(request))
            if case in ('extra-pid', 'extra-fd'):
                try:
                    assert channel.recv(4097) == b''
                except ConnectionResetError:
                    pass
                return
            reply = wire.parse_mode_response(channel.recv(4097), 'launcher', request['requestId'])
            identity = reply['identity']
            assert reply['mode'] == 'recovery' and reply['recoveryRequestSha256'] == LauncherProfile.recovery_request_sha256
            assert identity['releaseSha256'] == manifest and identity['bootId'] == Path('/proc/sys/kernel/random/boot_id').read_text().strip()
            assert identity['coordinatorInvocationId'] == os.environ['INVOCATION_ID']
            assert identity['supervisorInvocationId'] == before[1] and launcher._scope_supervisor_identity() == before
            if case == 'runtime':
                second = dict(request, phase='runtime', requestId=uuid.uuid4().hex)
            else:
                second = dict(protocol=wire.SPOOL if case == 'spool' else wire.MAIN,
                              op='begin', requestId=uuid.uuid4().hex, operationId=os.urandom(32).hex(),
                              operationKind='spool-recovery-barrier' if case == 'spool' else 'recovery-barrier')
                if case == 'spool':
                    assert spool.parse_request(wire.canonical(second), recovery_only=True) == second
            channel.sendall(wire.canonical(second))
            assert channel.recv(4097) == b''
        finally:
            if extra:
                os.kill(extra, 9)
                os.waitpid(extra, 0)
            if case == 'extra-fd':
                os.close(29)


def driver():
    assert os.geteuid() == 0 and not Path('/run/posta-supervisor').exists()
    run('groupadd', '--gid', str(UID), ACCOUNT)
    run('useradd', '--uid', str(UID), '--gid', ACCOUNT, '--no-create-home', '--no-log-init', ACCOUNT)
    for name in (SUP, UNIT):
        with (Path('/etc/systemd/system') / name).open('xb') as output:
            output.write(unit(name))
    run('systemctl', 'daemon-reload')
    previous = set()
    for case in CASES:
        CASE.write_text(case)
        try:
            run('systemctl', 'start', SUP)
            wait_for(lambda: Path(base.SOCKET).is_socket())
            run('systemctl', 'start', UNIT)
            for name in (UNIT, SUP):
                wait_for(lambda: run('systemctl', 'show', '-P', 'SubState', name) in ('failed', 'exited'))
                assert run('systemctl', 'show', '-P', 'Result', name) == 'success'
                invocation = run('systemctl', 'show', '-P', 'InvocationID', name)
                assert invocation and invocation not in previous
                previous.add(invocation)
        finally:
            run('systemctl', 'stop', UNIT, SUP)
        assert not Path(base.SOCKET).exists()
        print(case, 'closed', flush=True)
    print(json.dumps(dict(cases=len(CASES), launcherNegotiations=3, manifest=manifest,
                          grants=0, runtimeSelected=False, ingressAck=False, releaseSelected=False)))


if __name__ == '__main__':
    assert __debug__ and sys.flags.isolated and sys.dont_write_bytecode
    manifest = validate_sources()
    launcher, population, base, spool, wire, adapter = map(load, SOURCES)
    if sys.argv[1:] == ['driver']:
        driver()
    else:
        scenario = CASE.read_text()
        assert scenario in CASES
        if sys.argv[1:] == [SUP]:
            supervisor(scenario)
        elif sys.argv[1:] == [UNIT]:
            coordinator(scenario)
        else:
            raise RuntimeError('unknown role')
