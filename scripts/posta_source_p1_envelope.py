"""Fixed P1 candidate wrapper. No CLI, AWS, service change or migration authority.

Only the SSM builder supplies the reviewed paths/configuration. Path rechecks are
observations, not an ABA fence or exclusion of concurrent privileged writers.
"""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import sys
import time


class Unavailable(RuntimeError):
    pass


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii')


def sha(value):
    return hashlib.sha256(value).hexdigest()


def require(condition):
    if not condition:
        raise Unavailable('diagnostic_unavailable')


def validate_scope(current, expected, config):
    require(current['identityStableDuringObservation'] is True)
    require(current['containerIdentityStable'] is None)
    for name in ('bootIdentity', 'containers', 'mount', 'stagingMount', 'runtimes', 'publicSelectionPaths'):
        if name=='containers':
            require(current[name] == {'value':None,'reason':'not_reobserved_in_p1'})
        else:
            require(current[name] == expected[name])
    require(current['sourcePaths']['reason'] is None and current['stagingParent']['reason'] is None)
    source, old = current['sourcePaths']['value'], expected['sourcePaths']['value']
    require(not source['filesystemReadOnly'] and source['freeBytes'] >= config['minFreeBytes'])
    for path, pinned in old['chain'].items():
        require(all(source['chain'][path][key] == pinned[key] for key in ('dev','ino','uid','gid','mode')))
    for name, maximum in (('database',config['sourceMaxBytes']),('wal',config['sourceMaxBytes']),('shm',config['shmMaxBytes'])):
        observed, pinned = source['files'][name], old['files'][name]
        require(observed['reason'] is None and pinned['reason'] is None)
        require(all(observed['value'][key] == pinned['value'][key] for key in ('dev','ino','uid','gid','mode','nlink')))
        require(0 <= observed['value']['size'] <= maximum)
    stage, oldstage = current['stagingParent']['value'], expected['stagingParent']['value']
    require(not stage['filesystemReadOnly'] and stage['freeBytes'] >= config['minFreeBytes'])
    require(all(stage['parent'][key] == oldstage['parent'][key] for key in ('dev','ino','uid','gid','mode')))
    # The recorded relevant processes must remain observed. Partial /proc
    # visibility is retained; this never proves there are no other writers.
    require(current['processes']['visibilityReason'] == 'partial_proc_visibility')
    require(current['processes']['rows'] == expected['processes']['rows'])
    return sha(canonical(current))


def collect_local_metadata(collector, inventory, expected):
    # Historical process roots identify records to compare; they are not fresh
    # Docker identities. No subprocess exists in either observation phase.
    source, identities = collector.safe_source_paths()
    boot = inventory.boot_identity('/proc')
    roots = {item['value']['pid'] for item in expected['containers'].values()}
    processes = collector.selected_processes(inventory,inventory.process_inventory('/proc',identities),roots)
    after, _ = collector.safe_source_paths()
    finalboot = inventory.boot_identity('/proc')
    return {'identityStableDuringObservation':collector._same_source(source,after) and boot==finalboot,
      'containerIdentityStable':None,'containers':{'value':None,'reason':'not_reobserved_in_p1'},
      'bootIdentity':finalboot,'sourcePaths':after,'stagingParent':collector.safe_staging_parent(),
      'mount':collector.mount_identity(inventory),'stagingMount':collector.mount_identity(inventory,collector.STAGING_PARENT),
      'runtimes':collector.runtime_versions(processes,inventory),'processes':processes,
      'publicSelectionPaths':collector.safe_public_paths()}


def no_process_launch(event, _args):
    if event.startswith('subprocess.') or event in {'os.system','os.fork','os.forkpty','os.exec','os.posix_spawn','os.spawn','pty.spawn'}:
        raise Unavailable('process_launch_not_permitted')


def install_no_process_launch():
    # Defense in depth over reviewed pure-Python call paths, not a sandbox
    # against native/root-controlled code. Install before importing the bundle.
    sys.addaudithook(no_process_launch)


def directory(path, create=False):
    path = Path(path)
    require(path.is_absolute() and '..' not in path.parts)
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in path.parts[1:]:
            if create:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                    os.fsync(fd)
                except FileExistsError:
                    pass
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = nxt
        return fd
    except BaseException:
        os.close(fd)
        raise


