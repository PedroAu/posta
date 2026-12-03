#!/usr/bin/env python3
"""Private systemd proof of real peer attestation; authority/claim are synthetic."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import uuid
ROOT=Path(__file__).resolve().parents[2]
IMAGE='posta-systemd-fixture:20261202'
BASE='/opt/posta-supervisor/lib/'
SERVER=BASE+'posta-supervisor-operational-v2.py'
CLIENT=BASE+'posta-main-checkpoint-preauthorize.py'
HELPER=BASE+'posta_main_checkpoint_preauthorization.py'
SERVER_UNIT='posta-coordinator-supervisor.service'
CLIENT_UNIT='posta-main-checkpoint-preauthorize.service'
MANIFEST=BASE+'fixture-manifest.json'
COMMON='''import importlib.util,json,os,time,types\nfrom pathlib import Path\np='/opt/posta-supervisor/lib/posta_main_checkpoint_preauthorization.py'\nspec=importlib.util.spec_from_file_location('fixed_peer',p);h=importlib.util.module_from_spec(spec);spec.loader.exec_module(h)\nm=json.loads(Path('/opt/posta-supervisor/lib/fixture-manifest.json').read_text())\n'''
SERVER_BYTES=(COMMON+'''bindings={'bootId':Path('/proc/sys/kernel/random/boot_id').read_text().strip(),'supervisorInvocation':os.environ['INVOCATION_ID'],**{k:'b'*64 for k in ('predecessorSha256','selectionSha256','mainAnchorSha256','supervisorManifestSha256','handoverSha256')},'head':{'position':'0','version':'42','commitment':'c'*64,'snapshot':'d'*64}}
stop=types.SimpleNamespace(is_set=lambda:False)
with h.obtain_authorization(manifest=m,bindings=bindings,recheck=lambda:True,stop=stop) as peer:
 result={'peerPID':peer.credentials[0],'peerInvocation':peer.baseline[2],'observed':True,'realSystemd':True,'authoritySynthetic':True,'claimSynthetic':True,'admission':False,'send':False}
 h.finish_claim(peer,'e'*64)
 Path('/run/posta-preauthorization-result.json').write_text(json.dumps(result))
''').encode()
CLIENT_BYTES=(COMMON+'''import socket
if Path('/run/posta-preauthorization-delay').exists():time.sleep(2)
s=socket.socket(socket.AF_UNIX);s.setsockopt(socket.SOL_SOCKET,socket.SO_PASSCRED,1);s.connect(h.SOCKET)
p=h.Peer(s,h.SUPERVISOR_UNIT,h.SUPERVISOR_ENTRY,m,time.monotonic()+20)
r=h.validate_challenge(p.receive())
if Path('/run/posta-preauthorization-wrong-nonce').exists():r['nonce']='f'*64
p.send({'protocol':h.PROTOCOL,'op':'observed','request':r,'remoteState':'CONFIRMED'})
receipt=p.receive();p.send(receipt)
s.settimeout(10)
if s.recv(1)!=b'':raise RuntimeError('unexpected')
p.close();s.close()
''').encode()

def setup():
    if sys.platform!='linux' or os.geteuid()!=0 or os.environ.get('POSTA_PREAUTH_SYSTEMD_FIXTURE')!='1' or not Path('/.dockerenv').exists():raise RuntimeError('isolated fixture only')
    Path(BASE).mkdir(parents=True,exist_ok=True)
    for path,raw in ((SERVER,SERVER_BYTES),(CLIENT,CLIENT_BYTES),(HELPER,(ROOT/'scripts/posta_main_checkpoint_preauthorization.py').read_bytes())):
        Path(path).write_bytes(raw);os.chmod(path,0o555)
    Path('/etc/systemd/system').mkdir(parents=True,exist_ok=True)
    server='[Unit]\nDescription=Fixture exact supervisor peer\n[Service]\nType=oneshot\nExecStart=/usr/bin/python3 -I -B '+SERVER+'\nRestart=no\nRuntimeDirectory=posta-supervisor\nRuntimeDirectoryMode=0755\nTimeoutStartSec=30s\nKillMode=control-group\n'
    Path('/etc/systemd/system/'+SERVER_UNIT).write_text(server)
    shutil.copyfile(ROOT/'infra/aws/candidates/operational-v2'/CLIENT_UNIT,'/etc/systemd/system/'+CLIENT_UNIT)
    exe=os.path.realpath('/usr/bin/python3');sha=lambda p:hashlib.sha256(Path(p).read_bytes()).hexdigest()
    manifest={'interpreter':{'path':exe,'sha256':sha(exe)},'sources':{p:sha(p)for p in (SERVER,CLIENT,HELPER)},'fragments':{p:sha(p)for p in ('/etc/systemd/system/'+SERVER_UNIT,'/etc/systemd/system/'+CLIENT_UNIT)}}
    Path(MANIFEST).write_text(json.dumps(manifest,sort_keys=True));os.chmod(MANIFEST,0o444)
    os.execv('/sbin/init',('/sbin/init',))

def outer():
    name='posta-preauthorization-'+uuid.uuid4().hex
    def docker(args,**kwargs):return subprocess.run(['docker',*args],capture_output=True,text=True,timeout=kwargs.pop('timeout',40),**kwargs)
    try:
        start=docker(['run','-d','--name',name,'--network','none','--cgroupns','private','--cap-add','SYS_ADMIN','--cap-add','SYS_PTRACE','--security-opt','seccomp=unconfined','--pids-limit','128','--stop-signal','SIGRTMIN+3','--tmpfs','/run:rw,nosuid,nodev,mode=755','--tmpfs','/tmp:rw,nosuid,nodev,mode=1777','-e','POSTA_PREAUTH_SYSTEMD_FIXTURE=1','--mount',f'type=bind,src={ROOT},dst=/workspace,readonly','--entrypoint','/bin/sh',IMAGE,'-c','mount -o remount,rw /sys/fs/cgroup && exec /usr/bin/python3 -I -B /workspace/tests/linux/run-checkpoint-preauthorization-systemd-fixture.py --setup'],check=True)
        if not start.stdout.strip():raise RuntimeError('container unavailable')
        for _ in range(40):
            ready=docker(['exec',name,'systemctl','is-system-running'])
            if ready.stdout.strip()in ('running','degraded'):break
            time.sleep(.25)
        else:raise RuntimeError('systemd unavailable')
        good=docker(['exec',name,'systemctl','start',SERVER_UNIT])
        if good.returncode:raise RuntimeError('positive peer failed')
        result=json.loads(docker(['exec',name,'cat','/run/posta-preauthorization-result.json'],check=True).stdout)
        docker(['exec',name,'rm','/run/posta-preauthorization-result.json'],check=True)
        docker(['exec',name,'touch','/run/posta-preauthorization-wrong-nonce'],check=True)
        bad=docker(['exec',name,'systemctl','start',SERVER_UNIT])
        if bad.returncode==0 or docker(['exec',name,'test','-e','/run/posta-preauthorization-result.json']).returncode==0:raise RuntimeError('nonce accepted')
        result['nonceReplayRefused']=True
        docker(['exec',name,'rm','/run/posta-preauthorization-wrong-nonce'],check=True)
        docker(['exec',name,'touch','/run/posta-preauthorization-delay'],check=True)
        docker(['exec',name,'systemctl','reset-failed',SERVER_UNIT,CLIENT_UNIT])
        docker(['exec',name,'systemctl','start','--no-block',SERVER_UNIT],check=True)
        attack="import socket,time; p='/run/posta-supervisor/preauthorization/authority.sock'; s=socket.socket(socket.AF_UNIX)\nfor _ in range(100):\n try:s.connect(p);break\n except OSError:time.sleep(.01)\ns.settimeout(5)\ntry:data=s.recv(1)\nexcept ConnectionResetError:data=b''\nassert data==b''\n"
        docker(['exec',name,'/usr/bin/python3','-c',attack],check=True)
        for _ in range(100):
            state=docker(['exec',name,'systemctl','show','--value','--property=ActiveState',SERVER_UNIT]).stdout.strip()
            if state=='failed':break
            time.sleep(.05)
        else:raise RuntimeError('unattested root accepted')
        if docker(['exec',name,'test','-e','/run/posta-preauthorization-result.json']).returncode==0:raise RuntimeError('root peer claimed')
        result['unattestedRootRefused']=True
        print(json.dumps(result,sort_keys=True))
    finally:
        journal=docker(['exec',name,'journalctl','-u',SERVER_UNIT,'-u',CLIENT_UNIT,'--no-pager','-o','short-monotonic'])
        Path('/tmp/posta-preauthorization-systemd-journal.log').write_text(journal.stdout+journal.stderr)
        docker(['rm','-f',name],timeout=20)

if __name__=='__main__':
    if sys.argv[1:]==['--setup']:setup()
    elif sys.argv[1:]==[]:outer()
    else:raise SystemExit(1)
