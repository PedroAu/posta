#!/usr/bin/env python3
"""Fixed root prepare/select workflow; never starts services or clears dirty."""
import base64
import ctypes
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys
import types
import uuid

ROOT = '/var/lib/posta-main-checkpoint-migration'
MAIN = '/var/lib/posta-intake-coordinator/main.sqlite'
INTAKE = '/etc/posta/intake'
SUPERVISOR = '/opt/posta-supervisor/lib'
ADMIN = '/opt/posta-main-checkpoint-admin'
BUNDLE_MANIFEST = INTAKE + '/posta-main-checkpoint-admin-release.json'
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
HASH = re.compile(r'^[a-f0-9]{64}$')


def fail():
    raise RuntimeError('checkpoint migration unavailable; preserved state requires reconciliation')


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True) + '\n').encode('ascii')


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def identity(info):
    return tuple(getattr(info, k) for k in ('st_dev', 'st_ino', 'st_mode', 'st_uid', 'st_gid', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns'))


def directory(path):
    if not path.startswith('/') or os.path.normpath(path) != path: fail()
    fd = os.open('/', DIR_FLAGS)
    try:
        for part in path.split('/')[1:]:
            child = os.open(part, DIR_FLAGS, dir_fd=fd); os.close(fd); fd = child
            info = os.fstat(fd)
            if info.st_uid != 0 or info.st_mode & 0o022: fail()
        return fd
    except BaseException:
        os.close(fd); raise


def read(path, mode=None, limit=1048576):
    parent = directory(str(Path(path).parent)); fd = -1
    try:
        fd = os.open(Path(path).name, FILE_FLAGS, dir_fd=parent); before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_nlink != 1 or before.st_mode & 0o022 or (mode is not None and stat.S_IMODE(before.st_mode) != mode) or not 0 < before.st_size <= limit: fail()
        raw = os.pread(fd, limit + 1, 0)
        if len(raw) != before.st_size or identity(before) != identity(os.fstat(fd)) or identity(before) != identity(os.stat(Path(path).name, dir_fd=parent, follow_symlinks=False)): fail()
        return raw
    finally:
        if fd >= 0: os.close(fd)
        os.close(parent)


def strict(raw):
    def pairs(items):
        value = {}
        for key, item in items:
            if key in value: fail()
            value[key] = item
        return value
    return json.loads(raw, object_pairs_hook=pairs, parse_constant=lambda _: fail())


def rename_no_replace(source_dir, source, target_dir, target):
    libc = ctypes.CDLL(None, use_errno=True)
    method = libc.renameat2
    method.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    method.restype = ctypes.c_int
    if method(source_dir, source.encode(), target_dir, target.encode(), 1) != 0:
        number = ctypes.get_errno(); raise OSError(number, 'migration rename unavailable')
    os.fsync(source_dir); os.fsync(target_dir)


class Workflow:
    """Internal composition seam. Productive entry constructs only FixedHost."""
    def __init__(self, host, publication):
        self.host, self.pub = host, publication
        self.root = host.root
        self.fd = publication.directory
        self.boot = host.boot()
        self._guard()

    def _guard(self):
        self.pub._check()
        if self.host.boot() != self.boot or self.host.contained() is not True: fail()

    def _read(self, name, mode=0o444):
        return read(self.root + '/' + name, mode)

    def _write(self, name, raw, mode=0o444, gid=None):
        if '/' in name or not re.fullmatch(r'[A-Za-z0-9._-]+', name): fail()
        try:
            old = self._read(name, mode)
        except FileNotFoundError: old = None
        if old is not None:
            if old != raw: fail()
            return
        temp = '.migration-' + uuid.uuid4().hex
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=self.fd)
        try:
            offset = 0
            while offset < len(raw):
                count = os.write(fd, raw[offset:])
                if count <= 0: fail()
                offset += count
            os.fchown(fd, 0, self.host.gid if gid is None else gid); os.fchmod(fd, mode); os.fsync(fd)
            self._guard(); rename_no_replace(self.fd, temp, self.fd, name)
        finally:
            os.close(fd)
            try: os.unlink(temp, dir_fd=self.fd)
            except FileNotFoundError: pass

    def _records(self):
        names = sorted(n for n in os.listdir(self.fd) if n.startswith('phase-'))
        records = []; previous = '0' * 64
        for number, name in enumerate(names, 1):
            if name != f'phase-{number:08d}.json': fail()
            raw = self._read(name, 0o400); value = strict(raw)
            if canonical(value) != raw or set(value) != {'version','previousSha256','migrationId','bootId','phase','payload'} or value['version'] != 1 or value['previousSha256'] != previous: fail()
            if records and value['migrationId'] != records[0]['migrationId']: fail()
            records.append(value); previous = sha(raw)
        return records, previous

    def phase(self, name, payload):
        records, previous = self._records()
        intent = strict(self._read('migration-intent.json', 0o400))
        value = {'version':1,'previousSha256':previous,'migrationId':intent['migrationId'],'bootId':self.boot,'phase':name,'payload':payload}
        self._write(f'phase-{len(records)+1:08d}.json', canonical(value), 0o400, 0)
        self.host.after_phase(name)

    def _intent(self):
        bindings = self.host.bindings()
        try: intent = strict(self._read('migration-intent.json', 0o400))
        except FileNotFoundError:
            intent = {'protocol':'POSTA_MAIN_CHECKPOINT_MIGRATION_INTENT_V1','migrationId':str(uuid.uuid4()),'bindings':bindings}
            self._write('migration-intent.json', canonical(intent), 0o400, 0)
        if set(intent) != {'protocol','migrationId','bindings'} or intent['protocol'] != 'POSTA_MAIN_CHECKPOINT_MIGRATION_INTENT_V1' or intent['bindings'] != bindings or str(uuid.UUID(intent['migrationId'])) != intent['migrationId']: fail()
        self._records()
        return intent

    def _worker(self, action):
        self._guard(); result = self.host.worker(action); self._guard()
        if not isinstance(result, dict) or result.get('admission') is not False or result.get('send') is not False: fail()
        return result

    def _clone_target(self):
        try: self.pub.inspect('target.sqlite'); return
        except FileNotFoundError: pass
        source = os.open('source.sqlite', FILE_FLAGS, dir_fd=self.fd)
        temp = '.target-' + uuid.uuid4().hex
        target = os.open(temp, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=self.fd)
        try:
            before = identity(os.fstat(source)); offset = 0
            while True:
                self._guard(); block = os.pread(source, 1048576, offset)
                if not block: break
                done = 0
                while done < len(block):
                    count = os.write(target, block[done:])
                    if count <= 0: fail()
                    done += count
                offset += len(block)
            if identity(os.fstat(source)) != before: fail()
            os.fchown(target, 0, self.host.gid); os.fchmod(target, 0o444); os.fsync(target)
            rename_no_replace(self.fd, temp, self.fd, 'target.sqlite')
        finally:
            os.close(source); os.close(target)
            try: os.unlink(temp, dir_fd=self.fd)
            except FileNotFoundError: pass

    def prepare(self):
        intent = self._intent()
        if self.host.selected_exists() or any(row['phase'].startswith(('select','credential','target-installed','predecessor-retained')) for row in self._records()[0]): fail()  # Never reinterpret an installed V2 as predecessor.
        self.phase('prepare-started', {'bindingsSha256':sha(canonical(intent['bindings']))})
        self.host.archive_source_inputs(self)
        source = self.host.open_predecessor()
        try: self.pub.backup_contained_source(source, lambda: (self._guard() is None))
        finally: os.close(source)
        self.phase('source-sealed', self.pub.inspect('source.sqlite'))
        self._clone_target()
        built = self._worker('build-target')
        if built.get('built') is not True or set(built.get('transactionDigests', {})) != {'close-predecessor','handover','finalize'}: fail()
        self.phase('target-built', {'handoverSha256':built['handoverSha256'],'transactionDigests':built['transactionDigests']})
        observation = self._worker('observe-transition')
        for action, before, after in [('close-predecessor','PREDECESSOR_ACTIVE','PREDECESSOR_CLOSED'),('handover','PREDECESSOR_CLOSED','HANDOVER'),('finalize','HANDOVER','FINALIZED')]:
            if observation.get('observed') == before:
                cas = {'protocol':'POSTA_MAIN_CHECKPOINT_CAS_INTENT_V1','migrationId':intent['migrationId'],'action':action,'handoverSha256':built['handoverSha256'],'requestSha256':built['transactionDigests'][action]}
                self._write(action+'-intent.json', canonical(cas), 0o400, 0)
                self.phase(action+'-intent', cas)
                # Exactly one attempt. Exceptions leave the intent durable; a
                # later invocation MUST observe before deciding another action.
                self._worker(action)
                observation = self._worker('observe-transition')
                if observation.get('observed') not in (after, 'FINALIZED'): fail()
            elif observation.get('observed') not in ({'close-predecessor':('PREDECESSOR_CLOSED','HANDOVER','FINALIZED'),'handover':('HANDOVER','FINALIZED'),'finalize':('FINALIZED',)}[action]): fail()
        if observation.get('observed') != 'FINALIZED' or observation.get('handoverSha256') != built['handoverSha256']: fail()
        # Contract order is protocol, handover digest, response (not sorted top-level).
        evidence = observation['finalization']
        raw = (json.dumps({k:evidence[k] for k in ('protocol','handoverSha256','response')}, separators=(',', ':'))+'\n').encode()
        self._write('finalization-evidence.json', raw)
        self.phase('authority-finalized', {'handoverSha256':built['handoverSha256'],'finalizationSha256':sha(raw)})
        material = self._worker('materialize')
        values = {name:base64.b64decode(material['materials'][name], validate=True) for name in self.host.material_names}
        prepared = self.pub.publish_materials(values)
        self.phase('prepared', {'preparedSelectionSha256':sha(self._read('prepared-selection.json'))})
        return {'prepared':True,'migrationId':intent['migrationId'],'authorityCurrent':False,'admission':False,'send':False}

    def select(self):
        intent = self._intent(); prepared_raw = self._read('prepared-selection.json'); prepared = strict(prepared_raw)
        if prepared.get('protocol') != 'POSTA_MAIN_CHECKPOINT_PREPARED_SELECTION_V1' or prepared.get('admission') is not False or prepared.get('authorityCurrent') is not False: fail()
        self.host.verify_prepared(prepared)
        value = self.host.selection(intent['migrationId'], sha(prepared_raw))
        raw = canonical(value)
        normal_manifest = self.host.normal_manifest()
        if sha(normal_manifest) != value['supervisorManifestSha256']: fail()
        if self.host.selected_exists():
            if self._read('selection.json') != raw: fail()
            if self._read('normal-supervisor-manifest.json') != normal_manifest: fail()
            self.host.verify_installed(value); self.host.validate_target(self)
            current = self._worker('observe-current')
            if current.get('remoteState') != 'CONFIRMED' or current.get('handoverSha256') != value['handoverSha256'] or current.get('head') != value['head']: fail()
            return {'selected':True,'replayed':True,'admission':False,'send':False}
        self.phase('select-intent', {'selectionSha256':sha(raw),'preparedSelectionSha256':sha(prepared_raw)})
        self.host.validate_target(self)
        current = self._worker('observe-current')
        if current.get('remoteState') != 'CONFIRMED' or current.get('handoverSha256') != value['handoverSha256'] or current.get('head') != value['head']: fail()
        self.phase('selection-authority-observed', {'handoverSha256':value['handoverSha256'],'head':value['head']})
        self.host.install(self, prepared)
        self.host.verify_installed(value)
        # No stale saved observation substitutes for this second live read.
        current = self._worker('observe-current'); self._guard()
        if current.get('remoteState') != 'CONFIRMED' or current.get('handoverSha256') != value['handoverSha256'] or current.get('head') != value['head']: fail()
        self._write('normal-supervisor-manifest.json', normal_manifest)
        self._guard()
        if self.host.normal_manifest() != normal_manifest: fail()
        self._write('selection.json', raw)
        self.phase('selected', {'selectionSha256':sha(raw)})
        return {'selected':True,'replayed':False,'admission':False,'send':False}

class FixedHost:
    def auth_binding(self):
        source = strict(self._source('source-anchor.json', INTAKE+'/posta-intake-main-anchor.json', 0o444 if Path(ROOT+'/source-anchor.json').exists() else 0o400))
        target = strict(read(ROOT+'/target-plan.json',0o400))
        names = ('authFingerprintKeyId','authFingerprintKeySha256')
        def binding(anchor):
            if anchor.get('protocol') not in ('POSTA_INTAKE_MAIN_ANCHOR_V4','POSTA_MAIN_CHECKPOINT_TARGET_PLAN_V2'):
                if any(name in anchor for name in names): fail()
                return None
            value = tuple(anchor.get(name) for name in names)
            if not isinstance(value[0],str) or re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,127}',value[0]) is None or not isinstance(value[1],str) or HASH.fullmatch(value[1]) is None: fail()
            return value
        old,new = binding(source),binding(target)
        # No automatic key retirement/rotation exists. Preserve even when a
        # caller believes the current tombstone set is empty.
        if old is not None and new != old: fail()
        if new is None: return {}
        key=read(INTAKE+'/posta-intake-auth-key',0o400,32)
        info=os.lstat(INTAKE+'/posta-intake-auth-key')
        if len(key)!=32 or info.st_gid!=0 or sha(key)!=new[1]: fail()
        return {'authFingerprintKeyId':new[0],'authFingerprintKeySha256':new[1],
                'authFingerprintKeyDev':str(info.st_dev),'authFingerprintKeyIno':str(info.st_ino)}

    def normal_manifest(self):
        raw = read(SUPERVISOR+'/posta-supervisor-v2-integrity.json',0o600)
        value = self.entry.validate_manifest(strict(raw))
        if value.get('protocol') != 'POSTA_SUPERVISOR_V3_SUCCESSION_V1': fail()
        return raw

    root = ROOT
    material_names = ('source-manifest.json','rebuild-evidence.json','finalization-evidence.json','link.json','seal.json','anchor.json')

    def __init__(self):
        self.gid = pwd.getpwnam('posta-intake-coordinator').pw_gid
        self.uid = pwd.getpwnam('posta-intake-coordinator').pw_uid
        self.release = strict(read(BUNDLE_MANIFEST, 0o444))
        fields = {'version','protocol','nodeSha256','workerSha256','publicationSha256','commandSha256'}
        if set(self.release) != fields or self.release['version'] != 1 or self.release['protocol'] != 'POSTA_MAIN_CHECKPOINT_ADMIN_RELEASE_V1' or any(not HASH.fullmatch(self.release[k]) for k in fields-{'version','protocol'}): fail()
        if sha(read(__file__, 0o555, 1048576)) != self.release['commandSha256']: fail()
        publication_raw = read(ADMIN+'/posta_main_checkpoint_publication.py', 0o444)
        if sha(publication_raw) != self.release['publicationSha256']: fail()
        self.publication_module = types.ModuleType('posta_migration_publisher'); self.publication_module.__file__ = ADMIN+'/posta_main_checkpoint_publication.py'
        exec(compile(publication_raw, self.publication_module.__file__, 'exec'), self.publication_module.__dict__)
        manifest = strict(read(SUPERVISOR+'/posta-supervisor-v2-integrity.json', 0o600))
        entry_path = SUPERVISOR+'/posta-supervisor-operational-v2.py'; entry_raw = read(entry_path)
        if manifest['sources'].get(entry_path) != sha(entry_raw): fail()
        self.entry = types.ModuleType('posta_migration_supervisor_entry'); self.entry.__file__ = entry_path
        exec(compile(entry_raw, entry_path, 'exec'), self.entry.__dict__)
        self.bootstrap, self.profile, _ = self.entry.load_runtime()
        self._release_raw = read(BUNDLE_MANIFEST, 0o444)
        self._dirty = read('/var/lib/posta-supervisor/generation.dirty', 0o600)

    def close(self):
        verifier = getattr(self.profile, 'release_verifier', None)
        if verifier: verifier.close()

    def boot(self):
        value = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
        if str(uuid.UUID(value)) != value: fail()
        return value

    def contained(self):
        if read(BUNDLE_MANIFEST, 0o444) != self._release_raw or read('/var/lib/posta-supervisor/generation.dirty', 0o600) != self._dirty: fail()
        self.entry.capture_chain()
        return self.bootstrap.prove_recovery_containment(self.profile)

    def after_phase(self, _):
        pass

    def _source(self, name, active, mode):
        try: return read(ROOT+'/'+name, mode)
        except FileNotFoundError: return read(active, mode)

    def bindings(self):
        source = self._source('source-anchor.json', INTAKE+'/posta-intake-main-anchor.json', 0o400 if not Path(ROOT+'/source-anchor.json').exists() else 0o444)
        key = self._source('source-integrity-key', INTAKE+'/posta-intake-main-integrity-key', 0o400)
        anchor = strict(source)
        if anchor.get('protocol') not in ('POSTA_INTAKE_MAIN_ANCHOR_V1','POSTA_INTAKE_MAIN_ANCHOR_V2') or anchor.get('integrityKeySha256') != sha(key): fail()
        fixed = {
            'sourceAnchorSha256':sha(source),'sourceKeySha256':sha(key),
            'dirtySha256':sha(self._dirty),'adminReleaseSha256':sha(self._release_raw),
            'releaseSelectionSha256':sha(read(INTAKE+'/posta-intake-coordinator-release-selection.json')),
            'supervisorManifestSha256':sha(read(SUPERVISOR+'/posta-supervisor-v2-integrity.json',0o600)),
            'coordinatorUnitSha256':sha(read('/etc/systemd/system/posta-intake-coordinator.service',0o644)),
            'rolePolicySha256':sha(read(SUPERVISOR+'/posta-role-policy-v2.json')),
        }
        for name, mode in [('administrative-authority.json',0o400),('administrative-authority.sha256',0o444),('administrative-authority-public-key.pem',0o444),('authority-handover.json',0o444),('target-plan.json',0o400),('target-integrity-key',0o400)]:
            fixed[name] = sha(read(ROOT+'/'+name,mode))
        fixed.update(self.auth_binding())
        return fixed

    def archive_source_inputs(self, flow):
        raw = read(INTAKE+'/posta-intake-main-anchor.json',0o400)
        key = read(INTAKE+'/posta-intake-main-integrity-key',0o400)
        pin = read(INTAKE+'/posta-intake-main-anchor.sha256',0o444)
        if pin != (sha(raw)+'\n').encode() or strict(raw)['integrityKeySha256'] != sha(key): fail()
        flow._write('source-anchor.json',raw)
        flow._write('source-integrity-key',key,0o400,0)
        flow._write('source-anchor.sha256',pin)

    def open_predecessor(self):
        anchor = strict(read(ROOT+'/source-anchor.json',0o444))
        parent = directory(str(Path(MAIN).parent)); fd = -1
        try:
            fd = os.open(Path(MAIN).name,FILE_FLAGS,dir_fd=parent); info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != self.uid or info.st_gid != self.gid or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or str(info.st_dev) != anchor['mainDev'] or str(info.st_ino) != anchor['mainIno']: fail()
            result = fd; fd = -1; return result
        finally:
            if fd >= 0: os.close(fd)
            os.close(parent)

    def worker(self, action):
        node = os.open(ADMIN+'/node',FILE_FLAGS); worker = os.open(ADMIN+'/worker.mjs',FILE_FLAGS)
        try:
            for fd,path,mode,key in [(node,ADMIN+'/node',0o555,'nodeSha256'),(worker,ADMIN+'/worker.mjs',0o444,'workerSha256')]:
                before = os.fstat(fd)
                if before.st_uid != 0 or before.st_nlink != 1 or stat.S_IMODE(before.st_mode) != mode or not stat.S_ISREG(before.st_mode): fail()
                digest = hashlib.sha256(); offset = 0
                while True:
                    raw = os.pread(fd,1048576,offset)
                    if not raw: break
                    digest.update(raw); offset += len(raw)
                if digest.hexdigest() != self.release[key] or identity(before) != identity(os.fstat(fd)) or identity(before) != identity(os.lstat(path)): fail()
            result = subprocess.run(['/proc/self/fd/'+str(node),'--no-addons','--disable-warning=ExperimentalWarning','/proc/self/fd/'+str(worker),action],pass_fds=(node,worker),stdin=subprocess.DEVNULL,capture_output=True,timeout=300,env={'PATH':'/usr/bin:/bin','NODE_ENV':'production','LC_ALL':'C','TZ':'UTC'})
            if result.returncode or result.stderr or len(result.stdout)>1048576: fail()
            return strict(result.stdout)
        finally: os.close(node); os.close(worker)

    def selected_exists(self):
        try: read(ROOT+'/selection.json',0o444); return True
        except FileNotFoundError: return False

    def verify_prepared(self, prepared):
        if set(prepared) != {'protocol','files','authorityCurrent','admission','send'} or prepared['send'] is not False or set(prepared['files']) != set(self.material_names)|{'source.sqlite','target.sqlite'}: fail()
        for name, wanted in prepared['files'].items():
            path = ROOT+'/'+name
            if name=='target.sqlite' and not Path(path).exists():
                info = os.lstat(MAIN)
                if (str(info.st_dev),str(info.st_ino)) != (wanted['dev'],wanted['ino']) or info.st_nlink != 1 or not stat.S_ISREG(info.st_mode): fail()
                continue  # Full V2 audit below; WAL/ownership may have changed.
            raw = read(path,0o444,1024*1024*1024); info = os.lstat(path)
            if wanted != {'sha256':sha(raw),'size':str(info.st_size),'dev':str(info.st_dev),'ino':str(info.st_ino)}: fail()

    def selection(self, migration_id, prepared_digest):
        anchor = strict(read(ROOT+'/anchor.json',0o444)); link = strict(read(ROOT+'/link.json',0o444)); bindings = self.bindings()
        return {'version':1,'protocol':'POSTA_MAIN_CHECKPOINT_ADMINISTRATIVE_SELECTION_V1','selectionId':migration_id,
            'preparedSelectionSha256':prepared_digest,
            **{key:sha(read(ROOT+'/'+name,0o444)) for key,name in {'mainAnchorSha256':'anchor.json','migrationLinkSha256':'link.json','migrationSealSha256':'seal.json','sourceManifestSha256':'source-manifest.json','rebuildEvidenceSha256':'rebuild-evidence.json','finalizationEvidenceSha256':'finalization-evidence.json'}.items()},
            **{key:bindings[key] for key in ('releaseSelectionSha256','supervisorManifestSha256','coordinatorUnitSha256','rolePolicySha256')},
            'handoverSha256':link['statement']['handoverSha256'],
            'target':{'path':MAIN,'dev':anchor['mainDev'],'ino':anchor['mainIno']},
            'identity':{key:anchor[key] for key in ('installationId','storeId','generationId','epochId','policyVersion')},'head':anchor['genesis']}

    def validate_target(self, flow):
        result = flow._worker('validate' if Path(ROOT+'/target.sqlite').exists() else 'validate-installed')
        if result.get('validated') is not True: fail()

    def _replace(self, path, expected, desired, mode):
        try: current = read(path,mode)
        except FileNotFoundError: current = None
        if current == desired: return
        if current != expected: fail()
        parent = directory(str(Path(path).parent)); temp = '.selection-'+uuid.uuid4().hex
        fd = os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,mode,dir_fd=parent)
        try:
            done=0
            while done<len(desired):
                n=os.write(fd,desired[done:])
                if n<=0: fail()
                done+=n
            os.fchmod(fd,mode);os.fsync(fd)
            try: again=read(path,mode)
            except FileNotFoundError: again=None
            if again!=expected: fail()
            os.rename(temp,Path(path).name,src_dir_fd=parent,dst_dir_fd=parent);os.fsync(parent)
        finally:
            os.close(fd)
            try: os.unlink(temp,dir_fd=parent)
            except FileNotFoundError: pass
            os.close(parent)

    def install(self, flow, prepared):
        target=prepared['files']['target.sqlite']; main_dir=directory(str(Path(MAIN).parent))
        old_anchor=strict(read(ROOT+'/source-anchor.json',0o444))
        try:
            # Preserve predecessor and its sidecars; do not overwrite any archive.
            try: current=os.stat('main.sqlite',dir_fd=main_dir,follow_symlinks=False)
            except FileNotFoundError: current=None
            if current and (str(current.st_dev),str(current.st_ino))==(old_anchor['mainDev'],old_anchor['mainIno']):
                rename_no_replace(main_dir,'main.sqlite',flow.fd,'predecessor.sqlite');flow.phase('predecessor-retained',{'dev':str(current.st_dev),'ino':str(current.st_ino)})
                current=None
            if current is None:
                retained=os.stat('predecessor.sqlite',dir_fd=flow.fd,follow_symlinks=False)
                if (str(retained.st_dev),str(retained.st_ino))!=(old_anchor['mainDev'],old_anchor['mainIno']): fail()
                for suffix in ('-wal','-shm'):
                    try: info=os.stat('main.sqlite'+suffix,dir_fd=main_dir,follow_symlinks=False)
                    except FileNotFoundError: continue
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or info.st_uid!=self.uid: fail()
                    rename_no_replace(main_dir,'main.sqlite'+suffix,flow.fd,'predecessor.sqlite'+suffix)
                flow._guard();rename_no_replace(flow.fd,'target.sqlite',main_dir,'main.sqlite')
                flow.phase('target-installed',target)
            current=os.stat('main.sqlite',dir_fd=main_dir,follow_symlinks=False)
            if (str(current.st_dev),str(current.st_ino))!=(target['dev'],target['ino']) or current.st_nlink!=1: fail()
            os.chown(MAIN,self.uid,self.gid);os.chmod(MAIN,0o600)
            flow._worker('enable-wal')
            node=os.open(MAIN,FILE_FLAGS)
            try:os.fsync(node)
            finally:os.close(node)
            os.fsync(main_dir)
        finally:os.close(main_dir)
        values=[
            (INTAKE+'/posta-intake-main-integrity-key',read(ROOT+'/source-integrity-key',0o400),read(ROOT+'/target-integrity-key',0o400),0o400),
            (INTAKE+'/posta-intake-main-migration-source-key',None,read(ROOT+'/source-integrity-key',0o400),0o400),
            (INTAKE+'/posta-intake-main-anchor.json',read(ROOT+'/source-anchor.json',0o444),read(ROOT+'/anchor.json',0o444),0o400),
            (INTAKE+'/posta-intake-main-anchor.sha256',read(ROOT+'/source-anchor.sha256',0o444),(sha(read(ROOT+'/anchor.json',0o444))+'\n').encode(),0o444)]
        for path,old,new,mode in values:
            flow._guard();self._replace(path,old,new,mode);flow.phase('credential-installed',{'name':Path(path).name,'sha256':sha(new)})

    def verify_installed(self, selection):
        binding=self.auth_binding()
        anchor=strict(read(INTAKE+'/posta-intake-main-anchor.json',0o400))
        if binding and any(anchor.get(name)!=binding[name] for name in ('authFingerprintKeyId','authFingerprintKeySha256')): fail()
        info=os.lstat(MAIN)
        if (str(info.st_dev),str(info.st_ino))!=(selection['target']['dev'],selection['target']['ino']) or info.st_uid!=self.uid or info.st_gid!=self.gid or stat.S_IMODE(info.st_mode)!=0o600 or info.st_nlink!=1: fail()
        if sha(read(INTAKE+'/posta-intake-main-anchor.json',0o400))!=selection['mainAnchorSha256'] or read(INTAKE+'/posta-intake-main-anchor.sha256',0o444)!=(selection['mainAnchorSha256']+'\n').encode(): fail()
        if sha(read(INTAKE+'/posta-intake-main-integrity-key',0o400))!=strict(read(ROOT+'/anchor.json',0o444))['integrityKeySha256']: fail()
        if read(INTAKE+'/posta-intake-main-migration-source-key',0o400)!=read(ROOT+'/source-integrity-key',0o400): fail()


def main():
    if sys.platform!='linux' or os.geteuid()!=0 or sys.argv[1:] not in (['prepare'],['select']): fail()
    host=FixedHost()
    try:
        with host.publication_module.open_fixed_publication(host.gid) as publication:
            flow=Workflow(host,publication)
            return flow.prepare() if sys.argv[1]=='prepare' else flow.select()
    finally:host.close()


if __name__=='__main__':
    try:print(json.dumps(main(),sort_keys=True))
    except (RuntimeError,OSError,ValueError,KeyError,subprocess.SubprocessError):
        print('checkpoint migration unavailable; preserved state requires reconciliation',file=sys.stderr);sys.exit(1)
