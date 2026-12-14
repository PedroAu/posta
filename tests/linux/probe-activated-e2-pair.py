"""Root-side bootstrap and verification in a private systemd/Linux namespace."""
from contextlib import ExitStack
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time


ROOT = Path('/workspace')


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / name)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


service = load('tests/linux/probe-operational-closed-e2-service-preopen.py')
profile = load('scripts/posta-activated-e2-systemd-fixture.py')
base = load('scripts/posta-closed-e2-pair-openat-fixture.py')
observer = load('tests/linux/verify-activated-e2-pair.py')
encode, run, require = service.encode, service.run, service.require
AUTH = service.AUTH
base.unit = profile.unit


def produce():
    with ExitStack() as owned:
        donor, pipe, _ = owned.enter_context(service.produce())
        record = service.read_wire(pipe)
        source = os.open(record['donor']['path'], base.FILE)
        owned.callback(os.close, source)
        config = service.config_descriptor(owned, record)
        read, write = os.pipe()
        incoming = owned.enter_context(os.fdopen(read, 'rb'))
        output = owned.enter_context(tempfile.TemporaryFile())
        env = dict(os.environ, POSTA_NATIVE_F1A_TEST='1', POSTA_ACTIVATED_PAIR_FD=str(write),
                   POSTA_TEST_SERVICE_0018_SOURCE_FD=str(source), POSTA_TEST_SERVICE_0018_CONFIG_FD=str(config))
        child = subprocess.Popen(['/usr/bin/setpriv','--reuid=23101','--regid=23101','--clear-groups',
                                  '--no-new-privs','/fixture-deps/node','--experimental-test-isolation=none','--test',
                                  '--test-name-pattern=^stage native F1a systemd pair',
                                  str(ROOT / 'tests/main-checkpoint-receipt-migration-materializer.test.mjs')],
                                 cwd=ROOT, stdin=subprocess.PIPE, stdout=output, stderr=output, env=env,
                                 pass_fds=(write, source, config))
        os.close(write)
        try:
            inputs = service.read_wire(incoming)
            child.communicate(b'\n', timeout=10)
            require(child.returncode == 0, 'preparer failed')
        except BaseException:
            if child.poll() is None:
                child.kill()
                child.wait()
            output.seek(0)
            print(output.read(1800).decode(errors='replace'), file=sys.stderr)
            raise
        donor.communicate(b'\n', timeout=15)
        require(donor.returncode == 0, 'donor recheck failed')
    snapshot = json.loads(inputs['projection'])
    require(snapshot['source']['file']['sha256'] == record['donor']['sha256']
            and snapshot['source']['head'] == record['oldHead']
            and snapshot['target']['head'] == inputs['operation']['predecessor']
            and inputs['sha256'] == base.sha(inputs['projection'].encode('ascii')), 'invalid fixture lineage')
    return inputs, snapshot


