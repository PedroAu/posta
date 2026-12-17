"""Fixed one-shot succession peer. No AWS client runs in the supervisor."""
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import select
import socket
import stat
import struct
import subprocess
import time
import types

DIRECTORY='/run/posta-supervisor/preauthorization'
SOCKET=DIRECTORY+'/authority.sock'
ADMIN_UNIT='posta-main-checkpoint-preauthorize.service'
SUPERVISOR_UNIT='posta-coordinator-supervisor.service'
ADMIN_ENTRY='/opt/posta-supervisor/lib/posta-main-checkpoint-preauthorize.py'
SUPERVISOR_ENTRY='/opt/posta-supervisor/lib/posta-supervisor-operational-v2.py'
PROTOCOL='POSTA_MAIN_CHECKPOINT_PREAUTHORIZATION_V1'
# V2 is selected only for ingress manifests; V1 bytes and schema stay unchanged.
PROTOCOL_V2='POSTA_MAIN_CHECKPOINT_PREAUTHORIZATION_V2'
CRED=struct.Struct('iII')
FIELDS=('st_dev','st_ino','st_mode','st_uid','st_gid','st_nlink','st_size','st_mtime_ns','st_ctime_ns')

def fail():raise RuntimeError('checkpoint preauthorization unavailable')
def canonical(value):return (json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=True)+'\n').encode('ascii')
def digest(raw):return hashlib.sha256(raw).hexdigest()
def remaining(end):
    value=end-time.monotonic()
    if value<=0:fail()
    return value

def parse(raw):
    def pairs(items):
        result={}
        for key,value in items:
            if key in result:fail()
            result[key]=value
        return result
    value=json.loads(raw,object_pairs_hook=pairs,parse_constant=lambda _:fail())
    if canonical(value)!=raw or type(value) is not dict:fail()
    return value

def protected(path,limit=1048576,gid=0,mode=None):
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK)
    try:
        before=os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_uid!=0 or before.st_gid!=gid or before.st_nlink!=1 or before.st_mode&0o022 or not 0<before.st_size<=limit or (mode is not None and stat.S_IMODE(before.st_mode)!=mode):fail()
        raw=os.pread(fd,limit+1,0);identity=tuple(getattr(before,k)for k in FIELDS)
        if len(raw)!=before.st_size or tuple(getattr(os.fstat(fd),k)for k in FIELDS)!=identity or tuple(getattr(os.lstat(path),k)for k in FIELDS)!=identity:fail()
        return raw,identity
    finally:os.close(fd)

