#!/usr/bin/env python3
"""Install only a separately root-pinned candidate; never run migration/AWS."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import uuid

BUILD='/var/lib/posta-main-checkpoint-admin-build/candidate'
DEST='/opt/posta-main-checkpoint-admin'
PIN='/etc/posta/intake/posta-main-checkpoint-admin-candidate.sha256'
MANIFEST='/etc/posta/intake/posta-main-checkpoint-admin-release.json'
TRUST='/etc/posta/intake/posta-node22-runtime-trust.json'
FILES={'node':('nodeSha256',0o555,256*1024*1024),'worker.mjs':('workerSha256',0o444,32*1024*1024),'posta_main_checkpoint_publication.py':('publicationSha256',0o444,1048576),'publish-main-checkpoint-migration.py':('commandSha256',0o555,1048576)}

def fail():raise RuntimeError('checkpoint administrative installation unavailable')
def sha(raw):return hashlib.sha256(raw).hexdigest()
def protected(path,root=True,limit=1048576):
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    try:
        before=os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink!=1 or before.st_size<1 or before.st_size>limit or (root and (before.st_uid!=0 or before.st_mode&0o022)):fail()
        raw=os.pread(fd,limit+1,0)
        fields=('st_dev','st_ino','st_mode','st_uid','st_gid','st_nlink','st_size','st_mtime_ns','st_ctime_ns')
        after=os.fstat(fd);edge=os.lstat(path)
        if len(raw)!=before.st_size or any(getattr(before,k)!=getattr(after,k) or getattr(before,k)!=getattr(edge,k) for k in fields):fail()
        return raw
    finally:os.close(fd)

def directory(path):
    current=Path('/')
    for part in Path(path).parts[1:]:
        current/=part;info=current.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid!=0 or info.st_mode&0o022:fail()

def install():
    if sys.platform!='linux' or os.geteuid()!=0 or sys.argv[1:]!=['--install']:fail()
    directory(str(Path(PIN).parent));directory('/opt')
    raw=protected(BUILD+'/release.json',False);pin=protected(PIN)
    if pin!=sha(raw).encode()+b'\n':fail()
    value=json.loads(raw)
    if set(value)!={'version','protocol',*(x[0]for x in FILES.values())} or type(value['version']) is not int or value['version']!=1 or value['protocol']!='POSTA_MAIN_CHECKPOINT_ADMIN_RELEASE_V1' or any(not isinstance(value[k],str) or not re.fullmatch('[a-f0-9]{64}',value[k])for k,_,_ in FILES.values()):fail()
    trust=json.loads(protected(TRUST))
    if trust.get('protocol')!='POSTA_INTAKE_NODE22_RUNTIME_TRUST_V1' or trust.get('major')!=22 or value['nodeSha256'] not in trust.get('sha256',[]):fail()
    payload={name:protected(BUILD+'/'+name,False,limit) for name,(_,_,limit) in FILES.items()}
    if any(sha(payload[name])!=value[key] for name,(key,_,_)in FILES.items()):fail()
    if Path(DEST).exists():
        directory(DEST)
        if any(protected(DEST+'/'+name,limit=limit)!=payload[name] or stat.S_IMODE(os.lstat(DEST+'/'+name).st_mode)!=mode for name,(_,mode,limit)in FILES.items()):fail()
    else:
        temporary='/opt/.posta-main-checkpoint-admin-'+uuid.uuid4().hex;os.mkdir(temporary,0o700)
        for name,(_,mode,_)in FILES.items():
            fd=os.open(temporary+'/'+name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,mode)
            try:
                offset=0
                while offset<len(payload[name]):
                    count=os.write(fd,payload[name][offset:])
                    if count<=0:fail()
                    offset+=count
                os.fchmod(fd,mode);os.fsync(fd)
            finally:os.close(fd)
        os.chmod(temporary,0o555);fd=os.open(temporary,os.O_RDONLY|os.O_DIRECTORY)
        try:os.fsync(fd)
        finally:os.close(fd)
        # Root owns /opt; no overwrite even if an independent install won.
        import ctypes
        libc=ctypes.CDLL(None,use_errno=True)
        if libc.renameat2(-100,temporary.encode(),-100,DEST.encode(),1)!=0:fail()
        fd=os.open('/opt',os.O_RDONLY|os.O_DIRECTORY)
        try:os.fsync(fd)
        finally:os.close(fd)
    try:
        if protected(MANIFEST)!=raw:fail()
    except FileNotFoundError:
        temp=MANIFEST+'.'+uuid.uuid4().hex;fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o444)
        try:
            if os.write(fd,raw)!=len(raw):fail()
            os.fsync(fd)
        finally:os.close(fd)
        import ctypes
        libc=ctypes.CDLL(None,use_errno=True)
        if libc.renameat2(-100,temp.encode(),-100,MANIFEST.encode(),1)!=0:fail()
        fd=os.open(str(Path(MANIFEST).parent),os.O_RDONLY|os.O_DIRECTORY)
        try:os.fsync(fd)
        finally:os.close(fd)
    return {'installed':True,'releaseSha256':sha(raw),'admission':False,'send':False}

if __name__=='__main__':
    try:print(json.dumps(install(),sort_keys=True))
    except (RuntimeError,OSError,ValueError,KeyError):print('checkpoint administrative installation unavailable',file=sys.stderr);sys.exit(1)
