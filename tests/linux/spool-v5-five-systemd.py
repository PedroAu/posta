"""Story 0.2.1. Five-role inventory under systemd. No release or handoff."""
from contextlib import ExitStack
from hashlib import sha256
import importlib.util
import json
import os
from pathlib import Path
import select
import socket
import stat
import sys
import threading
import time
import uuid

ROOT = Path('/fixture')
PARENT = 'spool-v5-fd6-pair-systemd'
PINS = {
    PARENT: 'd6ad3ee04c557c33d347cc1df24ef00ca109b9a718a2f8b77abf13246ba88b51',
    'spool_v5_structural_collector': '4d5a1ae45682caa86482e6de7ffa85ad7d929a24b504fbe4cb1f14b3e62c3c25',
    'posta-authority-v2-dispatch-unix-peer': 'ce690c181b46609159fa02ee48db2f27c77ef5b50b62d4d5ce629fc2acc8be58',
    'posta-witness-observe-peer': '9e6e2d8ed4d76e5879ade469f645dbddcaa1c9cebdf2dcfbdb13751d4e276e3c',
    'posta-witness-observe-unix': '70a77b8e5de8397dc2c77efb90ef7a7d4c530923981eb1f32f8bfa432edef450',
}
NODE = '/usr/local/bin/node'
CLIENT = ROOT / 'spool-v5-five-systemd.mjs'
JS_PINS = {
    NODE: 'ebaf02f4cae1bc12b64920702fb2eb6691d96345438f4732505d6c0105c52580',
    CLIENT: 'e43edaee6d37495f425c55d064549a96593a138e647b5977f6adaa2ac6a57522',
    ROOT/'server/plain-data.mjs': '69de74c284f3c1e3ddad3010214a277008a5a55b32d671f2ee6bf41ecee4beae',
    ROOT/'server/intake/strict-json.mjs': '1cc16f05011ea3e30b8dbcb9436efeb21d29d387552ae05f74443b1f4d9e0b6c',
    ROOT/'server/intake/operational-supervisor-spool-closed-v5.mjs': '605977e990e14dd8ff05d2b41567e7d5ef06d8b8c2ba387fe1d5a99cdd9ca728',
}
NODE_ARGV = ['/proc/self/fd/19', '--permission', '--no-addons', '--allow-fs-read=/fixture',
             '--allow-fs-read=/proc/self/fdinfo/29', '--allow-fs-read=/proc/self/fdinfo/30',
             '--allow-fs-read=/proc/self/fd/31', str(CLIENT)]
CASES = ('five', 'duplicate-main', 'crossed-spool', 'wrong-pin')
CONFIG = Path('/run/credentials/posta-intake-coordinator.service')
INPUTS = Path('/etc/posta/five-inputs')
LABELS = ('posta-authority-v2-dispatch-unix-config', 'posta-witness-observe-unix-config',
          'posta-authority-v2-dispatch-unix-peer-sha256', 'posta-witness-observe-peer-sha256',
          'posta-witness-observe-unix-sha256')
DATA = Path('/etc/posta/intake')
PIN = DATA / 'posta-intake-spool-anchor.sha256'
ANCHOR = DATA / 'posta-intake-spool-anchor.json'
ABI = 'linux-internal-12-20-glibc'


def capture():
    assert __debug__ and sys.flags.isolated and sys.dont_write_bytecode
    assert Path('/.dockerenv').is_file() and os.statvfs(ROOT).f_flag & os.ST_RDONLY
    path = ROOT / (PARENT+'.py')
    assert stat.S_ISREG(path.lstat().st_mode) and sha256(path.read_bytes()).hexdigest() == PINS[PARENT]
    spec = importlib.util.spec_from_file_location(PARENT, path)
    trial = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(trial)
    trial.f.ENTRY = Path(__file__)
    trial.f.SOURCES.update(PINS)
    base_unit = trial.f.unit

    def selected_unit(name):
        raw = base_unit(name)
        if name != trial.f.UNIT:
            return raw
        assert b'ProtectSystem=strict\n' in raw
        credentials = b''.join(f'LoadCredential={name}:{INPUTS}/{name}\n'.encode() for name in LABELS)
        # Unknown io_uring descriptors remain outside the closed inventory.
        return (raw + credentials +
                b'SystemCallFilter=~io_uring_setup io_uring_enter io_uring_register\n'
                b'SystemCallErrorNumber=EPERM\n')

    trial.f.unit = selected_unit
    trial.f.manifest = trial.f.validate_sources()
    return trial


