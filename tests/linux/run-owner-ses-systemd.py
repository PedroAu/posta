#!/usr/bin/env python3
"""Run the real owner SES unit against a synthetic coordinator under PID 1 systemd.

Run with the preloaded fixture and Node images and the checkout's esbuild:
    python3 -I -B tests/linux/run-owner-ses-systemd.py
"""
from pathlib import Path
import json
import os
import pwd
import subprocess
import sys
import tempfile
import time
import uuid

import importlib.util


HERE = Path(__file__).resolve()
SPEC = importlib.util.spec_from_file_location('owner_ses_channel_fixture', HERE.with_name('run-owner-ses-launcher-channel.py'))
FIXTURE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(FIXTURE)

IMAGE = 'posta-systemd-fixture:20261202'
IMAGE_ID = 'sha256:2112f316cbc398294094df1850c75d4b70a0c50f4fb9a4b495f7a2c521b42d29'
NODE_IMAGE = 'node:22.23.5-bookworm'
SUPERVISOR = 'posta-coordinator-supervisor.service'
UNITS = Path('/etc/systemd/system')
SOURCE_CREDENTIALS = Path('/etc/posta/intake')
COORDINATOR_USER = 'posta-intake-coordinator'
SENDER_USER = 'posta-owner-ses'
COMMON_GROUP = 'posta-owner-ses-peer'
CREDENTIAL_FILES = {
    'posta-owner-ses-release-selection': 'posta-owner-ses-release-selection.json',
    'posta-owner-ses-config': 'posta-owner-ses-config.json',
    'posta-owner-ses-config-sha256': 'posta-owner-ses-config-sha256',
    'posta-owner-ses-credentials': 'posta-owner-ses-credentials.json',
    'posta-intake-peer-sha256': 'posta-intake-peer-sha256',
    'posta-owner-ses-peer-sha256': 'posta-owner-ses-peer-sha256',
    'posta-coordinator-launcher-sha256': 'posta-coordinator-launcher-sha256',
}

COORDINATOR_UNIT = f'''[Unit]
Description=Offline owner test coordinator fixture
BindsTo={SUPERVISOR}
After={SUPERVISOR}

[Service]
Type=simple
Slice=system-posta.slice
User={COORDINATOR_USER}
Group={COORDINATOR_USER}
SupplementaryGroups={COMMON_GROUP}
RuntimeDirectory=posta-owner-ses-peer
RuntimeDirectoryMode=0750
Environment=POSTA_INTAKE_ROLE=coordinator NODE_ENV=production
LoadCredential=posta-owner-ses-config:{SOURCE_CREDENTIALS}/posta-owner-ses-config.json
LoadCredential=posta-owner-ses-config-sha256:{SOURCE_CREDENTIALS}/posta-owner-ses-config-sha256
WorkingDirectory=/posta
ExecStart=/usr/bin/python3 -I -B /posta/tests/linux/{HERE.name} --coordinator
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
ProtectSystem=strict
Restart=no
'''
SUPERVISOR_UNIT = '''[Unit]
Description=Offline owner test supervisor placeholder
[Service]
Type=simple
ExecStart=/bin/sleep infinity
NoNewPrivileges=yes
CapabilityBoundingSet=
Restart=no
'''


def run(arguments, **options):
    return subprocess.run(arguments, check=True, timeout=20, **options)


