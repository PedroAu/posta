#!/usr/bin/env python3
"""Disposable systemd owner-test-v1 FD6/FD34 topology. Never installs a selector."""
import ctypes
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import socket
import stat
import struct
import subprocess
import sys
import time
import uuid


HERE = Path(__file__).resolve()
SPEC = importlib.util.spec_from_file_location('pinned', HERE.with_name('run-owner-ses-pinned-coordinator.py'))
PINNED = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PINNED)
PINNED.HERE = HERE
SYS = PINNED.SYSTEMD
F = PINNED.FIXTURE
S, C, SUP = F.SENDER, F.COORDINATOR, SYS.SUPERVISOR
NODE = '/usr/local/bin/node'
JS = HERE.with_name('owner-v6-closed-runtime.mjs')
POLICY = Path('/etc/posta/owner-topology.json')
MONITOR_CHANGE = Path('/run/owner-revision-monitor-change')
CASE = Path('/run/owner-topology-case')
LOG = Path('/run/owner-topology-proof')
V6 = 'POSTA_SUPERVISOR_OPERATION_SCOPE_V6'
CASES = ('normal', 'pin', 'missing', 'remap', 'duplicate', 'foreign', 'copy', 'restart', 'disconnect', 'v4', 'v5',
         'v4-reply', 'v5-reply')
REVISION_JS = HERE.with_name('owner-revision-closed-runtime.mjs')
REVISION_CASES = ('revision-normal','revision-disconnect','revision-copy','revision-actor',
                  'revision-catalogue','revision-handoff','revision-grant','revision-v6','revision-monitor')
LIVE_CASES = ('revision-live','revision-live-inode','revision-live-downgrade','revision-live-monitor')
REVISION_CASES += LIVE_CASES
CASES += REVISION_CASES
# Synthetic pins only. Neither component opens a MAIN or accepts an operation.
def selection(case):
    if case in LIVE_CASES:
        return dict(archive=selection('revision-normal'), activeMainDev='0', activeMainIno='9007199254740994')
    return dict(installationId='lab',tenantId='tenant',generationId='generation',epochId='epoch',
                policyVersion='v1',storeId='main',mainDev='0',mainIno='9007199254740993',
                actor='owner',campaign='review-only',schemaVersion='0019',checkpointVersion=2,
                planSha256='c629cc6c706cb25253a7a64a17f87d23cec6403c2341ab43aad4a235aa2ec068',
                catalogueSha256='f4b3ee8336e76a7fded887699c9716589c6de3ccf6950dc7b92ebbef38bc7084',
                anchorSha256='a'*64,originSha256='b'*64)


FLAGS = dict(grant=False, ack=False, deletePermitted=False, send=False)
PYTHON = '/usr/bin/python3'
SUP_UNIT = f"""[Service]
Type=simple
RuntimeDirectory=posta-supervisor
RuntimeDirectoryMode=0755
ExecStart={PYTHON} -I -B {HERE} --supervisor
NoNewPrivileges=yes
RestrictAddressFamilies=AF_UNIX
Restart=no
"""
# No SDK, provider material reader, HTTP or MAIN. The sender never accesses
# FD34 except fstat. A closed mode negotiation cannot produce a command.
INERT = b"""import {fstatSync,writeSync} from 'node:fs';
if(!fstatSync(34).isSocket() || process.getuid()!==24001) throw new Error('wrong sender');
writeSync(1,'inert-sender\\n');
setInterval(()=>{},1000);
"""
require = F.require


def module(name):
    return F.module(F.ROOT / 'scripts' / (name + '.py'))


def run(*args):
    return subprocess.run(args, check=True, text=True, capture_output=True, timeout=10).stdout.strip()


