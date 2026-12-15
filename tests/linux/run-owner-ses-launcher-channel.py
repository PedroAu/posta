#!/usr/bin/env python3
"""Exercise the sealed sender launcher and a separate coordinator without network.

Run from a checkout with esbuild installed and node:22.23.5-bookworm in the
local Docker cache: python3 -I -B tests/linux/run-owner-ses-launcher-channel.py
"""
from datetime import datetime, timedelta, timezone
from pathlib import Path
import hashlib
import importlib.util
import json
import os
import platform
import runpy
import signal
import subprocess
import sys
import tempfile
import uuid

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve()
INPUT = Path('/fixture-input')
LIBEXEC = Path('/opt/posta/libexec')
RELEASES = Path('/opt/posta/releases/operational-owner-ses')
CREDENTIALS = Path('/run/credentials')
PEER_DIR = Path('/run/posta-owner-ses-peer')
RECORDS = Path('/run/posta-owner-ses-fixture/records.json')
SENDER = 'posta-owner-ses.service'
COORDINATOR = 'posta-intake-coordinator.service'
SENDER_UID, COORDINATOR_UID, PEER_GID = 24001, 24002, 24003

SYSTEMCTL = '''#!/usr/bin/python3
import json
from pathlib import Path
import sys
if (len(sys.argv) != 6 or sys.argv[1:5] != ['--system', 'show', '--all',
    '--property=ActiveState,MainPID,InvocationID,ControlGroup,Restart']):
    sys.exit(1)
unit = sys.argv[5]
pid, invocation = json.loads(Path('/run/posta-owner-ses-fixture/records.json').read_bytes())[unit]
print(f'ActiveState=active\\nMainPID={pid}\\nInvocationID={invocation}\\n'
      f'ControlGroup=/system.slice/system-posta.slice/{unit}\\nRestart=no')
'''


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def encoded(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode()


def digest(value):
    return hashlib.sha256(value).hexdigest()


def write(path, value, mode, uid=None):
    with path.open('xb') as handle:
        handle.write(value)
        os.fchmod(handle.fileno(), mode)
        if uid is not None:
            os.fchown(handle.fileno(), uid, uid)


def module(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


def run_coordinator():
    require(Path('/.dockerenv').is_file() and os.getresuid() == (COORDINATOR_UID,) * 3
            and Path('/usr/bin/systemctl').read_bytes() == SYSTEMCTL.encode(),
            'wrong coordinator fixture identity')
    secret = CREDENTIALS / SENDER / 'posta-owner-ses-credentials'
    try:
        with secret.open('rb'):
            raise RuntimeError('coordinator can open sender credential')
    except PermissionError:
        pass
    peer = module(LIBEXEC / 'posta-intake-peer.py')
    channel = module(LIBEXEC / 'posta_owner_ses_peer.py')
    descriptor = channel.open_authenticated_stream(peer).detach()
    if descriptor == 34:
        os.set_inheritable(34, True)
    else:
        os.dup2(descriptor, 34, inheritable=True)
        os.close(descriptor)
    environment = dict(os.environ, SYSTEMD_EXEC_PID=str(os.getpid()))
    os.execve('/usr/local/bin/node', ('node', '--no-addons', '--permission',
        '--allow-fs-read=/proc/self/fdinfo/34',
        '--allow-fs-read=' + environment['CREDENTIALS_DIRECTORY'],
        '--allow-fs-read=/posta', '--input-type=module', '--eval', fixture_javascript()), environment)


def fixture_javascript():
    return runpy.run_path(str(HERE.with_name('run-owner-ses-material.py')))['CHILD']


def prepare_host(directory):
    packager = module(ROOT / 'scripts/package-intake-coordinator-release.py')
    source = fixture_javascript().replace(
        "  const {runOwnerSesRuntime} = await import('./scripts/owner-ses-runtime.mjs');", '')
    source = ("import {runOwnerSesRuntime} from './scripts/owner-ses-runtime.mjs';\n"
              "if (process.getuid() !== 24001 || process.getgid() !== 24001 ||"
              " process.permission.has('fs.read', '/posta') ||"
              " process.env.SYSTEMD_EXEC_PID !== String(process.pid))"
              " throw new Error('wrong sealed sender identity or permissions');\n") + source
    # The application runtime and its SDK command call sites still execute.
    # The command classes capture inputs and the fixture returns local replies.
    stub = directory / 'commands.mjs'
    stub.write_text('export class GetCallerIdentityCommand { constructor(input){ this.input=input; } }\n'
                    'export class SendEmailCommand extends GetCallerIdentityCommand {}\n')
    output = directory / 'entry.mjs'
    metafile = directory / 'meta.json'
    subprocess.run([str(packager.ESBUILD), '--bundle', '--platform=node', '--target=node22',
        '--format=esm', '--sourcefile=owner-ses-fixture.mjs', '--log-level=error',
        '--outfile=' + str(output), '--metafile=' + str(metafile),
        '--alias:@aws-sdk/client-sts=' + str(stub), '--alias:@aws-sdk/client-sesv2=' + str(stub)],
        cwd=ROOT, input=source, text=True, check=True, timeout=30)
    output_info, = json.loads(metafile.read_bytes())['outputs'].values()
    builtins = tuple(sorted({entry['path'] for entry in output_info['imports']}))
    packager.ALLOWED_BUILTINS |= {'node:assert/strict'}
    (directory / 'loader.mjs').write_bytes(packager._loader_source(builtins))
    (directory / 'bootstrap.mjs').write_bytes(packager._bootstrap_source())
    write(directory / 'systemctl', SYSTEMCTL.encode(), 0o555)
    (directory / 'passwd').write_text(
        'root:x:0:0:root:/root:/bin/false\n'
        'posta-owner-ses:x:24001:24001::/:/bin/false\n'
        'posta-intake-coordinator:x:24002:24002::/:/bin/false\n')
    (directory / 'group').write_text(
        'root:x:0:\nposta-owner-ses:x:24001:\nposta-intake-coordinator:x:24002:\n'
        'posta-owner-ses-peer:x:24003:posta-owner-ses,posta-intake-coordinator\n')


def prepare_release():
    LIBEXEC.mkdir(parents=True, mode=0o755)
    RELEASES.mkdir(parents=True, mode=0o755)
    files = {
        'posta-owner-ses-openat.py': ('posta-owner-ses-openat.py', 0o555),
        'posta-intake-coordinator-openat.py': ('posta_intake_coordinator_openat.py', 0o555),
        'posta-intake-peer.py': ('posta-intake-peer.py', 0o444),
        'posta_owner_ses_peer.py': ('posta_owner_ses_peer.py', 0o444),
    }
    for target, (source, mode) in files.items():
        write(LIBEXEC / target, (ROOT / 'scripts' / source).read_bytes(), mode)
    unit = Path('/etc/systemd/system') / SENDER
    write(unit, (ROOT / 'infra/aws/candidates/owner-ses' / SENDER).read_bytes(), 0o644)
    base = module(LIBEXEC / 'posta-intake-coordinator-openat.py')
    values = {'app/intake-coordinator-context.mjs': (INPUT / 'entry.mjs').read_bytes(),
              'app/intake-loader.mjs': (INPUT / 'loader.mjs').read_bytes(),
              'app/intake-bootstrap.mjs': (INPUT / 'bootstrap.mjs').read_bytes(),
              'bin/node': Path('/usr/local/bin/node').read_bytes()}
    manifest = encoded(dict(version=1, protocol='POSTA_OWNER_SES_RELEASE_V1', requiredOwnerUid=0,
        runtimePlatform='linux', runtimeArchitecture=platform.machine().lower(),
        builderUid=COORDINATOR_UID, builderGid=COORDINATOR_UID,
        artifacts={name: dict(mode=f'{base.ARTIFACTS[name][0]:04o}', sha256=digest(value), size=len(value))
                   for name, value in values.items()}))
    release = RELEASES / ('sha256-' + digest(manifest))
    for part in ('app', 'bin'):
        (release / part).mkdir(parents=True, mode=0o755)
    for name, value in values.items():
        write(release / name, value, base.ARTIFACTS[name][0])
    write(release / 'release-manifest.json', manifest, 0o444)
    for dirpath in (release / 'app', release / 'bin', release, RELEASES):
        dirpath.chmod(0o555)
    return encoded(dict(version=1, protocol='POSTA_OWNER_SES_RELEASE_SELECTION_V1', releaseDir=str(release),
        manifestSha256=digest(manifest), launcherSha256=digest((LIBEXEC / 'posta-owner-ses-openat.py').read_bytes()),
        pythonSha256=digest(Path('/proc/self/exe').read_bytes()), unitSha256=digest(unit.read_bytes())))


def credentials(selection):
    config = encoded(dict(protocol='POSTA_OWNER_SES_CONFIG_V1',
        senderRoleArn='arn:aws:iam::123456789012:role/OwnerTest',
        diagnostics=dict(protocol='POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2', installationId='test',
            generationId='local',epochId='epoch',tenantId='tenant',sender='from@example.invalid',
            region='us-east-2',accountId='123456789012',roleArn='arn:aws:iam::123456789012:role/Observer',
            identity='example.invalid',configurationSet='offline',
            topicArn='arn:aws:sns:us-east-2:123456789012:fixture',
            subscriptionArn='arn:aws:sns:us-east-2:123456789012:fixture:'+str(uuid.uuid4()),
            appUrl='https://posta.example.invalid',ownerEmail='owner@example.invalid',
            sendEnabled=False,testEnabled=True,providerMode='ses')))
    fake = encoded(dict(accessKeyId='ASIA'+'A'*16, secretAccessKey='A'*40, sessionToken='offlineToken',
        expiration=(datetime.now(timezone.utc)+timedelta(minutes=5)).strftime('%Y-%m-%dT%H:%M:%SZ')))
    common = {'posta-owner-ses-config': config, 'posta-owner-ses-config-sha256': digest(config).encode() + b'\n'}
    sender = dict(common, **{'posta-owner-ses-release-selection': selection, 'posta-owner-ses-credentials': fake})
    for credential, artifact in (
            ('posta-intake-peer-sha256', 'posta-intake-peer.py'),
            ('posta-owner-ses-peer-sha256', 'posta_owner_ses_peer.py'),
            ('posta-coordinator-launcher-sha256', 'posta-intake-coordinator-openat.py')):
        sender[credential] = digest((LIBEXEC / artifact).read_bytes()).encode() + b'\n'
    for unit, uid, files in ((SENDER, SENDER_UID, sender), (COORDINATOR, COORDINATOR_UID, common)):
        directory = CREDENTIALS / unit
        directory.mkdir(mode=0o700)
        for name, value in files.items():
            write(directory / name, value, 0o400, uid)
        os.chown(directory, uid, uid)


def run_fixture():
    mounts = [line.split()[1:3] for line in Path('/proc/mounts').read_text().splitlines()]
    scratch = ('/opt/posta', '/etc/systemd/system', str(CREDENTIALS), str(PEER_DIR), str(RECORDS.parent))
    require(Path('/.dockerenv').is_file() and os.getuid() == 0 and all(
        [path, 'tmpfs'] in mounts and not any(Path(path).iterdir()) for path in scratch),
        'requires empty container tmpfs mounts')
    require(not any(path.parent.name != 'lo' and int(path.read_text(), 16) & 1
                    for path in Path('/sys/class/net').glob('*/flags'))
            and not Path('/proc/net/route').read_text().splitlines()[1:],
            'fixture must have no network')
    require(Path('/usr/bin/systemctl').read_bytes() == SYSTEMCTL.encode(), 'missing service identity fixture')
    credentials(prepare_release())
    os.chown(PEER_DIR, COORDINATOR_UID, COORDINATOR_UID)
    os.setgroups([PEER_GID])
    children = []
    records = {}
    try:
        for role, unit, uid, command in (
                ('owner-ses', SENDER, SENDER_UID, str(LIBEXEC / 'posta-owner-ses-openat.py')),
                ('coordinator', COORDINATOR, COORDINATOR_UID, str(HERE))):
            invocation = uuid.uuid4().hex
            env = dict(POSTA_INTAKE_ROLE=role, NODE_ENV='production', INVOCATION_ID=invocation,
                       CREDENTIALS_DIRECTORY=str(CREDENTIALS / unit), PATH='/usr/local/bin:/usr/bin:/bin')
            wait_for_records = ("import os,sys\n"
                                "if sys.stdin.readline() != 'start\\n': sys.exit(1)\n"
                                "os.execve(sys.executable,(sys.executable,'-I','-B',*sys.argv[1:]),os.environ)")
            args = [sys.executable, '-I', '-B', '-c', wait_for_records, command]
            if unit == COORDINATOR:
                args.append('--coordinator')
            child = subprocess.Popen(args, env=env, user=uid, group=uid, extra_groups=[PEER_GID],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE)
            children.append(child)
            records[unit] = (child.pid, invocation)
        write(RECORDS, encoded(records), 0o444)
        for child in children:
            child.stdin.write(b'start\n')
            child.stdin.close()
        sender, coordinator = children
        require(coordinator.wait(timeout=30) == 0 and coordinator.stdout.read() == b'receipt',
                f'coordinator failed to validate receipt (sender status {sender.poll()})')
        require(sender.poll() is None, 'sender closed before controlled shutdown')
        sender.send_signal(signal.SIGTERM)
        require(sender.wait(timeout=5) == 0 and sender.stdout.read() == b'send',
                'expected a clean sender shutdown with exactly one simulated SES call')
        require(not any(PEER_DIR.iterdir()), 'authenticated socket was left behind')
        print('Pinned sender launcher and FD34 receipt verified, one simulated SES call, zero external sends')
    finally:
        for child in children:
            if child.poll() is None:
                child.kill()
            child.wait()
            child.stdin.close()
            child.stdout.close()


def run_docker():
    with tempfile.TemporaryDirectory(prefix='posta-owner-ses-launcher-') as scratch:
        scratch = Path(scratch)
        prepare_host(scratch)
        args = ['docker', 'run', '--rm', '--pull=never', '--network', 'none', '--read-only',
                '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges']
        for cap in ('CHOWN', 'SETGID', 'SETUID', 'KILL'):
            args.extend(('--cap-add', cap))
        for path, mode in (('/opt/posta','0755'), ('/etc/systemd/system','0755'), ('/tmp','1777'),
                           (str(CREDENTIALS),'0755'), (str(PEER_DIR),'0750'), (str(RECORDS.parent),'0755')):
            exec_flag = ',exec' if path == '/opt/posta' else ',noexec'
            args.extend(('--tmpfs', f'{path}:rw,mode={mode},size=384m{exec_flag}'))
        # The Linux runner owns the private temporary directory. Bind only the
        # public fixture files so container root needs no DAC override.
        for name in ('passwd', 'group', 'entry.mjs', 'loader.mjs', 'bootstrap.mjs'):
            (scratch / name).chmod(0o444)
        bundles = tuple((scratch / name, str(INPUT / name))
                        for name in ('entry.mjs', 'loader.mjs', 'bootstrap.mjs'))
        for source, target in (*bundles, (ROOT, '/posta'), (scratch / 'passwd', '/etc/passwd'),
                               (scratch / 'group', '/etc/group'), (scratch / 'systemctl', '/usr/bin/systemctl')):
            args.extend(('--mount', f'type=bind,src={source},dst={target},readonly'))
        subprocess.run(args + ['-w', '/posta', 'node:22.23.5-bookworm', '/usr/bin/python3', '-I', '-B',
                               '/posta/tests/linux/' + HERE.name, '--container'], check=True, timeout=80)


if __name__ == '__main__':
    if sys.argv[1:] == ['--coordinator']:
        run_coordinator()
    elif sys.argv[1:] == ['--container']:
        run_fixture()
    elif len(sys.argv) == 1:
        run_docker()
    else:
        raise SystemExit(2)
