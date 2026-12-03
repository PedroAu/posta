"""Synthetic files only. Never execute the embedded SSM commands or touch AWS."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

ROOT=Path(__file__).resolve().parents[1]

def load(name,path):
    spec=importlib.util.spec_from_file_location(name,ROOT/path)
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module

M=load('envelope','scripts/posta_source_p1_envelope.py')
CORE=load('core','scripts/diagnostic_sqlite_snapshot.py')
BUILD=load('builder','scripts/build-source-p1-package.py')
EXPECTED=json.loads((ROOT/BUILD.P0).read_bytes())
LOCAL=copy.deepcopy(EXPECTED)
LOCAL.update(containerIdentityStable=None,containers={'value':None,'reason':'not_reobserved_in_p1'})

class PackageTest(unittest.TestCase):
    def test_deterministic_package_pins_and_requests(self):
        files=BUILD.build();self.assertEqual(files,BUILD.build())
        manifest=json.loads(files[BUILD.OUT+'manifest.json'])
        self.assertFalse(manifest['executionReady']);self.assertFalse(manifest['migrationSourceEligible'])
        self.assertTrue(manifest['iamHistoricalProjection']['historicalProjectionFits'])
        self.assertLessEqual(manifest['iamHistoricalProjection']['candidateAdditionalCharacters'],1657)
        for path,sha in manifest['fileHashes'].items():
            self.assertEqual(BUILD.sha(files[path].encode()),sha)
        for mode in ('snapshot','reconcile'):
            doc=json.loads(files[BUILD.OUT+mode+'.document.json']);self.assertEqual(doc['parameters'],{})
            req=json.loads(files[BUILD.OUT+mode+'.request.candidate.json']);self.assertEqual(req['InstanceIds'],[BUILD.INSTANCE]);self.assertEqual(req['DocumentVersion'],'1')
            self.assertEqual(req['DocumentHash'],manifest['documents'][mode]['documentSha256'])
            self.assertLess(len(files[BUILD.OUT+mode+'.document.json'].encode()),65536)
            command=doc['mainSteps'][0]['inputs']['runCommand'][0]
            code=command.split("<<'POSTA_SOURCE_P1_FIXED'\n")[1].split('\nPOSTA_SOURCE_P1_FIXED')[0]
            compile(code,'candidate','exec')
            self.assertIn('resource.RLIMIT_FSIZE',code);self.assertIn('240s',command)
            self.assertIn('mods[3].'+('execute' if mode=='snapshot' else 'reconcile'),code)
        actions=[]
        for label in ('runner','publisher'):
            policy=json.loads(files[BUILD.OUT+label+'-policy.json'])
            for row in policy['Statement']:
                actions.extend([row['Action']] if isinstance(row['Action'],str) else row['Action'])
        self.assertEqual(set(actions),{'ssm:SendCommand','ssm:CreateDocument','ssm:GetDocument','ssm:DescribeDocument','ssm:GetCommandInvocation','ssm:ListCommandInvocations','ssm:ListCommands'})

    def test_scope_preserves_explicit_unknowns_and_rejects_drift(self):
        config=json.loads(BUILD.build()[BUILD.OUT+'config.json'])
        self.assertEqual(len(M.validate_scope(LOCAL,EXPECTED,config)),64)
        for mutate in (
            lambda x:x['bootIdentity'].update(value='changed'),
            lambda x:x['sourcePaths']['value']['files']['database']['value'].update(ino=0),
            lambda x:x['sourcePaths']['value']['files']['wal']['value'].update(size=16777217),
            lambda x:x['runtimes']['node']['version'].update(value='assumed'),
            lambda x:x['sourcePaths']['value'].update(freeBytes=1024),
            lambda x:x['mount']['value'].update(mountId=0),
        ):
            changed=copy.deepcopy(LOCAL);mutate(changed)
            with self.assertRaises(M.Unavailable):M.validate_scope(changed,EXPECTED,config)
        changed=copy.deepcopy(LOCAL);changed['sourcePaths']['value']['files']['wal']['value']['mtimeNs']+=1
        self.assertEqual(len(M.validate_scope(changed,EXPECTED,config)),64)

@unittest.skipUnless(os.geteuid()==0,'private root-owned envelope tested in isolated Linux container')
class EnvelopeTest(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.path=Path(self.tmp.name).resolve()
        self.source=self.path/'live.sqlite';self.conn=sqlite3.connect(self.source)
        self.conn.execute('PRAGMA journal_mode=WAL');self.conn.execute('PRAGMA wal_autocheckpoint=0')
        self.conn.execute('CREATE TABLE private_contact(value TEXT)');self.conn.execute('INSERT INTO private_contact VALUES(?)',('secret@example.invalid token SECRET',));self.conn.commit()
        self.config=json.loads(BUILD.build()[BUILD.OUT+'config.json'])
        self.config.update(source=str(self.source),stagingParent=str(self.path/'private-stage'),minFreeBytes=0)
        self.collector=SimpleNamespace(collect=lambda _:copy.deepcopy(EXPECTED))
        self.inventory=SimpleNamespace(query=None)
        self.post=copy.deepcopy(LOCAL)
        self.post_patch=mock.patch.object(M,'collect_local_metadata',return_value=self.post)
        self.post_mock=self.post_patch.start()
        self.core=SimpleNamespace(diagnostic_snapshot=mock.Mock(wraps=CORE.diagnostic_snapshot))
    def tearDown(self):
        self.post_patch.stop();self.conn.close();self.tmp.cleanup()
    def run_candidate(self):
        return M.execute(self.core,self.collector,self.inventory,EXPECTED,self.config)
    def test_wal_only_once_restore_reconcile_and_sanitized_output(self):
        immutable=sqlite3.connect(self.source.as_uri()+'?immutable=1',uri=True)
        try:
            with self.assertRaises(sqlite3.OperationalError):immutable.execute('SELECT * FROM private_contact')
        finally:immutable.close()
        report=self.run_candidate();output=M.render(report)
        self.assertNotIn('secret@example.invalid',output);self.assertNotIn('private_contact',output);self.assertNotIn('SECRET',output)
        self.assertTrue(report['diagnosticComplete']);self.assertFalse(report['migrationSourceEligible']);self.assertFalse(report['limits']['pathABAExcluded'])
        with mock.patch.object(sqlite3,'connect',side_effect=AssertionError('no SQLite during reconcile')):
            self.assertEqual(M.reconcile(self.config),report)
        self.assertEqual(self.core.diagnostic_snapshot.call_count,1)
        with self.assertRaises(FileExistsError):self.run_candidate()
        self.assertEqual(self.core.diagnostic_snapshot.call_count,1)
        restored=Path(self.config['stagingParent'])/self.config['packageId']/'restore/restore.sqlite'
        db=sqlite3.connect(restored.as_uri()+'?mode=ro&immutable=1',uri=True)
        try:self.assertEqual(db.execute('SELECT value FROM private_contact').fetchone()[0],'secret@example.invalid token SECRET')
        finally:db.close()
        self.assertEqual(restored.stat().st_mode&0o777,0o444)
    def test_interrupted_attempt_remains_claimed_without_second_backup(self):
        self.core.diagnostic_snapshot.side_effect=RuntimeError('private data must not escape envelope')
        with self.assertRaises(RuntimeError):self.run_candidate()
        with self.assertRaises(M.Unavailable):M.reconcile(self.config)
        with self.assertRaises(FileExistsError):self.run_candidate()
        self.assertEqual(self.core.diagnostic_snapshot.call_count,1)
    def test_completion_lost_before_stdout_is_reconcilable_not_reexecuted(self):
        report=self.run_candidate()
        self.assertEqual(M.reconcile(self.config),report)
        with self.assertRaises(FileExistsError):self.run_candidate()
        self.assertEqual(self.core.diagnostic_snapshot.call_count,1)
    def test_claim_symlink_and_existing_empty_claim_never_open_source(self):
        parent=Path(self.config['stagingParent']);parent.mkdir(mode=0o700)
        claim=parent/self.config['packageId'];claim.symlink_to(self.path,target_is_directory=True)
        with self.assertRaises(FileExistsError):self.run_candidate()
        claim.unlink();claim.mkdir(mode=0o700)
        with self.assertRaises(FileExistsError):self.run_candidate()
        self.assertEqual(self.core.diagnostic_snapshot.call_count,0)
    def test_restore_or_journal_drift_refuses_and_output_allowlist_rejects_extra(self):
        report=self.run_candidate();M.validate_report(report)
        changed=copy.deepcopy(report);changed['contact']='secret@example.invalid'
        with self.assertRaises(M.Unavailable):M.render(changed)
        changed=copy.deepcopy(report);changed['snapshot']['classification']='secret@example.invalid'
        with self.assertRaises(M.Unavailable):M.render(changed)
        restored=Path(self.config['stagingParent'])/self.config['packageId']/'restore/restore.sqlite'
        restored.chmod(0o600);restored.write_bytes(b'changed');restored.chmod(0o444)
        with self.assertRaises(M.Unavailable):M.reconcile(self.config)
    def test_failed_restore_preserves_snapshot_and_refuses_retry(self):
        with mock.patch.object(M,'restore_copy',side_effect=OSError('disk full')):
            with self.assertRaises(OSError):self.run_candidate()
        with self.assertRaises(M.Unavailable):M.reconcile(self.config)
        with self.assertRaises(FileExistsError):self.run_candidate()
        self.assertEqual(self.core.diagnostic_snapshot.call_count,1)
    def test_postflight_change_does_not_publish_envelope_completion(self):
        changed=copy.deepcopy(self.post);changed['bootIdentity']['value']='changed'
        self.post_mock.side_effect=[copy.deepcopy(LOCAL),changed]
        with self.assertRaises(M.Unavailable):self.run_candidate()
        self.assertFalse((Path(self.config['stagingParent'])/self.config['packageId']/'03-complete.json').exists())
        with self.assertRaises(M.Unavailable):M.reconcile(self.config)
