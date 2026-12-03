#!/usr/bin/python3
"""Create/reuse one installation auth key under proved maintenance containment."""
import fcntl
import hashlib
import json
import os
import re
import secrets
import stat
import sys
import types

ENTRY='/opt/posta-supervisor/lib/posta-supervisor-operational-v2.py'
MANIFEST='/opt/posta-supervisor/lib/posta-supervisor-v2-integrity.json'
DIRECTORY='/etc/posta/intake'
NAME='posta-intake-auth-key'
FLAGS=os.O_RDONLY|os.O_CLOEXEC|os.O_NOFOLLOW|os.O_NONBLOCK


def fail():
    raise RuntimeError('auth key provisioning unavailable; preserved material requires inspection')


def identity(info):
    return tuple(getattr(info,name) for name in ('st_dev','st_ino','st_uid','st_gid','st_mode','st_nlink','st_size','st_mtime_ns','st_ctime_ns'))


def read(path, limit=1048576):
    directory=os.open('/',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    fd=None
    try:
        for part in path[1:].split('/')[:-1]:
            child=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=directory)
            os.close(directory);directory=child
            info=os.fstat(directory)
            if info.st_uid!=0 or info.st_gid!=0 or info.st_mode&0o022:fail()
        fd=os.open(path.rsplit('/',1)[1],FLAGS,dir_fd=directory)
        before=os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_uid!=0 or before.st_gid!=0 or before.st_mode&0o022 or before.st_nlink!=1 or not 0<before.st_size<=limit:fail()
        raw=os.pread(fd,limit+1,0)
        if len(raw)!=before.st_size or identity(before)!=identity(os.fstat(fd)) or identity(before)!=identity(os.stat(path.rsplit('/',1)[1],dir_fd=directory,follow_symlinks=False)):fail()
        return raw
    finally:
        if fd is not None:os.close(fd)
        os.close(directory)


def _provision_at(directory, anchor, check):
    """Private filesystem core; production supplies only fixed verified inputs."""
    info=os.fstat(directory)
    if info.st_uid!=0 or info.st_gid!=0 or info.st_mode&0o022:fail()
    if anchor.get('protocol') not in ('POSTA_INTAKE_MAIN_ANCHOR_V1','POSTA_INTAKE_MAIN_ANCHOR_V2','POSTA_INTAKE_MAIN_ANCHOR_V3','POSTA_INTAKE_MAIN_ANCHOR_V4'):fail()
    selected=anchor['protocol']=='POSTA_INTAKE_MAIN_ANCHOR_V4'
    if selected:
        if not isinstance(anchor.get('authFingerprintKeyId'),str) or re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,127}',anchor['authFingerprintKeyId']) is None or not isinstance(anchor.get('authFingerprintKeySha256'),str) or re.fullmatch('[a-f0-9]{64}',anchor['authFingerprintKeySha256']) is None:fail()
    elif any(key in anchor for key in ('authFingerprintKeyId','authFingerprintKeySha256')):fail()
    lock=os.open('.posta-intake-auth-key.lock',os.O_RDWR|os.O_CREAT|os.O_CLOEXEC|os.O_NOFOLLOW,0o600,dir_fd=directory)
    try:
        info=os.fstat(lock)
        if not stat.S_ISREG(info.st_mode) or info.st_uid!=0 or info.st_gid!=0 or stat.S_IMODE(info.st_mode)!=0o600 or info.st_nlink!=1:fail()
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        check()
        try:fd=os.open(NAME,FLAGS,dir_fd=directory)
        except FileNotFoundError:
            if selected:fail()
            fd=os.open(NAME,os.O_RDWR|os.O_CREAT|os.O_EXCL|os.O_CLOEXEC|os.O_NOFOLLOW,0o400,dir_fd=directory)
            try:
                key=bytearray(secrets.token_bytes(32))
                offset=0
                while offset<len(key):
                    count=os.write(fd,key[offset:])
                    if count<=0:fail()
                    offset+=count
                key[:]=b'\0'*len(key)
                os.fsync(fd);os.fsync(directory)
            except BaseException:
                os.close(fd)
                raise
            finally:
                if 'key' in locals():key[:]=b'\0'*len(key)
        try:
            before=os.fstat(fd)
            if not stat.S_ISREG(before.st_mode) or before.st_uid!=0 or before.st_gid!=0 or stat.S_IMODE(before.st_mode)!=0o400 or before.st_nlink!=1 or before.st_size!=32:fail()
            key=bytearray(os.pread(fd,33,0));digest=hashlib.sha256(key).hexdigest();key[:]=b'\0'*len(key)
            if selected and digest!=anchor['authFingerprintKeySha256']:fail()
            check()
            if identity(before)!=identity(os.fstat(fd)) or identity(before)!=identity(os.stat(NAME,dir_fd=directory,follow_symlinks=False)):fail()
            return {'provisioned':True,'authFingerprintKeyId':anchor['authFingerprintKeyId'] if selected else 'sha256:'+digest,
                    'authFingerprintKeySha256':digest,'admission':False,'send':False}
        finally:os.close(fd)
    finally:os.close(lock)


def provision():
    if sys.platform!='linux' or os.getuid()!=0 or os.geteuid()!=0 or os.getegid()!=0:fail()
    manifest=json.loads(read(MANIFEST));source=read(ENTRY)
    if hashlib.sha256(source).hexdigest()!=manifest['sources'].get(ENTRY):fail()
    entry=types.ModuleType('auth_key_supervisor_entry');entry.__file__=ENTRY
    exec(compile(source,ENTRY,'exec'),entry.__dict__)
    bootstrap,profile,_=entry.load_runtime()
    fd=None
    try:
        anchor_raw=read(DIRECTORY+'/posta-intake-main-anchor.json',16384)
        anchor_pin=read(DIRECTORY+'/posta-intake-main-anchor.sha256',65)
        if anchor_pin!=(hashlib.sha256(anchor_raw).hexdigest()+'\n').encode():fail()
        def check():
            entry.capture_chain()
            if bootstrap.prove_recovery_containment(profile) is not True or read(DIRECTORY+'/posta-intake-main-anchor.json',16384)!=anchor_raw or read(DIRECTORY+'/posta-intake-main-anchor.sha256',65)!=anchor_pin:fail()
            info=os.fstat(fd);edge=os.stat(DIRECTORY,follow_symlinks=False)
            if any(getattr(info,name)!=getattr(edge,name) for name in ('st_dev','st_ino','st_uid','st_gid','st_mode')):fail()
        fd=os.open(DIRECTORY,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
        return _provision_at(fd,entry.parse_json(anchor_raw),check)
    finally:
        if fd is not None:os.close(fd)
        profile.release_verifier.close()


if __name__=='__main__':
    try:
        if sys.argv[1:]!=['--provision']:fail()
        print(json.dumps(provision(),sort_keys=True))
    except (OSError,RuntimeError,ValueError,KeyError):
        print('auth key provisioning unavailable; preserved material requires inspection',file=sys.stderr)
        sys.exit(1)