def isolated():
    require(Path('/.dockerenv').is_file() and Path('/proc/1/comm').read_text().strip() == 'systemd'
            and os.statvfs(HERE).f_flag & os.ST_RDONLY and not Path('/proc/net/route').read_text().splitlines()[1:]
            and {p.parent.name for p in Path('/sys/class/net').glob('*/flags')
                 if int(p.read_text(), 16) & 1} == {'lo'}, 'offline container required')


def scenario():
    info = CASE.lstat()
    value = CASE.read_text()
    require(info.st_mode == stat.S_IFREG | 0o644 and info.st_uid == 0 and value in CASES, 'unknown case')
    return value


def wait(probe, seconds=12):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = probe()
        if value:
            return value
        time.sleep(.035)
    raise RuntimeError('closed topology timed out')


def prepare():
    SYS.SUPERVISOR_UNIT = SUP_UNIT
    original = F.credentials

    def credentials(selection):
        original(selection)
        require((F.INPUT / 'entry.mjs').read_bytes() == INERT, 'unexpected sender bundle')
        paths = [HERE, JS, REVISION_JS,
                 F.ROOT / 'scripts/posta_supervisor_owner_revision.py',
                 F.ROOT / 'server/intake/operational-owner-revision-scope.mjs',
                 F.ROOT / 'server/intake/owner-revision-selection.mjs',
                 F.ROOT / 'server/intake/supervisor-clock-sample.mjs',
                 F.ROOT / 'server/intake/strict-json.mjs',
                 F.ROOT / 'server/plain-data.mjs',
                 PINNED.SPEC.origin, PINNED.__file__, F.__file__, SYS.UNITS / S, *F.LIBEXEC.iterdir(),
                 F.ROOT / 'scripts/posta_supervisor_operation_scope.py',
                 F.ROOT / 'scripts/posta_supervisor_role_profile_v2.py',
                 F.ROOT / 'scripts/posta_supervisor_release_v2.py']
        hashes = {str(p): F.digest(Path(p).read_bytes()) for p in paths}
        hashes[str(SYS.UNITS / C)] = F.digest(SYS.COORDINATOR_UNIT.encode())
        hashes[str(SYS.UNITS / SUP)] = F.digest(SUP_UNIT.encode())
        for key, name in SYS.CREDENTIAL_FILES.items():
            if key != 'posta-owner-ses-credentials':
                hashes[str(SYS.SOURCE_CREDENTIALS / name)] = F.digest((F.CREDENTIALS / S / key).read_bytes())
        manifest = json.loads(selection)
        hashes[manifest['releaseDir']+'/release-manifest.json'] = manifest['manifestSha256']
        hashes[PYTHON] = manifest['pythonSha256']
        hashes[NODE] = F.digest(Path(NODE).read_bytes())
        POLICY.parent.mkdir(exist_ok=True)
        F.write(POLICY, F.encoded(hashes), 0o400)
        # Public digest only. The protected manifest remains supervisor-only.
        F.write(POLICY.with_suffix('.sha256'), F.digest(F.encoded(hashes)).encode(), 0o444)

    F.credentials = credentials
    PINNED.prepare()


def program(identity, case, handoff=None):
    if case in REVISION_CASES:
        require(handoff is not None, 'launcher handoff missing')
        pins = dict(identity=identity, selection=selection(case), **handoff)
        return REVISION_JS.read_text() + '\nawait negotiate(' + json.dumps(pins,sort_keys=True) + ',' + json.dumps(case in LIVE_CASES) + ');'
    protocol = 'POSTA_SUPERVISOR_OPERATION_SCOPE_' + (case.upper() if case in ('v4', 'v5') else 'V1')
    return JS.read_text() + '\nawait negotiate(' + json.dumps(identity,sort_keys=True) + ',' + json.dumps(protocol) + ');'


def reply(request, identity):
    return dict(request, protocol=V6, mode='closed', profile='owner-test-v1', identity=identity,
                pairVerified=request['phase'] == 'runtime', **FLAGS)