def stage(inputs, stale, inspection, *, revision_plan=None):
    revision = revision_plan is not None
    if revision:
        require(not stale and not inspection and inputs is None, 'separate V4 test fixture required')
    base.DOMAIN.mkdir(mode=0o750)
    os.chown(base.DOMAIN, service.ID, base.GROUP)
    base.DOMAIN.chmod(0o2750)
    authority = Path(profile.ORACLE).parent
    authority.mkdir(mode=0o755)
    roles = {}
    for role in base.UIDS:
        unit = profile.unit(role)
        if revision and role == 'coordinator':
            raw = (ROOT / 'tests/fixtures/systemd/posta-revision-v4-fixture.service').read_bytes()
            script = (ROOT / 'tests/linux/selected-revision-v4-coordinator.py').read_bytes()
            service.protected_file(profile.launcher(role), script, 0o555)
            service.protected_file(base.UNIT_ROOT / unit, raw, 0o644)
            roles[role] = dict(unit=unit, launcherSha256=base.sha(script), unitSha256=base.sha(raw),
                               testSha256=observer.digest(ROOT / 'tests/main-checkpoint-receipt-migration-materializer.test.mjs'),
                               nodeSha256=observer.digest('/fixture-deps/node'))
            continue
        raw = (ROOT / 'tests/fixtures/systemd' / unit).read_bytes()
        script = (ROOT / 'scripts/posta-activated-e2-systemd-fixture.py').read_bytes() + b'\n# ' + role.encode() + b'\n'
        if role == 'coordinator' and stale:
            # Only the disposable launcher copy changes. The real supervisor still reads the original generation.
            pattern = b"generation=pair['generation']"
            require(script.count(pattern) == 1, 'generation injection target changed')
            script = script.replace(pattern, b"generation='0' * 64")
        service.protected_file(profile.launcher(role), script, 0o555)
        service.protected_file(base.UNIT_ROOT / unit, raw, 0o644)
        result = run(service.PYTHON, '-I', '-B', str(ROOT / 'tests/linux/package-closed-e2-node-fixture.py'),
                     '--revision' if revision else '--inspection' if inspection else '--activated', role, check=False)
        require(result.returncode == 0, 'failed to package ' + role + ': ' + result.stderr[-1500:])
        selection = json.loads(result.stdout)
        roles[role] = dict(unit=unit, launcher=str(profile.launcher(role)), launcherSha256=base.sha(script),
                           unitSha256=base.sha(raw), selectionSha256=base.sha(selection['selection'].encode('ascii')),
                           manifestSha256=selection['manifestSha256'])
    declaration = dict(protocol='POSTA_ACTIVATED_E2_PAIR_V1', generation=secrets.token_hex(32),
                       roles=roles, helpers=profile.helper_pins())
    if revision:
        declaration.update(revisionFixture=True, plan=revision_plan,
                           sourceSha256=observer.digest(AUTH / 'revision-source.json'))
    else:
        data = encode(inputs)
        service.protected_file(AUTH / 'activation-input.json', data, 0o400)
        declaration.update(projectionSha256=inputs['sha256'], inputSha256=base.sha(data))
    if inspection:
        snapshot = json.loads(inputs['projection'])
        declaration['inspection'] = dict(ownerEmail='owner@example.invalid', actor='actor', tenantId='tenant',
                                         head=snapshot['target']['head'], sha256=snapshot['target']['file']['sha256'])
    pair = encode(declaration)
    sha = base.sha(pair)
    for role in base.UIDS:
        service.protected_file(AUTH / ('activated-'+role+'.json'), pair, 0o400)
        service.protected_file(AUTH / ('activated-'+role+'-pin.json'),
                               encode(dict(protocol='POSTA_ACTIVATED_E2_PIN_V1',pairSha256=sha)), 0o400)
    run('systemctl','daemon-reload')
    return declaration, sha


def events(role):
    path = AUTH / ('activated-'+role+'-result.jsonl')
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_bytes().splitlines(keepends=True) if line.endswith(b'\n')]


def lease_free(path):
    with path.open('rb') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)