def coordinator():
    FIXTURE.require(Path('/.dockerenv').is_file()
                    and Path('/proc/1/comm').read_text().strip() == 'systemd'
                    and os.getresuid() == (FIXTURE.COORDINATOR_UID,) * 3,
                    'requires the isolated systemd coordinator')
    try:
        with (Path('/run/credentials') / FIXTURE.SENDER / 'posta-owner-ses-credentials').open('rb'):
            raise RuntimeError('coordinator can open the sender credential')
    except (FileNotFoundError, PermissionError):
        pass
    peer = FIXTURE.module(FIXTURE.LIBEXEC / 'posta-intake-peer.py')
    channel = FIXTURE.module(FIXTURE.LIBEXEC / 'posta_owner_ses_peer.py')
    descriptor = channel.open_authenticated_stream(peer).detach()
    if descriptor == 34:
        os.set_inheritable(34, True)
    else:
        os.dup2(descriptor, 34, inheritable=True)
        os.close(descriptor)
    # Keep the coordinator active after the receipt so BindsTo permits an
    # explicit, observed sender shutdown.
    javascript = FIXTURE.fixture_javascript() + "\nwriteSync(1,'\\n'); setInterval(()=>{},1000);"
    node = '/usr/local/bin/node'
    os.execve(node, (node, '--no-addons', '--permission', '--allow-fs-read=/proc/self/fdinfo/34',
        '--allow-fs-read=' + os.environ['CREDENTIALS_DIRECTORY'], '--allow-fs-read=/posta',
        '--input-type=module', '--eval', javascript),
        dict(os.environ, SYSTEMD_EXEC_PID=str(os.getpid())))


def prepare():
    mounts = [line.split()[1:3] for line in Path('/proc/mounts').read_text().splitlines()]
    FIXTURE.require(Path('/.dockerenv').is_file() and os.getpid() == 1
                    and ['/run', 'tmpfs'] in mounts
                    and not any(path.parent.name != 'lo' and int(path.read_text(), 16) & 1
                                for path in Path('/sys/class/net').glob('*/flags'))
                    and not Path('/proc/net/route').read_text().splitlines()[1:],
                    'requires a disposable container without network')
    for name, value in ((SENDER_USER, FIXTURE.SENDER_UID), (COORDINATOR_USER, FIXTURE.COORDINATOR_UID),
                        (COMMON_GROUP, FIXTURE.PEER_GID)):
        run(['/usr/sbin/groupadd', '--gid', str(value), name])
    for name, value in ((SENDER_USER, FIXTURE.SENDER_UID), (COORDINATOR_USER, FIXTURE.COORDINATOR_UID)):
        run(['/usr/sbin/useradd', '--uid', str(value), '--gid', name, '--groups', COMMON_GROUP,
             '--no-create-home', '--no-log-init', name])
        FIXTURE.require(pwd.getpwnam(name).pw_uid == value, 'wrong service user')
    selection = FIXTURE.prepare_release()
    FIXTURE.CREDENTIALS = Path('/run/owner-ses-source-fixture')
    FIXTURE.CREDENTIALS.mkdir(mode=0o700)
    FIXTURE.credentials(selection)
    SOURCE_CREDENTIALS.mkdir(parents=True, mode=0o700)
    for name, target in CREDENTIAL_FILES.items():
        material = FIXTURE.CREDENTIALS / FIXTURE.SENDER / name
        FIXTURE.write(SOURCE_CREDENTIALS / target, material.read_bytes(), 0o400)
        material.unlink()
    FIXTURE.write(UNITS / FIXTURE.COORDINATOR, COORDINATOR_UNIT.encode(), 0o644)
    FIXTURE.write(UNITS / SUPERVISOR, SUPERVISOR_UNIT.encode(), 0o644)
    # Credential mounts from systemd's child namespace must reach the
    # manager through this container's disposable /run tmpfs.
    run(['/usr/bin/mount', '--make-shared', '/run'])
    os.execv('/sbin/init', ('/sbin/init',))


def docker(arguments, *, check=True):
    return subprocess.run(['docker', *arguments], check=check, timeout=20, capture_output=True, text=True)


def journal(name, unit):
    output = docker(['exec', name, 'journalctl', '--no-pager', '-o', 'json', '-u', unit]).stdout
    return [json.loads(line).get('MESSAGE') for line in output.splitlines()]


def wait_for(fetch, test, reason):
    end = time.monotonic() + 25
    while time.monotonic() < end:
        result = fetch()
        if test(result):
            return result
        time.sleep(0.25)
    raise RuntimeError(reason)