def coordinator_program():
    # Called by the real pinned endpoint between dup2(34) and execve(Node).
    base = F.module(F.LIBEXEC / 'posta-intake-coordinator-openat.py')
    wait(lambda: Path('/run/posta-supervisor/operation-scope.sock').is_socket())
    case = scenario()
    handoff = None
    before = base._scope_supervisor_identity()
    original = base._open_operation_scope()
    if original != 6:
        os.dup2(original,6,inheritable=True)
        os.close(original)
    with socket.socket(fileno=6) as stream:
        request = dict(protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_V1', op='mode',
                       phase='launcher', requestId=os.urandom(16).hex())
        stream.settimeout(15)
        stream.sendall(base._canonical(request))
        raw = stream.recv(4097)
        response = base._strict_json(raw)
        identity = response['identity']
        if case in REVISION_CASES:
            verifier = module('posta_supervisor_owner_revision')
            stamp = POLICY.with_suffix('.sha256')
            info = stamp.lstat()
            creds = stream.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i'))
            require(struct.unpack('3i', creds) == (before[0],0,0) and base._scope_supervisor_identity()==before
                    and identity['bootId']==Path('/proc/sys/kernel/random/boot_id').read_text().strip()
                    and info.st_uid==0 and info.st_mode==stat.S_IFREG|0o444 and info.st_nlink==1
                    and stamp.read_text()==identity['releaseSha256'], 'untrusted launcher identity')
            validate = verifier.validate_live_launcher if case in LIVE_CASES else verifier.validate_launcher
            digest = validate(request,response,selection(case))
            handoff = dict(launcherSha256=digest, launcherRequestId=request['requestId'])
        expected = response if handoff else reply(request,identity)
        require(raw == base._canonical(expected)
                and identity['coordinatorInvocationId'] == os.environ['INVOCATION_ID']
                and identity['supervisorInvocationId'] == base._scope_supervisor_identity()[1]
                and identity['scopeInode'] == os.fstat(6).st_ino
                and identity['coordinatorInode'] == os.fstat(34).st_ino, 'unexpected topology')
        stream.setblocking(False)
        os.set_inheritable(stream.detach(), True)
    if case in ('duplicate', 'remap'):
        os.dup2(34, 35, inheritable=True)
    if case in ('missing', 'remap'):
        os.close(34)
    if case == 'foreign':
        a, b = socket.socketpair()
        with a, b:
            a.setblocking(False)
            os.dup2(a.fileno(), 34, inheritable=True)
    return program(identity, case, handoff)


def copies(inodes):
    result = []
    wanted = {f'socket:[{ino}]' for ino in inodes}
    for p in Path('/proc').glob('[0-9]*/fd/*'):
        try:
            target = os.readlink(p)
        except (FileNotFoundError, ProcessLookupError):
            continue
        if target in wanted:
            result.append([int(p.parents[1].name), int(p.name), target])
    return sorted(result)


def record(phase, **data):
    with LOG.open('ab') as out:
        out.write(F.encoded(dict(phase=phase, **data, **FLAGS)))


def sender_verifier():
    release = module('posta_supervisor_release_v2')
    captured = {str(F.LIBEXEC / name): (F.ROOT / 'scripts' / source).read_bytes() for name, source in (
        ('posta-intake-coordinator-openat.py','posta_intake_coordinator_openat.py'),
        ('posta-owner-ses-openat.py','posta-owner-ses-openat.py'),
        ('posta-intake-peer.py','posta-intake-peer.py'), ('posta_owner_ses_peer.py','posta_owner_ses_peer.py'))}
    return release.OwnerSesReleaseVerifier(read_protected=module('posta-supervisor-operational-v2').read_protected,
        captured=captured, manifest={'sources': {k:F.digest(v) for k,v in captured.items()}})