def main():
    require(sys.argv[1:] in ([], ['--authority-exit'], ['--stale-generation'], ['--inspection']) and os.geteuid() == 0
            and Path('/.dockerenv').is_file()
            and Path('/proc/1/comm').read_text().strip() == 'systemd', 'private systemd fixture required')
    service.setup()
    inspection = sys.argv[1:] == ['--inspection']
    if inspection:
        os.environ['POSTA_TEST_SELECTED_INSPECTION'] = '1'
    inputs, snapshot = produce()
    main_path = Path(snapshot['target']['file']['path'])
    directory = Path(str(main_path.parent) + '.activation')
    lease_free(directory / 'lease')
    stale = sys.argv[1:] == ['--stale-generation']
    declaration, pair_sha = stage(inputs, stale, inspection)
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as server:
        server.bind(profile.ORACLE)
        os.chmod(profile.ORACLE, 0o600)
        os.chown(profile.ORACLE, service.ID, service.ID)
        server.listen(1)
        server.settimeout(12)
        try:
            run('systemctl','start',profile.unit('coordinator'),profile.unit('application'))
            with server.accept()[0] as connection:
                pid, uid, gid = base.peer_credentials(connection)
                deadline = time.monotonic()+20
                invocation = base.service_identity(profile.unit('coordinator'), pid, deadline)
                require((uid,gid) == (service.ID,service.ID), 'wrong coordinator credentials')
                connection.settimeout(8)
                challenges = set()
                for op in ('observeHead','observeFinalization'):
                    request = json.loads(connection.recv(4096))
                    challenge = request['challenge']
                    require(len(challenge) == 32 and challenge not in challenges and
                            request == dict(op=op, challenge=challenge, instance=inputs['operation']['instance'],
                                            invocation=invocation, pairSha256=pair_sha,
                                            handoverSha256=snapshot['handoverSha256'])
                            and base.service_identity(profile.unit('coordinator'), pid, deadline) == invocation
                            and base.sha((directory/'activate-intent.json').read_bytes()) == inputs['intentSha256']
                            and not (directory/'activate-terminal.json').exists(), 'activation observation failed')
                    challenges.add(challenge)
                    connection.sendall(encode(dict(**request,remoteState='CONFIRMED',head=snapshot['target']['head'])))
            deadline = time.monotonic()+23
            if stale:
                unit = profile.unit('coordinator')
                while run('systemctl', 'is-active', unit, check=False).stdout.strip() != 'failed':
                    require(time.monotonic() < deadline, 'stale coordinator survived')
                    time.sleep(.1)
                journal = run('journalctl', '--no-pager', '-o', 'cat', '-u', unit)
                require(journal.stdout.splitlines().count('POSTA_SELECTED_SNAPSHOT_IDENTITY_REFUSED') == 1
                        and not any(e.get('protocol') in ('POSTA_ACTIVE_E2_HELLO_V1', 'POSTA_CLOSED_E2_FD7_DENIAL_V1')
                                    for e in events('coordinator')), 'stale generation was not explicitly refused')
                result = dict(fixtureOnly=True, staleGenerationRefused=True, activeHello=False,
                              scopeAvailable=False, send=False)
            else:
                while not any(e.get('protocol') == 'POSTA_ACTIVE_E2_HELLO_V1' for e in events('coordinator')):
                    require(time.monotonic() < deadline, 'active hello timed out')
                    time.sleep(.1)
                result = observer.verify(declaration, pair_sha, snapshot, events,
                                         revoke=sys.argv[1:] == ['--authority-exit'], inspection=inspection)
                if inspection:
                    verify = load('tests/linux/verify-selected-inspection.py').verify
                    args = result.pop('pid'), result.pop('origin'), inputs['inspectionRevision']
                    result['http'] = verify(*args)
                    observer.revoke_fixture(result.pop('coordinator'), pair_sha, events)
                    result['http'].update(verify(*args, revoked=True))
                    log = run('journalctl', '--no-pager', '-o', 'cat', '-u', profile.unit('coordinator'))
                    observed = log.stdout.splitlines().count('POSTA_SELECTED_INSPECTION_OBSERVED')
                    require(observed == 4, 'expected two HTTP reads, one CLI read and one scoped miss')
                    result['signedReadObservations'] = observed
            require(base.sha((directory/'activate-terminal.json').read_bytes()) ==
                    inputs['operation']['binding']['bindingSha256'], 'unexpected terminal')
        except BaseException:
            for role in base.UIDS:
                journal = run('journalctl','--no-pager','-u',profile.unit(role),'-n','18',check=False)
                print('\n'.join(line[:200] for line in journal.stdout.splitlines()),file=sys.stderr)
            raise
        finally:
            run('systemctl','stop', *(profile.unit(role) for role in base.UIDS),check=False)
    lease_free(directory / 'lease')
    for record in (snapshot['target']['file'], snapshot['source']['file'], inputs['backup']):
        original = Path(record['path'])
        require(base.sha(original.read_bytes()) == record['sha256']
                and (str(original.stat().st_dev), str(original.stat().st_ino)) == (record['dev'], record['ino'])
                and all(not Path(str(original)+suffix).exists() for suffix in ('-wal','-shm','-journal')),
                'unexpected database change')
    print(json.dumps(dict(proof=result, protocol=declaration['protocol'], pairSha256=pair_sha,
                          preparationsExited=True, syntheticObservations=2, terminalMatched=True,
                          leaseReleased=True, unchangedDatabase=True, sourceAndBackupPreserved=True,
                          awsUsed=False, sendPermitted=False)))


if __name__ == '__main__':
    main()