def assert_running(name, unit, uid):
    value = docker(['exec', name, 'systemctl', 'show', '--no-pager',
                    '--property=ActiveState,MainPID,ControlGroup,InvocationID,FragmentPath', unit]).stdout
    properties = dict(line.split('=', 1) for line in value.splitlines())
    pid = int(properties['MainPID'])
    FIXTURE.require(properties['ActiveState'] == 'active' and pid > 1
                    and len(properties['InvocationID']) == 32
                    and properties['ControlGroup'] == '/system.slice/system-posta.slice/' + unit
                    and properties['FragmentPath'] == str(UNITS / unit),
                    'unexpected unit identity for ' + unit)
    status = docker(['exec', name, 'cat', f'/proc/{pid}/status']).stdout
    fields = dict(line.split(':', 1) for line in status.splitlines())
    FIXTURE.require(fields['Uid'].split() == [str(uid)]*4 and fields['Gid'].split() == [str(uid)]*4
                    and fields['CapEff'].strip() == '0000000000000000'
                    and fields['NoNewPrivs'].strip() == '1'
                    and str(FIXTURE.PEER_GID) in fields['Groups'].split(), 'unexpected kernel identity for ' + unit)
    return properties['InvocationID']


def audit_sender():
    FIXTURE.require(Path('/.dockerenv').is_file() and os.getuid() == 0
                    and Path('/proc/1/comm').read_text().strip() == 'systemd'
                    and pwd.getpwnam(SENDER_USER).pw_uid == FIXTURE.SENDER_UID
                    and not Path('/proc/net/route').read_text().splitlines()[1:],
                    'requires the disposable systemd namespace')
    release = FIXTURE.module(FIXTURE.ROOT / 'scripts/posta_supervisor_release_v2.py')
    entry = FIXTURE.module(FIXTURE.ROOT / 'scripts/posta-supervisor-operational-v2.py')
    captured = {}
    for name in ('posta-intake-coordinator-openat.py', 'posta-owner-ses-openat.py',
                 'posta-intake-peer.py', 'posta_owner_ses_peer.py'):
        source = 'posta_intake_coordinator_openat.py' if name == 'posta-intake-coordinator-openat.py' else name
        captured[str(FIXTURE.LIBEXEC / name)] = (FIXTURE.ROOT / 'scripts' / source).read_bytes()
    manifest = {'sources': {path: FIXTURE.digest(data) for path, data in captured.items()}}
    verifier = release.OwnerSesReleaseVerifier(read_protected=entry.read_protected,
                                               captured=captured, manifest=manifest)
    try:
        pid = int(run(['systemctl', 'show', '--value', '--property=MainPID', FIXTURE.SENDER],
                      capture_output=True).stdout)
        coordinator_pid = int(run(['systemctl', 'show', '--value', '--property=MainPID', FIXTURE.COORDINATOR],
                                  capture_output=True).stdout)
        FIXTURE.require(verifier.verify_sender_peer(pid, coordinator_pid),
                        'live sender verification failed')
        # Keep both sockets and their names unchanged. Only the expected
        # peer UID differs from the kernel's record for this negative case.
        peer = (coordinator_pid, FIXTURE.SENDER_UID, FIXTURE.COORDINATOR_UID)
        try:
            verifier._inspect_channel(pid, verifier._sender_socket(pid), peer)
        except RuntimeError:
            pass
        else:
            raise RuntimeError('sender accepted a mismatched peer UID')
        FIXTURE.require(verifier.verify_sender_peer(pid, coordinator_pid),
                        'sender changed during negative check')
    finally:
        verifier.close()