class Peer:
    def __init__(self,channel,unit,script,manifest,end):
        if (unit,script) not in ((ADMIN_UNIT,ADMIN_ENTRY),(SUPERVISOR_UNIT,SUPERVISOR_ENTRY)):fail()
        self.channel=channel;self.unit=unit;self.script=script;self.manifest=manifest;self.end=end
        self.credentials=CRED.unpack(channel.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,CRED.size))
        if self.credentials[0]<=1 or self.credentials[1:]!=(0,0):fail()
        self.pidfd=os.pidfd_open(self.credentials[0]);self.baseline=None
        try:self.check()
        except BaseException:self.close();raise
    def close(self):
        if self.pidfd is not None:os.close(self.pidfd);self.pidfd=None
    def check(self):
        if self.pidfd is None:fail()
        poll=select.poll();poll.register(self.pidfd,select.POLLIN)
        if poll.poll(0):fail()
        pid=self.credentials[0];prefix='/proc/'+str(pid)
        start=Path(prefix+'/stat').read_text().rsplit(')',1)[1].split()[19]
        status=Path(prefix+'/status').read_text().splitlines()
        for key in ('Uid:','Gid:'):
            rows=[row.split()[1:]for row in status if row.startswith(key)]
            if rows!=[['0','0','0','0']]:fail()
        if Path(prefix+'/cgroup').read_text()!=f'0::/system.slice/{self.unit}\n':fail()
        if Path(prefix+'/cmdline').read_bytes().split(b'\0')!=[b'/usr/bin/python3',b'-I',b'-B',self.script.encode(),b'']:fail()
        fields='ActiveState,MainPID,InvocationID,ControlGroup,Restart,FragmentPath,DropInPaths'
        out=subprocess.run(['/usr/bin/systemctl','--system','show','--property='+fields,self.unit],check=True,capture_output=True,text=True,timeout=min(3,remaining(self.end)),env={'PATH':'/usr/bin:/bin','LC_ALL':'C'}).stdout
        rows=[line.split('=',1)for line in out.splitlines()];view=dict(rows)
        if len(view)!=len(rows) or view.get('ActiveState') not in ('activating','active') or view.get('MainPID')!=str(pid) or view.get('ControlGroup')!='/system.slice/'+self.unit or view.get('Restart')!='no' or view.get('DropInPaths')!='' or view.get('FragmentPath')!='/etc/systemd/system/'+self.unit or re.fullmatch('[a-f0-9]{32}',view.get('InvocationID','')) is None:fail()
        for path,expected in ((self.script,self.manifest['sources'][self.script]),('/etc/systemd/system/'+self.unit,self.manifest['fragments']['/etc/systemd/system/'+self.unit])):
            if digest(protected(path,67108864)[0])!=expected:fail()
        fd=os.open(prefix+'/exe',os.O_RDONLY|os.O_CLOEXEC)
        try:
            info=os.fstat(fd);actual=os.stat(self.manifest['interpreter']['path'],follow_symlinks=False)
            if (info.st_dev,info.st_ino)!=(actual.st_dev,actual.st_ino) or digest(os.pread(fd,67108865,0))!=self.manifest['interpreter']['sha256']:fail()
        finally:os.close(fd)
        identity=(pid,start,view['InvocationID'])
        if self.baseline is not None and identity!=self.baseline:fail()
        self.baseline=identity
        if Path(prefix+'/stat').read_text().rsplit(')',1)[1].split()[19]!=start or poll.poll(0):fail()
        return identity
    def send(self,value):
        self.check();raw=canonical(value)
        if len(raw)>32768:fail()
        self.channel.settimeout(remaining(self.end));self.channel.sendall(struct.pack('!I',len(raw))+raw)
    def receive(self):
        self.check()
        def read(count):
            raw=bytearray()
            while len(raw)<count:
                self.channel.settimeout(remaining(self.end))
                data,ancillary,flags,_=self.channel.recvmsg(count-len(raw),socket.CMSG_SPACE(CRED.size),socket.MSG_CMSG_CLOEXEC)
                if not data or flags&(socket.MSG_CTRUNC|socket.MSG_TRUNC) or len(ancillary)!=1:fail()
                level,kind,value=ancillary[0]
                if level!=socket.SOL_SOCKET or kind!=socket.SCM_CREDENTIALS or CRED.unpack(value)!=self.credentials:fail()
                raw.extend(data)
            return bytes(raw)
        size=struct.unpack('!I',read(4))[0]
        if not 0<size<=32768:fail()
        value=parse(read(size));self.check();return value


def challenge(bindings):
    if set(bindings)!={'bootId','supervisorInvocation','predecessorSha256','selectionSha256','mainAnchorSha256','supervisorManifestSha256','handoverSha256','head'}:fail()
    value={'protocol':PROTOCOL,'op':'observe','nonce':secrets.token_hex(32),**bindings}
    validate_challenge(value);return value

def validate_challenge(value):
    if type(value) is not dict or set(value)!={'protocol','op','nonce','bootId','supervisorInvocation','predecessorSha256','selectionSha256','mainAnchorSha256','supervisorManifestSha256','handoverSha256','head'} or value['protocol']!=PROTOCOL or value['op']!='observe':fail()
    for name in ('nonce','predecessorSha256','selectionSha256','mainAnchorSha256','supervisorManifestSha256','handoverSha256'):
        if type(value[name]) is not str or not re.fullmatch('[a-f0-9]{64}',value[name]):fail()
    if not re.fullmatch('[a-f0-9]{32}',value['supervisorInvocation']) or not re.fullmatch('[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}',value['bootId']):fail()
    head=value['head']
    if type(head) is not dict or set(head)!={'position','version','commitment','snapshot'}:fail()
    for key in ('position','version'):
        if type(head[key]) is not str or not re.fullmatch('0|[1-9][0-9]{0,19}',head[key]) or int(head[key])>=2**64:fail()
    for key in ('commitment','snapshot'):
        if type(head[key]) is not str or not re.fullmatch('[a-f0-9]{64}',head[key]):fail()
    return value

