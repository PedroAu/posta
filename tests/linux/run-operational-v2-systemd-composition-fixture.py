#!/usr/bin/env python3
"""Exercise the installed V2 composition under private container systemd.

This disposable fixture uses the production release builder/installer and the
real V2 policy/manifest producer before execing systemd as PID 1.  Synthetic
backend credentials are intentionally not invented here: missing operational
materials must surface as an executable startup blocker rather than being
replaced by a closed test service.

No host cgroup, host PID namespace, AWS resource or external network is used.
"""

import base64
import importlib.util
import hashlib
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import select
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import traceback
import uuid


ROOT = Path(__file__).resolve().parents[2]
SELECTED_FIXTURE = ROOT / "tests/linux/run-supervisor-v2-selected-release-fixture.py"
IMAGE = "posta-systemd-fixture:20261202"
POSTA_UNITS = (
    "posta-coordinator-supervisor.service",
    "posta-intake-coordinator.service",
    "posta-witness-observe.service",
    "posta-witness-egress-main.service",
    "posta-witness-egress-dlq.service",
)
DEPENDENCY_UNITS = (
    "posta-authority-v2-dispatch.socket",
    "posta-witness-observe.socket",
    "posta-witness-egress-main.socket",
    "posta-witness-egress-dlq.socket",
    "posta-authority-egress-v2-main-guard.service",
    "posta-authority-egress-v2-dlq-guard.service",
)
MATERIALIZER = ROOT / "tests/helpers/operational-v2-systemd-composition-materializer.mjs"
CLOSED_PROBE = ROOT / "tests/linux/probe-operational-v2-closed-selection.py"
# Policy 11 (lote E1): '' (absent), 'sealed', or one fail-closed negative.
OWNER_SES_MODE = os.environ.get('POSTA_SYSTEMD_OWNER_SES_FIXTURE', '')
OWNER_SES_MODES = ('sealed', 'swapped-pin', 'unmeasured-release', 'duplicate-fd')
OWNER_SES_PROBE = ROOT / "tests/linux/probe-owner-ses-inert.py"
# Loopback plus the kernel's fallback tunnel devices created in every new netns.
OWNER_SES_NETNS_DEVICES = frozenset(('lo', 'erspan0', 'gre0', 'gretap0', 'ip6_vti0', 'ip6gre0', 'ip6tnl0',
                                     'ip_vti0', 'sit0', 'tunl0'))


def _selected():
    specification = importlib.util.spec_from_file_location(
        "selected_release_fixture_for_systemd", SELECTED_FIXTURE
    )
    if specification is None or specification.loader is None:
        raise RuntimeError("operational V2 systemd composition unavailable")
    module = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(module)
    return module


def _run(arguments, **options):
    return subprocess.run(arguments, check=True, **options)


def _preflight_unit_credentials():
    checked = {}
    extra = ("posta-application.service",) if os.environ.get("POSTA_SYSTEMD_APPLICATION_FIXTURE") == "1" else ()
    if os.environ.get('POSTA_SYSTEMD_DIAGNOSTICS_FIXTURE') == '1':
        extra += ('posta-provider-diagnostics.service',)
    if os.environ.get('POSTA_SYSTEMD_INGRESS_FIXTURE') == '1':
        extra += ('posta-receiver.service',)
    if os.environ.get('POSTA_SYSTEMD_CERTIFICATE_FIXTURE') == '1':
        extra += ('posta-sns-certificate.service',)
    if OWNER_SES_MODE:
        extra += ('posta-owner-ses.service',)
    for unit in (*POSTA_UNITS[1:], "posta-authority-v2-dispatch.service", *extra):
        path = Path("/etc/systemd/system") / unit
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.startswith(("LoadCredential=", "LoadCredentialEncrypted=")):
                continue
            _name, source = line.split("=", 1)[1].split(":", 1)
            target = Path(source)
            info = target.lstat()
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_uid != 0
                or info.st_gid != 0
                or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) not in (0o400, 0o444)
                or info.st_size <= 0
            ):
                raise RuntimeError("operational V2 systemd composition unavailable")
            checked[str(target)] = stat.S_IMODE(info.st_mode)
    return checked


