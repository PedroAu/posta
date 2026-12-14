"""Offline activation profile, in separate units from the CLOSED pair."""
from contextlib import ExitStack
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import select
import socket
import subprocess
import sys
import time


ROOT = Path('/workspace')
TOOLS = Path('/run/posta-closed-e2-service-tools')
ORIGINALS = '/run/posta-closed-e2-service-originals'
ORACLE = '/run/posta-activation-oracle/observe'
HELPERS = ('scripts/posta-closed-e2-pair-openat-fixture.py', 'scripts/posta_intake_coordinator_openat.py',
           'scripts/posta-intake-peer.py', 'scripts/posta_main_receipt_closed_pair_fixture.py',
           'scripts/posta_main_receipt_closed_e2_openat_fixture.py', 'scripts/posta_main_receipt_activation_v3_fixture.py',
           'scripts/posta-receipt-binding-peer-fixture.py', 'scripts/posta-receipt-binding-authority-fixture.py',
           'scripts/posta-receipt-supervisor-fd6-fixture.py', 'tests/linux/run-native-receipt-activation.py',
           'tests/helpers/receipt-native-head-check.mjs')


def require(ok):
    if not ok:
        raise RuntimeError('isolated activation unavailable')


def unit(role):
    return 'posta-activated-e2-' + role + '.service'


def launcher(role):
    return TOOLS / ('activated-' + role + '.py')


def load(path):
    spec = importlib.util.spec_from_file_location(path, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def helper_pins():
    return {path: digest((ROOT / path).read_bytes()) for path in HELPERS}


def observations(base, operation, pair_sha, invocation, stack):
    stream = stack.enter_context(socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET))
    stream.settimeout(10)
    stream.connect(ORACLE)
    require(base.peer_credentials(stream)[1:] == (0, 0))

    def observe(name):
        request = dict(op=name, challenge=secrets.token_hex(16), pairSha256=pair_sha, invocation=invocation,
                       instance=operation['instance'], handoverSha256=operation['binding']['handoverSha256'])
        stream.sendall(json.dumps(request).encode('ascii'))
        reply = json.loads(stream.recv(4096))
        require(reply == dict(**request, head=operation['predecessor'], remoteState='CONFIRMED'))
        return reply['head']

    return observe


def original_slots(data):
    snapshot = json.loads(data['projection'])
    target = Path(snapshot['target']['file']['path'])
    require(target.parents[2] == Path(ORIGINALS) and target.parent.name == 'candidate')
    lease = str(target.parent) + '.activation/lease'
    for slot, name in ((4, target), (5, data['backup']['path']), (9, snapshot['source']['file']['path']), (24, lease)):
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
        try:
            os.dup2(fd, slot, inheritable=False)
        finally:
            os.close(fd)
    fcntl.flock(24, fcntl.LOCK_EX | fcntl.LOCK_NB)
    require(not any(Path(str(target) + ext).exists() for ext in ('-wal', '-shm', '-journal')))
    return target, snapshot


def activate(data, target, snapshot, base, stack, pair_sha, invocation, ensure_peer):
    runner = load('tests/linux/run-native-receipt-activation.py')
    op = data['operation']
    require(op['scope'] == runner.native._pick(snapshot['target']['identity'], runner.native._SCOPE)
            and op['predecessor'] == snapshot['target']['head'])
    selection = dict(pairSha256=pair_sha, invocation=invocation)
    check, complete, streams, identity, _ = runner.launch(stack, target.parent, op, selected_snapshot=selection)
    observe = observations(base, op, pair_sha, invocation, stack)

    def authenticate():
        payload = dict(projection=snapshot, publicKey=data['publicKey'], limits=data['limits'])
        proof = subprocess.run(['/fixture-deps/node', ROOT / 'tests/helpers/receipt-native-head-check.mjs'],
                               input=runner.wire(payload), pass_fds=(4, 24), stdout=subprocess.PIPE,
                               check=True, timeout=20)
        return json.loads(proof.stdout)['head']

    def live():
        ensure_peer()
        return check()

    publish = runner.native.prepare_publication(
        raw=data['projection'].encode('ascii'), sha256=data['sha256'], originals=ORIGINALS,
        backup=data['backup'], instance=op['instance'], key=bytes([58]) * 32, lease_fd=24, source_fd=9,
        main_fd=4, backup_fd=5, check=live,
        expected=(op['profileSha256'], data['intentSha256'], op['binding']['bindingSha256']),
        observe=observe, authenticate=authenticate)
    verify = publish()
    verify()
    secret = complete()
    handoff, writer = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
    stack.callback(os.close, handoff)
    try:
        require(os.write(writer, secret) == 32)
    finally:
        os.close(writer)
        del secret
    verify()
    streams[0].setblocking(False)
    streams[1].setblocking(False)
    public = dict(launcher=identity, scope=op['scope'], winner=op['binding'], instance=op['instance'],
                  source=runner.native._pick(snapshot['source']['file'], ('dev', 'ino', 'sha256')),
                  targetSha256=snapshot['target']['file']['sha256'], pairSha256=pair_sha, invocation=invocation)
    public['selection'] = selection
    public['handoffIno'] = str(os.fstat(handoff).st_ino)
    return runner, streams, public, verify, handoff