e = capture()
f = e.f
launcher = f.launcher
collector = f.load('spool_v5_structural_collector')
MAIN = ((23, 24, launcher.FIXED_AUTHORITY_V2_PEER, 'intake-coordinator-authority-v2-channel'),
        (24, 26, launcher.FIXED_WITNESS_OBSERVE_PEER, 'intake-coordinator-witness-observe-channel'))
SPOOL = tuple((n, py, str(ROOT / (source+'.py')), role) for n, py, source, role in e.HELPERS)
ROLES = dict(zip(('authority', 'witness', 'spoolAuthority', 'spoolWitness'), MAIN + SPOOL, strict=True))


def verify_sources():
    for path, expected in JS_PINS.items():
        assert stat.S_ISREG(Path(path).lstat().st_mode) and f.digest(Path(path).read_bytes()) == expected
    for path in (MAIN[0][2], MAIN[1][2], launcher.FIXED_WITNESS_OBSERVE_CORE):
        assert f.digest(Path(path).read_bytes()) == PINS[Path(path).stem]
    assert f.validate_sources() == f.manifest


def create(path, raw):
    with path.open('xb') as out:
        out.write(raw)
    path.chmod(0o400 if path.parent == INPUTS else 0o444)


def provision():
    Path(MAIN[0][2]).parent.mkdir(parents=True, exist_ok=True)
    # Only systemd creates the destination inside /run/credentials.
    assert not CONFIG.exists()
    INPUTS.mkdir(parents=True, mode=0o700)
    for path, name in ((MAIN[0][2], launcher.AUTHORITY_V2_PEER_HASH),
                       (MAIN[1][2], launcher.WITNESS_OBSERVE_PEER_HASH),
                       (launcher.FIXED_WITNESS_OBSERVE_CORE, launcher.WITNESS_OBSERVE_CORE_HASH)):
        create(Path(path), (ROOT / Path(path).name).read_bytes())
        create(INPUTS / name, PINS[Path(path).stem].encode())
    shared = dict(installationId='fixture-installation', generationId='fixture-generation-v2',
                  epochId='fixture-epoch-v2', coordinatorUid=f.UID)
    authority = dict(shared, storeId='main', dispatcherUid=f.UID+1,
                     protocol='POSTA_AUTHORITY_V2_DISPATCH_UNIX_V1',
                     socketPath='/run/posta-authority-v2-dispatch/control.sock')
    witness = dict(shared, coordinatorGid=f.UID, observerUid=f.UID+2, observerGid=f.UID+2,
                   protocol='POSTA_WITNESS_OBSERVE_UNIX_V1', socketPath='/run/posta-witness-observe/control.sock')
    create(INPUTS / 'posta-authority-v2-dispatch-unix-config', f.wire.canonical(authority))
    create(INPUTS / 'posta-witness-observe-unix-config', f.wire.canonical(witness))
    assert {file.name for file in INPUTS.iterdir()} == set(LABELS)
    DATA.mkdir(parents=True)
    # Physical stand-ins only. No actual database or authority material.
    for store in ('main', 'spool'):
        create(DATA / store, store.encode())
    dev, ino = e.identity(DATA / 'spool')
    create(ANCHOR, f.wire.canonical(dict(storeId='spool', spoolDev=str(dev), spoolIno=str(ino))))
    create(PIN, (f.digest(ANCHOR.read_bytes())+'\n').encode())
    create(DATA / 'wrong', b'0'*64+b'\n')
    verify_sources()