def challenge_v2(bindings,ingress):
    value=challenge(bindings);value['protocol']=PROTOCOL_V2;value['ingress']=ingress
    validate_challenge_v2(value);return value

def validate_challenge_v2(value):
    if type(value) is not dict or value.get('protocol')!=PROTOCOL_V2:fail()
    ingress=value.get('ingress')
    if type(ingress) is not dict or set(ingress)!={'nonce','observeRequestSha256'}:fail()
    for name in ('nonce','observeRequestSha256'):
        if type(ingress[name]) is not str or not re.fullmatch('[a-f0-9]{64}',ingress[name]):fail()
    base={k:v for k,v in value.items() if k!='ingress'};base['protocol']=PROTOCOL
    validate_challenge(base);return value

@contextlib.contextmanager
def obtain_authorization(*,manifest,bindings,recheck,stop,ingress=None):
    """Yield authenticated peer only after fixed live observation; caller claims.

    With ``ingress`` the V2 challenge also carries one fresh witness request.
    The pinned peer verifies the Ed25519 signature; ``ingress.accept`` checks
    echo and fields before recheck. No observation survives this session.
    """
    end=time.monotonic()+20;peer=None;listener=None;channel=None;inode=None
    try:
        parent=os.lstat('/run/posta-supervisor')
        if not stat.S_ISDIR(parent.st_mode) or parent.st_uid!=0 or parent.st_gid!=0 or parent.st_mode&0o022:fail()
        try:os.mkdir(DIRECTORY,0o700)
        except FileExistsError:pass
        info=os.lstat(DIRECTORY)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid!=0 or info.st_gid!=0 or stat.S_IMODE(info.st_mode)!=0o700:fail()
        listener=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM|socket.SOCK_CLOEXEC);listener.setsockopt(socket.SOL_SOCKET,socket.SO_PASSCRED,1)
        listener.bind(SOCKET);os.chmod(SOCKET,0o600);inode=os.lstat(SOCKET).st_ino;listener.listen(1)
        subprocess.run(['/usr/bin/systemctl','--system','start','--no-block',ADMIN_UNIT],check=True,capture_output=True,timeout=3,env={'PATH':'/usr/bin:/bin','LC_ALL':'C'})
        listener.settimeout(remaining(end));channel,_=listener.accept();channel.setsockopt(socket.SOL_SOCKET,socket.SO_PASSCRED,1)
        peer=Peer(channel,ADMIN_UNIT,ADMIN_ENTRY,manifest,end)
        request=challenge(bindings) if ingress is None else challenge_v2(bindings,ingress.challenge())
        peer.send(request)
        response=peer.receive()
        if ingress is None:
            if response!={'protocol':PROTOCOL,'op':'observed','request':request,'remoteState':'CONFIRMED'}:fail()
        else:
            if type(response) is not dict or set(response)!={'protocol','op','request','remoteState','ingress'} or {k:response[k] for k in ('protocol','op','request','remoteState')}!={'protocol':PROTOCOL_V2,'op':'observed','request':request,'remoteState':'CONFIRMED'}:fail()
            ingress.accept(response['ingress'])
        if stop.is_set() or recheck() is not True:fail()
        peer.check()
        yield peer
    finally:
        if peer:peer.close()
        if channel:channel.close()
        if listener:listener.close()
        if inode is not None:
            try:
                if os.lstat(SOCKET).st_ino==inode:os.unlink(SOCKET)
            except FileNotFoundError:pass
        # A timed-out helper and SDK child cannot linger across the next attempt.
        subprocess.run(['/usr/bin/systemctl','--system','stop',ADMIN_UNIT],check=True,capture_output=True,timeout=5,env={'PATH':'/usr/bin:/bin','LC_ALL':'C'})


def finish_claim(peer,claim_sha256,ingress=None):
    if type(claim_sha256) is not str or not re.fullmatch('[a-f0-9]{64}',claim_sha256):fail()
    if ingress is None:
        receipt={'protocol':PROTOCOL,'op':'claimed','claimSha256':claim_sha256}
        peer.send(receipt)
        if peer.receive()!=receipt:fail()
        peer.check();return
    # V2: the witness must confirm ``open`` before the caller may continue.
    receipt={'protocol':PROTOCOL_V2,'op':'claimed','claimSha256':claim_sha256,'ingress':ingress.open_receipt(claim_sha256)}
    peer.send(receipt)
    response=peer.receive()
    if type(response) is not dict or set(response)!={'protocol','op','claimSha256','ingress'} or response['protocol']!=PROTOCOL_V2 or response['op']!='opened' or response['claimSha256']!=claim_sha256:fail()
    ingress.confirm_open(response['ingress'])
    peer.check()