def main():
    require(Path('/.dockerenv').is_file() and not sys.argv[1:])
    # Reserve the activation slots before opening credentials, contracts or sockets.
    for slot in (4, 5, 9, 24):
        require(not os.path.lexists(f'/proc/self/fd/{slot}'))
        os.dup2(0, slot, inheritable=False)
    base = load(HELPERS[0])
    # This is a private module instance. Reuse only the identity, socket and
    # descriptor checks with the new fixed role names; never call CLOSED main.
    base.unit, base.launcher = unit, launcher
    role, credential_path = base.role_identity(__file__)
    owner = base.UIDS[role]
    coordinator = role == 'coordinator'
    invocation = os.environ['INVOCATION_ID']
    pid = os.getpid()
    deadline = time.monotonic() + 45
    require(base.service_identity(unit(role), pid, deadline) == invocation)
    with ExitStack() as stack:
        def opened(path, flags):
            fd = os.open(path, flags)
            stack.callback(os.close, fd)
            return fd

        credentials = opened(credential_path, base.DIR)

        def read(name):
            return base.raw_file(credentials, name, owner, 0o400, 65536)

        raw = read('activation-pair')
        pair_sha = digest(raw)
        require(base.canonical(read('activation-pin')) ==
                dict(protocol='POSTA_ACTIVATED_E2_PIN_V1', pairSha256=pair_sha))
        pair = base.canonical(raw)
        require(pair['protocol'] == 'POSTA_ACTIVATED_E2_PAIR_V1' and pair['helpers'] == helper_pins()
                and set(pair['roles']) == set(base.UIDS) and base.digest(pair['generation']))
        bound = pair['roles'][role]
        unit_path = base.UNIT_ROOT / unit(role)
        require(bound['unit'] == unit(role) and bound['launcherSha256'] == digest(launcher(role).read_bytes())
                and bound['unitSha256'] == digest(unit_path.read_bytes()))
        release = load(HELPERS[1])
        peer = load(HELPERS[2])
        release.SELECTION = base.selection_name(role)
        if not coordinator:
            release.FIXTURE_RELEASE_PROTOCOL = 'POSTA_APPLICATION_RELEASE_FIXTURE_V1'
            release.FIXTURE_SELECTION_PROTOCOL = 'POSTA_APPLICATION_RELEASE_SELECTION_FIXTURE_V1'
        selection = read(release.SELECTION)
        require(digest(selection) == bound['selectionSha256'] and
                base.canonical(selection)['manifestSha256'] == bound['manifestSha256'])
        root = base.RELEASES / ('activated-e2-' + role)
        releases = release._open_absolute_directory(str(root), (0,), (0o555,))
        stack.callback(os.close, releases)
        overrides = tuple(str(base.UNIT_ROOT / name) for name in
                          ('service.d','posta-.service.d','posta-activated-.service.d',
                           'posta-activated-e2-.service.d',unit(role)+'.d'))
        contract = release.prepare_release_contract(
            credentials, releases, opened(launcher(role), base.FILE), opened('/proc/self/exe', os.O_RDONLY),
            opened(unit_path, base.FILE), releases_root=str(root), fixture_only=True,
            launcher_path=str(launcher(role)), python_path='/proc/self/exe', unit_path=str(unit_path),
            override_paths=overrides)
        stack.callback(release.close_release_contract, contract)
        require(contract['release_name'] == 'sha256-' + bound['manifestSha256'] and
                os.pread(contract['selection_fd'], 4097, 0) == selection)
        loader = release._loader_data_url(contract)
        if coordinator:
            inputs = read('activation-input')
            require(digest(inputs) == pair['inputSha256'])
            data = base.canonical(inputs)
            require(data['sha256'] == pair['projectionSha256'] == digest(data['projection'].encode('ascii')))
            target, snapshot = original_slots(data)
        domain, remote, remote_start = base.connect(role, pair_sha, peer, stack, deadline, 24 if coordinator else None)
        domain_identity = base.stamp(os.fstat(domain.fileno()))

        def ensure_peer():
            require(not select.select([remote[0]], [], [], 0)[0] and
                    base.stamp(os.fstat(domain.fileno())) == domain_identity and base.starttime(remote[1]) == remote_start)

        env = dict(PATH='/usr/bin:/bin', LC_ALL='C', NODE_ENV='production', INVOCATION_ID=invocation,
                   POSTA_INTAKE_ROLE=role, SYSTEMD_EXEC_PID=str(pid), POSTA_CLOSED_E2_PAIR_SHA256=pair_sha,
                   POSTA_CLOSED_E2_PEER_PID=str(remote[1]), POSTA_CLOSED_E2_PEER_STARTTIME=remote_start,
                   POSTA_CLOSED_E2_PEER_INVOCATION=remote[3])
        fds = {7: domain.fileno(), **{slot: contract['artifact_fds'][path] for slot, path in base.ARTIFACTS.items()}}
        if coordinator:
            runner, streams, public, verify, handoff = activate(
                data, target, snapshot, base, stack, pair_sha, invocation, ensure_peer)
            public['manifestSha256'] = bound['manifestSha256']
            public['selection'].update(generation=pair['generation'], manifestSha256=bound['manifestSha256'])
            if 'inspection' in pair:
                require(pair['inspection']['tenantId'] == snapshot['target']['identity']['tenantId'] and
                        pair['inspection']['head'] == snapshot['target']['head'] and
                        pair['inspection']['sha256'] == snapshot['target']['file']['sha256'])
                public['selection']['inspection'] = pair['inspection']
            env['POSTA_NATIVE_RECEIPT_TEST'] = json.dumps(public, separators=(',', ':'))
            fds.update({4:4, 9:9, 23:handoff, 24:24})
            fds.update({slot: handle.fileno() for slot, handle in zip((3,6,8,10), streams)})
        release.revalidate_release_contract(contract, credentials, releases)
        require(read('activation-pair') == raw and helper_pins() == pair['helpers']
                and base.service_identity(unit(role), pid, deadline) == invocation)
        peer.check_pinned_peer(remote, deadline)
        if coordinator:
            verify()
        copies = {slot:fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 64) for slot, fd in fds.items()}
        for slot, fd in copies.items():
            os.dup2(fd, slot, inheritable=True)
        keep = {0, 1, 2, *fds}
        for fd in map(int, os.listdir('/proc/self/fd')):
            if fd not in keep and os.path.lexists(f'/proc/self/fd/{fd}'):
                os.close(fd)
        stdout = '/run/posta-closed-e2-service-authority/activated-' + role + '-result.jsonl'
        base.check_writable_resources(keep, stdout)
        if coordinator:
            runner.restrict(target)
            base.check_writable_resources(keep, stdout)
        runtime = '/proc/self/fd/19'
        access = ('/proc/self/stat', *('/proc/self/fdinfo/' + str(fd) for fd in (3, 4, 6, 7, 9, 23, 24))) if coordinator else ()
        if coordinator and 'inspection' in pair:
            access += ('/proc/self/fd/4',)
        os.execve(runtime, (runtime, '--no-addons','--permission','--allow-worker',
                           '--disable-warning=ExperimentalWarning','--allow-fs-read=/proc/self/fd/20',
                           '--allow-fs-read=/proc/self/fd/22', *('--allow-fs-read='+path for path in access),
                           '--experimental-loader='+loader,'--import=posta:intake-bootstrap',
                           '--input-type=module',"--eval=import 'posta:intake-entry';"), env)


if __name__ == '__main__':
    main()