class ClosedRoles:
    def __init__(self):
        self.roles = module('posta_supervisor_role_profile_v2')
        self.verifier = sender_verifier()
        self.case = scenario()
        self.policy = POLICY.read_bytes()
        self.generation = str(uuid.uuid4())
        self.pinned = self.identity = self.handoff = None
        self.node_stat = Path(NODE).stat()
        self.check_hashes()

    def check_hashes(self):
        require(POLICY.read_bytes() == self.policy, 'policy changed')
        for path, expected in json.loads(self.policy).items():
            if path == NODE and self.pinned:
                now = Path(path).stat()
                require((now.st_dev,now.st_ino,now.st_ctime_ns) ==
                        (self.node_stat.st_dev,self.node_stat.st_ino,self.node_stat.st_ctime_ns), 'node changed')
            else:
                require(F.digest(Path(path).read_bytes()) == expected,'source pin mismatch: '+path)

    def inspect(self, unit, uid):
        fields = 'MainPID,InvocationID,ControlGroup,ActiveState,Restart,FragmentPath,DropInPaths'
        props = dict(line.split('=',1) for line in run('systemctl','show','--all','-p',fields,unit).splitlines())
        pid = int(props['MainPID'])
        group = '/system.slice/system-posta.slice/' + unit
        require(pid > 1 and props['ActiveState']=='active' and props['Restart']=='no'
                and props['FragmentPath']==str(SYS.UNITS / unit) and not props['DropInPaths']
                and props['ControlGroup']==group and self.roles._proc_cgroup(pid).strip()=='0::'+group
                and (Path('/sys/fs/cgroup'+group)/'cgroup.procs').read_text().split()==[str(pid)]
                and re.fullmatch('[0-9a-f]{32}',props['InvocationID'])
                and self.verifier._proc_status_ids(pid)==(uid,uid), 'unit identity changed')
        return pid,self.roles._proc_starttime(pid),props['InvocationID'],group

    def validate(self, phase, credentials):
        self.check_hashes()
        sender = self.inspect(S,F.SENDER_UID)
        coordinator = self.inspect(C,F.COORDINATOR_UID)
        sid, cid = sender[0],coordinator[0]
        require(credentials==(cid,F.COORDINATOR_UID,F.COORDINATOR_UID) and sender[2]!=coordinator[2],
                'foreign scope peer')
        if phase == 'launcher':
            wait(lambda: 34 in self.roles._proc_fd_set(sid) and self.roles._proc_cmdline(sid)[0]=='/proc/self/fd/19')
        if phase=='runtime':
            # Capture the post-exec inventory even for a rejected descriptor.
            record('observed', fds=[sorted(self.roles._proc_fd_set(pid)) for pid in (sid,cid)],
                   copies=copies(self.pinned[2:4]),releaseSha256=F.digest(self.policy))
        require(self.verifier.verify_sender_peer(sid,cid), 'peer check failed')
        left, right = (self.verifier._sender_socket(pid)[1] for pid in (sid,cid))
        owner = (sender,coordinator,left,right,os.stat(f'/proc/{cid}/fd/6').st_ino)
        require(not self.pinned or self.pinned==owner, 'generation changed')
        inventory = copies((left,right))
        require(inventory==sorted([[sid,34,f'socket:[{left}]'],[cid,34,f'socket:[{right}]']]),'residual copy')
        descriptors = [sorted(self.roles._proc_fd_set(pid)) for pid in (sid,cid)]
        actual = self.roles._proc_cmdline(cid)
        if phase == 'launcher':
            self.identity = dict(localGeneration=self.generation,bootId=Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
                supervisorInvocationId=os.environ['INVOCATION_ID'],senderInvocationId=sender[2],
                coordinatorInvocationId=coordinator[2],senderInode=left,coordinatorInode=right,scopeInode=owner[4],
                releaseSha256=F.digest(self.policy))
            expected = [PYTHON,'-I','-B',str(HERE),'--coordinator']
            require(descriptors[1]==[0,1,2,6,34] and os.path.samefile(PYTHON,f'/proc/{cid}/exe'), 'unexpected launcher descriptors')
        else:
            expected = [NODE,'--no-addons','--permission','--allow-fs-read=/proc/self/fdinfo/34',
                '--allow-fs-read=/run/credentials/'+C,'--allow-fs-read=/posta','--input-type=module','--eval',
                program(self.identity,self.case,self.handoff)+"\nwriteSync(1,'\\n'); setInterval(()=>{},1000);"]
            require(os.path.samefile(NODE,f'/proc/{cid}/exe') and 6 in descriptors[1], 'runtime changed')

        require(actual==expected, 'unexpected coordinator command')
        self.pinned = owner
        if phase!='monitor':
            record(phase, identity=self.identity,roles=owner, fds=descriptors,copies=inventory,
                   argvSha256=[F.digest(Path(f'/proc/{pid}/cmdline').read_bytes()) for pid in (sid,cid)])
        return self.identity