def private_directory(fd):
    st = os.fstat(fd)
    require(st.st_uid == 0 and stat.S_IMODE(st.st_mode) == 0o700)


def create_record(fd, name, value):
    raw = canonical(value)
    require(len(raw) <= 20000)
    child = os.open(name + '.partial', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
    try:
        require(os.write(child, raw) == len(raw))
        os.fchmod(child, 0o444)
        os.fsync(child)
    finally:
        os.close(child)
    os.link(name + '.partial', name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
    os.unlink(name + '.partial', dir_fd=fd)
    os.fsync(fd)
    return sha(raw)


def read_file(fd, name, maximum, deadline):
    child = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)
    try:
        before = os.fstat(child)
        require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and before.st_uid == 0 and stat.S_IMODE(before.st_mode) == 0o444 and before.st_size <= maximum)
        raw = bytearray()
        while True:
            require(time.monotonic() < deadline)
            block = os.read(child, 65536)
            if not block:
                break
            raw.extend(block)
            require(len(raw) <= maximum)
        after = os.stat(name, dir_fd=fd, follow_symlinks=False)
        require((before.st_dev,before.st_ino,before.st_size,before.st_mtime_ns,before.st_ctime_ns) ==
                (after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns,after.st_ctime_ns))
        return bytes(raw)
    finally:
        os.close(child)


def restore_copy(core, stage, result, config):
    """Restore only the sealed independent snapshot; never open live source."""
    deadline = time.monotonic() + config['restoreSeconds']
    sourcefd = directory(stage / 'snapshot')
    targetfd = directory(stage / 'restore')
    try:
        private_directory(sourcefd)
        private_directory(targetfd)
        require(not os.listdir(targetfd))
        run = read_file(sourcefd, 'run.json', 20000, deadline)
        marker = json.loads(read_file(sourcefd, 'complete.json', 20000, deadline))
        require(marker['runId'] == result['runId'] == json.loads(run)['runId'])
        require(marker['runSha256'] == result['runSha256'] == sha(run))
        require(marker['migrationSourceEligible'] is False)
        raw = read_file(sourcefd, 'source.sqlite', config['snapshotMaxBytes'], deadline)
        require(sha(raw) == marker['snapshotSha256'] == result['snapshotSha256'])
        require(len(raw) == marker['snapshotBytes'] == result['snapshotBytes'])
        output = os.open('restore.sqlite', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=targetfd)
        try:
            offset = 0
            while offset < len(raw):
                require(time.monotonic() < deadline)
                require(os.fstatvfs(targetfd).f_bavail * os.fstatvfs(targetfd).f_frsize >= config['minFreeBytes'])
                written = os.write(output, raw[offset:offset+65536])
                require(written > 0)
                offset += written
            os.fchmod(output, 0o444)
            os.fsync(output)
        finally:
            os.close(output)
        os.fsync(targetfd)
        require(read_file(targetfd,'restore.sqlite',config['snapshotMaxBytes'],deadline) == raw)
        restored = sqlite3.connect((stage/'restore'/'restore.sqlite').as_uri()+'?mode=ro&immutable=1', uri=True, timeout=0)
        try:
            restored.execute('PRAGMA query_only=ON')
            restored.execute('PRAGMA trusted_schema=OFF')
            restored.set_progress_handler(lambda: int(time.monotonic() >= deadline), 1000)
            require(restored.execute('PRAGMA integrity_check').fetchall() == [('ok',)])
            require(next(iter(restored.execute('PRAGMA foreign_key_check')), None) is None)
        finally:
            restored.close()
        require(read_file(targetfd,'restore.sqlite',config['snapshotMaxBytes'],deadline) == raw)
        return {'restoredSha256':sha(raw),'restoredBytes':len(raw),'integrity':'PASS','foreignKeys':'PASS','externalBackupVerified':False}
    finally:
        os.close(sourcefd)
        os.close(targetfd)


