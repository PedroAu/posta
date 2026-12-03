"""Linux FD9/material plumbing; cryptographic/SQLite tests live in Node suite."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
L = load('fd9_launcher', 'scripts/posta_intake_coordinator_openat.py')
R = load('fd9_verifier', 'scripts/posta_supervisor_release_v2.py')
sha = lambda raw: hashlib.sha256(raw).hexdigest()
encode = lambda value: (json.dumps(value, separators=(',', ':')) + '\n').encode()

@unittest.skipUnless(sys.platform == 'linux' and os.geteuid() == 0, 'Linux root fixture owns protected source material')
class CheckpointSourceTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='posta-v3-', dir='/var/lib'))
        self.root.chmod(0o755)
        self.directory = self.root / 'migration'
        self.directory.mkdir(mode=0o750)
        self.credentials = self.root / 'credentials'
        self.credentials.mkdir(mode=0o700)
        self.gid = 1000
        self.source = self.directory / 'source.sqlite'
        self.write('source.sqlite', b'SQLite format 3\x00' + b'fixture-only' * 100)
        info = self.source.stat()
        manifest = {'protocol': 'POSTA_MAIN_CHECKPOINT_SOURCE_MANIFEST_V1', 'sourceArtifactDev': str(info.st_dev), 'sourceArtifactIno': str(info.st_ino), 'sourceArtifactSize': str(info.st_size), 'sourceArtifactSha256': sha(self.source.read_bytes())}
        manifest_raw = encode(manifest)
        self.write('source-manifest.json', manifest_raw)
        self.write('rebuild-evidence.json', b'{}\n')
        self.write('finalization-evidence.json', b'{}\n')
        link = {'protocol': 'POSTA_MAIN_CHECKPOINT_MIGRATION_LINK_V1', 'statement': {'sourceManifestSha256': sha(manifest_raw), 'authorityFinalizationSha256': sha(b'{}\n'), 'sourceArtifactSha256': manifest['sourceArtifactSha256'], 'handoverSha256': 'd'*64}}
        link_raw = encode(link)
        self.write('link.json', link_raw)
        seal_raw = encode({'protocol': 'POSTA_MAIN_CHECKPOINT_MIGRATION_SEAL_V1', 'migrationLinkSha256': sha(link_raw), 'rebuildEvidenceSha256': sha(b'{}\n')})
        self.write('seal.json', seal_raw)
        self.anchor = {'checkpoint': {'protocol': 'POSTA_MAIN_MERKLE_V2', 'genesisRoot': 'a' * 64, 'schemaHash': 'b' * 64, 'indexCatalogHash': 'c' * 64, 'migrationLinkSha256': sha(link_raw), 'migrationSealSha256': sha(seal_raw)}}
        self.anchor.update({'installationId':'i','storeId':'main','generationId':'next','epochId':'next-epoch','policyVersion':'policy','mainDev':'888','mainIno':'999','genesis':{'position':'0','version':'42','commitment':'e'*64,'snapshot':'a'*64}})
        anchor_raw=encode(self.anchor); self.write('anchor.json',anchor_raw)
        names=('source.sqlite','source-manifest.json','rebuild-evidence.json','finalization-evidence.json','link.json','seal.json','anchor.json')
        records={name:{'sha256':sha((self.directory/name).read_bytes()),'size':str((self.directory/name).stat().st_size),'dev':str((self.directory/name).stat().st_dev),'ino':str((self.directory/name).stat().st_ino)} for name in names}
        records['target.sqlite']={'sha256':'f'*64,'size':'512','dev':'888','ino':'999'}
        prepared=encode({'protocol':'POSTA_MAIN_CHECKPOINT_PREPARED_SELECTION_V1','files':records,'authorityCurrent':False,'admission':False,'send':False});self.write('prepared-selection.json',prepared)
        self.root_material={R.SELECTION_PATH:b'{}\n','/etc/systemd/system/posta-intake-coordinator.service':b'unit\n','/opt/posta-supervisor/lib/posta-supervisor-v2-integrity.json':b'manifest\n','/opt/posta-supervisor/lib/posta-role-policy-v2.json':b'policy\n'}
        selected={'version':1,'protocol':'POSTA_MAIN_CHECKPOINT_ADMINISTRATIVE_SELECTION_V1','selectionId':'11111111-1111-4111-8111-111111111111','preparedSelectionSha256':sha(prepared),'mainAnchorSha256':sha(anchor_raw),'migrationLinkSha256':sha(link_raw),'migrationSealSha256':sha(seal_raw),'sourceManifestSha256':sha(manifest_raw),'rebuildEvidenceSha256':sha(b'{}\n'),'finalizationEvidenceSha256':sha(b'{}\n'),'releaseSelectionSha256':sha(b'{}\n'),'coordinatorUnitSha256':sha(b'unit\n'),'supervisorManifestSha256':sha(b'manifest\n'),'rolePolicySha256':sha(b'policy\n'),'handoverSha256':'d'*64,'target':{'path':L.SPOOL_DIRECTORY+'/'+L.MAIN_NAME,'dev':'888','ino':'999'},'identity':{k:self.anchor[k] for k in ('installationId','storeId','generationId','epochId','policyVersion')},'head':self.anchor['genesis']}
        self.write('selection.json',L._canonical(selected))
        self.release_path=self.credentials/'release';self.release_path.write_bytes(b'{}\n');self.release_path.chmod(0o400);os.chown(self.release_path,1000,0)
        self.unit_path=self.root/'unit';self.unit_path.write_bytes(b'unit\n');self.unit_path.chmod(0o644)
        self.release_fd=os.open(self.release_path,os.O_RDONLY);self.unit_fd=os.open(self.unit_path,os.O_RDONLY)
        self.verifier=None
        key = self.credentials / 'posta-intake-main-migration-source-key'
        key.write_bytes(b'k' * 32); key.chmod(0o400); os.chown(key, 1000, 0)
        os.chown(self.directory, 0, self.gid); self.directory.chmod(0o550)
        self.credential_fd = os.open(self.credentials, os.O_RDONLY | os.O_DIRECTORY)
        self.contract = {'main_checkpoint_v2': True, 'migration_anchor': self.anchor, 'credential_directory_fd': self.credential_fd,'selection_fd':self.release_fd,'unit_fd':self.unit_fd,'migration_anchor_sha256':sha(anchor_raw)}
        self.fd = None
        self.patches = [patch.object(L, 'MIGRATION_DIRECTORY', str(self.directory)), patch.object(L.os, 'geteuid', return_value=1000), patch.object(L.os, 'getegid', return_value=self.gid)]
        for item in self.patches: item.start()
        try: self.saved9 = os.dup(9)
        except OSError: self.saved9 = None

    def write(self, name, raw):
        path = self.directory / name
        path.write_bytes(raw); path.chmod(0o444); os.chown(path, 0, self.gid)

    def tearDown(self):
        if self.verifier is not None:self.verifier.close()
        os.close(self.release_fd);os.close(self.unit_fd)
        if self.saved9 is not None:
            os.dup2(self.saved9, 9); os.close(self.saved9)
        else:
            try: os.close(9)
            except OSError: pass
        if self.fd is not None:
            try: os.close(self.fd)
            except OSError: pass
        if 'migration_pins' in self.contract:
            os.close(self.contract['migration_pins'][0])
        os.close(self.credential_fd)
        for item in reversed(self.patches): item.stop()
        self.directory.chmod(0o750); shutil.rmtree(self.root)

    def open(self):
        self.fd = L._open_main_migration_source(self.contract)
        return self.fd

    def verify(self):
        if self.verifier is None:
            self.verifier=R.ReleaseVerifier.__new__(R.ReleaseVerifier);self.verifier.launcher=L;self.verifier._closed=False;self.verifier.manifest={}
            self.verifier.read_protected=lambda path,limit:(self.root_material[path],(1,))
        self.verifier._verify_migration_source(os.getpid(), self.anchor, self.gid,sha(encode(self.anchor)))

    def test_real_readonly_fd_and_supervisor_metadata_agree(self):
        fd = self.open()
        L._revalidate_main_migration_source(self.contract, fd)
        os.dup2(fd, 9)
        self.verify()

    def test_selection_replacement_revokes_pinned_supervisor(self):
        fd=self.open();os.dup2(fd,9);self.verify()
        self.directory.chmod(0o750)
        path=self.directory/'selection.json';raw=path.read_bytes();path.rename(self.directory/'retained-selection.json');self.write('selection.json',raw)
        self.directory.chmod(0o550)
        with self.assertRaises(RuntimeError):self.verifier._recheck_checkpoint_selection()
        with self.assertRaises(RuntimeError):L._revalidate_main_migration_source(self.contract,fd)

    def test_selection_role_or_generation_mismatch_refused(self):
        path=self.directory/'selection.json';value=json.loads(path.read_bytes());value['identity']['generationId']='other'
        self.write('selection.json',L._canonical(value))
        with self.assertRaises(RuntimeError):self.open()

    def test_absent_v3_selection_opens_nothing(self):
        with patch.object(L.os, 'open', side_effect=AssertionError('must not open')):
            self.assertIsNone(L._open_main_migration_source({}))

    def test_replacement_after_open_refused_by_launcher_and_supervisor(self):
        fd = self.open(); os.dup2(fd, 9)
        self.directory.chmod(0o750)
        raw = self.source.read_bytes(); self.source.unlink(); self.write('source.sqlite', raw)
        self.directory.chmod(0o550)
        with self.assertRaises(RuntimeError): L._revalidate_main_migration_source(self.contract, fd)
        with self.assertRaises(RuntimeError): self.verify()

    def test_writable_descriptor_and_missing_fd9_refused(self):
        self.open()
        writable = os.open(self.source, os.O_RDWR)
        try: os.dup2(writable, 9)
        finally: os.close(writable)
        with self.assertRaises(RuntimeError): self.verify()
        os.close(9)
        with self.assertRaises(RuntimeError): self.verify()

    def test_link_hash_drift_refused(self):
        self.write('link.json', b'{}\n')
        with self.assertRaises(RuntimeError): self.open()
        # A missing/altered declared artifact never becomes a V2 fallback.
        self.assertTrue(self.contract['main_checkpoint_v2'])

    def test_historical_key_mode_refused(self):
        (self.credentials / "posta-intake-main-migration-source-key").chmod(0o600)
        with self.assertRaises(RuntimeError): self.open()

    def test_sidecar_and_hardlink_refused(self):
        self.directory.chmod(0o750)
        sidecar = self.directory / 'source.sqlite-wal'; sidecar.write_bytes(b'pending')
        self.directory.chmod(0o550)
        with self.assertRaises(RuntimeError): self.open()
        self.directory.chmod(0o750); sidecar.unlink()
        os.link(self.source, self.directory / 'source-alias')
        self.directory.chmod(0o550)
        with self.assertRaises(RuntimeError): self.open()

if __name__ == '__main__': unittest.main()