def supervisor():
    scope = module('posta_supervisor_operation_scope')
    profile = ClosedRoles()
    owner = None
    if profile.case in REVISION_CASES:
        verifier = module('posta_supervisor_owner_revision')
        negotiation = verifier.OwnerRevisionLiveNegotiation if profile.case in LIVE_CASES else verifier.OwnerRevisionNegotiation
        owner = negotiation(selection(profile.case))

    class ClosedScope(scope.OperationScopeServer):
        # Reuse the listener, peer credentials, path pins, exact frame parser
        # and replay checks. There is no dispatch path to begin/clock/commit.
        def _request(self, raw, *, converged=True):
            self._check_transport_path()
            request = json.loads(raw)
            require(type(request) is dict and request.get('op')=='mode','non-mode request')
            super()._request(raw,converged=converged)

        def _mode(self, value, *, converged):
            phase = 'runtime' if self.mode_phase=='launcher' else 'launcher'
            require(self.mode_phase!='runtime' and set(value)=={'op','requestId','protocol','phase'}
                    and value['phase']==phase,'mode out of order')
            identity = profile.validate(phase,self.peer)
            if owner is not None:
                pins = selection(profile.case)
                if phase=='runtime':
                    if profile.case=='revision-live-inode':
                        pins['activeMainIno']='9007199254740995'
                    if profile.case=='revision-actor':
                        pins['actor']='another'
                    if profile.case=='revision-catalogue':
                        pins['catalogueSha256']='c'*64
                response = owner.respond(value,identity,pins)
                if phase=='launcher':
                    profile.handoff = dict(launcherSha256=F.digest(F.encoded(response)),
                                           launcherRequestId=value['requestId'])
                elif profile.case in ('revision-handoff','revision-grant','revision-v6','revision-live-downgrade'):
                    if profile.case=='revision-live-downgrade':
                        response['protocol']='POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V1'
                    elif profile.case=='revision-handoff':
                        response['launcherSha256']='0'*64
                    elif profile.case=='revision-grant':
                        response['grant']=True
                    else:
                        response=reply(value,identity)
                    self._send(response)
                    return
            else:
                response = reply(value,identity)
            if phase=='runtime' and profile.case in ('v4-reply','v5-reply'):
                response['protocol'] = 'POSTA_SUPERVISOR_OPERATION_SCOPE_' + profile.case[:2].upper()
                self._send(response)
                return
            self._send(response)
            self.mode_phase = phase

        def _check(self):
            self._check_transport_path()
            require(self.mode_phase=='runtime','scope not converged')
            identity = profile.validate('monitor',self.peer)
            if owner is not None:
                pins = selection(profile.case)
                if profile.case=='revision-monitor' and MONITOR_CHANGE.exists():
                    pins['campaign']='changed'
                if profile.case=='revision-live-monitor' and MONITOR_CHANGE.exists():
                    pins['activeMainDev']='1'
                require(owner.check(identity,pins), 'negotiation lost')
            return identity

    server = ClosedScope(bootstrap=None,profile=profile,generation=profile.generation,before=None,pin=None,stop=None)
    server.kinds = frozenset()
    server.mode_required = True
    deadline = time.monotonic()+22
    try:
        monitored = False
        while time.monotonic()<deadline:
            runtime = server.mode_phase=='runtime'
            server.poll(converged=runtime)
            if runtime and not monitored:
                record('monitored')
                monitored = True
            time.sleep(.04)
        raise RuntimeError('monitor timeout')
    except (RuntimeError, OSError, ValueError) as error:
        record('revoked',cause=str(error),last=server.mode_phase)
    finally:
        if owner is not None:
            owner.close()
        server.close()
        profile.verifier.close()