def execute(core, collector, inventory, expected, config):
    require(os.geteuid() == 0)
    before = collect_local_metadata(collector,inventory,expected)
    before_hash = validate_scope(before, expected, config)
    parent = directory(config['stagingParent'], create=True)
    stage = Path(config['stagingParent']) / config['packageId']
    fd = None
    temporary_env = {name:os.environ.get(name) for name in ('SQLITE_TMPDIR','TMPDIR','TMP','TEMP')}
    try:
        private_directory(parent)
        # One exclusive claim. Existing directory, even empty, prohibits another
        # Backup API attempt. No trap/cleanup deletes the claim after failure.
        os.mkdir(config['packageId'],0o700,dir_fd=parent)
        os.fsync(parent)
        fd = os.open(config['packageId'],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=parent)
        private_directory(fd)
        intent = {'protocol':'POSTA_SOURCE_P1_INTENT_V1','packageId':config['packageId'],'configSha256':sha(canonical(config)),'p0Sha256':config['p0Sha256'],'beforeMetadataSha256':before_hash,'migrationSourceEligible':False}
        create_record(fd,'00-intent.json',intent)
        for name in ('snapshot','restore','tmp'):
            os.mkdir(name,0o700,dir_fd=fd)
        os.fsync(fd)
        for name in temporary_env:
            os.environ[name] = str(stage/'tmp')
        result = core.diagnostic_snapshot(config['source'],stage/'snapshot',max_seconds=config['snapshotSeconds'],max_bytes=config['snapshotMaxBytes'],min_free_bytes=config['minFreeBytes'])
        create_record(fd,'01-snapshot.json',result)
        restored = restore_copy(core,stage,result,config)
        create_record(fd,'02-restore.json',restored)
        after = collect_local_metadata(collector,inventory,expected)
        after_hash = validate_scope(after, expected, config)
        report = {'protocol':'POSTA_SOURCE_P1_DIAGNOSTIC_V1','packageId':config['packageId'],'configSha256':sha(canonical(config)), 'p0Sha256':config['p0Sha256'],
          'diagnosticComplete':True,'ready':False,'migrationSourceEligible':False,'authorityAuthenticated':False,'authenticatedAuthorityHead':None,
          'snapshot':result,'restore':restored,'beforeMetadataSha256':before_hash,'afterMetadataSha256':after_hash,
          'liveSourceAdvanced':before['sourcePaths']['value']['files'] != after['sourcePaths']['value']['files'],'freshnessUnknown':True,
          'limits':{'procVisibility':'partial_proc_visibility','nodeVersion':None,'publicSelection':'ancestor_not_observed','pathABAExcluded':False,'writerExclusionProved':False,'physicalAggregateQuotaQualified':False,'externalBackupVerified':False,'sourceReadMayCoordinateWalShm':True,'dockerCurrent':None,'systemdCurrent':None,'containerIdentityStable':None,'subprocessesLaunched':0,'timeoutKernelFailureCleanupProved':False},
          'activationPermitted':False,'ack':False,'emailSent':False,'cleanupPerformed':False}
        create_record(fd,'03-complete.json',report)
        return reconcile(config)
    finally:
        for name,value in temporary_env.items():
            if value is None:
                os.environ.pop(name,None)
            else:
                os.environ[name] = value
        if fd is not None:
            os.close(fd)
        os.close(parent)


def reconcile(config):
    """No SQLite connection or filesystem mutation; inspect this claim only."""
    require(os.geteuid() == 0)
    deadline = time.monotonic() + config['restoreSeconds']
    fd = directory(Path(config['stagingParent'])/config['packageId'])
    children = []
    try:
        private_directory(fd)
        require(set(os.listdir(fd)) == {'00-intent.json','01-snapshot.json','02-restore.json','03-complete.json','snapshot','restore','tmp'})
        intent = json.loads(read_file(fd,'00-intent.json',20000,deadline))
        report = json.loads(read_file(fd,'03-complete.json',20000,deadline))
        require(intent['packageId'] == report['packageId'] == config['packageId'])
        require(intent['configSha256'] == report['configSha256'] == sha(canonical(config)))
        require(intent['p0Sha256'] == report['p0Sha256'] == config['p0Sha256'])
        require(report['migrationSourceEligible'] is False and report['diagnosticComplete'] is True and report['ready'] is False)
        require(json.loads(read_file(fd,'01-snapshot.json',20000,deadline)) == report['snapshot'])
        require(json.loads(read_file(fd,'02-restore.json',20000,deadline)) == report['restore'])
        for name, file in (('snapshot','source.sqlite'),('restore','restore.sqlite')):
            child = os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)
            children.append(child)
            private_directory(child)
            raw = read_file(child,file,config['snapshotMaxBytes'],deadline)
            require(sha(raw) == report['snapshot']['snapshotSha256'] == report['restore']['restoredSha256'])
            require(len(raw) == report['snapshot']['snapshotBytes'] == report['restore']['restoredBytes'])
        run = read_file(children[0],'run.json',20000,deadline)
        marker = json.loads(read_file(children[0],'complete.json',20000,deadline))
        require(marker['runId'] == json.loads(run)['runId'] == report['snapshot']['runId'])
        require(marker['runSha256'] == sha(run) == report['snapshot']['runSha256'])
        require(marker['snapshotSha256'] == report['snapshot']['snapshotSha256'] and marker['snapshotBytes'] == report['snapshot']['snapshotBytes'] and marker['migrationSourceEligible'] is False)
        require(set(os.listdir(children[0])) == {'run.json','source.sqlite','complete.json'} and set(os.listdir(children[1])) == {'restore.sqlite'})
        temporary = os.open('tmp',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)
        children.append(temporary)
        private_directory(temporary)
        require(not os.listdir(temporary))
        return report
    finally:
        for child in children:
            os.close(child)
        os.close(fd)