def _start_materializer():
    _run(["/usr/sbin/ip", "link", "set", "lo", "up"])
    for address in ("93.184.216.34/32", "93.184.216.35/32", "93.184.216.36/32"):
        _run(["/usr/sbin/ip", "address", "add", address, "dev", "lo"])
    error_path = Path("/run/posta-systemd-composition-materializer.stderr")
    error_stream = error_path.open("wb")
    process = subprocess.Popen(
        ["/fixture-deps/node", str(MATERIALIZER)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=error_stream,
        env={
            "PATH": "/usr/sbin:/usr/bin:/sbin:/bin",
            "LC_ALL": "C",
            "TZ": "UTC",
            "NODE_ENV": "production",
            "AWS_LAMBDA_FUNCTION_NAME": "posta-systemd-composition-materializer",
            "POSTA_FIXTURE_NETWORK_NONE": "1",
            "POSTA_SYSTEMD_COMPOSITION_MATERIALIZER": "1",
            "POSTA_SYSTEMD_RECOVERY_FIXTURE": os.environ.get('POSTA_SYSTEMD_RECOVERY_FIXTURE', '0'),
            "POSTA_SYSTEMD_CHECKPOINT_V3_FIXTURE": os.environ.get("POSTA_SYSTEMD_CHECKPOINT_V3_FIXTURE", "0"),
            "POSTA_SYSTEMD_REVISION_READ_FIXTURE": os.environ.get("POSTA_SYSTEMD_REVISION_READ_FIXTURE", "0"),
            "POSTA_SYSTEMD_OWNER_STATUS_FIXTURE": os.environ.get("POSTA_SYSTEMD_OWNER_STATUS_FIXTURE", "0"),
            "POSTA_SYSTEMD_CHECKPOINT_V4_FIXTURE": os.environ.get("POSTA_SYSTEMD_CHECKPOINT_V4_FIXTURE", "0"),
            "POSTA_SYSTEMD_CHECKPOINT_REFUSE_AUTHORITY": os.environ.get("POSTA_SYSTEMD_CHECKPOINT_REFUSE_AUTHORITY", "0"),
            "POSTA_SYSTEMD_APPLICATION_FIXTURE": os.environ.get('POSTA_SYSTEMD_APPLICATION_FIXTURE', '0'),
        },
        close_fds=True,
    )
    try:
        readable, _writable, _exceptional = select.select([process.stdout], [], [], 120)
        if not readable:
            raise RuntimeError("operational V2 systemd composition unavailable")
        line = process.stdout.readline(65537)
        if len(line) > 65536 or not line.endswith(b"\n") or process.poll() is not None:
            raise RuntimeError("operational V2 systemd composition unavailable")
        ready = json.loads(line)
        if (
            not isinstance(ready, dict)
            or ready.get("protocol") != "POSTA_OPERATIONAL_V2_SYSTEMD_COMPOSITION_FIXTURE_READY_V1"
            or ready.get("ready") is not True
            or ready.get("authoritySynthetic") is not True
            or ready.get("dispatchDataPathExercised") is not False
            or ready.get("authorityExternalVerified") is not False
        ):
            raise RuntimeError("operational V2 systemd composition unavailable")
        process.stdout.close()
        error_stream.close()
        Path("/run/posta-systemd-composition-materializer-ready.json").write_text(
            json.dumps(ready, sort_keys=True) + "\n", encoding="ascii"
        )
        return process.pid, ready
    except BaseException:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
        error_stream.close()
        if error_path.is_file():
            diagnostic = error_path.read_text(encoding="utf-8", errors="replace")
            if diagnostic:
                sys.stderr.write(diagnostic)
        raise


def _prepare_domain_entry():
    engine = Path('/var/lib/posta-intake-release-build/server/intake/operational-main-coordinator-context-engine.mjs')
    engine.write_text(engine.read_text(encoding='utf-8').replace('if (config.fixture) throw error;\n\t\tthrow unavailable();', 'throw error;'), encoding='utf-8')
    client = engine.with_name('operational-v2-dispatch-client.mjs')
    client.write_text(client.read_text(encoding='utf-8').replace('} catch {\n\t\t\t\tuncertain = true;', "} catch (error) {\n\t\t\t\tif (process.env.CREDENTIALS_DIRECTORY) console.error('POSTA_DISPATCH_FAILURE', JSON.stringify({code:error.code,stack:String(error.stack).split('\\n').slice(1)}));\n\t\t\t\tuncertain = true;"), encoding='utf-8')
    path = Path("/var/lib/posta-intake-release-build/inputs/intake-coordinator-context.mjs")
    source = path.read_text(encoding="utf-8")
    prefix = "import { executeOperationalMainOperation } from '../server/intake/operational-main-coordinator-context.mjs';\n"
    operation = """
    await new Promise(resolve => setTimeout(resolve, 5000));
    const committed = await executeOperationalMainOperation(mainContext, supervisorSession, 'consent-grant',
      {contact:'c',purpose:'fixture-purpose',actor:'actor',evidence:'fixture-evidence'});
    console.log('POSTA_DOMAIN_COMMITTED', JSON.stringify(committed));
"""
    if os.environ.get('POSTA_SYSTEMD_RECOVERY_FIXTURE') == '1':
        operation = """
    await new Promise(resolve => setTimeout(resolve, 5000));
    if (mainContext.status().headPosition === '0') {
      await executeOperationalMainOperation(mainContext, supervisorSession, 'consent-grant',
        {contact:'c',purpose:'fixture-purpose',actor:'actor',evidence:'fixture-evidence'});
      throw new Error('expected lost confirmation');
    } else {
      const recovered = await executeOperationalMainOperation(mainContext, supervisorSession, 'reconcile-committed', {});
      console.log('POSTA_DOMAIN_RECOVERED', JSON.stringify(recovered));
    }
"""
        if os.environ.get('POSTA_SYSTEMD_RECOVERY_REFUSE_MUTATION') == '1':
            operation = operation.replace("'reconcile-committed', {}",
                "'consent-grant', {contact:'c',purpose:'forbidden-purpose',actor:'actor',evidence:'forbidden-evidence'}")
    if source.count('await stopped;') != 1:
        raise RuntimeError('domain fixture entry unavailable')
    source = prefix + source.replace('await stopped;', operation + '\nawait stopped;')
    source = source.replace('} catch {\n\tprocess.exitCode = 1;', "} catch (error) {\n\tif (process.env.CREDENTIALS_DIRECTORY) console.error('POSTA_DOMAIN_FAILURE', JSON.stringify({code:error.code,stack:String(error.stack).split('\\n').slice(1)}));\n\tprocess.exitCode = 1;")
    # Only the private fixture input changes. The normal production builder
    # still hashes and seals the actual bytes installed for this experiment.
    path.write_text(source, encoding='utf-8')


def _prepare_closed_application_entry():
    path = Path("/var/lib/posta-intake-release-build/inputs/intake-coordinator-context.mjs")
    source = path.read_text(encoding="utf-8")
    dispatch = 'import { runOperationalDomainRequests } from "../server/intake/operational-domain-coordinator.mjs";'
    recovery = 'import { runOperationalCoordinatorRecovery } from "../server/intake/operational-coordinator-recovery.mjs";'
    start = '\tif (supervisorMode.mode !== "recovery"'
    end = '\t} else await stopped;'
    for marker in (dispatch, recovery, start, end):
        if source.count(marker) != 1:
            raise RuntimeError("closed fixture entry unavailable")
    source = source.replace(dispatch, 'import { runOperationalDomainRequestLoop } from "../server/intake/operational-domain-channel.mjs";')
    source = source.replace(recovery, '')
    first, last = source.index(start), source.index(end) + len(end)
    closed = """
    if (supervisorMode.mode !== 'normal' || supervisorMode.providerDiagnosticsConfigured ||
        supervisorMode.ingressConfigured || supervisorMode.certificateConfigured ||
        mainContext.status().recoveryRequired || !mainContext.status().domainOperationsConfigured)
        throw new Error('closed fixture requires the normal Policy5 FD7 composition');
    domainChannel = loadOperationalDomainCoordinatorChannel();
    console.log('POSTA_CLOSED_FD7_READY');
    domainLoop = runOperationalDomainRequestLoop(domainChannel, request => {
        console.log('POSTA_CLOSED_FD7_DENIED', request.operation);
        throw Object.assign(new Error('closed fixture'), {status: 403});
    });
    await Promise.race([stopped, domainLoop]);
"""
    # The normal builder seals these bytes before installation. The live entry
    # has no selector, and the regular production entry remains unchanged.
    path.write_text(source[:first] + closed + source[last:], encoding="utf-8")


def _select_read_entry(path, application):
    # Source selection is done before sealing. Neither deployed entrypoint
    # consumes an environment variable to enable revision access.
    if os.environ.get("POSTA_SYSTEMD_REVISION_READ_FIXTURE") != "1":
        return
    source = path.read_text(encoding="utf-8")
    if application:
        before = 'import { createOperationalApplication }'
        after = 'import { createRevisionInspectionApplication as createOperationalApplication }'
    else:
        before = 'import { runOperationalDomainRequests } from "../server/intake/operational-domain-coordinator.mjs";'
        after = ('import { runRevisionInspectionRequests } from "../server/intake/operational-domain-coordinator.mjs";\n'
                 'const runOperationalDomainRequests=(channel,context,supervisor)=>'
                 'runRevisionInspectionRequests(channel,context,supervisor,'
                 '{tenant:"tenant",actor:"actor",campaign:"campaign"});')
    if source.count(before) != 1:
        raise RuntimeError('unexpected revision inspection input')
    path.write_text(source.replace(before, after), encoding="utf-8")


def _prepare_application(selected):
    build = Path('/var/lib/posta-application-release-build')
    build.mkdir(mode=0o755)
    for directory in ('inputs', 'releases'):
        (build / directory).mkdir(mode=0o700)
        os.chown(build / directory, selected.BUILDER_UID, selected.BUILDER_GID)
    for source, name, mode in (
        (Path('/fixture-deps/node'), 'node', 0o555),
        (ROOT / 'scripts/posta-operational-application.mjs', 'posta-operational-application.mjs', 0o444),
        (ROOT / 'scripts/posta-operational-application-openat.py', 'posta-operational-application-openat.py', 0o555),
        (ROOT / 'infra/aws/candidates/paired/posta-application.service', 'posta-application.service', 0o644)):
        selected._copy_owned(source, build / 'inputs' / name, mode, selected.BUILDER_UID, selected.BUILDER_GID)
    _select_read_entry(build / 'inputs' / 'posta-operational-application.mjs', True)
    selected._copy_tree_owned(ROOT / 'server', build / 'server', selected.BUILDER_UID, selected.BUILDER_GID)
    selected._write(Path('/etc/posta/intake/posta-application-release-builder-identity.json'), selected._canonical({
        'version': 1, 'protocol': 'POSTA_APPLICATION_RELEASE_BUILDER_IDENTITY_V1',
        'uid': selected.BUILDER_UID, 'gid': selected.BUILDER_GID, 'groups': [selected.BUILDER_GID]}), 0o444)
    result = _run(['/usr/bin/setpriv', f'--reuid={selected.BUILDER_UID}', f'--regid={selected.BUILDER_GID}',
        f'--groups={selected.BUILDER_GID}', '--bounding-set=-all', '--inh-caps=-all', '--ambient-caps=-all',
        '--no-new-privs', '/usr/bin/python3', '-I', '-B', str(ROOT / 'scripts/package-operational-application-release.py')],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=90,
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC'})
    if result.stderr:
        raise RuntimeError('application build unavailable')
    Path('/opt/posta/releases/operational-application').mkdir(mode=0o755)
    installed = _run(['/usr/bin/python3', '-I', '-B', str(ROOT / 'scripts/install-operational-application-release.py')],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60,
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC'})
    if installed.stderr:
        raise RuntimeError('application install unavailable')
    _run(['groupadd', '--gid', '23106', 'posta-application'])
    _run(['useradd', '--uid', '23106', '--gid', 'posta-application', '--no-create-home', '--no-log-init', 'posta-application'])
    return {'build': json.loads(result.stdout), 'install': json.loads(installed.stdout)}


def _prepare_receiver(selected):
    build = Path('/var/lib/posta-receiver-release-build')
    build.mkdir(mode=0o755)
    for directory in ('inputs', 'releases'):
        (build / directory).mkdir(mode=0o700)
        os.chown(build / directory, selected.BUILDER_UID, selected.BUILDER_GID)
    for source, name, mode in (
        (Path('/fixture-deps/node'), 'node', 0o555),
        (ROOT / 'scripts/posta-operational-receiver.mjs', 'posta-operational-receiver.mjs', 0o444),
        (ROOT / 'scripts/posta-operational-receiver-openat.py', 'posta-operational-receiver-openat.py', 0o555),
        (ROOT / 'infra/aws/candidates/ingress/posta-receiver.service', 'posta-receiver.service', 0o644),
        (ROOT / 'infra/aws/candidates/ingress/posta-receiver.socket', 'posta-receiver.socket', 0o644)):
        selected._copy_owned(source, build / 'inputs' / name, mode, selected.BUILDER_UID, selected.BUILDER_GID)
    selected._copy_tree_owned(ROOT / 'server', build / 'server', selected.BUILDER_UID, selected.BUILDER_GID)
    selected._write(Path('/etc/posta/intake/posta-receiver-release-builder-identity.json'), selected._canonical({
        'version': 1, 'protocol': 'POSTA_RECEIVER_RELEASE_BUILDER_IDENTITY_V1',
        'uid': selected.BUILDER_UID, 'gid': selected.BUILDER_GID, 'groups': [selected.BUILDER_GID]}), 0o444)
    result = _run(['/usr/bin/setpriv', f'--reuid={selected.BUILDER_UID}', f'--regid={selected.BUILDER_GID}',
        f'--groups={selected.BUILDER_GID}', '--bounding-set=-all', '--inh-caps=-all', '--ambient-caps=-all',
        '--no-new-privs', '/usr/bin/python3', '-I', '-B', str(ROOT / 'scripts/package-operational-receiver-release.py')],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=90,
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC'})
    if result.stderr:
        raise RuntimeError('receiver build unavailable')
    Path('/opt/posta/releases/operational-receiver').mkdir(mode=0o755)
    installed = _run(['/usr/bin/python3', '-I', '-B', str(ROOT / 'scripts/install-operational-receiver-release.py')],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60,
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC'})
    if installed.stderr:
        raise RuntimeError('receiver install unavailable')
    _run(['groupadd', '--gid', '23110', 'posta-receiver'])
    _run(['useradd', '--uid', '23110', '--gid', 'posta-receiver', '--no-create-home', '--no-log-init', 'posta-receiver'])
    return {'build': json.loads(result.stdout), 'install': json.loads(installed.stdout)}


def _prepare_diagnostics(selected):
    build = Path('/var/lib/posta-provider-diagnostics-release-build')
    build.mkdir(mode=0o755)
    for directory in ('inputs', 'releases'):
        (build / directory).mkdir(mode=0o700)
        os.chown(build / directory, selected.BUILDER_UID, selected.BUILDER_GID)
    for source, name, mode in (
        (Path('/fixture-deps/node'), 'node', 0o555),
        (ROOT / 'scripts/posta-operational-provider-diagnostics.mjs', 'posta-operational-provider-diagnostics.mjs', 0o444),
        (ROOT / 'scripts/posta-provider-diagnostics-openat.py', 'posta-provider-diagnostics-openat.py', 0o555),
        (ROOT / 'infra/aws/candidates/paired/posta-provider-diagnostics.service', 'posta-provider-diagnostics.service', 0o644)):
        selected._copy_owned(source, build / 'inputs' / name, mode, selected.BUILDER_UID, selected.BUILDER_GID)
    selected._copy_tree_owned(ROOT / 'server', build / 'server', selected.BUILDER_UID, selected.BUILDER_GID)
    adaptation = None
    if os.environ.get('POSTA_SYSTEMD_DIAGNOSTICS_POSITIVE_FIXTURE') == '1':
        source = build / 'server/operational-provider-diagnostics.mjs'
        original = source.read_bytes()
        changed = original.decode()
        for service, prefix in (('email', 'ses'), ('sns', 'sns'), ('sts', 'sts')):
            before = '`https://' + service + '.${config.region}.amazonaws.com`'
            after = '"http://127.0.0.1:4312/' + prefix + '"'
            if changed.count(before) != 1:
                raise RuntimeError('diagnostic fixture endpoint patch unavailable')
            changed = changed.replace(before, after)
        source.write_text(changed)
        adaptation = {'factoryOnly': True, 'productionEndpointsChanged': False,
            'sourceSha256': hashlib.sha256(original).hexdigest(),
            'fixtureSha256': hashlib.sha256(changed.encode()).hexdigest(),
            'patch': 'Only staged factory HTTPS AWS endpoints replaced by fixed http://127.0.0.1:4312/{ses,sns,sts}; SDK and credentials remain real/synthetic respectively'}
    selected._write(Path('/etc/posta/intake/posta-provider-diagnostics-release-builder-identity.json'), selected._canonical({
        'version': 1, 'protocol': 'POSTA_PROVIDER_DIAGNOSTICS_RELEASE_BUILDER_IDENTITY_V1',
        'uid': selected.BUILDER_UID, 'gid': selected.BUILDER_GID, 'groups': [selected.BUILDER_GID]}), 0o444)
    result = _run(['/usr/bin/setpriv', f'--reuid={selected.BUILDER_UID}', f'--regid={selected.BUILDER_GID}',
        f'--groups={selected.BUILDER_GID}', '--bounding-set=-all', '--inh-caps=-all', '--ambient-caps=-all',
        '--no-new-privs', '/usr/bin/python3', '-I', '-B', str(ROOT / 'scripts/package-provider-diagnostics-release.py')],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=90,
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC'})
    if result.stderr:
        raise RuntimeError('application build unavailable')
    Path('/opt/posta/releases/operational-provider-diagnostics').mkdir(mode=0o755)
    installed = _run(['/usr/bin/python3', '-I', '-B', str(ROOT / 'scripts/install-provider-diagnostics-release.py')],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60,
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC'})
    if installed.stderr:
        raise RuntimeError('application install unavailable')
    _run(['groupadd', '--gid', '23108', 'posta-provider-diagnostics'])
    _run(['useradd', '--uid', '23108', '--gid', 'posta-provider-diagnostics', '--no-create-home', '--no-log-init', 'posta-provider-diagnostics'])
    return {'build': json.loads(result.stdout), 'install': json.loads(installed.stdout), 'adaptation': adaptation}


def _prepare_certificate_material(selected):
    _run(['groupadd', '--gid', '23112', 'posta-sns-certificate'])
    _run(['useradd', '--uid', '23112', '--gid', 'posta-sns-certificate', '--no-create-home', '--no-log-init', 'posta-sns-certificate'])
    _run(['groupadd', '--gid', '23113', 'posta-sns-certificate-channel'])
    for name in ('posta_supervisor_sns_certificate_pair.py', 'posta_supervisor_certificate_release.py'):
        selected._copy_owned(ROOT/'scripts'/name, Path('/opt/posta-supervisor/lib')/name, 0o444, 0, 0)
    for name, pin in (('posta-sns-certificate-service.py','posta-sns-certificate-service-sha256'),
            ('posta_sns_certificate_transport.py','posta-sns-certificate-transport-sha256'),
            ('posta_sns_certificate_pair_peer.py','posta-sns-certificate-pair-sha256')):
        source=ROOT/'scripts'/name
        selected._copy_owned(source, Path('/opt/posta/libexec')/name, 0o444, 0, 0)
        selected._write(Path('/etc/posta/intake')/pin, (hashlib.sha256(source.read_bytes()).hexdigest()+'\n').encode(), 0o400)
    selected._copy_owned(ROOT/'infra/aws/candidates/ingress/posta-sns-certificate.service', Path('/etc/systemd/system/posta-sns-certificate.service'), 0o644, 0, 0)
    anchor_raw=Path('/etc/posta/intake/posta-intake-main-anchor.json').read_bytes()
    anchor=json.loads(anchor_raw)
    diagnostics=json.loads(Path('/etc/posta/intake/posta-provider-diagnostics-config.json').read_bytes())
    config=dict(protocol='POSTA_SNS_CERTIFICATE_CONFIG_V1', **{key:anchor[key] for key in ('installationId','tenantId','storeId','generationId','epochId','policyVersion')}, region=diagnostics['region'], mainAnchorSha256=hashlib.sha256(anchor_raw).hexdigest())
    raw=selected._canonical(config)
    selected._write(Path('/etc/posta/intake/posta-sns-certificate-config.json'), raw, 0o400)
    selected._write(Path('/etc/posta/intake/posta-sns-certificate-config-sha256'), (hashlib.sha256(raw).hexdigest()+'\n').encode(), 0o400)
    tls_fixture = None
    if os.environ.get('POSTA_SYSTEMD_CERTIFICATE_TLS_FIXTURE') == '1':
        spec=importlib.util.spec_from_file_location('systemd_sns_tls_fixture', ROOT/'tests/linux/systemd-sns-tls-fixture.py')
        module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
        tls_fixture=module.prepare(diagnostics)
    return {'configSha256':hashlib.sha256(raw).hexdigest(), 'awsCredentials':False, 'tlsExternalVerified':False, 'tlsFixture':tls_fixture}


def _prepare_diagnostics_material(selected):
    root = Path('/etc/posta/intake')
    anchor = json.loads((root / 'posta-intake-main-anchor.json').read_text())
    config = dict(protocol='POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V1',
        **{key: anchor[key] for key in ('installationId', 'generationId', 'epochId', 'tenantId', 'ownerEmail')},
        sender='mail@example.invalid', region='us-east-2', accountId='123456789012',
        roleArn='arn:aws:iam::123456789012:role/ReadOnlyPosta', identity='example.invalid',
        configurationSet='posta-marketing', topicArn='arn:aws:sns:us-east-2:123456789012:posta',
        subscriptionArn='arn:aws:sns:us-east-2:123456789012:posta:11111111-1111-4111-8111-111111111111',
        appUrl='https://posta.rhcursos.com.br', sendEnabled=True, providerMode='ses')
    raw = selected._canonical(config)
    selected._write(root / 'posta-provider-diagnostics-config.json', raw, 0o400)
    selected._write(root / 'posta-provider-diagnostics-config-sha256', (hashlib.sha256(raw).hexdigest()+'\n').encode(), 0o400)
    credential = dict(accessKeyId='ASIA'+'A'*16, secretAccessKey='A'*40, sessionToken='syntheticOnly',
        expiration=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat())
    selected._write(root / 'posta-provider-diagnostics-credentials.json', selected._canonical(credential), 0o400)
    peer = ROOT / 'scripts/posta_provider_diagnostics_peer.py'
    selected._copy_owned(peer, Path('/opt/posta/libexec/posta_provider_diagnostics_peer.py'), 0o444, 0, 0)
    selected._write(root / 'posta-diagnostics-peer-sha256', (hashlib.sha256(peer.read_bytes()).hexdigest()+'\n').encode(), 0o400)
    if os.environ.get('POSTA_SYSTEMD_DIAGNOSTICS_POSITIVE_FIXTURE') == '1':
        error = Path('/run/posta-provider-http-fixture.stderr').open('wb')
        process = subprocess.Popen(['/usr/bin/python3', '-I', '-B', str(ROOT / 'tests/helpers/provider-diagnostics-http-fixture.py')],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=error,
            env={'PATH':'/usr/bin:/bin', 'POSTA_PROVIDER_HTTP_FIXTURE':'1'}, close_fds=True)
        ready, _, _ = select.select([process.stdout], [], [], 10)
        if not ready or process.stdout.readline() != b'POSTA_PROVIDER_HTTP_FIXTURE_READY\n':
            raise RuntimeError('diagnostic HTTP fixture unavailable')
        process.stdout.close()
        error.close()



def _roles():
    specification = importlib.util.spec_from_file_location('ingress_proof_roles_for_composition', ROOT / 'tests/linux/ingress-proof-roles.py')
    module = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(module)
    return module


def _prepare_witness(selected):
    """Fixture witness identity and key, created before any manifest that pins the key."""
    roles = _roles()
    _run(['useradd', '--system', '--no-create-home', '--user-group', '--shell', '/usr/sbin/nologin', roles.WITNESS_USER])
    for path in (Path('/run/posta-fixture-witness'), Path('/var/lib/posta-fixture-witness')):
        path.mkdir(mode=0o700 if 'lib' in path.parts else 0o755)
        shutil.chown(path, roles.WITNESS_USER, roles.WITNESS_USER)
    key = Path('/run/posta-fixture-witness/key.pem')
    _run(['/usr/bin/openssl', 'genpkey', '-algorithm', 'ed25519', '-out', str(key)], capture_output=True, timeout=10)
    key.chmod(0o600)
    shutil.chown(key, roles.WITNESS_USER, roles.WITNESS_USER)
    der = _run(['/usr/bin/openssl', 'pkey', '-in', str(key), '-pubout', '-outform', 'DER'], capture_output=True, timeout=10).stdout
    public = base64.urlsafe_b64encode(der[-32:]).decode('ascii').rstrip('=')
    Path('/opt/posta-fixture-witness').mkdir(mode=0o755)
    selected._copy_owned(ROOT / 'tests/linux/ingress-proof-fixture-witness.py', Path('/opt/posta-fixture-witness/witness.py'), 0o444, 0, 0)
    selected._copy_owned(ROOT / 'scripts/posta_ingress_proof.py', Path('/opt/posta-fixture-witness/posta_ingress_proof.py'), 0o444, 0, 0)
    selected._write(Path('/etc/systemd/system') / roles.WITNESS, roles.WITNESS_UNIT.encode('ascii'), 0o644, 0, 0)
    return public


def _seed_ingress_witness(selected, state):
    """Pin the anchor installation and seed the witness after the ledger tip is final."""
    roles = _roles()
    anchor = json.loads(Path('/var/lib/posta-main-checkpoint-migration/anchor.json').read_bytes())
    ledger = selected._module('fixture_witness_ledger', ROOT / 'scripts/posta_generation_ledger.py')
    proof = selected._module('fixture_witness_proof', ROOT / 'scripts/posta_ingress_proof.py')
    Path('/etc/posta-fixture').mkdir(mode=0o755)
    selected._write(Path('/etc/posta-fixture/installation'), (anchor['installationId'] + '\n').encode('ascii'), 0o644, 0, 0)
    tip = roles.tip(ledger)
    boot = Path('/proc/sys/kernel/random/boot_id').read_text(encoding='ascii').strip()
    sealed = roles.seal(proof, anchor['installationId'], str(anchor['mainDev']), str(anchor['mainIno']), tip, boot=boot)
    record = sealed if state == 'sealed' else roles.open_after(proof, sealed, tip)
    roles.witness_state(state, record, 7)
    return {'state': state, 'installationId': anchor['installationId'], 'ledgerTipSha256': tip,
            'sealRecordSha256': proof.record_sha256(sealed), 'recordSha256': proof.record_sha256(record), 'revision': 7}


PRODUCTION_PEER = os.environ.get('POSTA_SYSTEMD_PRODUCTION_PEER_FIXTURE', '')


def _prepare_owner_ses(selected):
    """Policy 11 (E1): install the INERT sender, its launcher, FD34 peer and broker.

    The release is built and installed by the inert packager and installer: its
    entry imports nothing and only prints one marker. No SES credential exists anywhere.
    The duplicate-fd negative installs a measured mutant of the FD34 peer that
    keeps a second descriptor of the supervisor's socket.
    """
    if OWNER_SES_MODE not in OWNER_SES_MODES:
        raise RuntimeError('owner SES composition unavailable')
    _run(['groupadd', '--gid', '23114', 'posta-owner-ses'])
    _run(['useradd', '--uid', '23114', '--gid', 'posta-owner-ses', '--no-create-home', '--no-log-init', 'posta-owner-ses'])
    _run(['groupadd', '--gid', '23115', 'posta-owner-ses-channel'])
    _run(['usermod', '--append', '--groups', 'posta-owner-ses-channel', 'posta-owner-ses'])
    libexec = Path('/opt/posta/libexec')
    selected._copy_owned(ROOT/'scripts/posta_supervisor_owner_ses_pair.py',
                         Path('/opt/posta-supervisor/lib/posta_supervisor_owner_ses_pair.py'), 0o444, 0, 0)
    # S1: the release, launcher, unit, FD34 peer and its digest credential come from the
    # production inert packager and installer, never from hand-placed files.
    build = Path('/var/lib/posta-owner-ses-release-build')
    build.mkdir(mode=0o755)
    for directory in ('inputs', 'releases'):
        (build/directory).mkdir(mode=0o700)
        os.chown(build/directory, selected.BUILDER_UID, selected.BUILDER_GID)
    for source, name, mode in (
        (Path('/fixture-deps/node'), 'node', 0o555),
        (ROOT/'scripts/posta-operational-owner-ses-inert.mjs', 'posta-operational-owner-ses-inert.mjs', 0o444),
        (ROOT/'scripts/posta-owner-ses-supervised-openat.py', 'posta-owner-ses-supervised-openat.py', 0o555),
        (ROOT/'infra/aws/candidates/owner-ses-inert/posta-owner-ses.service', 'posta-owner-ses.service', 0o644),
        (ROOT/'scripts/posta_owner_ses_pair_peer.py', 'posta_owner_ses_pair_peer.py', 0o555)):
        selected._copy_owned(source, build/'inputs'/name, mode, selected.BUILDER_UID, selected.BUILDER_GID)
    selected._write(Path('/etc/posta/intake/posta-owner-ses-release-builder-identity.json'), selected._canonical({
        'version': 1, 'protocol': 'POSTA_OWNER_SES_RELEASE_BUILDER_IDENTITY_V1',
        'uid': selected.BUILDER_UID, 'gid': selected.BUILDER_GID, 'groups': [selected.BUILDER_GID]}), 0o444)
    built = _run(['/usr/bin/setpriv', f'--reuid={selected.BUILDER_UID}', f'--regid={selected.BUILDER_GID}',
        f'--groups={selected.BUILDER_GID}', '--bounding-set=-all', '--inh-caps=-all', '--ambient-caps=-all',
        '--no-new-privs', '/usr/bin/python3', '-I', '-B', str(ROOT/'scripts/package-owner-ses-inert-release.py')],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=90,
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC'})
    if built.stderr:
        raise RuntimeError('owner SES inert build unavailable')
    Path('/opt/posta/releases/operational-owner-ses').mkdir(mode=0o755)
    installed = _run(['/usr/bin/python3', '-I', '-B', str(ROOT/'scripts/install-owner-ses-inert-release.py')],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60,
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC'})
    if installed.stderr:
        raise RuntimeError('owner SES inert install unavailable')
    peer = libexec/'posta_owner_ses_pair_peer.py'
    digest = Path('/etc/posta/intake/posta-owner-ses-pair-peer-sha256')
    if OWNER_SES_MODE == 'duplicate-fd':
        # The installer pins the real peer; the negative then swaps in a measured mutant
        # (digest credential included), exactly as a compromised build would.
        text = peer.read_text()
        anchor = "        channel.sendall(_canonical(dict(protocol=PROTOCOL, op='installed'"
        if text.count(anchor) != 1:
            raise RuntimeError('owner SES mutant unavailable')
        mutant = text.replace(anchor, "        os.dup(CHANNEL_FD)\n" + anchor).encode()
        for path, data, mode in ((peer, mutant, 0o444), (digest, (hashlib.sha256(mutant).hexdigest()+'\n').encode(), 0o400)):
            path.chmod(0o644)
            path.write_bytes(data)
            path.chmod(mode)
    selection = json.loads(Path('/etc/posta/intake/posta-owner-ses-release-selection.json').read_bytes())
    entry = Path(selection['releaseDir'])/'app/intake-coordinator-context.mjs'
    return {'mode': OWNER_SES_MODE, 'releaseSha256': selection['manifestSha256'],
            'entrySha256': hashlib.sha256(entry.read_bytes()).hexdigest(),
            'build': json.loads(built.stdout), 'install': json.loads(installed.stdout),
            'sesCredential': False, 'transport': False}


def _mutate_owner_ses_after_measurement():
    """Fail-closed negatives applied after the manifest pinned every byte."""
    if OWNER_SES_MODE == 'swapped-pin':
        # The pinned FD34 peer is swapped: the supervisor's capture must refuse.
        target = Path('/opt/posta/libexec/posta_owner_ses_pair_peer.py')
        raw = target.read_bytes() + b'\n# swapped after measurement\n'
        target.chmod(0o644); target.write_bytes(raw); target.chmod(0o444)
    elif OWNER_SES_MODE == 'unmeasured-release':
        # The selected release's entry no longer matches its measured manifest.
        selection = json.loads(Path('/etc/posta/intake/posta-owner-ses-release-selection.json').read_bytes())
        entry = Path(selection['releaseDir'])/'app/intake-coordinator-context.mjs'
        for directory in (entry.parent,):
            directory.chmod(0o755)
        entry.chmod(0o644)
        # Same size, different bytes: only the measured digest can refuse it.
        raw = entry.read_bytes()
        if raw.count(b'"ownerSes":"inert"') != 1:
            raise RuntimeError('owner SES mutant unavailable')
        entry.write_bytes(raw.replace(b'"ownerSes":"inert"', b'"ownerSes":"INERT"'))
        entry.chmod(0o444)
        entry.parent.chmod(0o555)


def _prepare_checkpoint_succession(selected, provision, witness_key=None):
    """Fixture-only endpoint patch; installed Python/peer/worker logic is real."""
    base=Path('/var/lib/posta-main-checkpoint-admin-build')
    base.mkdir(mode=0o755);os.chown(base,selected.BUILDER_UID,selected.BUILDER_GID)
    (base/'inputs').mkdir(mode=0o755)
    selected._copy_owned(Path('/fixture-deps/node'),base/'inputs/node',0o555,0,0)
    source=(ROOT/'scripts/package-main-checkpoint-admin.mjs').read_text()
    old="const root=resolve(fileURLToPath(new URL('..',import.meta.url))),base="
    if source.count(old)!=1:raise RuntimeError('fixture builder root unavailable')
    source=source.replace(old,"const root='/workspace',base=")
    source=source.replace("from 'esbuild'","from 'file:///workspace/node_modules/esbuild/lib/main.js'")
    patch_source="""{name:'fixed-loopback-administrative-fixture',setup(build){build.onLoad({filter:/main-checkpoint-administrative-authority\\.mjs$/},async args=>{let raw=readFileSync(args.path,'utf8');for(const [name,port]of [['DynamoDBClient',4055],['STSClient',4056]]){const from='new '+name+'(options)';if(raw.split(from).length!==2)throw Error('fixture patch unavailable');raw=raw.replace(from,'new '+name+'({...options,endpoint:\"http://127.0.0.1:'+port+'\"})');}return {contents:raw,loader:'js',resolveDir:args.path.slice(0,args.path.lastIndexOf('/'))};});}}"""
    if source.count("logLevel:'silent'}")!=1:raise RuntimeError('fixture builder policy unavailable')
    source=source.replace("logLevel:'silent'}","logLevel:'silent',plugins:["+patch_source+"]}")
    script=base/'inputs/fixture-builder.mjs';script.write_text(source);script.chmod(0o444)
    built=_run(['/usr/bin/setpriv','--reuid',str(selected.BUILDER_UID),'--regid',str(selected.BUILDER_GID),'--clear-groups','/fixture-deps/node',str(script)],capture_output=True,text=True,timeout=90,env={'PATH':'/usr/bin:/bin','ESBUILD_BINARY_PATH':'/workspace/node_modules/esbuild/bin/esbuild'})
    candidate=json.loads(built.stdout);manifest=base/'candidate/release.json'
    if candidate['candidateSha256']!=hashlib.sha256(manifest.read_bytes()).hexdigest():raise RuntimeError('candidate digest unavailable')
    selected._write(Path('/etc/posta/intake/posta-main-checkpoint-admin-candidate.sha256'),(candidate['candidateSha256']+'\n').encode(),0o400)
    result=_run(['/usr/bin/python3','-I','-B',str(ROOT/'scripts/install-main-checkpoint-admin.py'),'--install'],capture_output=True,text=True,timeout=30)
    for name in ('posta_main_checkpoint_preauthorization.py','posta-main-checkpoint-preauthorize.py'):
        # Policy 9: the production peer only speaks V1, so the fixture stand-in takes its place
        # before the manifest measures it; it verifies the witness with the manifest-pinned key.
        source = ROOT/'tests/linux/ingress-proof-fixture-peer.py' if witness_key and name.endswith('preauthorize.py') and not PRODUCTION_PEER else ROOT/'scripts'/name
        if PRODUCTION_PEER in ('skip-read', 'bad-signature', 'bad-open-signature') and name.endswith('preauthorize.py'):
            # Negative controls: mutants of the REAL peer, installed before the manifest measures it.
            text = source.read_text()
            decoded = "base64.urlsafe_b64decode(proof._signature(value['signature'])+'==')"
            tamper = "bytes([" + decoded + "[0]^1])+" + decoded + "[1:]"
            old, new = {'skip-read': ("observed=host.worker('observe-current')", "observed={'remoteState':'CONFIRMED','head':request['head'],'handoverSha256':request['handoverSha256'],'admission':False,'send':False}"),
                        'bad-signature': (decoded, tamper),
                        # Only the open confirmation (after the claim) is tampered.
                        'bad-open-signature': ("signature=" + decoded, "signature=" + tamper + " if value['payload'].get('state')=='open' else " + decoded)}[PRODUCTION_PEER]
            if text.count(old) != 1:
                raise RuntimeError('peer mutant unavailable')
            source = Path('/tmp/posta-peer-mutant.py')
            source.write_text(text.replace(old, new))
        selected._copy_owned(source,Path('/opt/posta-supervisor/lib')/name,0o555,0,0)
    if witness_key:
        selected._copy_owned(ROOT/'scripts/posta_ingress_proof.py',Path('/opt/posta-supervisor/lib/posta_ingress_proof.py'),0o444,0,0)
    owner_launcher = os.environ.get('POSTA_SYSTEMD_OWNER_LAUNCHER_FIXTURE') == '1'
    if owner_launcher:
        # Policy 10: the V5 owner launcher, its modules and the limiter are measured by the manifest.
        if not witness_key:
            raise RuntimeError('owner launcher composition requires the ingress proof')
        for name in ('posta_supervisor_owner_launcher.py', 'posta_supervisor_owner_revision.py',
                     'posta_supervisor_owner_binding.py', 'posta_supervisor_owner_dispatch.py',
                     'posta_owner_login_limiter.py'):
            selected._copy_owned(ROOT/'scripts'/name,Path('/opt/posta-supervisor/lib')/name,0o444,0,0)
    if OWNER_SES_MODE and not owner_launcher:
        raise RuntimeError('owner SES composition requires the owner launcher')
    selected._copy_owned(ROOT/'infra/aws/candidates/operational-v2/posta-main-checkpoint-preauthorize.service',Path('/etc/systemd/system/posta-main-checkpoint-preauthorize.service'),0o644,0,0)
    provision.write_manifest(provision.build_v2_manifest(diagnostics=True,succession=True,**({'ingress':True,'certificate':True,'ingress_witness':witness_key} if witness_key else {}),**({'owner_launcher':True} if owner_launcher else {}),**({'owner_ses':True} if OWNER_SES_MODE else {})),provision.V2_OUTPUT)
    _mutate_owner_ses_after_measurement()
    root=Path('/var/lib/posta-main-checkpoint-migration');anchor=json.loads((root/'anchor.json').read_bytes());link=json.loads((root/'link.json').read_bytes())
    sources={'preparedSelectionSha256':root/'prepared-selection.json','mainAnchorSha256':root/'anchor.json','migrationLinkSha256':root/'link.json','migrationSealSha256':root/'seal.json','sourceManifestSha256':root/'source-manifest.json','rebuildEvidenceSha256':root/'rebuild-evidence.json','finalizationEvidenceSha256':root/'finalization-evidence.json','releaseSelectionSha256':Path('/etc/posta/intake/posta-intake-coordinator-release-selection.json'),'supervisorManifestSha256':Path(provision.V2_OUTPUT),'coordinatorUnitSha256':Path('/etc/systemd/system/posta-intake-coordinator.service'),'rolePolicySha256':Path(provision.V2_POLICY)}
    value={'version':1,'protocol':'POSTA_MAIN_CHECKPOINT_ADMINISTRATIVE_SELECTION_V1','selectionId':str(uuid.uuid4()),**{name:hashlib.sha256(path.read_bytes()).hexdigest()for name,path in sources.items()},'handoverSha256':link['statement']['handoverSha256'],'target':{'path':'/var/lib/posta-intake-coordinator/main.sqlite','dev':anchor['mainDev'],'ino':anchor['mainIno']},'identity':{k:anchor[k]for k in ('installationId','storeId','generationId','epochId','policyVersion')},'head':anchor['genesis']}
    selected._write(root/'normal-supervisor-manifest.json',Path(provision.V2_OUTPUT).read_bytes(),0o444);os.chown(root/'normal-supervisor-manifest.json',0,23101)
    selected._write(root/'selection.json',selected._canonical(value),0o444);os.chown(root/'selection.json',0,23101)
    ledger=selected._module('fixture_succession_ledger',ROOT/'scripts/posta_generation_ledger.py')
    ledger.record_generation(str(uuid.uuid4()),'a'*32)
    return {'package':json.loads(result.stdout),'sdkEndpointPatch':{'DynamoDBClient':'http://127.0.0.1:4055','STSClient':'http://127.0.0.1:4056'},'selectionSha256':hashlib.sha256((root/'selection.json').read_bytes()).hexdigest(),'dirtySha256':hashlib.sha256(Path('/var/lib/posta-supervisor/generation.dirty').read_bytes()).hexdigest(),'authoritySynthetic':True,'productionActivated':False}


def _prepare_and_init():
    selected = _selected()
    if (
        sys.platform != "linux"
        or os.geteuid() != 0
        or os.getpid() != 1
        or not Path("/.dockerenv").is_file()
        or os.environ.get("POSTA_SYSTEMD_COMPOSITION_FIXTURE") != "1"
    ):
        raise RuntimeError("operational V2 systemd composition unavailable")

    _run(["groupadd", "--gid", str(selected.BUILDER_GID), "posta-release-builder"])
    _run(
        [
            "useradd",
            "--uid",
            str(selected.BUILDER_UID),
            "--gid",
            "posta-release-builder",
            "--no-create-home",
            "--no-log-init",
            "posta-release-builder",
        ]
    )
    sys.stderr.write("fixture-phase:coordinator-build\n"); sys.stderr.flush()
    node_digest = selected._prepare_release_inputs(Path("/fixture-deps/node"))
    if os.environ.get('POSTA_SYSTEMD_DIAGNOSTICS_FIXTURE') == '1':
        Path('/var/lib/posta-intake-release-build/inputs/posta-intake-coordinator.service').unlink()
        selected._copy_owned(ROOT / ('infra/aws/candidates/certificate/posta-intake-coordinator.service' if os.environ.get('POSTA_SYSTEMD_CERTIFICATE_FIXTURE') == '1' else 'infra/aws/candidates/ingress/posta-intake-coordinator.service' if os.environ.get('POSTA_SYSTEMD_INGRESS_FIXTURE') == '1' else 'infra/aws/candidates/checkpoint-v4/posta-intake-coordinator.service' if os.environ.get('POSTA_SYSTEMD_CHECKPOINT_V4_FIXTURE') == '1' else 'infra/aws/candidates/checkpoint-v3/posta-intake-coordinator.service' if os.environ.get('POSTA_SYSTEMD_CHECKPOINT_V3_FIXTURE') == '1' else 'infra/aws/candidates/diagnostics/posta-intake-coordinator.service'),
            Path('/var/lib/posta-intake-release-build/inputs/posta-intake-coordinator.service'),
            0o644, selected.BUILDER_UID, selected.BUILDER_GID)
        if os.environ.get('POSTA_SYSTEMD_INGRESS_PROOF_FIXTURE') == '1':
            # The certificate candidate is chosen before checkpoint-v3 and lacks the succession
            # wiring: policy 9 uses its own reviewed candidate (certificate plus succession).
            unit = Path('/var/lib/posta-intake-release-build/inputs/posta-intake-coordinator.service')
            unit.unlink()
            selected._copy_owned(ROOT / 'infra/aws/candidates/ingress-proof/posta-intake-coordinator.service', unit,
                0o644, selected.BUILDER_UID, selected.BUILDER_GID)
    if os.environ.get("POSTA_SYSTEMD_DOMAIN_FIXTURE") == "1":
        _prepare_domain_entry()
    if os.environ.get("POSTA_SYSTEMD_CLOSED_APPLICATION_FIXTURE") == "1":
        if (os.environ.get("POSTA_SYSTEMD_APPLICATION_FIXTURE") != "1"
            or any(os.environ.get(key) == "1" for key in (
                "POSTA_SYSTEMD_DOMAIN_FIXTURE", "POSTA_SYSTEMD_RECOVERY_FIXTURE",
                "POSTA_SYSTEMD_DIAGNOSTICS_FIXTURE", "POSTA_SYSTEMD_INGRESS_FIXTURE",
                "POSTA_SYSTEMD_CERTIFICATE_FIXTURE", "POSTA_SYSTEMD_CHECKPOINT_V3_FIXTURE",
                "POSTA_SYSTEMD_CHECKPOINT_V4_FIXTURE"))):
            raise RuntimeError("closed fixture requires Policy5")
        _prepare_closed_application_entry()
    _select_read_entry(Path('/var/lib/posta-intake-release-build/inputs/intake-coordinator-context.mjs'), False)
    try:
        build_fact = selected._run_real_packager()
    except subprocess.CalledProcessError as error:
        sys.stderr.write((error.stderr or b"packager unavailable").decode("utf-8", errors="replace"))
        raise
    selected._prepare_install_roots()
    if os.environ.get('POSTA_SYSTEMD_INGRESS_PROOF_FIXTURE') == '1':
        selected._write(Path('/etc/posta-fixture-ingress-proof-unit'), b'policy 9 fixture unit\n', 0o444, 0, 0)
    interpreter_before = selected._interpreter_alias_snapshot()
    install_result = _run(
        [
            "/usr/bin/python3",
            "-I",
            "-B",
            str(ROOT / "scripts/install-intake-coordinator-release.py"),
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=60,
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "TZ": "UTC"},
    )
    if install_result.stderr:
        raise RuntimeError("operational V2 systemd composition unavailable")
    install_fact = json.loads(install_result.stdout)
    sys.stderr.write("fixture-phase:application-build\n"); sys.stderr.flush()
    application_fact = _prepare_application(selected) if os.environ.get('POSTA_SYSTEMD_APPLICATION_FIXTURE') == '1' else None
    sys.stderr.write("fixture-phase:diagnostics-build\n"); sys.stderr.flush()
    diagnostics_fact = _prepare_diagnostics(selected) if os.environ.get('POSTA_SYSTEMD_DIAGNOSTICS_FIXTURE') == '1' else None
    sys.stderr.write("fixture-phase:receiver-build\n"); sys.stderr.flush()
    receiver_fact = _prepare_receiver(selected) if os.environ.get('POSTA_SYSTEMD_INGRESS_FIXTURE') == '1' else None
    sys.stderr.write("fixture-phase:integrity-chain\n"); sys.stderr.flush()
    selected._install_integrity_chain()
    if application_fact:
        provision = selected._module('fixture_application_provision', ROOT / 'scripts/prepare-supervisor-integrity.py')
        provision.write_manifest(provision.build_v2_policy(application=True), provision.V2_POLICY)
        provision.write_manifest(provision.build_v2_manifest(application=True), provision.V2_OUTPUT)
    _run(['groupadd', '--gid', '23107', 'posta-domain'])
    if diagnostics_fact:
        _run(['groupadd', '--gid', '23109', 'posta-diagnostics'])
    if receiver_fact:
        _run(['groupadd', '--gid', '23111', 'posta-ingress'])
        for name in ('posta_supervisor_ingress_pair.py', 'posta_supervisor_receiver_release.py'):
            selected._copy_owned(ROOT / 'scripts' / name, Path('/opt/posta-supervisor/lib') / name, 0o444, 0, 0)
        peer = ROOT / 'scripts/posta_ingress_pair_peer.py'
        selected._copy_owned(peer, Path('/opt/posta/libexec/posta_ingress_pair_peer.py'), 0o444, 0, 0)
        selected._write(Path('/etc/posta/intake/posta-ingress-pair-peer-sha256'), (hashlib.sha256(peer.read_bytes()).hexdigest()+'\n').encode(), 0o400)
    selected._copy_owned(ROOT / 'scripts/publish-supervisor-recovery.py',
        Path('/opt/posta-supervisor/lib/publish-supervisor-recovery.py'), 0o444, 0, 0)
    selected._copy_owned(ROOT / 'scripts/provision-intake-auth-key.py',
        Path('/opt/posta-supervisor/lib/provision-intake-auth-key.py'), 0o555, 0, 0)
    if selected._interpreter_alias_snapshot() != interpreter_before:
        raise RuntimeError("operational V2 systemd composition unavailable")

    # This fixed service identity is not one of the four supervised role
    # identities generated by the V2 policy, but its socket group must exist
    # before systemd can materialize the real authority dispatch listener.
    dispatch_uid = selected.ROLE_UID_BASE + len(selected._module(
        "fixture_v2_roles_for_dispatch_identity",
        ROOT / "scripts/prepare-supervisor-integrity.py",
    ).V2_ROLES)
    _run(["groupadd", "--gid", str(dispatch_uid), "posta-authority-v2-dispatch"])
    _run(
        [
            "useradd",
            "--uid",
            str(dispatch_uid),
            "--gid",
            "posta-authority-v2-dispatch",
            "--no-create-home",
            "--no-log-init",
            "posta-authority-v2-dispatch",
        ]
    )

    state = Path("/var/lib/posta-supervisor")
    state.mkdir(parents=True, mode=0o700)
    os.chown(state, 0, 0)
    os.chmod(state, 0o700)
    sys.stderr.write("fixture-phase:materializer\n"); sys.stderr.flush()
    materializer_pid, materializer_ready = _start_materializer()
    certificate_fact = None
    owner_ses_fact = None
    ingress_proof = os.environ.get('POSTA_SYSTEMD_INGRESS_PROOF_FIXTURE') == '1'
    if OWNER_SES_MODE and not (os.environ.get('POSTA_SYSTEMD_OWNER_LAUNCHER_FIXTURE') == '1' and diagnostics_fact):
        raise RuntimeError('owner SES composition requires policy 10')
    if os.environ.get('POSTA_SYSTEMD_OWNER_LAUNCHER_FIXTURE') == '1' and not ingress_proof:
        raise RuntimeError('owner launcher composition requires the ingress proof')
    if ingress_proof and not (os.environ.get('POSTA_SYSTEMD_CHECKPOINT_V3_FIXTURE') == '1' and receiver_fact and
                              os.environ.get('POSTA_SYSTEMD_CERTIFICATE_FIXTURE') == '1'):
        raise RuntimeError('ingress proof composition requires succession, ingress and certificate')
    if diagnostics_fact:
        _prepare_diagnostics_material(selected)
        if os.environ.get('POSTA_SYSTEMD_CERTIFICATE_FIXTURE') == '1':
            certificate_fact = _prepare_certificate_material(selected)
        if OWNER_SES_MODE:
            owner_ses_fact = _prepare_owner_ses(selected)
        provision.write_manifest(provision.build_v2_policy(diagnostics=True, ingress=bool(receiver_fact), certificate=bool(certificate_fact), ingress_proof=ingress_proof, owner_launcher=os.environ.get('POSTA_SYSTEMD_OWNER_LAUNCHER_FIXTURE') == '1', owner_ses=bool(OWNER_SES_MODE)), provision.V2_POLICY)
        provision.write_manifest(provision.build_v2_manifest(diagnostics=True, ingress=bool(receiver_fact), certificate=bool(certificate_fact)), provision.V2_OUTPUT)
    ledger_directory = Path('/var/lib/posta-authority-v2-dispatch')
    ledger_directory.mkdir(mode=0o700, exist_ok=True)
    os.chown(ledger_directory, dispatch_uid, dispatch_uid)
    os.chmod(ledger_directory, 0o700)
    dispatcher = selected._module('fixture_dispatch_ledger', ROOT / 'scripts/posta-authority-v2-dispatch-openat.py')
    anchor = json.loads(Path('/etc/posta/intake/posta-authority-v2-dispatch-anchor.json').read_text())
    key = Path('/etc/posta/intake/posta-authority-v2-dispatch-ledger-key').read_bytes()
    previous_uid, previous_gid = os.geteuid(), os.getegid()
    try:
        os.setegid(dispatch_uid)
        os.seteuid(dispatch_uid)
        ledger = dispatcher.DurableDispatchLedger.provision(dispatcher.LEDGER_PATH, anchor, key)
        ledger.close()
        try:
            dispatcher.DurableDispatchLedger.provision(dispatcher.LEDGER_PATH, anchor, key)
        except RuntimeError:
            pass
        else:
            raise RuntimeError('dispatcher ledger overwrite accepted')
    finally:
        os.seteuid(previous_uid)
        os.setegid(previous_gid)
        key = b'\0' * len(key)
    # D1 order: witness key, then policy/manifest pinning it, then succession, then the seal seed.
    witness_key = _prepare_witness(selected) if ingress_proof else None
    succession_fact = _prepare_checkpoint_succession(selected, provision, witness_key) if os.environ.get('POSTA_SYSTEMD_CHECKPOINT_V3_FIXTURE') == '1' else None
    witness_fact = _seed_ingress_witness(selected, os.environ.get('POSTA_SYSTEMD_INGRESS_WITNESS_STATE', 'sealed')) if ingress_proof else None
    if witness_fact:
        witness_fact['publicKeyEd25519'] = witness_key
    sys.stderr.write("fixture-phase:credential-preflight\n"); sys.stderr.flush()
    credentials = _preflight_unit_credentials()
    prepared = {
        "build": build_fact,
        "succession": succession_fact,
        "ingressWitness": witness_fact,
        "application": application_fact,
        "diagnostics": diagnostics_fact,
        "receiver": receiver_fact,
        "certificate": certificate_fact,
        "ownerSes": owner_ses_fact,
        "supervisorManifest": json.loads(Path("/opt/posta-supervisor/lib/posta-supervisor-v2-integrity.json").read_text()),
        "install": install_fact,
        "interpreterAliasIntact": True,
        "nodeRuntimeSha256": node_digest,
        "materializerPid": materializer_pid,
        "materializer": materializer_ready,
        "credentialSourcesPreflighted": len(credentials),
    }
    Path("/run/posta-systemd-composition-prepared.json").write_text(
        json.dumps(prepared, sort_keys=True) + "\n", encoding="ascii"
    )
    if Path("/fixture-deps/closed-e2-projection-pin.json").is_file():
        _run(["/usr/bin/python3", "-I", "-B", str(CLOSED_PROBE), "--stage-e2-pair"], timeout=10)
    if os.environ.get("POSTA_SYSTEMD_NATIVE_CLOSED_E2_FIXTURE") == "1":
        if os.environ.get("POSTA_SYSTEMD_CLOSED_APPLICATION_FIXTURE") != "1":
            raise RuntimeError("native E2 proof requires the CLOSED pair fixture")
        originals = Path("/run/posta-closed-e2-originals")
        originals.mkdir(mode=0o700)
        result = subprocess.run(["/fixture-deps/node", "--test", "--test-reporter=tap",
            "--test-name-pattern=projects the genuine offline",
            str(ROOT / "tests/main-checkpoint-receipt-migration-materializer.test.mjs")],
            env={**os.environ, "TMPDIR": str(originals), "POSTA_TEST_PROVE_NATIVE_CLOSED_E2": "1"},
            capture_output=True, text=True, timeout=60, check=False)
        prefix = "# POSTA_NATIVE_CLOSED_E2 "
        lines = [line.removeprefix(prefix) for line in result.stdout.splitlines() if line.startswith(prefix)]
        if result.returncode or len(lines) != 1:
            raise RuntimeError(result.stdout + result.stderr)
        prepared["nativeClosedE2"] = json.loads(lines[0])
        Path("/run/posta-systemd-composition-prepared.json").write_text(
            json.dumps(prepared, sort_keys=True) + "\n", encoding="ascii")
    # systemd 252 builds credentials in a short-lived child mount namespace.
    # Its credential mount must propagate back to PID 1 inside this container.
    # Docker's private /run tmpfs otherwise leaves only root-owned placeholders.
    _run(["/usr/bin/mount", "--make-shared", "/run"])
    os.execv("/sbin/init", ("/sbin/init",))


def _docker(arguments, **options):
    return subprocess.run(["docker", *arguments], **options)


def _wait_systemd(name):
    for _attempt in range(480):
        result = _docker(
            ["exec", name, "systemctl", "is-system-running"],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=5,
        )
        if result.stdout.strip() in ("running", "degraded"):
            return result.stdout.strip()
        state = _docker(["inspect", "--format", "{{.State.Running}}", name], check=False, capture_output=True, text=True, timeout=5)
        if state.stdout.strip() != "true":
            break
        time.sleep(0.25)
    raise RuntimeError("operational V2 systemd composition unavailable")


def _unit_state(name, unit):
    result = _docker(
        [
            "exec",
            name,
            "systemctl",
            "show",
            "--no-pager",
            "--property=LoadState,ActiveState,SubState,Result,MainPID,ControlGroup,InvocationID",
            unit,
        ],
        check=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=5,
    )
    values = {}
    for line in result.stdout.splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            values[key] = value
    return values


def _all_active(states, dependencies):
    return all(state.get("ActiveState") == "active" for state in states.values()) and all(
        state.get("ActiveState") == "active" for state in dependencies.values()
    )


def _observe_until_settled(name, seconds=22, extra_units=()):
    # One observer inside the isolated container avoids starting another
    # Docker exec for every sample while the supervisor verifies the roles.
    services = (*POSTA_UNITS, *extra_units)
    units = (*services, *DEPENDENCY_UNITS)
    batch = _docker(["exec", name, "/usr/bin/python3", "-I", "-B", "-c", r"""
import json, subprocess, sys, time
deadline = time.monotonic() + float(sys.argv[1])
units = sys.argv[2:]
while True:
    result = subprocess.run(["systemctl", "show", "--no-pager",
        "--property=Id,LoadState,ActiveState,SubState,Result,MainPID,ControlGroup,InvocationID",
        *units], check=True, capture_output=True, text=True, timeout=5)
    observed = {}
    for block in result.stdout.rstrip("\n").split("\n\n"):
        lines = block.splitlines()
        values = dict(line.split("=", 1) for line in lines)
        if len(values) != len(lines):
            raise RuntimeError("duplicate systemd property")
        unit = values.pop("Id", None)
        if unit not in units or unit in observed:
            raise RuntimeError("unexpected systemd unit")
        observed[unit] = values
    if set(observed) != set(units):
        raise RuntimeError("missing systemd unit")
    states = [row["ActiveState"] for row in observed.values()]
    if all(state == "active" for state in states) or "failed" in states or time.monotonic() >= deadline:
        print(json.dumps(observed))
        break
    time.sleep(.5)
""", str(seconds), *units], check=True, stdout=subprocess.PIPE, text=True, timeout=seconds+5)
    observed = json.loads(batch.stdout)
    return ({unit: observed[unit] for unit in services},
            {unit: observed[unit] for unit in DEPENDENCY_UNITS})


def _coordinator_credential_dac_probe(name, states):
    target = "/run/credentials/posta-intake-coordinator.service/posta-intake-spool-anchor"
    coordinator_pid = int(states["posta-intake-coordinator.service"].get("MainPID", "0"))
    if coordinator_pid <= 1:
        return {"denied": False, "reason": "coordinator-not-running"}
    source = _docker(
        [
            "exec", name, "/usr/bin/nsenter", "-t", str(coordinator_pid), "-m", "--",
            "/usr/bin/stat", "-c", "%u:%g:%a:%s", target,
        ],
        check=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=5,
    )
    if source.returncode != 0 or not source.stdout.strip().startswith(("23101:0:400:", "23101:23101:400:")):
        return {"denied": False, "reason": "credential-not-observed"}
    identities = {
        "posta-witness-observe.service": (23102, 23102),
        "posta-witness-egress-main.service": (23103, 23103),
        "posta-witness-egress-dlq.service": (23104, 23104),
    }
    if 'posta-application.service' in states:
        identities['posta-application.service'] = (23106, 23106)
    # The supervisor host scan drops the generation as soon as a role-UID process outside the
    # generation exists, so a per-probe nsenter races that drop. Every mount namespace is pinned
    # by a descriptor first; the probes then run against the pinned namespaces whatever the
    # supervisor does next. The scan is not weakened.
    pids = {}
    for unit in identities:
        pid = int(states[unit].get("MainPID", "0"))
        if pid > 1:
            pids[unit] = pid
    script = """
import ctypes,json,os,sys
spec=json.loads(sys.argv[1])
libc=ctypes.CDLL(None,use_errno=True)
held={}
for unit,item in spec['units'].items():
    try:held[unit]=os.open('/proc/%d/ns/mnt'%item['pid'],os.O_RDONLY)
    except OSError:pass
out={}
for unit,item in spec['units'].items():
    if unit not in held:
        out[unit]={'exitCode':1,'observed':''};continue
    read,write=os.pipe()
    child=os.fork()
    if child==0:
        os.close(read)
        try:
            if libc.setns(held[unit],0x00020000)!=0:os._exit(2)
            os.setgroups([]);os.setgid(item['gid']);os.setuid(item['uid'])
            try:
                f=os.open(spec['target'],os.O_RDONLY|os.O_NOFOLLOW);os.close(f);os.write(write,b'OPENED')
            except OSError as x:
                os.write(write,str(x.errno).encode())
            os._exit(0)
        except BaseException:
            os._exit(3)
    os.close(write)
    data=os.read(read,64).decode();os.close(read)
    _,status=os.waitpid(child,0)
    out[unit]={'exitCode':os.waitstatus_to_exitcode(status),'observed':data}
print(json.dumps(out))
"""
    spec = {"target": target, "units": {unit: {"pid": pid, "uid": identities[unit][0], "gid": identities[unit][1]} for unit, pid in pids.items()}}
    ran = _docker(["exec", name, "/usr/bin/python3", "-I", "-B", "-c", script, json.dumps(spec)],
        check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=20)
    results = json.loads(ran.stdout) if ran.returncode == 0 and ran.stdout.strip() else {}
    probes = {}
    for unit, (uid, gid) in identities.items():
        item = results.get(unit)
        if item is None:
            probes[unit] = {"denied": False, "uid": uid, "gid": gid, "errno": None}
            continue
        observed = item["observed"].strip()
        probes[unit] = {
            "denied": item["exitCode"] == 0 and (observed in ("1", "13") or (unit in ("posta-witness-observe.service", "posta-application.service") and observed == "2")),
            "mechanism": "namespace-mask" if observed == "2" else "dac" if observed in ("1", "13") else "unverified",
            "uid": uid,
            "gid": gid,
            "errno": int(observed) if observed.isdecimal() else None,
            "exitCode": item["exitCode"],
        }
    return {
        "denied": all(item["denied"] for item in probes.values()),
        "credentialStat": source.stdout.strip(),
        "probes": probes,
    }


def _diagnostics_credential_isolation_probe(name, states):
    target = '/run/credentials/posta-provider-diagnostics.service/posta-provider-diagnostics-credentials'
    source_path = '/etc/posta/intake/posta-provider-diagnostics-credentials.json'
    service = 'posta-provider-diagnostics.service'
    pid = int(states.get(service, {}).get('MainPID', '0'))
    if pid <= 1:
        raise RuntimeError('diagnostic credential isolation unavailable')
    metadata = _docker(['exec', name, '/usr/bin/nsenter', '-t', str(pid), '-m', '--',
        '/usr/bin/stat', '-c', '%u:%g:%a:%s', target], check=True, capture_output=True, text=True, timeout=5).stdout.strip()
    source_metadata = _docker(['exec', name, '/usr/bin/stat', '-c', '%u:%g:%a:%s', source_path],
        check=True, capture_output=True, text=True, timeout=5).stdout.strip()
    if not metadata.startswith(('23108:0:400:', '23108:23108:400:')) or not source_metadata.startswith('0:0:400:'):
        raise RuntimeError('diagnostic credential isolation metadata unavailable')
    probes = {}
    for role in (service, 'posta-intake-coordinator.service', 'posta-application.service'):
        role_pid = int(states.get(role, {}).get('MainPID', '0'))
        if role_pid <= 1:
            raise RuntimeError('diagnostic credential isolation role unavailable')
        status = _docker(['exec', name, '/usr/bin/cat', f'/proc/{role_pid}/status'],
            check=True, capture_output=True, text=True, timeout=5).stdout
        rows = dict(line.split(':',1) for line in status.splitlines() if ':' in line)
        uids = tuple(int(value) for value in rows['Uid'].split())
        gids = tuple(int(value) for value in rows['Gid'].split())
        groups = tuple(int(value) for value in rows['Groups'].split())
        expected = {'posta-provider-diagnostics.service':23108, 'posta-intake-coordinator.service':23101,
                    'posta-application.service':23106}[role]
        if uids != (expected,)*4 or gids != (expected,)*4:
            raise RuntimeError('diagnostic credential isolation identity unavailable')
        code = """import json,os
paths = %r
results = {}
for label,path in paths.items():
    descriptor = None
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        os.read(descriptor,1)
        results[label] = {'readAllowed':True,'errno':None,'mechanism':'read-confirmed'}
    except OSError as error:
        results[label] = {'readAllowed':False,'errno':error.errno,
            'mechanism':'namespace-mask' if error.errno==2 else 'dac' if error.errno in (1,13) else 'unverified'}
    finally:
        if descriptor is not None:os.close(descriptor)
print(json.dumps(results,sort_keys=True))
""" % ({'loadCredential':target} if role == service else {'loadCredential':target,'rootSource':source_path})
        result = _docker(['exec', name, '/usr/bin/nsenter', '-t', str(role_pid), '-m', '--',
            '/usr/bin/setpriv', f'--reuid={expected}', f'--regid={expected}',
            '--groups='+','.join(str(value) for value in groups), '--bounding-set=-all', '--inh-caps=-all',
            '--ambient-caps=-all', '--no-new-privs', '/usr/bin/python3', '-I', '-B', '-c', code],
            check=True, capture_output=True, text=True, timeout=5)
        probes[role] = {'uid':expected,'gid':expected,'supplementaryGroups':list(groups),'paths':json.loads(result.stdout)}
    if probes[service]['paths']['loadCredential']['readAllowed'] is not True:
        raise RuntimeError('diagnostic own credential unreadable')
    if any(item['readAllowed'] or item['errno'] not in (1,2,13)
           for role, probe in probes.items() if role != service for item in probe['paths'].values()):
        raise RuntimeError('diagnostic credential exposed')
    return {'passed':True,'diagnosticCredentialStat':metadata,'rootSourceStat':source_metadata,
            'credentialBytesLogged':False,'realRoleSupplementaryGroupsPreserved':True,'probes':probes}


def _failure_location(name, unit, helper):
    # Dependency directives cannot be cleared with empty drop-in assignments.
    # Replace only the disposable container's failed unit for this diagnostic,
    # retaining its sandbox and same credential directory. Its result never
    # contributes to compositionConverged, captured before this probe.
    writer = (
        "import os,pathlib;"
        f"p=pathlib.Path('/etc/systemd/system/{unit}');"
        "original=p.read_bytes();saved=pathlib.Path('/run/posta-diagnostic-unit-original');saved.write_bytes(original);os.chmod(saved,0o644);"
        "lines=original.decode().splitlines();"
        "filtered=[line for line in lines if not line.startswith("
        "('BindsTo=','Requires=','After=','Before=','Sockets=','Slice=','ExecStart='))];"
        f"filtered.extend(['BindReadOnlyPaths=/run/posta-diagnostic-unit-original:/etc/systemd/system/{unit}','Slice=system.slice','ExecStart=/usr/bin/python3 -I -B /workspace/tests/helpers/{helper}']);"
        "p.write_text('\\n'.join(filtered)+'\\n');os.chmod(p,0o644)"
    )
    _docker(["exec", name, "/usr/bin/python3", "-I", "-B", "-c", writer], check=True, timeout=5)
    _docker(["exec", name, "systemctl", "daemon-reload"], check=True, timeout=10)
    _docker(["exec", name, "systemctl", "reset-failed", unit], check=False, timeout=5)
    _docker(
        ["exec", name, "systemctl", "start", "--job-mode=ignore-dependencies", unit],
        check=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=15,
    )
    journal = _docker(
        ["exec", name, "journalctl", "--no-pager", "-u", unit, "-n", "40"],
        check=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=5,
    )
    lines = [line for line in journal.stdout.splitlines() if '"errorType"' in line]
    return lines[-1][lines[-1].index("{"):] if lines else "diagnostic-unavailable"


def _recovery_snapshot(name):
    result = _docker(["exec", name, "/usr/bin/python3", "-I", "-B", "-c", """
import hashlib,json,pathlib,sqlite3
base=pathlib.Path('/var/lib/posta-supervisor')
main=pathlib.Path('/var/lib/posta-intake-coordinator/main.sqlite')
db=sqlite3.connect('file:'+str(main)+'?mode=ro',uri=True);db.row_factory=sqlite3.Row
value={'dirtySha256':hashlib.sha256((base/'generation.dirty').read_bytes()).hexdigest(),
 'mainIno':str(main.stat().st_ino),'mainDev':str(main.stat().st_dev),
 'auditRows':db.execute('SELECT count(*) FROM intake_consent_audit').fetchone()[0],
 'epochRows':db.execute('SELECT count(*) FROM intake_subscription_epochs WHERE current=1').fetchone()[0],
 'head':dict(db.execute('SELECT position,version,commitment,snapshot FROM posta_freshness_head').fetchone()),
 'claims':sorted(p.name for p in base.glob('recovery-*.claim.json')),
 'results':[json.loads(p.read_text()) for p in sorted(base.glob('recovery-*.result.json'))],
 'authority':json.loads(pathlib.Path('/run/posta-systemd-authority-status.json').read_text())}
auth=pathlib.Path('/etc/posta/intake/posta-intake-auth-key')
value['authKey']=({'sha256':hashlib.sha256(auth.read_bytes()).hexdigest(),'dev':str(auth.stat().st_dev),'ino':str(auth.stat().st_ino),'size':auth.stat().st_size,'mode':oct(auth.stat().st_mode&0o777)} if auth.exists() else None)
db.close();print(json.dumps(value))
"""], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
    return json.loads(result.stdout)


def _run_recovery_composition(name, refuse_mutation=False, application=False, refuse_application=False, diagnostics=False, checkpoint_v3=False):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        state = _unit_state(name, 'posta-intake-coordinator.service')
        if state.get('ActiveState') == 'active' and state.get('MainPID') not in (None, '', '0'):
            break
        time.sleep(.1)
    else:
        raise RuntimeError('first coordinator invocation unavailable')
    extra_units = (('posta-application.service',) if application else ()) + (('posta-provider-diagnostics.service',) if diagnostics else ())
    first_invocations = {}
    for unit in (*POSTA_UNITS, *extra_units):
        observed = _docker(["exec", name, "systemctl", "show", "--value", "--property=InvocationID", unit],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
        first_invocations[unit] = observed.stdout.strip()
    lost_response = _application_lost_confirmation_request(name) if application else None
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        state = _unit_state(name, 'posta-intake-coordinator.service')
        if state.get('ActiveState') in ('inactive', 'failed'):
            break
        time.sleep(.2)
    else:
        raise RuntimeError('lost confirmation did not contain coordinator')
    _docker(["exec", name, "systemctl", "stop", *POSTA_UNITS, *extra_units, *DEPENDENCY_UNITS,
             'posta-authority-v2-dispatch.service'], check=True, stdout=subprocess.PIPE,
             stderr=subprocess.PIPE, text=True, timeout=40)
    predecessor = _recovery_snapshot(name)
    deadline = time.monotonic() + 2
    while predecessor['authority'].get('droppedConfirmations') != 1 and time.monotonic() < deadline:
        time.sleep(.2)
        predecessor = _recovery_snapshot(name)
    if (predecessor['auditRows'] != 1 or predecessor['epochRows'] != 1
            or predecessor['authority'].get('droppedConfirmations') != 1
            or predecessor['authority'].get('state') != 'CONFIRMED'):
        print(json.dumps({'recoveryPredecessor': predecessor}), file=sys.stderr)
        raise RuntimeError('lost confirmation fixture predecessor unavailable')
    published = _docker(["exec", name, "/usr/bin/python3", "-I", "-B",
        "/opt/posta-supervisor/lib/publish-supervisor-recovery.py", "--publish"], check=True,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=45)
    _docker(["exec", name, "systemctl", "reset-failed"], check=True,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
    _docker(["exec", name, "systemctl", "start", POSTA_UNITS[0]], check=True,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=35)
    _docker(["exec", name, "systemctl", "start", "--no-block", *POSTA_UNITS[1:], *(extra_units if refuse_application else ())], check=True,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10)
    new_invocations = {}
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        observed = _docker(["exec", name, "systemctl", "show", "--value", "--property=InvocationID", POSTA_UNITS[0]],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
        new_invocations[POSTA_UNITS[0]] = observed.stdout.strip()
        observed = _docker(["exec", name, "systemctl", "show", "--value", "--property=InvocationID", POSTA_UNITS[1]],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
        if observed.stdout.strip():
            new_invocations[POSTA_UNITS[1]] = observed.stdout.strip()
        journal = _docker(["exec", name, "journalctl", "--no-pager", "-n", "350"], check=True,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
        if ('\"coordinatorRecovery\"' if application else 'POSTA_DOMAIN_RECOVERED') in journal.stdout:
            break
        if _unit_state(name, POSTA_UNITS[0]).get('ActiveState') == 'failed':
            break
        time.sleep(.2)
    Path('/tmp/posta-operational-v2-systemd-recovery-journal.log').write_text(journal.stdout)
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        final_state = _unit_state(name, POSTA_UNITS[0])
        if final_state.get('ActiveState') in ('inactive', 'failed'):
            break
        time.sleep(.2)
    final_units = {unit: _unit_state(name, unit) for unit in
                   (*POSTA_UNITS, *extra_units, *DEPENDENCY_UNITS, 'posta-authority-v2-dispatch.service')}
    successor = _recovery_snapshot(name)
    fields = ('dirtySha256', 'mainIno', 'mainDev', 'auditRows', 'epochRows', 'head', 'authKey')
    if (not all(predecessor[key] == successor[key] for key in fields)
            or len(successor['claims']) != len(predecessor['claims']) + 1 or len(successor['results']) != (0 if refuse_mutation or refuse_application else 1)
            or successor['authority']['methods'].get('/v2/authority/reserve') != 1
            or successor['authority']['methods'].get('/v2/authority/confirm') != 1
            or successor['authority']['state'] != 'CONFIRMED'
            or new_invocations[POSTA_UNITS[0]] == first_invocations[POSTA_UNITS[0]]
            or not first_invocations[POSTA_UNITS[1]]
            or new_invocations.get(POSTA_UNITS[1]) == first_invocations[POSTA_UNITS[1]]
            or (not refuse_mutation and not refuse_application and (final_state.get('ActiveState') != 'inactive' or final_state.get('Result') != 'success'))
            or ((refuse_mutation or refuse_application) and final_state.get('ActiveState') != 'failed')
            or any(unit.get('MainPID') not in (None, '', '0') or unit.get('ActiveState') not in ('inactive', 'failed')
                   for unit in final_units.values())
            or (((('\"coordinatorRecovery\"' if application else 'POSTA_DOMAIN_RECOVERED') in journal.stdout)) == (refuse_mutation or refuse_application))):
        raise RuntimeError('contained recovery proof unavailable')
    selected_proof = None
    if checkpoint_v3:
        proof = _docker(['exec',name,'/usr/bin/python3','-I','-B','-c',"import pathlib,hashlib,json;r=pathlib.Path('/var/lib/posta-main-checkpoint-migration');s=(r/'selection.json').read_bytes();n=(r/'normal-supervisor-manifest.json').read_bytes();m=json.loads(pathlib.Path('/opt/posta-supervisor/lib/posta-supervisor-v2-integrity.json').read_bytes());claims=[json.loads(p.read_bytes()) for p in pathlib.Path('/var/lib/posta-supervisor').glob('recovery-*.claim.json')];print(json.dumps({'manifest':m,'selectionSha256':hashlib.sha256(s).hexdigest(),'normalManifestSha256':hashlib.sha256(n).hexdigest(),'selectedNormalSha256':json.loads(s)['supervisorManifestSha256'],'claimProtocols':sorted(c['protocol']for c in claims)}))"],check=True,capture_output=True,text=True)
        selected_proof=json.loads(proof.stdout)
        if (selected_proof['manifest'].get('protocol')!='POSTA_SUPERVISOR_V3_RECOVERY_V1'
                or selected_proof['manifest']['selectionSha256']!=selected_proof['selectionSha256']
                or selected_proof['manifest']['normalManifestSha256']!=selected_proof['normalManifestSha256']
                or selected_proof['normalManifestSha256']!=selected_proof['selectedNormalSha256']
                or len(predecessor['claims'])!=1):
            raise RuntimeError('V3 selected recovery binding unavailable')
    auth_reuse = None
    if successor['authKey'] is not None:
        reused = _docker(['exec',name,'/usr/bin/python3','-I','-B','/opt/posta-supervisor/lib/provision-intake-auth-key.py','--provision'],check=True,capture_output=True,text=True,timeout=30)
        auth_reuse = json.loads(reused.stdout)
        if auth_reuse['authFingerprintKeySha256'] != successor['authKey']['sha256'] or _recovery_snapshot(name)['authKey'] != successor['authKey']:
            raise RuntimeError('auth key reuse unavailable')
    return {'authKeyReusedAfterRecovery':auth_reuse,'recoveryConfirmed': not refuse_mutation and not refuse_application, 'recoveryMutationRefused': refuse_mutation,
        'recoveryUnexpectedApplicationRefused': refuse_application,
        'predecessor': predecessor, 'successor': successor,
        'firstInvocations': first_invocations, 'newInvocations': new_invocations,
        'finalUnits': final_units,
        'publisher': json.loads(published.stdout), 'fixtureEntrypointAdapted': not application,
        'applicationLostResponse': lost_response, 'applicationExcludedFromRecoveryPolicy': application,
        'applicationStartAttemptedInRecovery': refuse_application,
        'diagnosticsExcludedFromRecoveryPolicy': diagnostics, 'checkpointV3': selected_proof,
        'networkMode': 'none', 'awsUsed': False, 'authorityExternalVerified': False,
        'productionReady': False}


def _application_lost_confirmation_request(name):
    result = _docker(['exec', name, '/usr/bin/python3', '-I', '-B', '-c', """
import json,time,urllib.request,urllib.error,http.client
url='http://127.0.0.1:4311/api/contacts/c/consent-operations/22222222-2222-4222-8222-222222222222'
deadline=time.monotonic()+20
while True:
    try:
        urllib.request.urlopen(url,timeout=1)
        raise RuntimeError('unauthenticated request admitted')
    except urllib.error.HTTPError as error:
        if error.code!=401:raise
        break
    except urllib.error.URLError:
        if time.monotonic()>=deadline:raise
        time.sleep(.1)
request=urllib.request.Request(url,data=json.dumps({'purpose':'fixture-purpose','evidence':'fixture-evidence','consentConfirmed':True}).encode(),method='POST',
    headers={'Content-Type':'application/json','Cookie':'posta_session=fixture-session','Origin':'https://posta.rhcursos.com.br'})
try:
    with urllib.request.urlopen(request,timeout=45) as response:
        outcome={'status':response.status,'response':json.load(response)}
except urllib.error.HTTPError as error:
    outcome={'status':error.code,'response':json.load(error)}
except (urllib.error.URLError,http.client.RemoteDisconnected,ConnectionResetError,TimeoutError):
    outcome={'status':None,'responseLost':True}
if outcome['status'] not in (None,503):raise RuntimeError('uncertain request appeared confirmed')
print(json.dumps(outcome))
"""], check=True, capture_output=True, text=True, timeout=70)
    return json.loads(result.stdout)


def _start_ingress_witness(name):
    started = _docker(['exec', name, '/usr/bin/python3', '-I', '-B', '-c', """
import importlib.util,json
specification=importlib.util.spec_from_file_location('roles','/workspace/tests/linux/ingress-proof-roles.py')
roles=importlib.util.module_from_spec(specification);specification.loader.exec_module(roles)
prepared=json.load(open('/run/posta-systemd-composition-prepared.json'))
if roles.start_witness()!=prepared['ingressWitness']['publicKeyEd25519']:raise RuntimeError('witness key differs from the pinned key')
"""], check=True, capture_output=True, text=True, timeout=70)
    return started


def _witness_opened(name):
    """Sealed witness -> real claim -> ``open`` at the witness and the local marker, pair socket live."""
    value = _docker(['exec', name, '/usr/bin/python3', '-I', '-B', '-c', """
import importlib.util,json,pathlib
specification=importlib.util.spec_from_file_location('proof','/opt/posta-supervisor/lib/posta_ingress_proof.py')
proof=importlib.util.module_from_spec(specification);specification.loader.exec_module(proof)
prepared=json.load(open('/run/posta-systemd-composition-prepared.json'))['ingressWitness']
state=json.load(open('/var/lib/posta-fixture-witness/state.json'))
record=state['record']
root=pathlib.Path('/var/lib/posta-supervisor')
marker=root/('recovery-'+record['ledgerTipSha256']+'.ingress.json')
print(json.dumps({'state':state['state'],'kind':record['kind'],'chainedAfterSeal':record['previousRecordSha256']==prepared['sealRecordSha256'],
 'tipAfterSeedTip':record['ledgerTipSha256']!=prepared['ledgerTipSha256'],
 'markerMatches':marker.is_file() and marker.read_bytes()==proof.canonical(record),
 'claims':len(list(root.glob('recovery-*.claim.json'))),'pairSocket':pathlib.Path('/run/posta-supervisor/ingress-pair.sock').exists()}))
"""], check=True, capture_output=True, text=True, timeout=10)
    observed = json.loads(value.stdout)
    if (observed['state'] != 'open' or observed['kind'] != 'open' or not observed['chainedAfterSeal'] or
            not observed['tipAfterSeedTip'] or not observed['markerMatches'] or observed['claims'] != 1 or not observed['pairSocket']):
        raise RuntimeError('sealed witness open proof missing')
    return observed


def _witness_unchanged(name, opened=False):
    value = _docker(['exec', name, '/usr/bin/python3', '-I', '-B', '-c', """
import importlib.util,json,hashlib,pathlib
specification=importlib.util.spec_from_file_location('proof','/opt/posta-supervisor/lib/posta_ingress_proof.py')
proof=importlib.util.module_from_spec(specification);specification.loader.exec_module(proof)
prepared=json.load(open('/run/posta-systemd-composition-prepared.json'))['ingressWitness']
state=json.load(open('/var/lib/posta-fixture-witness/state.json'))
print(json.dumps({'state':state['state'],'revision':state['revision'],'recordSha256':prepared['recordSha256'],
 'currentRecordSha256':proof.record_sha256(state['record']),'seedRevision':prepared['revision'],
 'seedState':prepared['state'],'markers':sorted(p.name for p in pathlib.Path('/var/lib/posta-supervisor').glob('*.ingress.json'))}))
"""], check=True, capture_output=True, text=True, timeout=10)
    observed = json.loads(value.stdout)
    if opened:
        # Tampered open confirmation: the witness did record the open (sealed -> open, one revision),
        # the peer refused its answer and the start stopped before READY.
        if observed['state'] != 'open' or observed['revision'] != observed['seedRevision'] + 1:
            raise RuntimeError('witness did not record exactly one open')
        return True
    if observed['state'] != observed['seedState'] or observed['revision'] != observed['seedRevision'] or observed['currentRecordSha256'] != observed['recordSha256'] or observed['markers']:
        raise RuntimeError('witness state changed during a refused start')
    return True


def _ingress_refusal_probe(name, states, extra_units, expected_reason='succession-required', mutant=''):
    supervisor = POSTA_UNITS[0]
    dependents = (*POSTA_UNITS[1:], *extra_units)
    if states[supervisor].get('ActiveState') != 'failed':
        raise RuntimeError('ingress refusal: supervisor did not fail')
    started = [unit for unit in dependents if states[unit].get('ActiveState') == 'active' or states[unit].get('MainPID') not in ('0', None, '')]
    if started:
        raise RuntimeError('ingress refusal: dependent service started')
    value = _docker(['exec', name, '/usr/bin/python3', '-I', '-B', '-c', """
import json,pathlib,subprocess,sys
root=pathlib.Path('/var/lib/posta-supervisor')
show=subprocess.run(['systemctl','show','--value','--property=ActiveEnterTimestampMonotonic',sys.argv[1]],capture_output=True,text=True,check=True).stdout.strip()
journal=subprocess.run(['journalctl','--no-pager','-u',sys.argv[1]],capture_output=True,text=True,check=True).stdout
print(json.dumps({'claims':sorted(p.name for p in root.glob('*claim*')),
 'pairSocket':pathlib.Path('/run/posta-supervisor/ingress-pair.sock').exists(),
 'publicSocket':pathlib.Path('/run/posta-public-intake/http.sock').exists(),
 'activeEnter':show,
 'readyStatus':'authority and application admission remain closed' in journal,
 'reasons':sorted({line.split('reason=',1)[1].strip() for line in journal.splitlines() if 'ingress proof refused reason=' in line}),
 'peerFailures':[json.loads(line[line.index('{"preauthorizationFailure"'):])['preauthorizationFailure'] for line in subprocess.run(['journalctl','--no-pager','-u','posta-main-checkpoint-preauthorize.service'],capture_output=True,text=True,check=True).stdout.splitlines() if '{"preauthorizationFailure"' in line]}))
""", supervisor], check=True, capture_output=True, text=True, timeout=20)
    proof = json.loads(value.stdout)
    cause = None
    if mutant:
        # The cause comes from the peer's own failure record: its last frame must be the signature check.
        failures = proof['peerFailures']
        if len(failures) != 1 or failures[0]['errorType'] != 'RuntimeError' or not failures[0]['frames'] or failures[0]['frames'][-1]['function'] != 'fail' or \
                'witness_verify' not in [frame['function'] for frame in failures[0]['frames']]:
            raise RuntimeError('peer failure cause is not the witness signature check: ' + repr(failures))
        cause = 'witness-signature-rejected'
    if ((proof['claims'] and mutant != 'bad-open-signature') or (mutant == 'bad-open-signature' and not proof['claims']) or
            proof['pairSocket'] or proof['readyStatus'] or proof['activeEnter'] not in ('0', '') or
            proof['reasons'] != ([] if mutant else [expected_reason])):
        raise RuntimeError('ingress refusal proof incomplete')
    return {'ingressRefused': True, 'reason': proof['reasons'][0] if proof['reasons'] else cause, 'claims': 0 if not proof['claims'] else len(proof['claims']), 'supervisor': 'failed',
            'pairSocket': False, 'ready': False, 'dependentsStarted': False, 'publicSocketPresent': proof['publicSocket'],
            'ack': False, 'send': False, 'awsUsed': False, 'productionReady': False}


def _ingress_closed_probe(name, states, certificate=False, tls_positive=False):
    value = _docker(['exec', name, '/usr/bin/python3', '-I', '-B', '-c', """
import http.client,json,os,socket,stat
from pathlib import Path
class UnixHTTP(http.client.HTTPConnection):
    def connect(self):
        self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
        self.sock.settimeout(15)
        self.sock.connect('/run/posta-public-intake/http.sock')
statuses=[]
tls_positive=os.environ.get('POSTA_SYSTEMD_CERTIFICATE_TLS_FIXTURE')=='1'
sns_body=Path('/run/posta-sns-tls-fixture/envelope.json').read_bytes() if tls_positive else b'{}'
requests=[('/u/synthetic-unknown/one-click',b'List-Unsubscribe=One-Click','application/x-www-form-urlencoded'),('/webhooks/ses',sns_body,'application/json')]
if tls_positive:requests.append(('/webhooks/ses',sns_body,'application/json'))
for path,body,kind in requests:
    client=UnixHTTP('localhost',timeout=15)
    client.request('POST',path,body=body,headers={'Content-Type':kind})
    response=client.getresponse();statuses.append(response.status);response.read();client.close()
if statuses != [503]*len(requests):raise RuntimeError('closed ingress HTTP status unavailable')
print(json.dumps({'httpStatuses':statuses,'ack':False,'deletePermitted':False,'send':False,'persistenceConfirmed':False,'snsTlsVerificationConfigured':False}))
"""], check=True, capture_output=True, text=True, timeout=40)
    proof=json.loads(value.stdout)
    proof['snsTlsVerificationConfigured']=certificate
    proof['snsTlsFetchExercised']=False
    if certificate:
        for role in ('posta-intake-coordinator.service','posta-sns-certificate.service'):
            pid=states[role]['MainPID']
            checked=_docker(['exec',name,'/usr/bin/python3','-I','-B','-c',
                "import os,stat,json;v=os.stat('/proc/"+pid+"/fd/33');print(json.dumps({'socket':stat.S_ISSOCK(v.st_mode),'inode':str(v.st_ino)}))"],check=True,capture_output=True,text=True)
            proof[role+'-fd33']=json.loads(checked.stdout)
            if not proof[role+'-fd33']['socket']:raise RuntimeError('certificate descriptor unavailable')
    journal=_docker(['exec',name,'journalctl','--no-pager','-u','posta-intake-coordinator.service'],check=True,capture_output=True,text=True)
    completed=[line for line in journal.stdout.splitlines() if '"ingressClosed":' in line]
    if len(completed)!=(3 if tls_positive else 2):raise RuntimeError('closed ingress coordinator completion unavailable')
    if tls_positive:
        valid=[line for line in completed if '"verification":"valid"' in line]
        observed=_docker(['exec',name,'cat','/run/posta-sns-tls-fixture/status.json'],check=True,capture_output=True,text=True)
        tls=json.loads(observed.stdout)
        if len(valid)!=2 or tls['paths']!=['/SimpleNotificationService-fixture.pem'] or 'system-posta.slice' in tls['cgroup']:
            raise RuntimeError('integrated SNS TLS/RSA fixture verification unavailable')
        proof.update(snsTlsFetchExercised=True,snsSignatureVerified=True,validSnsStages=2,certificateFetches=1,fixtureCA=True,fixtureDNS=True,tlsServerOutsidePostaSlice=True,tlsExternalVerified=False)
    proof['coordinatorCompletedStages']=len(completed)
    for role in ('posta-intake-coordinator.service','posta-receiver.service'):
        pid=states[role]['MainPID']
        checked=_docker(['exec',name,'/usr/bin/python3','-I','-B','-c',
            "import os,stat,json;v=os.stat('/proc/"+pid+"/fd/32');print(json.dumps({'socket':stat.S_ISSOCK(v.st_mode),'inode':str(v.st_ino)}))"],check=True,capture_output=True,text=True)
        proof[role]=json.loads(checked.stdout)
        if not proof[role]['socket']:raise RuntimeError('ingress descriptor unavailable')
    return proof


def _application_probe(name):
    observed = _docker(["exec", name, "/usr/bin/python3", "-I", "-B", "-c", """
import json,time,urllib.request,urllib.error
url='http://127.0.0.1:4311/api/contacts/c/consent-operations/11111111-1111-4111-8111-111111111111'
payload={'purpose':'fixture-purpose','evidence':'fixture-evidence','consentConfirmed':True}
def call(method,body=None,session='fixture-session',origin='https://posta.rhcursos.com.br'):
    request=urllib.request.Request(url,data=None if body is None else json.dumps(body).encode(),method=method,
      headers={'Content-Type':'application/json','Cookie':'posta_session='+session,'X-Posta-Request':'1','Origin':origin})
    try:
      with urllib.request.urlopen(request,timeout=40) as response:return {'status':response.status,'body':json.load(response)}
    except urllib.error.HTTPError as error:return {'status':error.code,'body':json.load(error)}
deadline=time.monotonic()+20
while True:
    try:first=call('POST',payload);break
    except urllib.error.URLError:
      if time.monotonic()>=deadline:raise
      time.sleep(.2)
retry=call('POST',payload);inspect=call('GET');conflict=call('POST',{**payload,'evidence':'changed-evidence'})
missingSession=call('POST',payload,session='');invalidSession=call('GET',session='invalid-session');wrongOrigin=call('POST',payload,origin='https://other.invalid')
print(json.dumps({'first':first,'retry':retry,'inspect':inspect,'conflict':conflict,'missingSession':missingSession,'invalidSession':invalidSession,'wrongOrigin':wrongOrigin}))
"""], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=180)
    value = json.loads(observed.stdout)
    if (any(value[key]['status'] not in (200, 201) for key in ('first', 'retry', 'inspect'))
            or value['first']['body'] != value['retry']['body'] or value['conflict']['status'] != 409
            or value['missingSession']['status'] != 401 or value['invalidSession']['status'] not in (401,403)
            or value['wrongOrigin']['status'] != 403):
        raise RuntimeError('application domain proof unavailable')
    return value


def _application_shutdown_probe(name, diagnostics=False, stop_diagnostics=False, ingress=False, certificate=False):
    dirty = _docker(['exec', name, 'sha256sum', '/var/lib/posta-supervisor/generation.dirty'],
        check=True, capture_output=True, text=True, timeout=5).stdout.split()[0]
    target = 'posta-sns-certificate.service' if certificate else 'posta-receiver.service' if ingress else 'posta-provider-diagnostics.service' if stop_diagnostics else 'posta-application.service'
    _docker(['exec', name, 'systemctl', 'kill', '--signal=TERM', target],
        check=True, capture_output=True, text=True, timeout=5)
    deadline = time.monotonic() + 20
    units = (*POSTA_UNITS, 'posta-application.service', *(('posta-provider-diagnostics.service',) if diagnostics else ()), *(('posta-receiver.service',) if ingress else ()), *(('posta-sns-certificate.service',) if certificate else ()))
    while True:
        observed = {unit: _unit_state(name, unit) for unit in units}
        if all(state.get('MainPID') == '0' and state.get('ActiveState') in ('inactive', 'failed')
               for state in observed.values()):
            break
        if time.monotonic() >= deadline:
            raise RuntimeError('application shutdown containment unavailable')
        time.sleep(.2)
    after = _docker(['exec', name, 'sha256sum', '/var/lib/posta-supervisor/generation.dirty'],
        check=True, capture_output=True, text=True, timeout=5).stdout.split()[0]
    if after != dirty or observed['posta-coordinator-supervisor.service']['ActiveState'] != 'failed':
        raise RuntimeError('application shutdown containment unavailable')
    _docker(['exec', name, 'systemctl', 'stop', *DEPENDENCY_UNITS, 'posta-authority-v2-dispatch.service'],
        check=True, capture_output=True, text=True, timeout=15)
    return {'triggerUnit': target, 'allGenerationPidsGone': True, 'dirtyPreserved': True, 'finalUnits': observed}


def _live_profile_proof(name, states, baseline=None):
    result = _docker(['exec', name, '/usr/bin/python3', '-I', '-B',
                      '/workspace/tests/linux/probe-operational-v2-live-profile.py'],
                     check=True, stdout=subprocess.PIPE, text=True, timeout=30)
    observed = json.loads(result.stdout)
    if (observed['profile'] != 'RoleProfileV2' or
            any(str(value['main']) != states[unit]['MainPID'] or value['invocation'] != states[unit]['InvocationID']
                for unit, value in observed['roles'].items())
            or (baseline is not None and baseline != observed)):
        raise RuntimeError('live role profile changed across the exercise')
    return observed


def _wait_for_auth_listener(name):
    # Type=simple can be active before the HTTP listener exists. Wait only
    # for connection refusal. A service error or a malformed reply is final.
    _docker(["exec", name, "/usr/bin/python3", "-I", "-B", "-c", r"""
import json, time, urllib.error, urllib.request
deadline = time.monotonic() + 20
while True:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise RuntimeError("auth HTTP readiness unavailable")
    try:
        with urllib.request.urlopen("http://127.0.0.1:4311/api/session", timeout=remaining) as reply:
            if reply.status != 200 or not isinstance(json.load(reply), dict):
                raise RuntimeError("auth HTTP readiness unavailable")
        break
    except urllib.error.URLError as error:
        if not isinstance(error.reason, ConnectionRefusedError):
            raise
        time.sleep(.1)
"""], check=True, timeout=22)


def _application_auth_proof(name, owner_status=False, revision_read=False):
    value=_docker(['exec',name,'/usr/bin/python3','-I','-B','-c',r"""
import json,urllib.request,urllib.error,time,sys
base='http://127.0.0.1:4311'
login_id='11111111-1111-4111-8111-111111111111';logout_id='22222222-2222-4222-8222-222222222222'
def request(path,body=None,cookie=None,operation=login_id):
    headers={'Content-Type':'application/json','Origin':'https://posta.rhcursos.com.br','X-Posta-Request':'1','X-Posta-Operation-Id':operation}
    if cookie:headers['Cookie']=cookie
    req=urllib.request.Request(base+path,data=None if body is None else json.dumps(body).encode(),headers=headers)
    try:response=urllib.request.urlopen(req,timeout=30)
    except urllib.error.HTTPError as error:response=error
    with response:return response.status,json.load(response),response.headers.get('Set-Cookie')
payload={'email':'owner@example.invalid','password':'senha-sintetica-de-teste'}
status,body,cookie=request('/api/auth/login',payload)
print(json.dumps({'authFixtureStep':'login','status':status,'cookiePresent':cookie is not None}),file=sys.stderr)
if status!=200 or body!={'ok':True} or not all(s in cookie for s in ('HttpOnly','Secure','SameSite=Strict')):raise RuntimeError('auth login fixture failed')
session=cookie.split(';')[0]
retry=request('/api/auth/login',payload)
if retry[0]!=200 or retry[2].split(';')[0]!=session:raise RuntimeError('auth login retry fixture failed')
if request('/api/auth/login',{**payload,'password':'errada'})[0]!=401:raise RuntimeError('auth password fixture failed')
current=request('/api/session',cookie=session)
if current[0]!=200 or current[1]['user']['email']!=payload['email']:raise RuntimeError('auth session fixture failed')
campaign='/api/campaigns/campaign'
review={'purpose':'Curso','windowStart':'2026-11-03T00:00:00Z','windowEnd':'2099-01-01T00:00:00Z'}
operation='33333333-3333-4333-8333-333333333333'
closed={}
for route, path, data in [
    ('inspect','/revisions/revision',None),
    ('review','/revisions',review),
    ('approve','/revisions/revision/approve',{}),
    ('revisionOperation','/revision-operations/'+operation,{'action':'review', **review}),
]:
    if route=='inspect' and sys.argv[1]=='revision-read':continue
    status,body,new_cookie=request(campaign+path,data,session,operation)
    if status!=503 or body!={'error':'Operação indisponível.'} or new_cookie is not None:
        raise RuntimeError('authenticated campaign gate changed: '+route)
    closed[route]=status
status,body,new_cookie=request(campaign+'/send-test',{'email':payload['email'],'confirmName':'Curso'},session,operation)
if status!=403 or body!={'error':'Teste indisponível para esta conta.'} or new_cookie is not None:
    raise RuntimeError('authenticated owner test unexpectedly available')
closed['testSend']=status
proof={}
if sys.argv[1]=='revision-read':
    with open('/run/posta-systemd-revision-read.json') as stream:
        revision=json.load(stream)['revision']
    lookup=campaign+'/revisions/'+revision
    for path,cookie,code in [(lookup,None,401),('/api/campaigns/other/revisions/'+revision,session,403),
                             (campaign+'/revisions/missing',session,404)]:
        actual=request(path,cookie=cookie)
        if actual[0]!=code:raise RuntimeError('revision refusal mismatch '+str((code,actual[0])))
    for _ in range(2):
        code,content,issued=request(lookup,cookie=session)
        if code!=200 or issued or content['id']!=revision or content['approval']['actor']!='actor' or not content['current'] or content['counts']!={'requested':1,'eligible':1,'excluded':0}:
            raise RuntimeError('revision mismatch '+str(code))
    proof['revisionRead']={'authenticated':200,'repeat':200,'noSession':401,'wrongCampaign':403,'unknown':404,'eligible':1}
elif sys.argv[1]=='owner-status':
    lookup=campaign+'/send-test/'+operation
    missing=request(lookup,cookie=session)
    if missing!=(404,{'error':'Resultado indisponível. Não repita o envio.'},None):
        raise RuntimeError('read-only test lookup failed after refused POST: '+str(missing[0]))
    prior='44444444-4444-4444-8444-444444444444'
    lookup=campaign+'/send-test/'+prior
    expected={'operationId':prior,'campaign':'campaign','id':'55555555-5555-4555-8555-555555555555',
              'attemptState':'accepted','feedback':'delivered','resendAllowed':False}
    for _ in range(2):
        result=request(lookup,cookie=session)
        if result!=(200,expected,None):raise RuntimeError('owner history mismatch: '+str(result[0]))
    proof['ownerAttemptLookup']={'noAttempt':404,'historical':200,'repeat':200,'syntheticFeedback':'delivered'}
else:
    unavailable=request(campaign+'/send-test/'+operation,cookie=session)
    if unavailable!=(503,{'error':'Resultado indisponível. Não repita o envio.'},None):
        raise RuntimeError('incomplete history must remain unavailable')
    if request('/api/session',cookie=session)[0]!=200:
        raise RuntimeError('incomplete history shut down the authenticated channel')
logout=request('/api/auth/logout',{},session,logout_id)
if logout[0]!=200 or 'Expires=Thu, 01 Jan 1970' not in logout[2]:raise RuntimeError('auth logout fixture failed')
if request('/api/auth/logout',{},session,logout_id)[0]!=200 or request('/api/session',cookie=session)[1]['user'] is not None:raise RuntimeError('auth revocation fixture failed')
if request('/api/auth/login',payload)[0]!=409:raise RuntimeError('auth resurrection fixture failed')
if sys.argv[1]=='owner-status':
    if request(lookup,cookie=session)[0]!=401:raise RuntimeError('revoked session retained test visibility')
    proof['ownerAttemptLookup']['revokedSession']=401
if sys.argv[1]=='revision-read':
    if request(lookup,cookie=session)[0]!=401:raise RuntimeError('revoked revision visible')
    proof['revisionRead']['revokedSession']=401
print(json.dumps({**proof,'login':200,'loginRetrySameSession':True,'wrongPassword':401,'session':200,'logout':200,'logoutRetry':200,'revokedSessionAbsent':True,'oldLoginReplay':409,'cookieAttributesVerified':True,'secretsPrinted':False,'closedCampaignRoutes':closed}))
""", "revision-read" if revision_read else "owner-status" if owner_status else "auth"],check=False,capture_output=True,text=True,timeout=75)
    if value.returncode:
        sys.stderr.write(value.stderr)
        raise RuntimeError('auth HTTP fixture unavailable')
    return json.loads(value.stdout)


def _owner_ses_marker_count(name):
    journal = _docker(['exec', name, 'journalctl', '--no-pager', '-o', 'cat', '-u', 'posta-owner-ses.service'],
                      check=False, capture_output=True, text=True, timeout=10)
    return journal.stdout.count('{"ownerSes":"inert","send":false}')


def _owner_ses_live_probe(name):
    """Policy 11 (E1) positive: READY with the inert sender holding the supervisor's FD34.

    The launcher may still be in the FD34 handshake when the roles settle;
    wait (bounded) for the Node marker, then read the live states again.
    """
    deadline = time.monotonic() + 60
    while _owner_ses_marker_count(name) < 1 and time.monotonic() < deadline:
        time.sleep(1)
    time.sleep(2)
    sender = _unit_state(name, 'posta-owner-ses.service')
    supervisor = _unit_state(name, POSTA_UNITS[0])
    if sender.get('ActiveState') != 'active' or supervisor.get('ActiveState') != 'active':
        raise RuntimeError('owner SES sender not supervised')
    proof = _docker(['exec', name, '/usr/bin/python3', '-I', '-B', '/workspace/' + str(OWNER_SES_PROBE.relative_to(ROOT)),
                     sender['MainPID'], supervisor['MainPID']], check=False, capture_output=True, text=True, timeout=30)
    if proof.returncode != 0:
        raise RuntimeError('owner SES probe unavailable: ' + proof.stderr[-2000:])
    value = json.loads(proof.stdout)
    value['markerCount'] = _owner_ses_marker_count(name)
    return value


def _owner_ses_inert_check(value, prepared):
    """Validate the live probe (taken before the shutdown probe) against the pinned manifest."""
    if value is None:
        raise RuntimeError('owner SES inert proof missing')
    pinned = prepared.get('supervisorManifest') or {}
    value['policyVersion'] = pinned.get('policyVersion')
    value['senderSourcesPinned'] = sorted(path for path in pinned.get('sources', {}) if 'owner_ses' in path or 'owner-ses' in path)
    value['prepared'] = prepared.get('ownerSes')
    if (value['policyVersion'] != 11 or value['markerCount'] != 1 or value['fd34PeerIsSupervisor'] is not True
            or value['fd34Pending'] != 0 or value['fd34Descriptors'] != [34] or value['privateNetns'] is not True
            or value['ipv4Routes'] != 0 or not set(value['ipv6RouteDevices']) <= {'lo'} or 'lo' not in value['interfaces']
            or not set(value['interfaces']) <= OWNER_SES_NETNS_DEVICES
            or value['inetRefused'] is not True or value['seccompFilter'] is not True
            or value['node'] is not True or value['sesCredential'] is not False
            or len(value['senderSourcesPinned']) != 4):
        raise RuntimeError('owner SES inert proof missing: ' + json.dumps(value, sort_keys=True))
    return value


def _owner_ses_refusal_probe(name, states, mode):
    """Policy 11 (E1) negatives: the supervisor fails closed and the Node sender never runs.

    swapped-pin and unmeasured-release fail before READY, so the sender is
    never started. duplicate-fd is detected by the FD34 broker after READY,
    while the launcher waits for the pair; the wait below covers that window.
    """
    deadline = time.monotonic() + 60
    while True:
        supervisor = _unit_state(name, POSTA_UNITS[0])
        sender = _unit_state(name, 'posta-owner-ses.service')
        if (supervisor.get('ActiveState') != 'active' and sender.get('ActiveState') != 'active') or time.monotonic() >= deadline:
            break
        time.sleep(1)
    journal = _docker(['exec', name, 'journalctl', '--no-pager', '-o', 'cat', '-u', POSTA_UNITS[0]],
                      check=False, capture_output=True, text=True, timeout=10).stdout
    value = {'ownerSesNegative': mode, 'supervisor': {k: supervisor.get(k) for k in ('ActiveState', 'Result', 'MainPID')},
             'sender': {k: sender.get(k) for k in ('ActiveState', 'Result', 'MainPID')},
             'failureStages': sorted(set(re.findall(r'supervisor observation failed stage=([a-z-]+)', journal))),
             'startupRefused': 'supervisor observation failed' not in journal,
             'markerCount': _owner_ses_marker_count(name), 'send': False,
             'failureFrames': sorted({frame['function'] for line in journal.splitlines() if line.startswith('{"failureLocations"')
                                      for location in json.loads(line)['failureLocations'] for frame in location['frames']})}
    # Each negative must fail for its own reason, not merely fail.
    expected = {
        'swapped-pin': (True, [], 'capture_chain'),
        'unmeasured-release': (True, [], '_capture_release'),
        'duplicate-fd': (False, ['owner-ses-pair'], '_check'),
    }.get(mode)
    if (supervisor.get('ActiveState') == 'active' or sender.get('ActiveState') == 'active'
            or sender.get('MainPID') not in ('0', None, '') or value['markerCount'] != 0
            or expected is None or value['startupRefused'] is not expected[0]
            or (expected[1] and value['failureStages'] != expected[1])
            or expected[2] not in value['failureFrames']):
        raise RuntimeError('owner SES negative was not refused for its own reason: ' + json.dumps(value, sort_keys=True))
    value['failedClosed'] = True
    return value


def _invocation_link_probe(name, states):
    # The egress dialers resolve the observer identity from this link and its
    # cgroup.procs without spawning a process. Prove both are readable from
    # inside each dialer's own mount namespace and UID.
    observer = 'posta-witness-observe.service'
    proof = {}
    for unit in ('posta-witness-egress-main.service', 'posta-witness-egress-dlq.service'):
        pid = states[unit]['MainPID']
        user = unit[:-len('.service')]
        code = (
            "import os,re,sys\n"
            f"link=os.readlink('/run/systemd/units/invocation:{observer}')\n"
            "assert re.fullmatch(r'[0-9a-f]{32}',link)\n"
            f"pid=open('/proc/{states[observer]['MainPID']}/cgroup').read().split('0::')[1].strip()\n"
            "procs=open('/sys/fs/cgroup'+pid+'/cgroup.procs').read().split()\n"
            f"assert procs==['{states[observer]['MainPID']}'],procs\n"
            "d='/sys/fs/cgroup'+pid\n"
            "assert pid=='/system.slice/system-posta.slice/posta-witness-observe.service',pid\n"
            "assert os.getxattr(d,'user.invocation_id').decode('ascii')==link\n"
            "print(link)\n"
        )
        result = _docker(['exec', name, 'nsenter', '-t', pid, '-m', '--', 'setpriv', '--reuid=' + user,
                          '--regid=' + user, '--clear-groups', '/usr/bin/python3', '-I', '-c', code],
                         capture_output=True, text=True)
        if result.returncode != 0 or not re.fullmatch(r'[0-9a-f]{32}\n', result.stdout):
            raise RuntimeError('witness egress invocation link unreadable in sandbox: ' + result.stderr[-300:])
        proof[unit] = result.stdout.strip()
    if len(set(proof.values())) != 1:
        raise RuntimeError('witness egress invocation links differ')
    return proof


class MutantAuthorityReadSkipped(RuntimeError):
    def __init__(self, reads, flag):
        super().__init__('peer mutant skipped the authority read')
        self.reads, self.flag = reads, flag


def _outer(domain=False, recovery=False, refuse_mutation=False, application=False, refuse_application=False, diagnostics=False, diagnostics_positive=False, diagnostics_loss=False, checkpoint_v3=False, checkpoint_refuse=False, checkpoint_v4=False, auth_only=False, owner_status=False, revision_read=False, ingress=False, certificate=False, certificate_tls=False, closed_application=False, projection_pin=None, native_closed_e2=False, service_closed_e2=False, node_closed_e2=False, live_pair_closed_e2=False, extra_fd=False, activated_pair=False, ingress_proof=False, witness_state='sealed', owner_launcher=False, production_peer='', owner_ses=''):
    if owner_ses and (owner_ses not in OWNER_SES_MODES or not owner_launcher):
        raise RuntimeError("operational V2 systemd composition unavailable")
    if sys.platform != "darwin" or os.geteuid() == 0:
        raise RuntimeError("operational V2 systemd composition unavailable")
    selected = _selected()
    architecture = selected._docker_architecture()
    name = "posta-v2-systemd-composition-" + uuid.uuid4().hex
    extra_units = (('posta-application.service',) if application else ()) + (('posta-provider-diagnostics.service',) if diagnostics else ()) + (('posta-receiver.service',) if ingress else ()) + (('posta-sns-certificate.service',) if certificate else ()) + (('posta-owner-ses.service',) if owner_ses else ())
    with tempfile.TemporaryDirectory(prefix="posta-v2-systemd-composition-") as temporary:
        dependencies = Path(temporary)
        offline = closed_application or os.environ.get('POSTA_SYSTEMD_OFFLINE') == '1'
        esbuild, esbuild_sha256 = selected._prepare_esbuild(dependencies, architecture, offline=offline)
        node = selected._prepare_node(dependencies, offline=offline)
        modules = ROOT / "node_modules"
        container_modules = modules.resolve(strict=True) if modules.is_symlink() else Path("/workspace/node_modules")
        module_mount = ["--mount", f"type=bind,src={modules.resolve()},dst={container_modules},readonly"] if modules.is_symlink() else []
        projection_mount = []
        if projection_pin is not None:
            with projection_pin.open("rb") as stream:
                raw_pin = stream.read(513)
            if not 0 < len(raw_pin) <= 512:
                raise RuntimeError("offline E2 projection pin unavailable")
            pinned_input = dependencies / "closed-e2-projection-pin.json"
            pinned_input.write_bytes(raw_pin)
            pinned_input.chmod(0o444)
            projection_mount = ["--mount", f"type=bind,src={pinned_input},dst=/fixture-deps/closed-e2-projection-pin.json,readonly"]
        command = [
            "run",
            "-d",
            *(["--pull=never"] if offline else []),
            "--name",
            name,
            "--network",
            "none",
            "--cgroupns",
            "private",
            "--cap-add",
            "SYS_ADMIN",
            "--cap-add",
            "SYS_PTRACE",
            "--cap-add",
            "NET_ADMIN",
            "--security-opt",
            "seccomp=unconfined",
            "--pids-limit",
            "512",
            "--stop-signal",
            "SIGRTMIN+3",
            "--tmpfs",
            "/run:rw,nosuid,nodev,mode=755",
            "--tmpfs",
            "/run/lock:rw,nosuid,nodev,mode=755",
            "--tmpfs",
            "/tmp:rw,nosuid,nodev,mode=1777",
            "-e",
            "POSTA_SYSTEMD_COMPOSITION_FIXTURE=1",
            "-e",
            "POSTA_SYSTEMD_DOMAIN_FIXTURE=" + ("1" if domain else "0"),
            "-e",
            "POSTA_SYSTEMD_RECOVERY_FIXTURE=" + ("1" if recovery else "0"),
            "-e",
            "POSTA_SYSTEMD_RECOVERY_REFUSE_MUTATION=" + ("1" if refuse_mutation else "0"),
            "-e",
            "POSTA_SYSTEMD_APPLICATION_FIXTURE=" + ("1" if application else "0"),
            "-e",
            "POSTA_SYSTEMD_CLOSED_APPLICATION_FIXTURE=" + ("1" if closed_application else "0"),
            "-e",
            "POSTA_SYSTEMD_NATIVE_CLOSED_E2_FIXTURE=" + ("1" if native_closed_e2 else "0"),
            "-e",
            "POSTA_SYSTEMD_DIAGNOSTICS_FIXTURE=" + ("1" if diagnostics else "0"),
            "-e", "POSTA_SYSTEMD_INGRESS_FIXTURE=" + ("1" if ingress else "0"),
            "-e", "POSTA_SYSTEMD_CERTIFICATE_FIXTURE=" + ("1" if certificate else "0"),
            "-e", "POSTA_SYSTEMD_CERTIFICATE_TLS_FIXTURE=" + ("1" if certificate_tls else "0"),
            "-e", "POSTA_SYSTEMD_REVISION_READ_FIXTURE=" + ("1" if revision_read else "0"),
            "-e", "POSTA_SYSTEMD_OWNER_STATUS_FIXTURE=" + ("1" if owner_status else "0"),
            "-e", "POSTA_SYSTEMD_CHECKPOINT_V4_FIXTURE=" + ("1" if checkpoint_v4 else "0"),
            "-e", "POSTA_SYSTEMD_CHECKPOINT_V3_FIXTURE=" + ("1" if checkpoint_v3 else "0"),
            "-e", "POSTA_SYSTEMD_INGRESS_PROOF_FIXTURE=" + ("1" if ingress_proof else "0"),
            "-e", "POSTA_SYSTEMD_OWNER_LAUNCHER_FIXTURE=" + ("1" if owner_launcher else "0"),
            "-e", "POSTA_SYSTEMD_OWNER_SES_FIXTURE=" + owner_ses,
            "-e", "POSTA_SYSTEMD_INGRESS_WITNESS_STATE=" + witness_state,
            "-e", "POSTA_SYSTEMD_PRODUCTION_PEER_FIXTURE=" + production_peer,
            "-e", "POSTA_SYSTEMD_CHECKPOINT_REFUSE_AUTHORITY=" + ("1" if checkpoint_refuse else "0"),
            "-e",
            "POSTA_SYSTEMD_DIAGNOSTICS_POSITIVE_FIXTURE=" + ("1" if diagnostics_positive else "0"),
            "--mount",
            f"type=bind,src={ROOT},dst=/workspace,readonly",
            *module_mount,
            *projection_mount,
            "--mount",
            f"type=bind,src={esbuild},dst={container_modules}/esbuild/bin/esbuild,readonly",
            "--mount",
            f"type=bind,src={node},dst=/fixture-deps/node,readonly",
            "--entrypoint",
            "/bin/sh",
            IMAGE,
            "-c",
            "mount -o remount,rw /sys/fs/cgroup && exec /usr/bin/python3 -I -B /workspace/tests/linux/run-operational-v2-systemd-composition-fixture.py --prepare-and-init",
        ]
        try:
            started = _docker(
                command,
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=180,
            )
            if not started.stdout.strip() or started.stderr:
                raise RuntimeError("operational V2 systemd composition unavailable")
            system_state = _wait_systemd(name)
            if ingress_proof:
                _start_ingress_witness(name)
            if activated_pair:
                proof = _docker(["exec", name, "/usr/bin/python3", "-I", "-B",
                                 "/workspace/tests/linux/probe-selected-revision.py" if activated_pair == "revision"
                                 else "/workspace/tests/linux/probe-activated-e2-pair.py",
                                 *(["--" + activated_pair] if activated_pair not in ("live", "revision") else [])],
                                check=True, stdout=subprocess.PIPE, text=True, timeout=150)
                print(proof.stdout.strip())
                return
            if service_closed_e2 or node_closed_e2 or live_pair_closed_e2:
                proof = _docker(["exec", name, "/usr/bin/python3", "-I", "-B",
                                 "/workspace/tests/linux/probe-operational-closed-e2-service-preopen.py",
                                 *(["--live-pair-extra-fd"] if extra_fd else ["--live-pair"] if live_pair_closed_e2 else ["--node"] if node_closed_e2 else [])],
                                check=True, stdout=subprocess.PIPE, text=True, timeout=105 if live_pair_closed_e2 else 75)
                print(proof.stdout.strip())
                return
            _docker(
                ["exec", name, "systemctl", "start", POSTA_UNITS[0]],
                check=auth_only,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=35,
            )
            if auth_only:
                # The two guards must reach READY before the witness roles
                # can start. Avoid launching both heavy Node peers while those
                # dependencies are still pending. The coordinator is Type=simple
                # and waits for the peers after systemd reports it active.
                role_start = _docker([
                    "exec", name, "/bin/sh", "-ec",
                    'systemctl start "$1" "$2" "$3" "$4" && shift 4 && exec systemctl start "$@"',
                    "start-fixed-roles", *POSTA_UNITS[1:], *extra_units,
                ], check=True, capture_output=True, text=True, timeout=10)
            else:
                role_start = _docker(
                    ["exec", name, "systemctl", "start", "--no-block", *POSTA_UNITS[1:], *extra_units],
                    check=False,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    timeout=10,
                )
            if recovery:
                result = _run_recovery_composition(name, refuse_mutation, application, refuse_application, diagnostics, checkpoint_v3)
                preparation = _docker(['exec', name, 'cat', '/run/posta-systemd-composition-prepared.json'],
                    check=True, capture_output=True, text=True, timeout=5)
                prepared_recovery = json.loads(preparation.stdout)
                result['preparedRelease'] = prepared_recovery.get('install')
                result['preparedApplicationRelease'] = prepared_recovery.get('application')
                print(json.dumps(result, sort_keys=True))
                return
            states, dependencies = _observe_until_settled(name, extra_units=extra_units)
            if owner_ses and owner_ses != 'sealed':
                print(json.dumps(_owner_ses_refusal_probe(name, states, owner_ses), sort_keys=True))
                return
            if ingress and (production_peer in ('bad-signature', 'bad-open-signature') or not (ingress_proof and witness_state == 'sealed')):
                # The bootstrap refuses an ingress release without authenticated
                # succession and a sealed witness (fail closed, before any claim).
                # Without a sealed witness every ingress mode proves the refusal:
                # supervisor failed, no claim, no pair socket, no READY, no
                # dependent service started and no HTTP listener.
                refusal = _ingress_refusal_probe(name, states, extra_units, 'witness-open' if ingress_proof else 'succession-required', production_peer if production_peer in ('bad-signature', 'bad-open-signature') else '')
                if ingress_proof:
                    refusal['witnessUnchanged' if production_peer != 'bad-open-signature' else 'witnessOpenedOnce'] = _witness_unchanged(name, production_peer == 'bad-open-signature')
                print(json.dumps(refusal, sort_keys=True))
                return
            if closed_application:
                if not _all_active(states, dependencies):
                    raise RuntimeError("closed fixture roles unavailable")
                proof = _docker(["exec", name, "/usr/bin/python3", "-I", "-B",
                    "/workspace/" + str(CLOSED_PROBE.relative_to(ROOT)),
                    *(["--verify-e2-pair"] if projection_pin is not None else [])], check=True, stdout=subprocess.PIPE,
                    text=True, timeout=35)
                observed = json.loads(proof.stdout)
                if native_closed_e2:
                    prepared_result = _docker(["exec", name, "cat", "/run/posta-systemd-composition-prepared.json"],
                                              check=True, capture_output=True, text=True, timeout=5)
                    observed["nativeClosedE2"] = json.loads(prepared_result.stdout)["nativeClosedE2"]
                print(json.dumps(observed, sort_keys=True))
                return
            if auth_only and _all_active(states, dependencies):
                _wait_for_auth_listener(name)
            live_profile = _live_profile_proof(name, states) if checkpoint_v4 and _all_active(states, dependencies) else None
            if auth_only:
                if not _all_active(states,dependencies):raise RuntimeError('auth composition unavailable')
                auth_proof=_application_auth_proof(name,owner_status,revision_read)
                auth_proof['startupOrder'] = [
                    ['systemctl', 'start', POSTA_UNITS[0]],
                    ['systemctl', 'start', *POSTA_UNITS[1:]],
                    ['systemctl', 'start', *extra_units],
                ]
                auth_proof['verifiedRoleProfile'] = _live_profile_proof(name, states, live_profile)
                shutdown=_application_shutdown_probe(name,diagnostics=True)
                snapshot=_recovery_snapshot(name)
                if snapshot['head']['position']!='2' or snapshot['authority']['methods'].get('/v2/authority/reserve')!=2 or snapshot['authority']['methods'].get('/v2/authority/confirm')!=2:raise RuntimeError('auth authority count unavailable')
                rows=_docker(['exec',name,'/usr/bin/python3','-I','-B','-c',"import sqlite3,json;db=sqlite3.connect('file:/var/lib/posta-intake-coordinator/main.sqlite?mode=ro',uri=True);print(json.dumps({'loginStates':db.execute('SELECT state,session_token IS NULL FROM login_operations').fetchall(),'logoutCount':db.execute('SELECT count(*) FROM logout_operations').fetchone()[0],'logoutKeys':db.execute('SELECT key_id,state FROM logout_operation_keys').fetchall(),'sessions':db.execute('SELECT count(*) FROM sessions').fetchone()[0]}));db.close()"],check=True,capture_output=True,text=True)
                counts=json.loads(rows.stdout)
                if counts!={'loginStates':[['revoked',1]],'logoutCount':1,'logoutKeys':[['fixture-installation-auth-key','confirmed']],'sessions':1}:raise RuntimeError('auth tombstone count unavailable')
                journal=_docker(['exec',name,'journalctl','--no-pager','-n','350'],check=True,capture_output=True,text=True)
                Path('/tmp/posta-checkpoint-v4-auth-journal.log').write_text(journal.stdout)
                prepared=json.loads(_docker(['exec',name,'cat','/run/posta-systemd-composition-prepared.json'],check=True,capture_output=True,text=True).stdout)
                print(json.dumps({'auth':auth_proof,'rows':counts,'snapshot':snapshot,'shutdown':shutdown,'prepared':prepared,'awsUsed':False,'productionReady':False},sort_keys=True))
                return
            if checkpoint_refuse:
                material=json.loads(_docker(['exec',name,'cat','/run/posta-systemd-composition-prepared.json'],check=True,capture_output=True,text=True).stdout)
                proof=_docker(['exec',name,'/usr/bin/python3','-I','-B','-c',"import json,pathlib,hashlib;root=pathlib.Path('/var/lib/posta-supervisor');print(json.dumps({'dirtySha256':hashlib.sha256((root/'generation.dirty').read_bytes()).hexdigest(),'claims':len(list(root.glob('recovery-*.claim.json'))),'authority':json.loads(pathlib.Path('/run/posta-systemd-authority-status.json').read_bytes())}))"],check=True,capture_output=True,text=True)
                denied=json.loads(proof.stdout);denied['allGenerationPidsGone']=all(state.get('MainPID') in ('0',None,'')for state in states.values());denied['dirtyPreserved']=denied['dirtySha256']==material['succession']['dirtySha256'];denied['awsUsed']=False;denied['authoritySynthetic']=True;denied['admission']=False;denied['send']=False
                journal=_docker(['exec',name,'journalctl','--no-pager','-n','350'],check=True,capture_output=True,text=True)
                Path('/tmp/posta-v3-succession-refusal-journal.log').write_text(journal.stdout)
                if denied['claims']!=0 or not denied['dirtyPreserved'] or not denied['allGenerationPidsGone'] or denied['authority']['position']!='0' or denied['authority']['administrativeReads']['sts']<1 or denied['authority']['administrativeReads']['describe']!=0:raise RuntimeError('authority mismatch was not contained')
                denied['authorityMismatchRefused']=True;print(json.dumps(denied,sort_keys=True));return
            application_proof = _application_probe(name) if application and _all_active(states, dependencies) else None
            link_probe = _invocation_link_probe(name, states) if ingress_proof and _all_active(states, dependencies) else None
            print('invocationLinkProbe=' + json.dumps(link_probe, sort_keys=True), file=sys.stderr)
            witness_proof = _witness_opened(name) if ingress_proof and _all_active(states, dependencies) else None
            ingress_proof_http = _ingress_closed_probe(name, states, certificate=certificate, tls_positive=certificate_tls) if ingress and _all_active(states, dependencies) else None
            diagnostics_credential_proof = None  # Separate isolation probe causes expected containment; never add peer processes to this active-generation proof.
            initial_pids = {unit: state.get("MainPID") for unit, state in states.items()}
            sustained = False
            watchdog_proof = None
            if _all_active(states, dependencies):
                sampled = _docker(["exec", name, "/usr/bin/python3", "-I", "-B", "-c", """
import json,subprocess,time
values=[]
deadline=time.monotonic()+25
while time.monotonic()<deadline:
    result=subprocess.run(['systemctl','show','--value','--property=WatchdogTimestampMonotonic','posta-coordinator-supervisor.service'],capture_output=True,text=True,check=True)
    value=int(result.stdout.strip())
    if value>0 and (not values or values[-1]!=value): values.append(value)
    time.sleep(.15)
gaps=[right-left for left,right in zip(values,values[1:])]
print(json.dumps({'observedTimestamps':len(values),'maxObservedGapMicroseconds':max(gaps) if gaps else None,'watchdogLimitMicroseconds':3000000,'samplingPeriodSeconds':.15}))
"""], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=35)
                watchdog_proof = json.loads(sampled.stdout)
                sustained_states = {unit: _unit_state(name, unit) for unit in (*POSTA_UNITS, *extra_units)}
                sustained_dependencies = {unit: _unit_state(name, unit) for unit in DEPENDENCY_UNITS}
                sustained = (
                    _all_active(sustained_states, sustained_dependencies)
                    and all(
                        sustained_states[unit].get("MainPID") == pid and pid not in (None, "", "0")
                        for unit, pid in initial_pids.items()
                    )
                )
                states, dependencies = sustained_states, sustained_dependencies
            if checkpoint_v4 and sustained:
                _live_profile_proof(name, states, live_profile)
            dac = _coordinator_credential_dac_probe(name, states) if sustained else {"denied": False}
            # Policy 11: probe the live sender before any shutdown probe stops the generation.
            owner_ses_live = _owner_ses_live_probe(name) if owner_ses and sustained else None
            failed = sorted(
                unit
                for unit, state in {**states, **dependencies}.items()
                if state.get("ActiveState") == "failed" or state.get("Result") not in ("", "success")
            )
            observer_diagnostic = (
                _failure_location(name, "posta-witness-observe.service", "diagnose-witness-observer-systemd.py")
                if states.get("posta-witness-observe.service", {}).get("ActiveState") == "failed"
                else None
            )
            coordinator_diagnostic = (
                _failure_location(name, "posta-intake-coordinator.service", "diagnose-intake-coordinator-systemd.py")
                if states.get("posta-intake-coordinator.service", {}).get("ActiveState") == "failed"
                else None
            )
            journal = _docker(
                [
                    "exec",
                    name,
                    "journalctl",
                    "--no-pager",
                    "-n",
                    "240",
                ],
                check=False,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=10,
            )
            prepared_result = _docker(
                ["exec", name, "cat", "/run/posta-systemd-composition-prepared.json"],
                check=False,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=5,
            )
            prepared = json.loads(prepared_result.stdout) if prepared_result.returncode == 0 else {}
            materializer_pid = prepared.get("materializerPid")
            cgroup_result = _docker(
                ["exec", name, "cat", f"/proc/{materializer_pid}/cgroup"],
                check=False,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=5,
            ) if isinstance(materializer_pid, int) else None
            ledger_result = _docker(
                ["exec", name, "stat", "-c", "%U:%G:%a:%s", "/var/lib/posta-supervisor/generation.dirty"],
                check=False,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=5,
            )
            main_proof = None
            authority_proof = None
            if domain or application:
                proof = _docker(["exec", name, "cat", "/run/posta-systemd-authority-status.json"],
                    check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
                if proof.returncode == 0:
                    authority_proof = json.loads(proof.stdout)
            if (domain or application) and sustained:
                proof = _docker(["exec", name, "/usr/bin/python3", "-I", "-B", "-c",
                    "import json,sqlite3;db=sqlite3.connect('file:/var/lib/posta-intake-coordinator/main.sqlite?mode=ro',uri=True);"
                    "db.row_factory=sqlite3.Row;"
                    "print(json.dumps({'head':dict(db.execute('SELECT position,version,commitment,snapshot FROM posta_freshness_head').fetchone()),"
                    "'consentAuditRows':db.execute('SELECT count(*) FROM intake_consent_audit').fetchone()[0],"
                    "'currentEpochRows':db.execute('SELECT count(*) FROM intake_subscription_epochs WHERE current=1').fetchone()[0]}));db.close()"],
                    check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
                if proof.returncode == 0:
                    main_proof = json.loads(proof.stdout)
            diagnostic_http_proof = None
            if diagnostics_positive:
                proof = _docker(['exec', name, 'cat', '/run/posta-provider-diagnostics-http-status.json'],
                    check=True, capture_output=True, text=True, timeout=5)
                diagnostic_http_proof = json.loads(proof.stdout)
            shutdown_proof = _application_shutdown_probe(name, diagnostics=diagnostics, stop_diagnostics=diagnostics_loss, ingress=ingress, certificate=certificate) if application and sustained and application_proof else None
            succession_proof = None
            if checkpoint_v3:
                proof = _docker(['exec', name, '/usr/bin/python3', '-I', '-B', '-c', "import pathlib,json,hashlib;root=pathlib.Path('/var/lib/posta-supervisor');claims=[json.loads(p.read_bytes())for p in root.glob('recovery-*.claim.json')];print(json.dumps({'claims':claims,'dirtySha256':hashlib.sha256((root/'generation.dirty').read_bytes()).hexdigest()}))"],check=True,capture_output=True,text=True,timeout=5)
                succession_proof=json.loads(proof.stdout)
                expected=prepared.get('succession',{})
                claims=succession_proof['claims']
                succession_proof['exactClaim']=len(claims)==1 and claims[0].get('protocol')=='POSTA_SUPERVISOR_SUCCESSION_CLAIM_V1' and claims[0]['request']['selectionSha256']==expected.get('selectionSha256') and claims[0]['predecessorSha256']==expected.get('dirtySha256')
                succession_proof['dirtyPreserved']=succession_proof['dirtySha256']==expected.get('dirtySha256')
                succession_proof['administrativeReads']=authority_proof.get('administrativeReads') if authority_proof else None
                succession_proof['helperState']=_unit_state(name,'posta-main-checkpoint-preauthorize.service')
            result = {
                        "ingressProof": ingress_proof_http,
                        "ingressWitnessProof": witness_proof,
                        "preparedReceiverRelease": prepared.get("receiver"),
                        "preparedCertificate": prepared.get("certificate"),
                        "successionProof": succession_proof,
                        "authorityReadByPeer": (production_peer != '' and succession_proof['administrativeReads'] == {'sts':1,'describe':2,'get':1}) if ingress_proof else None,
                        "preparedSuccession": prepared.get('succession'),
                        "applicationShutdownProof": shutdown_proof,
                        "preparedApplicationRelease": prepared.get('application'),
                        "preparedDiagnosticsRelease": prepared.get('diagnostics'),
                        "checkpointV3Material": prepared.get("materializer", {}).get("checkpointV3"),
                        "supervisorManifest": prepared.get('supervisorManifest'),
                        "diagnosticsCredentialIsolationProof": diagnostics_credential_proof,
                        "providerDiagnosticsReadyObserved": diagnostics_positive and '"providerDiagnostics":{"ready":true,"reason":"observed"}' in journal.stdout,
                        "providerDiagnosticsHttpFixture": diagnostic_http_proof,
                        "providerDiagnosticsUnavailableObserved": diagnostics and '"providerDiagnostics":{"ready":false,"reason":"provider-unavailable"}' in journal.stdout,
                        "authorityExternalVerified": False,
                        "awsUsed": False,
                        "compositionConverged": sustained,
                        "verifiedRoleProfile": live_profile,
                        "coordinatorCredentialAccessDenied": dac.get("denied") is True,
                        "coordinatorCredentialDacDenied": all(p.get("mechanism") == "dac" and p.get("denied") is True for p in dac.get("probes", {}).values()) if dac.get("probes") else False,
                        "coordinatorFailureLocation": coordinator_diagnostic,
                        "credentialDacProbe": dac,
                        "dependencyUnits": dependencies,
                        "dispatchDataPathExercised": bool(application_proof) or (domain and "POSTA_DOMAIN_COMMITTED" in journal.stdout),
                        "applicationHttpProof": application_proof,
                        "fixtureEntrypointAdapted": domain,
                        "mainDatabaseProof": main_proof,
                        "watchdogObservation": watchdog_proof,
                        "authorityFixtureProof": authority_proof,
                        "preparedRelease": prepared.get("install"),
                        "esbuildSha256": esbuild_sha256,
                        "failedUnits": failed,
                        "interpreterAliasMaterializedInFixture": False,
                        "localDirtyLedgerObserved": ledger_result.returncode == 0 and ledger_result.stdout.strip().startswith("root:root:600:"),
                        "materializerOutsidePostaSlice": bool(cgroup_result and cgroup_result.returncode == 0 and "system-posta.slice" not in cgroup_result.stdout),
                        "materializerReady": prepared.get("materializer", {}).get("preSystemdMaterialReady") is True,
                        "networkMode": "none",
                        "namespaceMaskVerified": dac.get("probes", {}).get("posta-witness-observe.service", {}).get("mechanism") == "namespace-mask",
                        "observerFailureLocation": observer_diagnostic,
                        "postaUnits": states,
                        "productionReady": False,
                        "servicesStarted": any(state.get("ActiveState") == "active" for state in states.values()),
                        "roleStartReturnCode": role_start.returncode,
                        "sustainedHealthSeconds": 25 if sustained else 0,
                        "systemdPrivateCgroup": True,
                        "systemdState": system_state,
            }
            print(json.dumps(result, sort_keys=True))
            if journal.stdout:
                Path("/tmp/posta-operational-v2-systemd-composition-journal.log").write_text(
                    journal.stdout, encoding="utf-8"
                )
            if production_peer == 'skip-read':
                reads = succession_proof['administrativeReads']
                raise MutantAuthorityReadSkipped(reads, result['authorityReadByPeer'])
            if checkpoint_v3 and (not succession_proof['exactClaim'] or not succession_proof['dirtyPreserved'] or (succession_proof['administrativeReads'] != ({'sts':0,'describe':0,'get':0} if ingress_proof and not production_peer else {'sts':1,'describe':2,'get':1})) or succession_proof['helperState'].get('Result')!='success' or succession_proof['helperState'].get('MainPID')!='0'):
                raise RuntimeError('authenticated succession proof missing')
            if diagnostics and not diagnostics_positive and not result['providerDiagnosticsUnavailableObserved']:
                raise RuntimeError('diagnostic bytes-real unavailable proof missing')
            if diagnostics_positive and (not result['providerDiagnosticsReadyObserved'] or
                    diagnostic_http_proof['operations'] != ['GetCallerIdentity', 'GetAccount', 'GetEmailIdentity',
                        'GetConfigurationSetEventDestinations', 'GetSubscriptionAttributes']):
                raise RuntimeError('diagnostic synthetic HTTP positive proof missing')
            if ingress and not ingress_proof_http:
                raise RuntimeError("closed ingress proof missing")
            if ingress_proof and not witness_proof:
                raise RuntimeError('sealed witness open proof missing')
            if owner_launcher:
                pinned = prepared.get('supervisorManifest') or {}
                owner_sources = {'/opt/posta-supervisor/lib/' + name for name in (
                    'posta_supervisor_owner_launcher.py', 'posta_supervisor_owner_revision.py',
                    'posta_supervisor_owner_binding.py', 'posta_supervisor_owner_dispatch.py',
                    'posta_owner_login_limiter.py')}
                if (pinned.get('policyVersion') != (11 if owner_ses else 10) or pinned.get('ownerSessionProfile') != 'owner-session-v5'
                        or not owner_sources <= set(pinned.get('sources', {}))):
                    raise RuntimeError('policy 10 owner launcher pins missing')
                print(json.dumps({'ownerLauncherPolicy': pinned.get('policyVersion'), 'ownerSourcesPinned': len(owner_sources),
                                  'ownerLoginLimitPath': pinned.get('ownerLoginLimitPath')}, sort_keys=True))
            if owner_ses:
                inert = _owner_ses_inert_check(owner_ses_live, prepared)
                print(json.dumps(inert, sort_keys=True))
            if not sustained or role_start.returncode != 0 or dac.get("denied") is not True or ((domain or application) and (
                not result["dispatchDataPathExercised"] or not main_proof
                or main_proof["consentAuditRows"] != 1 or main_proof["currentEpochRows"] != 1
                or main_proof["head"]["position"] != "1" or not authority_proof
                or authority_proof.get("state") != "CONFIRMED"
                or authority_proof.get("ledger") != "CONFIRMED"
                or authority_proof.get("position") != main_proof["head"]["position"]
                or authority_proof.get("version") != main_proof["head"]["version"]
                or (application and (not application_proof or authority_proof['methods'].get('/v2/authority/reserve') != 1))
            )):
                raise RuntimeError("operational V2 systemd composition unavailable")
        except BaseException:
            # Keep the whole journal on the host: the container is removed below.
            full = _docker(["exec", name, "journalctl", "--no-pager", "-o", "short-precise"],
                check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30)
            keep = Path(os.environ.get("POSTA_FIXTURE_FAILURE_DIR") or "/tmp")
            keep.mkdir(parents=True, exist_ok=True)
            (keep / f"{name}-journal.log").write_text(full.stdout or "")
            failure_journal = _docker(["exec", name, "journalctl", "--no-pager", "-n", "350"],
                check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
            Path('/tmp/posta-operational-v2-systemd-composition-journal.log').write_text(failure_journal.stdout)
            if recovery:
                recovery_journal = _docker(["exec", name, "journalctl", "--no-pager", "-n", "350"],
                    check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
                Path('/tmp/posta-operational-v2-systemd-recovery-journal.log').write_text(recovery_journal.stdout)
            diagnostic = _docker(
                ["logs", name],
                check=False,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                timeout=10,
            )
            if diagnostic.stdout:
                Path("/tmp/posta-operational-v2-systemd-composition-container.log").write_text(
                    diagnostic.stdout, encoding="utf-8"
                )
                sys.stderr.write(diagnostic.stdout)
            raise
        finally:
            _docker(
                ["rm", "-f", name],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=20,
            )


def main():
    if sys.argv[1:] == ["--prepare-and-init"]:
        _prepare_and_init()
    elif len(sys.argv) == 1:
        _outer()
    elif sys.argv[1:] == ["--domain-operation"]:
        _outer(domain=True)
    elif sys.argv[1:] == ["--recovery-operation"]:
        _outer(domain=True, recovery=True)
    elif sys.argv[1:] == ["--recovery-refuses-mutation"]:
        _outer(domain=True, recovery=True, refuse_mutation=True)
    elif sys.argv[1:] == ["--application-recovery-refuses-app"]:
        _outer(application=True, recovery=True, refuse_application=True)
    elif sys.argv[1:] == ["--application-recovery"]:
        _outer(application=True, recovery=True)
    elif sys.argv[1:] == ["--provider-diagnostics-loss"]:
        _outer(application=True, diagnostics=True, diagnostics_loss=True)
    elif sys.argv[1:] == ["--provider-diagnostics-positive"]:
        _outer(application=True, diagnostics=True, diagnostics_positive=True)
    elif sys.argv[1:] == ["--checkpoint-v3-refuse-authority"]:
        _outer(application=True, diagnostics=True, checkpoint_v3=True, checkpoint_refuse=True)
    elif sys.argv[1:] == ["--checkpoint-v3-recovery"]:
        _outer(application=True, diagnostics=True, checkpoint_v3=True, recovery=True)
    elif sys.argv[1:] == ["--checkpoint-v3-recovery-refuses-app"]:
        _outer(application=True, diagnostics=True, checkpoint_v3=True, recovery=True, refuse_application=True)
    elif sys.argv[1:] == ["--checkpoint-v4"]:
        _outer(application=True, diagnostics=True, checkpoint_v3=True, checkpoint_v4=True)
    elif sys.argv[1:] == ["--checkpoint-v4-revision-read"]:
        _outer(application=True, diagnostics=True, checkpoint_v3=True, checkpoint_v4=True, auth_only=True, owner_status=True, revision_read=True)
    elif sys.argv[1:] == ["--checkpoint-v4-owner-status"]:
        _outer(application=True, diagnostics=True, checkpoint_v3=True, checkpoint_v4=True, auth_only=True, owner_status=True)
    elif sys.argv[1:] == ["--checkpoint-v4-auth"]:
        _outer(application=True, diagnostics=True, checkpoint_v3=True, checkpoint_v4=True, auth_only=True)
    elif sys.argv[1:] == ["--checkpoint-v4-recovery"]:
        _outer(application=True, diagnostics=True, checkpoint_v3=True, checkpoint_v4=True, recovery=True)
    elif sys.argv[1:] == ["--checkpoint-v3"]:
        _outer(application=True, diagnostics=True, checkpoint_v3=True)
    elif sys.argv[1:] == ["--certificate-tls-positive"]:
        _outer(application=True, diagnostics=True, ingress=True, certificate=True, certificate_tls=True)
    elif sys.argv[1:] == ["--certificate-closed"]:
        _outer(application=True, diagnostics=True, ingress=True, certificate=True)
    elif sys.argv[1:] == ["--ingress-proof-sealed"]:
        _outer(application=True, diagnostics=True, ingress=True, certificate=True, checkpoint_v3=True, ingress_proof=True)
    elif sys.argv[1:] == ["--owner-launcher-sealed"]:
        _outer(application=True, diagnostics=True, ingress=True, certificate=True, checkpoint_v3=True, ingress_proof=True, owner_launcher=True)
    elif len(sys.argv) == 2 and sys.argv[1].startswith('--owner-ses-') and sys.argv[1][12:] in OWNER_SES_MODES:
        # Policy 11 (lote E1, lab only): inert sender over the policy 10 composition.
        _outer(application=True, diagnostics=True, ingress=True, certificate=True, checkpoint_v3=True,
               ingress_proof=True, owner_launcher=True, owner_ses=sys.argv[1][12:])
    elif sys.argv[1:] == ["--ingress-proof-production-peer"]:
        _outer(application=True, diagnostics=True, ingress=True, certificate=True, checkpoint_v3=True, ingress_proof=True, production_peer='real')
    elif sys.argv[1:] == ["--ingress-proof-production-peer-open"]:
        _outer(application=True, diagnostics=True, ingress=True, certificate=True, checkpoint_v3=True, ingress_proof=True, witness_state='open', production_peer='real')
    elif sys.argv[1:] == ["--ingress-proof-production-peer-bad-signature"]:
        _outer(application=True, diagnostics=True, ingress=True, certificate=True, checkpoint_v3=True, ingress_proof=True, production_peer='bad-signature')
    elif sys.argv[1:] == ["--ingress-proof-production-peer-bad-open"]:
        _outer(application=True, diagnostics=True, ingress=True, certificate=True, checkpoint_v3=True, ingress_proof=True, production_peer='bad-open-signature')
    elif sys.argv[1:] == ["--ingress-proof-production-peer-skip-read"]:
        try:
            _outer(application=True, diagnostics=True, ingress=True, certificate=True, checkpoint_v3=True, ingress_proof=True, production_peer='skip-read')
        except MutantAuthorityReadSkipped as error:
            if error.reads != {'sts': 0, 'describe': 0, 'get': 0} or error.flag is not False:
                raise RuntimeError('peer mutant read authority or was reported as reading: ' + repr(error.reads))
            print(json.dumps({'mutantRejected': True, 'administrativeReads': error.reads, 'authorityReadByPeer': error.flag}, sort_keys=True))
        else:
            raise RuntimeError('peer mutant without authority read was accepted')
    elif sys.argv[1:] == ["--ingress-proof-open-refusal"]:
        _outer(application=True, diagnostics=True, ingress=True, certificate=True, checkpoint_v3=True, ingress_proof=True, witness_state='open')
    elif sys.argv[1:] == ["--ingress-closed"]:
        _outer(application=True, diagnostics=True, ingress=True)
    elif sys.argv[1:] == ["--provider-diagnostics"]:
        _outer(application=True, diagnostics=True)
    elif sys.argv[1:] == ["--application-operation"]:
        _outer(application=True)
    elif sys.argv[1:] == ["--closed-application-selection"]:
        _outer(application=True, closed_application=True)
    elif len(sys.argv) == 3 and sys.argv[1] == "--closed-e2-pair":
        _outer(application=True, closed_application=True, projection_pin=Path(sys.argv[2]))
    elif sys.argv[1:] == ["--closed-e2-native-preopen"]:
        _outer(application=True, closed_application=True, native_closed_e2=True)
    elif sys.argv[1:] == ["--closed-e2-service-preopen"]:
        _outer(application=True, closed_application=True, service_closed_e2=True)
    elif sys.argv[1:] == ["--closed-e2-node-service"]:
        _outer(application=True, closed_application=True, node_closed_e2=True)
    elif sys.argv[1:] == ["--activated-e2-live-pair"]:
        _outer(application=True, closed_application=True, activated_pair="live")
    elif sys.argv[1:] == ["--activated-e2-authority-exit"]:
        _outer(application=True, closed_application=True, activated_pair="authority-exit")
    elif sys.argv[1:] == ["--activated-e2-stale-generation"]:
        _outer(application=True, closed_application=True, activated_pair="stale-generation")
    elif sys.argv[1:] == ["--activated-e2-inspection"]:
        _outer(application=True, closed_application=True, activated_pair="inspection")
    elif sys.argv[1:] == ["--selected-application-revision"]:
        _outer(application=True, closed_application=True, activated_pair="revision")
    elif sys.argv[1:] == ["--closed-e2-live-pair"]:
        _outer(application=True, closed_application=True, live_pair_closed_e2=True)
    elif sys.argv[1:] == ["--closed-e2-live-pair-extra-fd"]:
        _outer(application=True, closed_application=True, live_pair_closed_e2=True, extra_fd=True)
    else:
        raise RuntimeError("operational V2 systemd composition unavailable")


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        traceback.print_exc(file=sys.stderr)
        raise SystemExit(1)