def rows():
    return [json.loads(line) for line in LOG.read_text().splitlines()]


def held_copy(pid):
    with_pid = os.pidfd_open(pid)
    try:
        libc = ctypes.CDLL(None,use_errno=True)
        fd = libc.syscall(ctypes.c_long(438),ctypes.c_int(with_pid),ctypes.c_int(34),ctypes.c_uint(0))
        require(fd>=0,'failed to duplicate sender endpoint')
        return fd
    finally:
        os.close(with_pid)


def driver(case):
    require(case in CASES and os.getuid()==0 and not sys.flags.optimize,'root driver required')
    MONITOR_CHANGE.unlink(missing_ok=True)
    CASE.unlink(missing_ok=True)
    F.write(CASE,case.encode(),0o644)
    LOG.unlink(missing_ok=True)
    F.write(LOG,b'',0o600)
    run('systemctl','reset-failed')
    held = None
    pin = F.LIBEXEC / PINNED.CANDIDATE_PIN
    original = pin.read_bytes()
    try:
        run('systemctl','start',S)
        live = case in ('normal','copy','pin','restart','disconnect',
                        'revision-normal','revision-disconnect','revision-copy','revision-monitor','revision-live','revision-live-monitor')
        wait(lambda: any(row['phase'] in ('monitored','revoked') for row in rows()))
        if live:
            require([row['phase'] for row in rows()]==['launcher','observed','runtime','monitored'],'did not converge')
            launch, runtime = rows()[0],rows()[2]
            require(launch['identity']==runtime['identity'] and launch['copies']==runtime['copies'],'pair changed')
            sender, coordinator = [role[0] for role in runtime['roles'][:2]]
            wait(lambda: 'closed-runtime' in run('journalctl','--no-pager','-o','cat',
                '_SYSTEMD_INVOCATION_ID='+runtime['identity']['coordinatorInvocationId']))
            if case in ('copy','revision-copy'):
                held = held_copy(sender)
            elif case=='restart':
                run('systemctl','restart',S)
            elif case in ('disconnect','revision-disconnect'):
                os.kill(coordinator,signal.SIGUSR2)
            elif case in ('revision-monitor','revision-live-monitor'):
                F.write(MONITOR_CHANGE,b'change',0o600)
            elif case=='pin':
                pin.write_bytes(b'0'*64+b'\n')
            else:
                run('systemctl','stop',C)
        wait(lambda: rows()[-1]['phase']=='revoked')
        proof = rows()
        require(proof[0]['phase']=='launcher' and proof[-1]['last']==('runtime' if live else 'launcher')
                and 'timeout' not in proof[-1]['cause'] and all(all(row[key] is False for key in FLAGS)
                for row in proof),'unexpected session result')
        launch = proof[0]
        def journal():
            return run('journalctl','--no-pager','-o','cat',
                       '_SYSTEMD_INVOCATION_ID='+launch['identity']['coordinatorInvocationId'])
        marker = None
        if case in ('revision-grant','revision-handoff','revision-v6','revision-live-downgrade'):
            marker = 'revision-refused'
        elif case in ('disconnect','revision-disconnect'):
            marker = 'scope-disconnected'
        elif case.endswith('-reply'):
            marker = 'rejected-version'
        if marker:
            wait(lambda: marker in journal())
        entries = journal()
        require(('closed-runtime' in entries)==live, 'unexpected runtime status')
        if case in ('revision-actor','revision-catalogue','revision-monitor','revision-live-inode','revision-live-monitor'):
            require(proof[-1]['cause']=='owner revision negotiation unavailable','unexpected refusal')
        if case=='revision-disconnect':
            cause = proof[-1]['cause']
            require(cause=='supervisor operation scope unavailable' or
                    cause==f"[Errno 2] No such file or directory: '/proc/{coordinator}/fd/6'",
                    'unexpected disconnect cause')
        if case in ('missing','remap','duplicate','foreign'):
            require(proof[1]['phase']=='observed','missing rejected inventory')
            observed = proof[1]['fds'][1]
            require((34 in observed)==(case in ('duplicate','foreign'))
                    and (35 in observed)==(case in ('duplicate','remap')), 'fault not observed')
        if case in ('copy','duplicate','revision-copy'):
            require(proof[-1]['cause']=='residual copy','duplicate was not detected')
            if held is not None:
                os.close(held)
                held = None
        if case=='pin':
            require('source pin mismatch' in proof[-1]['cause'],'changed pin not detected')
        def retired():
            return run('systemctl','show','-p','MainPID','--value',C,S,SUP).split()==['0','0','0']
        wait(retired)
        require(not copies(proof[0]['roles'][2:4]),'FD34 leaked at shutdown')
        record('closed',copies=[],releaseSha256=proof[0]['identity']['releaseSha256'])
        # No MAIN database, provider SDK, credential reader or delivery adapter
        # is loaded. Do not report invented counters from unavailable systems.
        print(json.dumps(dict(case=case,proof=rows(),inertSenderSha256=F.digest(INERT)),separators=(',',':')))
    finally:
        if held is not None:
            os.close(held)
        if pin.read_bytes()!=original:
            pin.write_bytes(original)
        run('systemctl','stop',S,C,SUP)