def start_main():
    with ExitStack() as stack:
        def opened(path):
            fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC)
            stack.callback(os.close, fd)
            return fd

        def source(path):
            fd = opened(path)
            return fd, launcher._identity(os.fstat(fd))

        assert os.environ['CREDENTIALS_DIRECTORY'] == str(CONFIG)
        assert os.statvfs(CONFIG).f_flag & os.ST_RDONLY
        assert os.statvfs(DATA).f_flag & os.ST_RDONLY
        assert {file.name for file in CONFIG.iterdir()} == set(LABELS)
        for file in CONFIG.iterdir():
            st = file.lstat()
            assert st.st_uid == f.UID and st.st_mode == stat.S_IFREG | 0o400 and st.st_nlink == 1
        assert CONFIG.stat().st_uid == f.UID and CONFIG.stat().st_mode == stat.S_IFDIR | 0o500
        config = os.open(CONFIG, os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
        stack.callback(os.close, config)
        contract = dict(python_fd=opened(f.PYTHON))
        auth, a_pid = launcher._start_authority_v2_channel(contract, config, *source(MAIN[0][2]))
        witness, w_pid = launcher._start_witness_observe_channel(
            contract, config, *source(MAIN[1][2]), *source(launcher.FIXED_WITNESS_OBSERVE_CORE))
        deadline = time.monotonic()+5
        for pid, (slot, python, path, _) in zip((a_pid, w_pid), MAIN, strict=True):
            e.wait_exec(pid, slot, python, path, deadline)
        return auth, witness


def coordinator(case):
    verify_sources()
    before = launcher._scope_supervisor_identity()
    fd = launcher._open_operation_scope()
    assert fd != 6 and not Path('/proc/self/fd/6').exists()
    os.dup2(fd, 6, inheritable=False)
    os.close(fd)
    channel = socket.socket(fileno=6)
    channel.settimeout(15)
    request = dict(protocol=f.wire.MAIN, op='mode', phase='launcher', requestId=uuid.uuid4().hex)
    channel.sendall(f.wire.canonical(request))
    frame = channel.recv(4097)
    reply = f.wire.parse_mode_response(frame, 'launcher', request['requestId'])
    assert reply['mode'] == 'recovery' and reply['recoveryRequestSha256'] == e.Profile.recovery_request_sha256
    identity = reply['identity']
    assert identity['releaseSha256'] == f.manifest and identity['supervisorInvocationId'] == before[1]
    assert identity['coordinatorInvocationId'] == os.environ['INVOCATION_ID']
    assert identity['bootId'] == Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    rights = e.peer.acquire_spool_closed_pair(launcher)
    assert rights == tuple(range(64, 68)) and all(not os.get_inheritable(n) for n in rights)
    assert launcher._scope_supervisor_identity() == before
    verify_sources()
    deadline = time.monotonic()+5
    for spec, endpoint in zip(e.HELPERS, rights[1::2], strict=True):
        e.launch_helper(spec, endpoint, deadline)
    auth, witness = start_main()
    os.dup2(auth, 23)
    os.dup2(witness, 24)
    if case == 'duplicate-main':
        os.dup2(auth, 28)
    os.close(auth)
    os.close(witness)
    a29, a30 = rights[::2]
    if case == 'crossed-spool':
        a29, a30 = a30, a29
    os.dup2(a29, 29)
    os.dup2(a30, 30)
    for fd in rights:
        os.close(fd)
    for slot, path in ((3, DATA/'spool'), (4, DATA/'main'), (19, NODE), (20, CLIENT),
                       (31, DATA/'wrong' if case == 'wrong-pin' else PIN)):
        fd = os.open(path, os.O_RDONLY)
        if fd == slot:
            os.set_inheritable(slot, True)
        else:
            os.dup2(fd, slot)
            os.close(fd)
    channel.setblocking(False)
    os.set_inheritable(channel.detach(), True)
    os.execve(NODE_ARGV[0], NODE_ARGV, dict(INVOCATION_ID=os.environ['INVOCATION_ID'],
              REQUEST_ID=request['requestId'], LAUNCHER_FRAME=frame.decode(), MANIFEST=f.manifest))


def snapshot(server, pair):
    pid = server.peer[0]
    members = f.population._members()
    assert len(members) == 5 and pid in members
    result = {}
    for current in members:
        proc = Path('/proc') / str(current)
        info = collector._identity(current)
        rows = collector._descriptors(current, ABI)
        assert info['uid'] == info['gid'] == [f.UID]*4
        assert info['cgroup'] == ['0::'+pair.owner[3]]
        env = (proc/'environ').read_bytes().split(b'\0')
        if current == pid:
            role = 'coordinator'
            status = (proc / 'status').read_text().splitlines()
            assert 'NoNewPrivs:\t1' in status and 'CapEff:\t0000000000000000' in status
            assert info['ppid'] == 1 and info['startTick'] == pair.owner[1]
            assert info['argv'] == NODE_ARGV and (proc/'exe').samefile(NODE)
            assert f'INVOCATION_ID={pair.owner[2]}'.encode() in env
            for slot, path in ((19, NODE), (20, CLIENT), (3, DATA/'spool'), (4, DATA/'main')):
                assert (proc/f'fd/{slot}').samefile(path)
            assert e.identity(proc/'fd/6') == server.profile.channel_pin
        else:
            assert info['ppid'] == pid and (proc/'exe').samefile(f.PYTHON)
            [role] = [r for r, spec in ROLES.items() if info['argv'] == e.helper_argv(spec[1])]
            slot, py, path, label = ROLES[role]
            assert {row['fd'] for row in rows} == {0, 1, 2, slot, py, py+1}
            assert (proc/f'fd/{py}').samefile(f.PYTHON) and (proc/f'fd/{py+1}').samefile(path)
            assert f'POSTA_PROCESS_ROLE={label}'.encode() in env
            if slot in (29, 30):
                assert f'INVOCATION_ID={pair.owner[2]}'.encode() in env
        assert role not in result and info == collector._identity(current)
        table = {row['fd']: row for row in rows}
        for row in rows:
            for watch in row['epollWatches']:
                target = table[watch['fd']]
                assert (target['device'], target['inode']) == (watch['device'], watch['inode'])
                assert (target['device'], target['inode']) not in pair.identities
        result[role] = (info, table)
    assert set(result) == collector.ROLES and f.population._members() == members
    return result


def supervisor_table():
    # This single-threaded owner has one transient fd during listdir. Unlike
    # the external collector it also owns a pidfd for the launcher.
    result = {}
    vanished = []
    for name in os.listdir('/proc/self/fd'):
        fd = int(name)
        try:
            st = os.fstat(fd)
        except OSError as error:
            assert error.errno == 9
            vanished.append(fd)
            continue
        info = Path('/proc/self/fdinfo', name).read_text()
        result[fd] = ((st.st_dev, st.st_ino), info)
    assert len(vanished) == 1
    return result


def diagnose(table, pair):
    def key(role, fd):
        row = table[role][1][fd]
        return row['device'], row['inode']

    coord = table['coordinator'][1]
    assert all(coord[fd]['kind'] == 'socket' for fd in (6, 23, 24, 29, 30))
    assert all(coord[fd]['kind'] == 'regular' for fd in (3, 4, 19, 20, 31))
    expected = {'coordinator': {29:0, 30:2}, 'spoolAuthority': {29:1}, 'spoolWitness': {30:3}}
    actual = {}
    for role, (_, rows) in table.items():
        for fd in rows:
            value = key(role, fd)
            if value in pair.identities:
                actual.setdefault(role, {})[fd] = pair.identities.index(value)
    if actual != expected:
        assert {**actual, 'coordinator': {29:0, 30:2}} == expected and actual['coordinator'] == {29:2, 30:0}
        return 'crossed-spool'
    main = {key('coordinator', 23), key('coordinator', 24), key('authority', 23), key('witness', 24)}
    assert len(main) == 4 and main.isdisjoint(pair.identities)
    if 28 in coord and key('coordinator', 28) == key('coordinator', 23):
        return 'duplicate-main'
    assert all(sum(key(role, n) == ident for role, (_, rows) in table.items() for n in rows) == 1 for ident in main)
    assert key('coordinator', 3) != key('coordinator', 4)
    dev, ino = key('coordinator', 3)
    assert ANCHOR.read_bytes() == f.wire.canonical(dict(storeId='spool', spoolDev=str(dev), spoolIno=str(ino)))
    if key('coordinator', 31) != e.identity(PIN):
        assert key('coordinator', 31) == e.identity(DATA/'wrong')
        return 'wrong-pin'
    assert PIN.stat().st_nlink == 1 and PIN.read_bytes() == (f.digest(ANCHOR.read_bytes())+'\n').encode()
    assert PIN.stat().st_mode == stat.S_IFREG | 0o444 and PIN.stat().st_uid == PIN.stat().st_gid == 0
    return 'five'


class FiveBinding(e.Binding):
    def verify_bootstrap_topology(self, pair):
        assert pair is self.closed_pair and pair.acked
        assert self.profile.check() and self.profile.identity() == self.server.before
        properties = self.profile._properties(f.UNIT)
        assert properties['InvocationID'] == pair.owner[2] and int(properties['MainPID']) == pair.owner[0]
        verify_sources()
        before = supervisor_table()
        assert tuple(before[s.fileno()][0] for s in pair.endpoints) == pair.identities
        assert sum(key in pair.identities for key, _ in before.values()) == 4
        rows = snapshot(self.server, pair)
        assert rows == snapshot(self.server, pair)
        assert self.profile._properties(f.UNIT) == properties
        assert before == supervisor_table()
        self.diagnosis = diagnose(rows, pair)
        self.sizes = {role: len(table) for role, (_, table) in rows.items()}
        self.sizes['supervisor'] = len(before)
        self.node = {fd: row['kind'] for fd, row in rows['coordinator'][1].items()}
        # No reviewed Node internal role policy or selected release exists.
        return False


def supervisor(case):
    verify_sources()
    profile = e.Profile()
    args = dict(bootstrap=profile, profile=profile, generation=str(uuid.uuid4()),
                before=profile.identity(), pin=profile, stop=threading.Event())
    server = f.adapter.closed_scope_server(f.base, f.spool, f.wire)(**args)
    pair = None
    try:
        f.wait_for(server.launcher_request_pending)
        profile.seal = f.population.AuthenticatedStartingOwner(profile=profile, peer=server.peer)
        pair = profile.spool_closed_pair = e.broker.SupervisorSpoolClosedPair(**args)
        server.poll(converged=False)
        assert server.mode_phase == 'launcher' and server.closed_launcher_mode == 'recovery'
        assert select.select([pair.listener], [], [], 10)[0]
        profile.acquiring = True
        binding = profile.spool_closed_verifier = FiveBinding(server, pair)

        def step():
            pair.poll()
            return pair.acked

        f.wait_for(step)
        assert pair.owner == binding.owner[:7] and pair.transferred
        assert pair.control is pair.listener is None
        f.wait_for(server.launcher_request_pending)
        receipt = pair._resolve_receipt(binding)
        assert receipt.phase == 'created' and receipt.identities == pair.identities
        endpoints = tuple(pair.endpoints)
        try:
            pair.take_supervisor_channels()
            raise AssertionError('diagnostic inventory granted handoff')
        except RuntimeError as exc:
            assert str(exc) == 'closed spool pair unavailable'
            assert pair.closed and all(s.fileno() == -1 for s in endpoints)
            assert binding.diagnosis == case and receipt.phase == 'created' and receipt.monitor is None
            assert not any(key in receipt.identities for key, _ in supervisor_table().values())
        try:
            server.poll(converged=False)
            raise AssertionError('unexpected runtime')
        except RuntimeError as exc:
            assert str(exc) == 'supervisor operation scope unavailable'
            assert server.closed and server.scope is None and server.mode_phase == 'launcher'
        report = dict(diagnosis=binding.diagnosis, fds=binding.sizes, node=binding.node,
                      runtime=False, grants=0, handoff=False)
        with Path('/run/posta-supervisor/inventory').open('x') as out:
            json.dump(report, out)
    finally:
        if pair:
            pair.close()
        server.close()


def driver():
    assert os.geteuid() == 0 and not Path('/run/posta-supervisor').exists()
    f.run('groupadd', '--gid', str(f.UID), f.ACCOUNT)
    f.run('useradd', '--uid', str(f.UID), '--gid', f.ACCOUNT, '--no-create-home', '--no-log-init', f.ACCOUNT)
    provision()
    for name in (f.SUP, f.UNIT):
        with (Path('/etc/systemd/system') / name).open('xb') as output:
            output.write(f.unit(name))
    f.run('systemctl', 'daemon-reload')
    for name in (f.UNIT, f.SUP):
        assert f.run('systemctl', 'show', '-P', 'ProtectSystem', name) == 'strict'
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
            report = json.loads(Path('/run/posta-supervisor/inventory').read_text())
            assert report['diagnosis'] == case
            if case != 'five':
                del report['node']
            print(json.dumps(report), flush=True)
        finally:
            f.run('systemctl', 'stop', f.UNIT, f.SUP)
        assert not CONFIG.exists()
        assert not Path(f.base.SOCKET).exists() and not Path(e.broker.SOCKET).exists()
        members = Path('/sys/fs/cgroup' + f.population.CONTROL_GROUP + '/cgroup.procs')
        assert not members.exists() or not members.read_text().strip()
    print(json.dumps(dict(cases=len(CASES), manifest=f.manifest, releaseSelected=False)))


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
