#!/usr/bin/env python3
"""Private systemd proof of the first ingress-proof patch (refusal only).

Runs in a disposable container (--network none, private cgroup namespace,
read-only checkout). The bootstrap needs UID 0 inside that container; the
container itself is the privilege boundary. Real pieces: systemd PID 1, the
bootstrap, ledger, preauthorization V1/V2, ingress proof module, FD32 broker
class and peer attestation. Fixture pieces: MAIN checkpoint material, role
profile, a peer that reports MAIN as CONFIRMED, and a local witness with its
own UID and Ed25519 key. It proves ordering and refusal, not custody.
The previous release is the pinned commit below, before this patch.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[2]
IMAGE = 'posta-systemd-fixture:20261202'
PREVIOUS_COMMIT = '181400af52568c2cd56be5515fac70ce5b02e5d1'
LIB = '/opt/posta-supervisor/lib/'
SUPERVISOR_ENTRY = LIB + 'posta-supervisor-operational-v2.py'
PEER_ENTRY = LIB + 'posta-main-checkpoint-preauthorize.py'
MANIFEST = LIB + 'fixture-manifest.json'
SUPERVISOR = 'posta-coordinator-supervisor.service'
PEER = 'posta-main-checkpoint-preauthorize.service'
WITNESS = 'posta-fixture-witness.service'
RECEIVER_SOCKET = 'posta-receiver.socket'
LEDGER_DIR = Path('/var/lib/posta-supervisor')
WITNESS_STATE = Path('/var/lib/posta-fixture-witness/state.json')
FLAGS = Path('/run/posta-fixture')
EVIDENCE = FLAGS / 'evidence.jsonl'
PAIR_SOCKET = '/run/posta-supervisor/ingress-pair.sock'
PUBLIC_SOCKET = '/run/posta-public-intake/http.sock'
INSTALLATION = 'installation-fixture'
MAIN_DEV, MAIN_INO = '64768', '131074'
CURRENT_MODULES = ('posta-supervisor-bootstrap.py', 'posta_generation_ledger.py',
                   'posta_main_checkpoint_preauthorization.py', 'posta_supervisor_ingress_pair.py',
                   'posta_ingress_proof.py')
PREVIOUS_MODULES = CURRENT_MODULES[:-1]
DUMMY_SERVICES = ('posta-authority-v2-dispatch.service', 'posta-authority-egress-v2-main-guard.service',
                  'posta-authority-egress-v2-dlq-guard.service', 'posta-witness-observe.service',
                  'posta-witness-egress-main.service', 'posta-witness-egress-dlq.service')
DUMMY_SOCKETS = ('posta-authority-v2-dispatch.socket', 'posta-witness-observe.socket',
                 'posta-witness-egress-main.socket', 'posta-witness-egress-dlq.socket')


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def run(arguments, **options):
    options.setdefault('check', True)
    options.setdefault('capture_output', True)
    options.setdefault('text', True)
    options.setdefault('timeout', 60)
    return subprocess.run(arguments, **options)


# ---------------------------------------------------------------- container setup

def write(path, data, mode=0o444):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data if isinstance(data, bytes) else data.encode('ascii'))
    os.chmod(path, mode)


def setup():
    if sys.platform != 'linux' or os.geteuid() != 0 or os.environ.get('POSTA_INGRESS_PROOF_FIXTURE') != '1' or not Path('/.dockerenv').exists():
        raise RuntimeError('isolated fixture only')
    for user in ('posta-authority-v2-dispatch', 'posta-fixture-witness'):
        run(['useradd', '--system', '--no-create-home', '--user-group', '--shell', '/usr/sbin/nologin', user])
    run(['groupadd', '--system', 'posta-ingress'])
    for name in CURRENT_MODULES:
        write(LIB + 'current/' + name, (Path('/workspace/scripts') / name).read_bytes())
    for name in PREVIOUS_MODULES:
        write(LIB + 'previous/' + name, (Path('/previous') / name).read_bytes())
    write(SUPERVISOR_ENTRY, Path('/workspace/tests/linux/ingress-proof-fixture-supervisor.py').read_bytes(), 0o555)
    write(PEER_ENTRY, Path('/workspace/tests/linux/ingress-proof-fixture-peer.py').read_bytes(), 0o555)
    write('/opt/posta-fixture-witness/witness.py', Path('/workspace/tests/linux/ingress-proof-fixture-witness.py').read_bytes())
    write('/opt/posta-fixture-witness/posta_ingress_proof.py', Path('/workspace/scripts/posta_ingress_proof.py').read_bytes())
    units = Path('/etc/systemd/system')
    supervisor = (Path('/workspace/infra/aws/candidates/operational-v2') / SUPERVISOR).read_text(encoding='ascii')
    marker = 'ReadWritePaths=-/var/lib/posta-supervisor\n'
    if supervisor.count(marker) != 1:
        raise RuntimeError('supervisor candidate changed')
    # Fixture-only evidence path; the unit is otherwise the reviewed candidate.
    write(units / SUPERVISOR, supervisor.replace(marker, marker + 'ReadWritePaths=/run/posta-fixture\n'), 0o644)
    shutil.copyfile('/workspace/infra/aws/candidates/operational-v2/' + PEER, units / PEER)
    os.chmod(units / PEER, 0o644)
    write(units / 'system-posta.slice', '[Unit]\nDescription=Fixture Posta generation slice\n', 0o644)
    write(units / WITNESS, '[Unit]\nDescription=Fixture ingress witness, separate UID\n[Service]\nType=simple\n'
          'User=posta-fixture-witness\nGroup=posta-fixture-witness\n'
          'ExecStart=/usr/bin/python3 -I -B /opt/posta-fixture-witness/witness.py\nRestart=no\n'
          'RuntimeDirectory=posta-fixture-witness\nRuntimeDirectoryMode=0755\nRuntimeDirectoryPreserve=yes\n'
          'StateDirectory=posta-fixture-witness\nStateDirectoryMode=0700\n', 0o644)
    # Same listen path as the candidate socket, without BindsTo so a test can
    # leave the previous public socket active while the supervisor is down.
    write(units / RECEIVER_SOCKET, '[Unit]\nDescription=Fixture public intake socket\n[Socket]\n'
          'ListenStream=' + PUBLIC_SOCKET + '\nSocketMode=0600\nDirectoryMode=0711\nRemoveOnStop=yes\n', 0o644)
    write(units / 'posta-receiver.service', '[Service]\nType=simple\nExecStart=/bin/sleep infinity\nRestart=no\n', 0o644)
    for unit in DUMMY_SERVICES:
        write(units / unit, '[Service]\nType=oneshot\nExecStart=/bin/true\n', 0o644)
    for unit in DUMMY_SOCKETS:
        write(units / unit, '[Socket]\nListenStream=/run/fixture-' + unit + '\n', 0o644)
    Path('/etc/posta-fixture').mkdir(mode=0o755)
    os.execv('/sbin/init', ('/sbin/init',))


# ---------------------------------------------------------------- in-container driver

def load(name, path):
    import importlib.util
    specification = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(module)
    return module


class Driver:
    def __init__(self):
        self.ledger = load('driver_ledger', LIB + 'current/posta_generation_ledger.py')
        self.proof = load('driver_proof', LIB + 'current/posta_ingress_proof.py')
        self.boot = Path('/proc/sys/kernel/random/boot_id').read_text(encoding='ascii').strip()
        self.results = {}

    # ---- ledger and witness state
    def snapshot(self):
        return {item.name: item.read_bytes() for item in sorted(LEDGER_DIR.iterdir())}

    def restore(self, snapshot):
        for item in LEDGER_DIR.iterdir():
            item.unlink()
        for name, raw in snapshot.items():
            fd = os.open(LEDGER_DIR / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                os.write(fd, raw)
                os.fsync(fd)
            finally:
                os.close(fd)

    def claims(self):
        return sorted(item.name for item in LEDGER_DIR.glob('recovery-*.claim.json'))

    def tip(self):
        return self.ledger.inspect_succession_predecessor()['predecessorSha256']

    def witness_state(self, state, record, revision=7):
        WITNESS_STATE.write_text(json.dumps({'state': state, 'record': record, 'revision': revision}, sort_keys=True))
        shutil.chown(WITNESS_STATE, 'posta-fixture-witness', 'posta-fixture-witness')

    def witness_record(self):
        return json.loads(WITNESS_STATE.read_text())

    def seal(self, tip, *, previous=None, local=None, position='0'):
        local = local or str(uuid.uuid4())
        genesis = self.proof.genesis_digest(INSTALLATION, local)
        record = {'protocol': self.proof.PROTOCOL, 'kind': 'seal', 'installationId': INSTALLATION,
                  'generationId': 'gen-sealed', 'epochId': 'epoch-sealed', 'localGeneration': local, 'bootId': self.boot,
                  'supervisorInvocationId': 'b' * 32, 'releaseSha256': 'b' * 64, 'coordinatorInvocationId': None,
                  'ledgerTipSha256': tip, 'mainDev': MAIN_DEV, 'mainIno': MAIN_INO, 'spoolDev': None, 'spoolIno': None,
                  'noticeTerminal': {'position': position, 'digest': genesis},
                  'captureTerminal': {'position': position, 'digest': genesis},
                  'coverage': 'complete', 'pending': False, 'receiverSocket': 'inactive',
                  'previousRecordSha256': previous}
        return self.proof.validate_record(record)

    def recover(self):
        """Fixture operator recovery: a reconciled recovery claim, never a seal."""
        tip = self.tip()
        claim = next(json.loads(raw) for raw in ((LEDGER_DIR / name).read_bytes() for name in self.claims())
                     if sha(raw) == tip)
        request = {key: claim['request'][key] for key in self.ledger._RECOVERY_REQUEST_FIELDS}
        request.update(protocol='POSTA_SUPERVISOR_RECOVERY_REQUEST_V1', requestId=str(uuid.uuid4()), predecessorSha256=tip)
        pin = self.ledger.claim_recovery(self.ledger._canonical(request), str(uuid.uuid4()), uuid.uuid4().hex, self.boot)
        try:
            pin.record_result('reconcile-committed', 'reconciled')
            return pin.claim_sha256
        finally:
            pin.close()

    # ---- systemd
    def systemctl(self, *arguments, check=True):
        return run(['systemctl', *arguments], check=check)

    def state(self, unit):
        return self.systemctl('show', '--value', '--property=ActiveState', unit).stdout.strip()

    def start_witness(self):
        import socket
        self.systemctl('start', WITNESS)
        for _ in range(200):
            try:
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
                    probe.connect('/run/posta-fixture-witness/witness.sock')
                    probe.sendall(b'{}\n')
                    if b'error' in probe.recv(4096):
                        return Path('/run/posta-fixture-witness/public.b64').read_text().strip()
            except OSError:
                pass
            time.sleep(.05)
        raise RuntimeError('witness unavailable')

    def run_supervisor(self, name, variant, *, expect):
        Path('/etc/posta-fixture/variant').write_text(variant + '\n')
        EVIDENCE.write_text('')
        before = self.claims()
        marker_before = sorted(item.name for item in LEDGER_DIR.glob('*.ingress.json'))
        self.systemctl('reset-failed', SUPERVISOR, PEER, check=False)
        started = time.time()
        self.systemctl('start', '--no-block', SUPERVISOR)
        deadline = time.monotonic() + 45
        state = None
        while time.monotonic() < deadline:
            state = self.state(SUPERVISOR)
            if state in ('active', 'failed') or (state == 'inactive' and EVIDENCE.read_text()):
                break
            time.sleep(.1)
        pair_live = Path(PAIR_SOCKET).exists() if state == 'active' else False
        if state == 'active':
            # Stop between watchdog cycles; a stop during the first role
            # inspection is a (pre-existing) failed stop, not a refusal.
            for _ in range(60):
                if '"watchdog"' in EVIDENCE.read_text():
                    break
                time.sleep(.05)
            time.sleep(.1)
            self.systemctl('stop', SUPERVISOR)
        events = [json.loads(line) for line in EVIDENCE.read_text().splitlines()]
        errors = [event['chain'] for event in events if event['event'] == 'error']
        journal = self.systemctl('show', '--value', '--property=InvocationID', SUPERVISOR).stdout.strip()
        for _ in range(20):
            reasons = [line.split('reason=', 1)[1] for line in run(
                ['journalctl', '--no-pager', '-o', 'cat', '_SYSTEMD_INVOCATION_ID=' + journal], check=False).stdout.splitlines()
                if 'ingress proof refused reason=' in line]
            if reasons or expect == 'ready' or variant == 'previous':
                break
            time.sleep(.1)
        result = {
            'variant': variant, 'state': state,
            'startedRealtime': started,
            'ready': any(event['event'] == 'ready' for event in events),
            'pairCreated': any(event['event'] == 'ingress-pair-create' for event in events),
            'pairLiveAtReady': pair_live,
            'claimsAdded': len(self.claims()) - len(before),
            'markersAdded': len(list(LEDGER_DIR.glob('*.ingress.json'))) - len(marker_before),
            'result': next((event['result'] for event in events if event['event'] == 'result'), None),
            'error': errors[0] if errors else None, 'reasons': reasons,
        }
        ok = (result['ready'] and result['pairCreated'] and pair_live and result['claimsAdded'] == 1 and
              result['result'] == {'stopped': True, 'admission': False, 'ack': False, 'send': False}) if expect == 'ready' else \
             (not result['ready'] and state == 'failed' and result['error'] is not None and
              (expect == 'refused-after-claim' or (result['claimsAdded'] == 0 and not result['pairCreated'])))
        result['expected'] = expect
        result['passed'] = bool(ok)
        self.results[name] = result
        if not ok:
            raise RuntimeError('case failed: ' + name + ' ' + json.dumps(result, sort_keys=True))
        return result

    def expect_reason(self, name, reason, needle=None, peer=None):
        result = self.results[name]
        text = ' '.join(result['error'] or [])
        if peer is not None:
            for _ in range(40):
                journal = run(['journalctl', '--no-pager', '-o', 'cat', '-u', PEER,
                               '--since', '@%.6f' % result['startedRealtime']], check=False).stdout
                result['peerErrors'] = [line for line in journal.splitlines() if 'Error' in line]
                if any(peer in line for line in result['peerErrors']):
                    break
                time.sleep(.1)
            else:
                raise RuntimeError('wrong peer oracle: ' + name + ' ' + json.dumps(result, sort_keys=True))
        expected = {'receiver-containment': 'receiver containment unavailable'}.get(reason, 'ingress proof refused: ' + str(reason))
        # The journal reason line and the raised error must agree.
        if (reason is not None and (reason not in result['reasons'] or expected not in text)) or (needle is not None and needle not in text):
            raise RuntimeError('wrong refusal oracle: ' + name + ' ' + json.dumps(result, sort_keys=True))
        result['oracle'] = reason or needle

    def flag(self, name, present):
        path = FLAGS / name
        if present:
            path.write_text('1')
        elif path.exists():
            path.unlink()

    def drive(self):
        FLAGS.mkdir(mode=0o755, exist_ok=True)
        LEDGER_DIR.mkdir(mode=0o700, exist_ok=True)
        self.ledger.record_generation(str(uuid.uuid4()), uuid.uuid4().hex)
        self.systemctl('start', 'system-posta.slice')
        public = self.start_witness()
        modules = {}
        for directory, names in (('current', CURRENT_MODULES), ('previous', PREVIOUS_MODULES)):
            for name in names:
                modules[directory + '/' + name] = sha(Path(LIB + directory + '/' + name).read_bytes())
        interpreter = os.path.realpath('/usr/bin/python3')
        manifest = {'interpreter': {'path': interpreter, 'sha256': sha(Path(interpreter).read_bytes())},
                    'sources': {path: sha(Path(path).read_bytes()) for path in (SUPERVISOR_ENTRY, PEER_ENTRY)},
                    'fragments': {'/etc/systemd/system/' + unit: sha(Path('/etc/systemd/system/' + unit).read_bytes())
                                  for unit in (SUPERVISOR, PEER)},
                    'ingressWitness': {'publicKeyEd25519': public}, 'modules': modules}
        self.proof.validate_witness_config(manifest['ingressWitness'])
        write(MANIFEST, json.dumps(manifest, sort_keys=True))

        genesis_only = self.snapshot()
        t0 = self.tip()
        s0 = self.seal(t0)
        self.witness_state('sealed', s0)

        # Positive control: sealed/complete fixture witness reaches READY with
        # the real FD32 broker socket; ``open`` reaches the witness first.
        self.run_supervisor('positive-sealed-witness', 'current', expect='ready')
        opened = self.witness_record()
        o1 = opened['record']
        if (opened['state'] != 'open' or o1['previousRecordSha256'] != self.proof.record_sha256(s0) or
                o1['ledgerTipSha256'] != self.tip()):
            raise RuntimeError('open did not reach the witness')
        marker_name = 'recovery-' + self.tip() + '.ingress.json'
        if (LEDGER_DIR / marker_name).read_bytes() != self.proof.canonical(o1):
            raise RuntimeError('local open marker differs')
        r1 = self.recover()
        with_marker = self.snapshot()
        without_marker = {name: raw for name, raw in with_marker.items() if name != marker_name}

        # Witness open with intact local marker: the marker cannot replace it.
        self.run_supervisor('open-with-intact-local-marker', 'current', expect='refused')
        self.expect_reason('open-with-intact-local-marker', 'witness-open')
        if (LEDGER_DIR / marker_name).read_bytes() != self.proof.canonical(o1):
            raise RuntimeError('marker changed')

        # (c) Previous release with ``open`` pending: its ledger refuses the
        # unknown chain marker before any claim.
        self.restore(with_marker)
        self.run_supervisor('c-previous-release-open-pending', 'previous', expect='refused')
        self.expect_reason('c-previous-release-open-pending', None, 'recovery chain unavailable')

        # (a) Predecessor stopped before the first byte, local marker lost.
        self.restore(without_marker)
        self.run_supervisor('a-stopped-before-first-byte', 'current', expect='refused')
        self.expect_reason('a-stopped-before-first-byte', 'witness-open')
        self.restore(without_marker)
        self.run_supervisor('a-control-previous-bootstrap-reaches-ready', 'previous', expect='ready')

        # Manual seal at the witness after the reconciled recovery.
        s1 = self.seal(r1, previous=self.proof.record_sha256(o1), local=o1['localGeneration'])
        self.restore(without_marker)
        self.witness_state('sealed', s1)
        self.run_supervisor('positive-after-manual-seal', 'current', expect='ready')

        # Replayed observation: validly signed, but from the previous session.
        self.restore(without_marker)
        self.witness_state('sealed', s1)
        self.flag('replay', True)
        self.run_supervisor('replayed-observation', 'current', expect='refused')
        self.flag('replay', False)
        self.expect_reason('replayed-observation', 'observation-replay')

        # (d) Previous public receiver socket still active.
        self.restore(without_marker)
        self.witness_state('sealed', s1)
        self.systemctl('start', RECEIVER_SOCKET)
        self.run_supervisor('d-receiver-socket-active', 'current', expect='refused')
        self.expect_reason('d-receiver-socket-active', 'receiver-containment')
        if self.state(RECEIVER_SOCKET) != 'active':
            raise RuntimeError('receiver socket was not left active')
        self.run_supervisor('d-control-previous-bootstrap-reaches-ready', 'previous', expect='ready')
        self.systemctl('stop', RECEIVER_SOCKET)
        self.restore(without_marker)
        self.witness_state('sealed', s1)
        stale = run(['python3', '-c', 'import os,socket;os.makedirs("/run/posta-public-intake",exist_ok=True);'
                     's=socket.socket(socket.AF_UNIX);s.bind("' + PUBLIC_SOCKET + '")'])
        if stale.returncode or not Path(PUBLIC_SOCKET).exists():
            raise RuntimeError('stale socket fixture unavailable')
        self.run_supervisor('d-stale-public-socket-path', 'current', expect='refused')
        self.expect_reason('d-stale-public-socket-path', 'receiver-containment')
        os.unlink(PUBLIC_SOCKET)

        # (b) Ledger prefix rewind: local state restored behind the witness.
        self.restore(genesis_only)
        self.witness_state('sealed', s1)
        self.run_supervisor('b-ledger-prefix-rewind', 'current', expect='refused')
        self.expect_reason('b-ledger-prefix-rewind', 'ledger-tip-mismatch')
        self.restore(genesis_only)
        self.run_supervisor('b-control-previous-bootstrap-reaches-ready', 'previous', expect='ready')

        # Witness unavailable.
        self.restore(without_marker)
        self.witness_state('sealed', s1)
        self.systemctl('stop', WITNESS)
        self.run_supervisor('witness-unavailable', 'current', expect='refused')
        self.expect_reason('witness-unavailable', None, 'checkpoint preauthorization unavailable', peer='ConnectionRefusedError')
        if self.start_witness() != public:
            raise RuntimeError('witness key changed')

        # Signature from another key: the pinned peer rejects it.
        self.flag('wrong-key', True)
        self.run_supervisor('signature-other-key', 'current', expect='refused')
        self.flag('wrong-key', False)
        self.expect_reason('signature-other-key', None, 'checkpoint preauthorization unavailable', peer='witness signature rejected')

        # Sealed witness with a divergent local seal terminal.
        self.restore(with_marker)
        self.witness_state('sealed', s1)
        local_name = 'recovery-' + r1 + '.ingress.json'
        divergent = dict(s1, noticeTerminal=dict(s1['noticeTerminal'], position='1'),
                         captureTerminal=dict(s1['captureTerminal'], position='1'))
        self.restore({**with_marker, local_name: self.proof.canonical(self.proof.validate_record(divergent))})
        self.run_supervisor('sealed-divergent-local-terminal', 'current', expect='refused')
        self.expect_reason('sealed-divergent-local-terminal', 'local-terminal-divergent')
        self.restore({**with_marker, local_name: self.proof.canonical(s1)})
        self.witness_state('sealed', s1)
        self.run_supervisor('positive-matching-local-seal', 'current', expect='ready')

        # Receiver socket started between the claim and READY.
        self.restore(without_marker)
        self.witness_state('sealed', s1)
        self.flag('start-receiver-after-claim', True)
        self.run_supervisor('socket-started-between-claim-and-ready', 'current', expect='refused-after-claim')
        self.flag('start-receiver-after-claim', False)
        self.expect_reason('socket-started-between-claim-and-ready', 'receiver-containment')
        race = self.results['socket-started-between-claim-and-ready']
        if race['claimsAdded'] != 1 or race['pairCreated'] or self.witness_record()['state'] != 'open':
            raise RuntimeError('race case did not stop between claim and pair')
        if self.state(RECEIVER_SOCKET) == 'active' or Path(PUBLIC_SOCKET).exists():
            raise RuntimeError('receiver socket survived supervisor cleanup')
        return {'previousCommit': PREVIOUS_COMMIT, 'cases': self.results,
                'totals': {'cases': len(self.results), 'passed': sum(1 for value in self.results.values() if value['passed'])},
                'network': 'none', 'admission': False, 'ack': False, 'send': False}


# ---------------------------------------------------------------- host side

def outer():
    name = 'posta-ingress-proof-' + uuid.uuid4().hex
    previous = Path(tempfile.mkdtemp(prefix='posta-ingress-proof-previous-'))

    def docker(arguments, **options):
        return subprocess.run(['docker', *arguments], capture_output=True, text=True,
                              timeout=options.pop('timeout', 60), **options)

    try:
        for module in PREVIOUS_MODULES:
            raw = subprocess.run(['git', '-C', str(ROOT), 'show', PREVIOUS_COMMIT + ':scripts/' + module],
                                 capture_output=True, check=True).stdout
            (previous / module).write_bytes(raw)
        start = docker(['run', '-d', '--name', name, '--network', 'none', '--cgroupns', 'private',
                        '--cap-add', 'SYS_ADMIN', '--cap-add', 'SYS_PTRACE', '--security-opt', 'seccomp=unconfined',
                        '--pids-limit', '256', '--stop-signal', 'SIGRTMIN+3',
                        '--tmpfs', '/run:rw,nosuid,nodev,mode=755', '--tmpfs', '/tmp:rw,nosuid,nodev,mode=1777',
                        '-e', 'POSTA_INGRESS_PROOF_FIXTURE=1',
                        '--mount', f'type=bind,src={ROOT},dst=/workspace,readonly',
                        '--mount', f'type=bind,src={previous},dst=/previous,readonly',
                        '--entrypoint', '/bin/sh', IMAGE, '-c',
                        'mount -o remount,rw /sys/fs/cgroup && exec /usr/bin/python3 -I -B '
                        '/workspace/tests/linux/run-ingress-proof-systemd-fixture.py --setup'], check=True)
        if not start.stdout.strip():
            raise RuntimeError('container unavailable')
        for _ in range(80):
            ready = docker(['exec', name, 'systemctl', 'is-system-running'])
            if ready.stdout.strip() in ('running', 'degraded'):
                break
            time.sleep(.25)
        else:
            raise RuntimeError('systemd unavailable')
        result = docker(['exec', name, '/usr/bin/python3', '-I', '-B',
                         '/workspace/tests/linux/run-ingress-proof-systemd-fixture.py', '--drive'], timeout=900)
        sys.stdout.write(result.stdout)
        if result.returncode:
            sys.stderr.write(result.stderr[-6000:])
            raise RuntimeError('ingress proof fixture failed')
    finally:
        journal = docker(['exec', name, 'journalctl', '-u', SUPERVISOR, '-u', PEER, '-u', WITNESS,
                          '--no-pager', '-o', 'short-monotonic'])
        Path(tempfile.gettempdir(), 'posta-ingress-proof-systemd-journal.log').write_text(journal.stdout + journal.stderr)
        docker(['rm', '-f', name], timeout=30)
        shutil.rmtree(previous, ignore_errors=True)


if __name__ == '__main__':
    if sys.argv[1:] == ['--setup']:
        setup()
    elif sys.argv[1:] == ['--drive']:
        if sys.platform != 'linux' or os.geteuid() != 0 or os.environ.get('POSTA_INGRESS_PROOF_FIXTURE') != '1':
            raise SystemExit('isolated fixture only')
        print(json.dumps(Driver().drive(), sort_keys=True, indent=1))
    elif sys.argv[1:] == []:
        outer()
    else:
        raise SystemExit(1)