def exercise(name):
    SYS.wait_for(lambda: SYS.docker(['exec',name,'systemctl','is-system-running'],check=False).stdout.strip(),
                 lambda state: state in ('running','degraded'),'systemd unavailable')
    for case in (REVISION_CASES if sys.argv[1:]==['--revision-only'] else CASES):
        result = subprocess.run(['docker','exec',name,PYTHON,'-I','-B',str(Path('/posta/tests/linux')/HERE.name),
                                 '--driver',case],capture_output=True,text=True,timeout=55)
        if result.returncode:
            print(SYS.docker(['exec',name,'cat',str(LOG)],check=False).stdout,file=sys.stderr)
            print(SYS.docker(['exec',name,'journalctl','--no-pager','-n','15','-o','cat','-u',SUP]).stdout,file=sys.stderr)
            raise RuntimeError(case+' '+result.stderr)
        print(result.stdout.strip(),flush=True)


if __name__=='__main__':
    args = sys.argv[1:]
    if not args or args==['--revision-only']:
        def inert_host(directory):
            packager = module('package-intake-coordinator-release')
            (directory/'loader.mjs').write_bytes(packager._loader_source(('node:fs',)))
            (directory/'bootstrap.mjs').write_bytes(packager._bootstrap_source())
            (directory/'entry.mjs').write_bytes(INERT)

        F.prepare_host = inert_host
        SYS.HERE = HERE
        SYS.exercise = exercise
        SYS.outer()
    elif args==['--prepare']:
        prepare()
    else:
        isolated()
        if args==['--coordinator']:
            F.fixture_javascript = coordinator_program
            PINNED.coordinator()
        elif args==['--supervisor']:
            supervisor()
        elif len(args)==2 and args[0]=='--driver':
            driver(args[1])
        else:
            raise SystemExit(2)
