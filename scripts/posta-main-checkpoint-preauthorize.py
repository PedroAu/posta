#!/usr/bin/python3
"""One-shot administrative observer. Never claims, starts roles or mutates AWS."""
import hashlib
import json
import os
from pathlib import Path
import base64
import socket
import stat
import sys
import time
import types
import traceback

BASE='/opt/posta-supervisor/lib/'
ENTRY=BASE+'posta-supervisor-operational-v2.py'
MANIFEST=BASE+'posta-supervisor-v2-integrity.json'
HELPER=BASE+'posta_main_checkpoint_preauthorization.py'
SELF=BASE+'posta-main-checkpoint-preauthorize.py'
PROOF=BASE+'posta_ingress_proof.py'
# Lab transport only: the production witness path (independent account) is not decided.
WITNESS_SOCKET='/run/posta-fixture-witness/witness.sock'

def fail():raise RuntimeError('checkpoint preauthorization unavailable')
def read(path,limit=1048576):
    parent=Path('/')
    for part in Path(path).parts[1:-1]:
        parent/=part;info=parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid!=0 or info.st_gid!=0 or info.st_mode&0o022:fail()
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK)
    try:
        info=os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid!=0 or info.st_gid!=0 or info.st_nlink!=1 or info.st_mode&0o022 or not 0<info.st_size<=limit:fail()
        raw=os.pread(fd,limit+1,0)
        fields=('st_dev','st_ino','st_mode','st_uid','st_gid','st_nlink','st_size','st_mtime_ns','st_ctime_ns')
        if len(raw)!=info.st_size or any(getattr(info,k)!=getattr(os.fstat(fd),k) or getattr(info,k)!=getattr(os.lstat(path),k)for k in fields):fail()
        return raw
    finally:os.close(fd)

def module(name,path,raw):
    value=types.ModuleType(name);value.__file__=path;exec(compile(raw,path,'exec'),value.__dict__);return value

def witness_call(message,end):
    # One overall deadline: every connect/send/recv is bounded by what is left of `end`.
    def left():
        value=end-time.monotonic()
        if value<=0:fail()
        return value
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)as link:
        link.settimeout(left());link.connect(WITNESS_SOCKET)
        link.settimeout(left());link.sendall(json.dumps(message,sort_keys=True).encode('ascii')+b'\n')
        data=b''
        while b'\n' not in data:
            link.settimeout(left());chunk=link.recv(4096)
            if not chunk:fail()
            data+=chunk
            if len(data)>65536:fail()
    if data.count(b'\n')!=1 or not data.endswith(b'\n'):fail()
    value=json.loads(data)
    if type(value) is not dict or set(value)!={'payload','signature'}:fail()
    return value

def witness_verify(proof,key,value):
    # Ed25519 by the manifest-measured proof module, against the manifest-pinned key; no external binary.
    try:
        raw_key=base64.urlsafe_b64decode(key+'=');signature=base64.urlsafe_b64decode(proof._signature(value['signature'])+'==')
    except (ValueError,TypeError,KeyError):fail()
    if not proof.ed25519_verify(raw_key,proof.signed_message(value['payload']),signature):fail()
    return value