class SuccessionMaterial:
    """Pinned protected selection/material, independent from the live peer."""
    def __init__(self,profile,before):
        import pwd
        import uuid
        self.profile=profile;self.before=before;self.files={};self.secret_files={};self.selection_fd=None;self.closed=False
        self.root='/var/lib/posta-main-checkpoint-migration';self.gid=pwd.getpwnam('posta-intake-coordinator').pw_gid
        self.uid=pwd.getpwnam('posta-intake-coordinator').pw_uid
        self.directory=os.open(self.root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
        try:
            info=os.fstat(self.directory)
            if info.st_uid!=0 or info.st_gid!=self.gid or stat.S_IMODE(info.st_mode)!=0o550:fail()
            self.directory_identity=tuple(getattr(info,k)for k in ('st_dev','st_ino','st_mode','st_uid','st_gid'))
            def capture(path,mode,gid=0):
                raw,identity=protected(path,1048576,gid,mode);self.files[path]=(raw,identity,mode,gid);return raw
            self.anchor_raw=capture('/etc/posta/intake/posta-intake-main-anchor.json',0o400)
            anchor=json.loads(self.anchor_raw)
            if anchor.get('protocol') not in ('POSTA_INTAKE_MAIN_ANCHOR_V3','POSTA_INTAKE_MAIN_ANCHOR_V4'):fail()
            if capture('/etc/posta/intake/posta-intake-main-anchor.sha256',0o444)!=(digest(self.anchor_raw)+'\n').encode():fail()
            material={name:capture(self.root+'/'+name,0o444,self.gid)for name in ('source-manifest.json','link.json','seal.json','rebuild-evidence.json','finalization-evidence.json','anchor.json','prepared-selection.json','selection.json')}
            selected=profile.release_verifier.launcher._checkpoint_selection_value(material['selection.json'],anchor,material,digest(self.anchor_raw))
            self.selection_fd=os.open(self.root+'/selection.json',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
            if tuple(getattr(os.fstat(self.selection_fd),k)for k in FIELDS)!=self.files[self.root+'/selection.json'][1]:fail()
            bindings={
                'releaseSelectionSha256':'/etc/posta/intake/posta-intake-coordinator-release-selection.json',
                'supervisorManifestSha256':'/opt/posta-supervisor/lib/posta-supervisor-v2-integrity.json',
                'coordinatorUnitSha256':'/etc/systemd/system/posta-intake-coordinator.service',
                'rolePolicySha256':'/opt/posta-supervisor/lib/posta-role-policy-v2.json'}
            for name,path in bindings.items():
                # Runtime material modes are checked by the existing chain;
                # require protected root ownership and pin exact bytes here.
                raw,identity=protected(path);self.files[path]=(raw,identity,None,0)
                if digest(raw)!=selected[name]:fail()
            authority_raw=capture('/etc/posta/intake/posta-authority-v2-dispatch-anchor.json',0o400)
            authority=json.loads(authority_raw)
            if any(authority.get(k)!=anchor[k]for k in ('installationId','storeId','generationId','epochId')):fail()
            source=json.loads(material['source-manifest.json'])
            for path,expected in (('/etc/posta/intake/posta-intake-main-integrity-key',anchor['integrityKeySha256']),('/etc/posta/intake/posta-intake-main-migration-source-key',source['sourceKeySha256'])):
                key,identity=protected(path,32,0,0o400)
                if len(key)!=32 or digest(key)!=expected:fail()
                self.secret_files[path]=(expected,identity)
            auth_binding=profile.release_verifier.launcher._auth_fingerprint_binding(anchor)
            if auth_binding is not None:
                path='/etc/posta/intake/posta-intake-auth-key'
                key,identity=protected(path,32,0,0o400)
                if len(key)!=32 or digest(key)!=auth_binding[1]:fail()
                self.secret_files[path]=(auth_binding[1],identity)
            self.source_identity=tuple(getattr(os.lstat(self.root+'/source.sqlite'),k)for k in FIELDS)
            info=os.lstat(self.root+'/source.sqlite')
            if not stat.S_ISREG(info.st_mode) or info.st_uid!=0 or info.st_gid!=self.gid or stat.S_IMODE(info.st_mode)!=0o444 or info.st_nlink!=1 or (str(info.st_dev),str(info.st_ino),str(info.st_size))!=(source['sourceArtifactDev'],source['sourceArtifactIno'],source['sourceArtifactSize']):fail()
            self.main_identity=(anchor['mainDev'],anchor['mainIno'])
            self.predecessor=profile.ledger.inspect_succession_predecessor()
            self.request={'version':1,'protocol':'POSTA_SUPERVISOR_SUCCESSION_REQUEST_V1','requestId':str(uuid.uuid4()),
                'predecessorSha256':self.predecessor['predecessorSha256'],
                **{k:anchor[k]for k in ('installationId','storeId','generationId','epochId','mainDev','mainIno','policyVersion')},
                'mainAnchorSha256':digest(self.anchor_raw),'releaseSelectionSha256':selected['releaseSelectionSha256'],
                'authorityAnchorSha256':digest(authority_raw),'selectionSha256':digest(material['selection.json']),
                'migrationSealSha256':selected['migrationSealSha256'],'handoverSha256':selected['handoverSha256'],
                'finalizationEvidenceSha256':selected['finalizationEvidenceSha256'],
                'predecessorGenerationId':source['generationId'],'predecessorEpochId':source['epochId'],
                **{k:self.predecessor[k]for k in ('recoveryClaimSha256','recoveryResultSha256')}}
            self.request_raw=canonical(self.request);profile.ledger.validate_succession_request(self.request_raw)
            self.bindings={'bootId':before[0],'supervisorInvocation':before[1],'predecessorSha256':self.predecessor['predecessorSha256'],
                'selectionSha256':self.request['selectionSha256'],'mainAnchorSha256':self.request['mainAnchorSha256'],
                'supervisorManifestSha256':selected['supervisorManifestSha256'],'handoverSha256':selected['handoverSha256'],'head':selected['head']}
            self.check()
        except BaseException:self.close();raise
    def check(self):
        if self.closed:fail()
        info=os.lstat(self.root)
        if self.directory_identity!=tuple(getattr(info,k)for k in ('st_dev','st_ino','st_mode','st_uid','st_gid')) or self.directory_identity!=tuple(getattr(os.fstat(self.directory),k)for k in ('st_dev','st_ino','st_mode','st_uid','st_gid')):fail()
        for path,(raw,identity,mode,gid)in self.files.items():
            current,actual=protected(path,1048576,gid,mode)
            if current!=raw or actual!=identity:fail()
        for path,(expected,identity)in self.secret_files.items():
            raw,actual=protected(path,32,0,0o400)
            if digest(raw)!=expected or actual!=identity:fail()
        if os.pread(self.selection_fd,65537,0)!=self.files[self.root+'/selection.json'][0] or tuple(getattr(os.fstat(self.selection_fd),k)for k in FIELDS)!=self.files[self.root+'/selection.json'][1]:fail()
        if tuple(getattr(os.lstat(self.root+'/source.sqlite'),k)for k in FIELDS)!=self.source_identity:fail()
        info=os.lstat('/var/lib/posta-intake-coordinator/main.sqlite')
        if not stat.S_ISREG(info.st_mode) or (str(info.st_dev),str(info.st_ino))!=self.main_identity or info.st_uid!=self.uid or info.st_gid!=self.gid or stat.S_IMODE(info.st_mode)!=0o600 or info.st_nlink!=1:fail()
        self.profile.verify_chain();return True
    def check_predecessor(self):
        self.check()
        if self.profile.ledger.inspect_succession_predecessor()!=self.predecessor:fail()
        return True
    def close(self):
        if self.closed:return
        self.closed=True
        if self.selection_fd is not None:os.close(self.selection_fd)
        os.close(self.directory)

class SuccessionPin:
    def __init__(self,claim,material):self.claim=claim;self.material=material;self.claim_sha256=claim.claim_sha256
    def check(self):return self.claim.check() is True and self.material.check() is True
    def close(self):
        try:self.claim.close()
        finally:self.material.close()