def exercise(name):
    ready = lambda: docker(['exec', name, 'systemctl', 'is-system-running'], check=False).stdout.strip()
    wait_for(ready, lambda state: state in ('running', 'degraded'), 'PID 1 systemd did not become ready')
    docker(['exec', name, 'systemctl', 'start', FIXTURE.SENDER])

    def receipts():
        entries = journal(name, FIXTURE.COORDINATOR)
        sender_state = docker(['exec', name, 'systemctl', 'is-failed', FIXTURE.SENDER], check=False)
        FIXTURE.require(sender_state.stdout.strip() != 'failed', 'sender unit failed before the FD34 receipt')
        return entries

    wait_for(receipts, lambda entries: 'receipt' in entries, 'coordinator did not validate the FD34 receipt')
    sender_invocation = assert_running(name, FIXTURE.SENDER, FIXTURE.SENDER_UID)
    coordinator_invocation = assert_running(name, FIXTURE.COORDINATOR, FIXTURE.COORDINATOR_UID)
    FIXTURE.require(sender_invocation != coordinator_invocation, 'units share an invocation')
    docker(['exec', name, 'test', '!', '-e', str(FIXTURE.PEER_DIR / 'owner.sock')])
    audit = docker(['exec', name, '/usr/bin/python3', '-I', '-B',
                    f'/posta/tests/linux/{HERE.name}', '--audit-sender'], check=False)
    if audit.returncode:
        raise RuntimeError(audit.stderr)
    docker(['exec', name, 'systemctl', 'stop', FIXTURE.SENDER])
    sender_log = wait_for(lambda: journal(name, FIXTURE.SENDER), lambda entries: 'send' in entries,
                          'missing sender SDK call marker')
    FIXTURE.require(sender_log.count('send') == 1, 'unexpected number of simulated sends')
    result = docker(['exec', name, 'systemctl', 'show', '--value', '--property=Result', FIXTURE.SENDER])
    FIXTURE.require(result.stdout.strip() == 'success', 'sender did not shut down cleanly')
    print('PID 1 systemd applied the sender unit, authenticated FD34 receipt, one simulated SES call, zero external sends')


def outer():
    FIXTURE.require(docker(['image', 'inspect', IMAGE, '--format', '{{.Id}}']).stdout.strip() == IMAGE_ID,
                    'incorrect systemd fixture image')
    name = 'posta-owner-ses-systemd-' + uuid.uuid4().hex
    with tempfile.TemporaryDirectory(prefix='posta-owner-ses-systemd-') as directory:
        directory = Path(directory)
        FIXTURE.prepare_host(directory)
        node = directory / 'node'
        with node.open('xb') as binary:
            run(['docker', 'run', '--rm', '--pull=never', '--network', 'none', '--cap-drop', 'ALL',
                 '--entrypoint', '/bin/cat', NODE_IMAGE, '/usr/local/bin/node'], stdout=binary)
        node.chmod(0o555)
        try:
            docker(['run', '-d', '--pull=never', '--name', name, '--network', 'none',
                    '--cgroupns', 'private', '--cap-add', 'SYS_ADMIN', '--cap-add', 'SYS_PTRACE', '--security-opt', 'seccomp=unconfined',
                    '--pids-limit', '256', '--stop-signal', 'SIGRTMIN+3',
                    '--tmpfs', '/run:rw,nosuid,nodev,mode=0755', '--tmpfs', '/run/lock:rw,nosuid,nodev,mode=0755',
                    '--tmpfs', '/tmp:rw,nosuid,nodev,mode=1777',
                    '--mount', f'type=bind,src={FIXTURE.ROOT},dst=/posta,readonly',
                    '--mount', f'type=bind,src={directory},dst=/fixture-input,readonly',
                    '--mount', f'type=bind,src={node},dst=/usr/local/bin/node,readonly',
                    '--entrypoint', '/bin/sh', IMAGE, '-c',
                    'mount -o remount,rw /sys/fs/cgroup && exec /usr/bin/python3 -I -B '
                    f'/posta/tests/linux/{HERE.name} --prepare'])
            exercise(name)
        except Exception:
            logs = docker(['logs', '--tail', '30', name], check=False)
            if logs.returncode == 0 and logs.stderr:
                print(logs.stderr, file=sys.stderr)
            for unit in (FIXTURE.SENDER, FIXTURE.COORDINATOR):
                entries = docker(['exec', name, 'journalctl', '--no-pager', '-n', '30',
                                  '-o', 'cat', '-u', unit], check=False)
                if entries.returncode == 0:
                    print(entries.stdout, file=sys.stderr)
            raise
        finally:
            docker(['rm', '-f', name], check=False)


if __name__ == '__main__':
    if sys.argv[1:] == ['--coordinator']:
        coordinator()
    elif sys.argv[1:] == ['--audit-sender']:
        audit_sender()
    elif sys.argv[1:] == ['--prepare']:
        prepare()
    elif len(sys.argv) == 1:
        outer()
    else:
        raise SystemExit(2)