def main():
    if sys.platform!='linux' or os.geteuid()!=0 or os.getegid()!=0 or len(sys.argv)!=1:fail()
    raw=read(MANIFEST);manifest=json.loads(raw)
    if manifest.get('protocol')!='POSTA_SUPERVISOR_V3_SUCCESSION_V1':fail()
    captured={path:read(path)for path in (ENTRY,HELPER,SELF)}
    if any(hashlib.sha256(data).hexdigest()!=manifest['sources'].get(path)for path,data in captured.items()):fail()
    entry=module('posta_preauthorization_verified_entry',ENTRY,captured[ENTRY]);checked,files=entry.capture_chain()
    if checked!=manifest:fail()
    helper=module('posta_verified_preauthorization',HELPER,files[HELPER])
    end=time.monotonic()+20
    channel=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM|socket.SOCK_CLOEXEC);channel.setsockopt(socket.SOL_SOCKET,socket.SO_PASSCRED,1)
    peer=None;host=None
    try:
        info=os.lstat(helper.DIRECTORY);edge=os.lstat(helper.SOCKET)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid!=0 or info.st_gid!=0 or stat.S_IMODE(info.st_mode)!=0o700 or not stat.S_ISSOCK(edge.st_mode) or edge.st_uid!=0 or edge.st_gid!=0 or stat.S_IMODE(edge.st_mode)!=0o600:fail()
        channel.settimeout(helper.remaining(end));channel.connect(helper.SOCKET)
        peer=helper.Peer(channel,helper.SUPERVISOR_UNIT,ENTRY,manifest,end)
        received=peer.receive()
        v2=type(received) is dict and received.get('protocol')==helper.PROTOCOL_V2
        if v2!=('ingressWitness' in manifest):fail()
        request=helper.validate_challenge_v2(received) if v2 else helper.validate_challenge(received)
        if v2:
            proof=module('posta_preauthorization_verified_proof',PROOF,files[PROOF]);pinned=proof.validate_witness_config(manifest.get('ingressWitness'))['publicKeyEd25519']
        if request['supervisorInvocation']!=peer.baseline[2] or request['bootId']!=Path('/proc/sys/kernel/random/boot_id').read_text().strip() or request['supervisorManifestSha256']!=hashlib.sha256(raw).hexdigest():fail()
        # The installed command and its worker/runtime are authenticated by a
        # separately approved administrative release, never caller-selected.
        release_path='/etc/posta/intake/posta-main-checkpoint-admin-release.json';release_raw=read(release_path)
        if hashlib.sha256(release_raw).hexdigest()!=manifest['sources'].get(release_path):fail()
        release=json.loads(release_raw)
        command='/opt/posta-main-checkpoint-admin/publish-main-checkpoint-migration.py';command_raw=read(command)
        if hashlib.sha256(command_raw).hexdigest()!=release.get('commandSha256'):fail()
        admin=module('posta_preauthorization_administrative_command',command,command_raw);host=admin.FixedHost()
        selection_raw=helper.protected('/var/lib/posta-main-checkpoint-migration/selection.json',65536,gid=host.gid,mode=0o444)[0]
        selected=helper.parse(selection_raw)
        if helper.digest(selection_raw)!=request['selectionSha256'] or selected['mainAnchorSha256']!=request['mainAnchorSha256'] or selected['head']!=request['head'] or selected['handoverSha256']!=request['handoverSha256']:fail()
        predecessor=host.profile.ledger.inspect_succession_predecessor()
        if predecessor['predecessorSha256']!=request['predecessorSha256'] or host.contained() is not True:fail()
        observed=host.worker('observe-current')
        if observed.get('remoteState')!='CONFIRMED' or observed.get('head')!=request['head'] or observed.get('handoverSha256')!=request['handoverSha256'] or observed.get('admission') is not False or observed.get('send') is not False:fail()
        if host.contained() is not True or helper.digest(helper.protected('/var/lib/posta-main-checkpoint-migration/selection.json',65536,gid=host.gid,mode=0o444)[0])!=request['selectionSha256'] or read(MANIFEST)!=raw:fail()
        if v2:
            # V2: the authority read above has already succeeded; now relay the witness observation.
            observe={'protocol':proof.PROTOCOL,'op':'observe-request','installationId':selected['identity']['installationId'],'predecessorSha256':request['predecessorSha256'],'bootId':request['bootId'],'supervisorInvocationId':request['supervisorInvocation'],'nonce':request['ingress']['nonce']}
            if proof.request_sha256(observe)!=request['ingress']['observeRequestSha256']:fail()
            observation=witness_verify(proof,pinned,witness_call({'op':'observe','request':observe},end))
            peer.send({'protocol':helper.PROTOCOL_V2,'op':'observed','request':request,'remoteState':'CONFIRMED','ingress':observation})
            receipt=peer.receive()
            if set(receipt)!={'protocol','op','claimSha256','ingress'} or receipt['protocol']!=helper.PROTOCOL_V2 or receipt['op']!='claimed':fail()
            record=proof.validate_record(receipt['ingress']['open'])
            opened={'protocol':proof.PROTOCOL,'op':'observe-request','installationId':record['installationId'],'predecessorSha256':record['ledgerTipSha256'],'bootId':record['bootId'],'supervisorInvocationId':record['supervisorInvocationId'],'nonce':receipt['ingress']['nonce']}
            if record['ledgerTipSha256']!=receipt['claimSha256'] or proof.request_sha256(opened)!=receipt['ingress']['observeRequestSha256']:fail()
            # Local ledger tip is checked before `open`, so a mismatch never leaves the witness open.
            tip=host.profile.ledger.inspect_succession_predecessor()
            if receipt['claimSha256']!=tip['predecessorSha256'] or tip['predecessorMode']!='normal':fail()
            confirmation=witness_verify(proof,pinned,witness_call({'op':'open','record':record,'request':opened},end))
            peer.send({'protocol':helper.PROTOCOL_V2,'op':'opened','claimSha256':receipt['claimSha256'],'ingress':confirmation})
            channel.settimeout(helper.remaining(end))
            if channel.recv(1)!=b'':fail()
            return
        peer.send({'protocol':helper.PROTOCOL,'op':'observed','request':request,'remoteState':'CONFIRMED'})
        receipt=peer.receive()
        if set(receipt)!={'protocol','op','claimSha256'} or receipt['protocol']!=helper.PROTOCOL or receipt['op']!='claimed':fail()
        tip=host.profile.ledger.inspect_succession_predecessor()
        if receipt['claimSha256']!=tip['predecessorSha256'] or tip['predecessorMode']!='normal':fail()
        peer.send(receipt)
        # Keep this exact attested process alive until the supervisor finishes
        # its post-claim check. EOF only terminates the observation helper.
        channel.settimeout(helper.remaining(end))
        if channel.recv(1)!=b'':fail()
    finally:
        if host is not None:host.profile.release_verifier.close()
        if peer is not None:peer.close()
        channel.close()

if __name__=='__main__':
    try:main()
    except BaseException as error:
        frames=[{'file':os.path.basename(frame.filename),'function':frame.name,'line':frame.lineno}for frame in traceback.extract_tb(error.__traceback__)if frame.filename.startswith(('/opt/posta-supervisor/','/opt/posta-main-checkpoint-admin/'))]
        sys.stderr.write(json.dumps({'preauthorizationFailure':{'errorType':type(error).__name__,'frames':frames}},sort_keys=True)+'\n')
        sys.stderr.write('checkpoint preauthorization unavailable admission=false send=false\n');sys.exit(1)