def render(report):
    validate_report(report)
    raw = canonical(report) + b'\n'
    require(len(raw) <= 20000)
    return raw.decode('ascii')


def validate_report(report):
    """Fixed stdout vocabulary: no raw SQL, table names, rows or exception text."""
    require(set(report) == {'protocol','packageId','configSha256','p0Sha256','diagnosticComplete','ready','migrationSourceEligible','authorityAuthenticated','authenticatedAuthorityHead','snapshot','restore','beforeMetadataSha256','afterMetadataSha256','liveSourceAdvanced','freshnessUnknown','limits','activationPermitted','ack','emailSent','cleanupPerformed'})
    require(report['protocol'] == 'POSTA_SOURCE_P1_DIAGNOSTIC_V1')
    for key in ('configSha256','p0Sha256','beforeMetadataSha256','afterMetadataSha256'):
        require(isinstance(report[key],str) and len(report[key]) == 64 and all(c in '0123456789abcdef' for c in report[key]))
    require(isinstance(report['packageId'],str) and 1 <= len(report['packageId']) <= 100 and all(c in 'abcdefghijklmnopqrstuvwxyz0123456789-' for c in report['packageId']))
    for key in ('ready','migrationSourceEligible','authorityAuthenticated','activationPermitted','ack','emailSent','cleanupPerformed'):
        require(report[key] is False)
    require(report['diagnosticComplete'] is True and report['freshnessUnknown'] is True and report['authenticatedAuthorityHead'] is None and type(report['liveSourceAdvanced']) is bool)
    require(report['limits'] == {'procVisibility':'partial_proc_visibility','nodeVersion':None,'publicSelection':'ancestor_not_observed','pathABAExcluded':False,'writerExclusionProved':False,'physicalAggregateQuotaQualified':False,'externalBackupVerified':False,'sourceReadMayCoordinateWalShm':True,'dockerCurrent':None,'systemdCurrent':None,'containerIdentityStable':None,'subprocessesLaunched':0,'timeoutKernelFailureCleanupProved':False})
    snap = report['snapshot']
    require(set(snap) == {'runId','runSha256','classification','catalogSha256','snapshotSha256','snapshotBytes','integrity','foreignKeys','userVersion','applicationId','head','freshnessUnknown','migrationSourceEligible'})
    for key in ('runId','runSha256','catalogSha256','snapshotSha256'):
        require(isinstance(snap[key],str) and len(snap[key]) == 64 and all(c in '0123456789abcdef' for c in snap[key]))
    require(snap['classification'] in ('legacy_schema_unmapped','UNKNOWN_REQUIRES_VERIFICATION'))
    require(snap['head'] is None and snap['freshnessUnknown'] is True and snap['migrationSourceEligible'] is False)
    require(snap['integrity'] == snap['foreignKeys'] == 'PASS')
    require(all(type(snap[key]) is int for key in ('snapshotBytes','userVersion','applicationId')))
    require(0 < snap['snapshotBytes'] <= 16777216 and all(-(2**31) <= snap[key] < 2**32 for key in ('userVersion','applicationId')))
    require(report['restore'] == {'restoredSha256':snap['snapshotSha256'],'restoredBytes':snap['snapshotBytes'],'integrity':'PASS','foreignKeys':'PASS','externalBackupVerified':False})
