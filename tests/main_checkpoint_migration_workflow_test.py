"""Disposable-root FS workflow + real Node worker; AWS/systemd boundaries fake."""
import base64
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import types
import uuid
import sys
import unittest
from unittest.mock import patch

WORKSPACE=Path(__file__).resolve().parents[1]
def load(name,path):
    spec=importlib.util.spec_from_file_location(name,WORKSPACE/path);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module
C=load('migration_command','scripts/publish-main-checkpoint-migration.py')
P=load('migration_publication','scripts/posta_main_checkpoint_publication.py')
NODE='/usr/local/bin/node'
class Crash(Exception): pass

class Host(C.FixedHost):
    def __init__(self, stop=None, lost=None):
        self.gid=self.uid=1000;self.stop=stop;self.lost=lost
        if os.environ.get("POSTA_ADMIN_WORKFLOW_PACKAGED")=="1":self.release=C.strict(C.read(C.BUNDLE_MANIFEST,0o444))
    def boot(self):return '11111111-1111-4111-8111-111111111111'
    def contained(self):return True  # This test does NOT prove systemd containment.
    def after_phase(self,phase):
        if phase==self.stop: self.stop=None;raise Crash(phase)
    def normal_manifest(self):
        return Path(C.SUPERVISOR,'posta-supervisor-v2-integrity.json').read_bytes()
    def bindings(self):
        names=['source-anchor.json','source-integrity-key','target-plan.json','target-integrity-key','authority-handover.json']
        value={name:C.sha(Path(C.ROOT,name).read_bytes()) for name in names}
        value.update({key:'a'*64 for key in ('releaseSelectionSha256','supervisorManifestSha256','coordinatorUnitSha256','rolePolicySha256')})
        value['supervisorManifestSha256']=C.sha(self.normal_manifest())
        return value
    def worker(self,action):
        path=Path(C.ROOT,'fixture-remote.json');remote=json.loads(path.read_bytes())
        digest=json.loads(Path(C.ROOT,'administrative-authority.json').read_bytes())['handoverSha256']
        if action=='observe-transition':
            value={'observed':remote['state'],'handoverSha256':digest,'admission':False,'send':False}
            if remote['state']=='FINALIZED':
                value['finalization']=json.loads(subprocess.check_output([NODE,'--disable-warning=ExperimentalWarning',str(WORKSPACE/'tests/helpers/main-checkpoint-administrative-worker-fixture.mjs'),'finalization'],env={**os.environ,'POSTA_ADMIN_WORKER_FIXTURE':'1'}))
            return value
        if action in ('close-predecessor','handover','finalize'):
            expected,next_state={'close-predecessor':('PREDECESSOR_ACTIVE','PREDECESSOR_CLOSED'),'handover':('PREDECESSOR_CLOSED','HANDOVER'),'finalize':('HANDOVER','FINALIZED')}[action]
            if remote['state']!=expected: raise RuntimeError('unexpected replay')
            remote['state']=next_state;remote[action]+=1;path.write_text(json.dumps(remote))
            if self.lost==action:self.lost=None;raise OSError('lost fixture response')
            return {'observed':'WRITE_RETURNED','admission':False,'send':False}
        if action=='observe-current':
            if remote['state']!='FINALIZED':raise RuntimeError('not finalized')
            anchor=json.loads(Path(C.ROOT,'anchor.json').read_bytes())
            return {'remoteState':'CONFIRMED','handoverSha256':digest,'head':anchor['genesis'],'admission':False,'send':False}
        if os.environ.get('POSTA_ADMIN_WORKFLOW_PACKAGED')=='1':return C.FixedHost.worker(self,action)
        value=subprocess.run([NODE,'--disable-warning=ExperimentalWarning',str(WORKSPACE/'scripts/main-checkpoint-administrative-worker.mjs'),action],env={**os.environ,'NODE_ENV':'production'},capture_output=True)
        if value.returncode or value.stderr:raise RuntimeError('worker '+action+' '+value.stderr.decode())
        return json.loads(value.stdout)

@unittest.skipUnless(sys.platform=='linux' and os.geteuid()==0 and os.environ.get('POSTA_ADMIN_WORKFLOW_FIXTURE')=='1' and Path('/.dockerenv').exists(),'explicit disposable Linux root fixture only')
class WorkflowTest(unittest.TestCase):
    def setUp(self):
        for path in (C.ROOT,str(Path(C.MAIN).parent)):
            if Path(path).exists():shutil.rmtree(path)
        subprocess.run([NODE,'--disable-warning=ExperimentalWarning',str(WORKSPACE/'tests/helpers/main-checkpoint-administrative-worker-fixture.mjs')],env={**os.environ,'POSTA_ADMIN_WORKER_FIXTURE':'1'},check=True,stdout=subprocess.DEVNULL)
        os.chown(C.ROOT,0,1000);os.chown(C.MAIN,1000,1000)
        Path(C.INTAKE).mkdir(parents=True,mode=0o755,exist_ok=True)
        Path(C.SUPERVISOR).mkdir(parents=True,mode=0o755,exist_ok=True)
        normal=Path(C.SUPERVISOR,'posta-supervisor-v2-integrity.json')
        normal.write_bytes(b'{"protocol":"POSTA_SUPERVISOR_V3_SUCCESSION_V1"}\n');normal.chmod(0o600)
        Path(C.INTAKE,'posta-intake-main-migration-source-key').unlink(missing_ok=True)
        for name,raw,mode in [('posta-intake-main-anchor.json',Path(C.ROOT,'source-anchor.json').read_bytes(),0o400),('posta-intake-main-integrity-key',Path(C.ROOT,'source-integrity-key').read_bytes(),0o400),('posta-intake-main-anchor.sha256',(C.sha(Path(C.ROOT,'source-anchor.json').read_bytes())+'\n').encode(),0o444)]:
            p=Path(C.INTAKE,name);p.write_bytes(raw);p.chmod(mode)
        Path(C.ROOT,'fixture-remote.json').write_text(json.dumps({'state':'PREDECESSOR_ACTIVE','close-predecessor':0,'handover':0,'finalize':0}))
        self.original=Path(C.MAIN).read_bytes()
    def run_flow(self,action,**kwargs):
        host=Host(**kwargs)
        with P.open_fixed_publication(1000) as publication:
            return getattr(C.Workflow(host,publication),action)()
    def assert_selected(self):
        value=json.loads(Path(C.ROOT,'selection.json').read_bytes())
        self.assertEqual(value['protocol'],'POSTA_MAIN_CHECKPOINT_ADMINISTRATIVE_SELECTION_V1')
        self.assertEqual(Path(C.ROOT,'predecessor.sqlite').read_bytes(),self.original)
        self.assertNotEqual(Path(C.MAIN).stat().st_ino,Path(C.ROOT,'predecessor.sqlite').stat().st_ino)
        remote=json.loads(Path(C.ROOT,'fixture-remote.json').read_bytes())
        self.assertEqual((remote['close-predecessor'],remote['handover'],remote['finalize']),(1,1,1))
    def test_real_worker_prepare_select_and_idempotent_reply(self):
        self.assertTrue(self.run_flow('prepare')['prepared'])
        self.assertFalse(Path(C.ROOT,'selection.json').exists())
        self.assertTrue(self.run_flow('prepare')['prepared'])
        self.assertTrue(self.run_flow('select')['selected']);self.assert_selected()
        self.assertTrue(self.run_flow('select')['replayed'])
        with self.assertRaises(RuntimeError):self.run_flow('prepare')
    def test_lost_cas_response_reobserves_without_repeating_mutation(self):
        for action in ('close-predecessor','handover','finalize'):
            if action!='close-predecessor': self.setUp()
            with self.assertRaises(OSError):self.run_flow('prepare',lost=action)
            self.assertFalse(Path(C.ROOT,'prepared-selection.json').exists())
            self.assertTrue(self.run_flow('prepare')['prepared']);self.run_flow('select');self.assert_selected()
    def test_crash_after_each_selection_boundary_resumes_forward(self):
        for phase in ('select-intent','selection-authority-observed','predecessor-retained','target-installed','credential-installed','selected'):
            if phase!='select-intent':self.setUp()
            self.run_flow('prepare')
            with self.assertRaises(Crash):self.run_flow('select',stop=phase)
            self.assertTrue(self.run_flow('select')['selected']);self.assert_selected()
    def test_process_exit_after_durable_boundaries_resumes_without_branch_or_repeat(self):
        for phase in ('close-predecessor-intent','authority-finalized','prepared','predecessor-retained','target-installed','credential-installed','selected'):
            if phase!='close-predecessor-intent':self.setUp()
            action='prepare' if phase in ('close-predecessor-intent','authority-finalized','prepared') else 'select'
            if action=='select':self.run_flow('prepare')
            pid=os.fork()
            if pid==0:
                try:
                    host=Host();host.after_phase=lambda current: os._exit(73) if current==phase else None
                    with P.open_fixed_publication(1000) as publication:getattr(C.Workflow(host,publication),action)()
                except BaseException:os._exit(75)
                os._exit(74)
            _,status=os.waitpid(pid,0);self.assertEqual(os.waitstatus_to_exitcode(status),73,phase)
            self.assertTrue(self.run_flow(action)[{'prepare':'prepared','select':'selected'}[action]])
            if action=='prepare':self.run_flow('select')
            self.assert_selected()
    def test_two_processes_compete_for_same_publication_lock(self):
        ready_read,ready_write=os.pipe();release_read,release_write=os.pipe();pid=os.fork()
        if pid==0:
            os.close(ready_read);os.close(release_write)
            try:
                with P.open_fixed_publication(1000) as publication:
                    os.write(ready_write,b'1');os.read(release_read,1)
                    C.Workflow(Host(),publication).prepare()
            except BaseException:os._exit(77)
            os._exit(0)
        os.close(ready_write);os.close(release_read)
        try:
            self.assertEqual(os.read(ready_read,1),b'1')
            with self.assertRaises((RuntimeError,BlockingIOError)):self.run_flow('prepare')
        finally:
            os.write(release_write,b'1');os.close(release_write);os.close(ready_read)
            _,status=os.waitpid(pid,0)
        self.assertEqual(os.waitstatus_to_exitcode(status),0)
        self.run_flow('select');self.assert_selected()

    def test_fsync_failure_before_and_after_selection_rename_never_reports_success(self):
        for after in (False,True):
            if after:self.setUp()
            self.run_flow('prepare');rename=C.rename_no_replace;fired=[]
            def interrupted(source_dir,source,target_dir,target):
                if target=='selection.json':
                    if after:rename(source_dir,source,target_dir,target)
                    fired.append(True);raise OSError('synthetic fsync failure')
                return rename(source_dir,source,target_dir,target)
            with patch.object(C,'rename_no_replace',interrupted):
                with self.assertRaises(OSError):self.run_flow('select')
            self.assertEqual(fired,[True]);self.assertEqual(Path(C.ROOT,'selection.json').exists(),after)
            self.assertTrue(self.run_flow('select')['selected']);self.assert_selected()
    def test_selected_reply_rechecks_installed_credentials_and_never_accepts_swap(self):
        self.run_flow('prepare');self.run_flow('select')
        key=Path(C.INTAKE,'posta-intake-main-migration-source-key');key.write_bytes(b'x'*32)
        with self.assertRaises(RuntimeError):self.run_flow('select')

    def test_selected_material_pins_real_succession_ledger_and_rejects_replay(self):
        helper=load('preauthorization_material','scripts/posta_main_checkpoint_preauthorization.py')
        ledger=load('preauthorization_ledger','scripts/posta_generation_ledger.py')
        launcher=load('preauthorization_launcher','scripts/posta_intake_coordinator_openat.py')
        runtime={
            'releaseSelectionSha256':('/etc/posta/intake/posta-intake-coordinator-release-selection.json',0o400),
            'supervisorManifestSha256':('/opt/posta-supervisor/lib/posta-supervisor-v2-integrity.json',0o600),
            'coordinatorUnitSha256':('/etc/systemd/system/posta-intake-coordinator.service',0o644),
            'rolePolicySha256':('/opt/posta-supervisor/lib/posta-role-policy-v2.json',0o600)}
        for name,(path,mode)in runtime.items():
            Path(path).parent.mkdir(parents=True,exist_ok=True);Path(path).write_bytes((name+' fixture\n').encode());os.chmod(path,mode)
        original=Host.bindings
        def bindings(host):return {**original(host),**{name:C.sha(Path(path).read_bytes())for name,(path,_)in runtime.items()}}
        with patch.object(Host,'bindings',bindings):self.run_flow('prepare');self.run_flow('select')
        anchor=json.loads(Path(C.ROOT,'anchor.json').read_bytes())
        authority=Path(C.INTAKE,'posta-authority-v2-dispatch-anchor.json');authority.write_text(json.dumps({k:anchor[k]for k in ('installationId','storeId','generationId','epochId')}));authority.chmod(0o400)
        state=Path('/var/lib/posta-supervisor')
        if state.exists():shutil.rmtree(state)
        state.mkdir(mode=0o700);ledger.record_generation(str(uuid.uuid4()),'a'*32)
        dirty=(state/'generation.dirty').read_bytes();before=(Path('/proc/sys/kernel/random/boot_id').read_text().strip(),'b'*32)
        profile=types.SimpleNamespace(ledger=ledger,release_verifier=types.SimpleNamespace(launcher=launcher),verify_chain=lambda:True)
        with patch('pwd.getpwnam',return_value=types.SimpleNamespace(pw_uid=1000,pw_gid=1000)):
            material=helper.SuccessionMaterial(profile,before)
            claim=ledger.claim_succession(material.request_raw,str(uuid.uuid4()),before[1],before[0]);pin=helper.SuccessionPin(claim,material)
            try:
                self.assertTrue(pin.check());self.assertEqual((state/'generation.dirty').read_bytes(),dirty)
                with self.assertRaises(ledger.LedgerUnavailable):ledger.claim_succession(material.request_raw,str(uuid.uuid4()),'c'*32,before[0])
                selected=Path(C.ROOT,'selection.json');raw=selected.read_bytes();selected.rename(Path(C.ROOT,'selection-old.json'));selected.write_bytes(raw);selected.chmod(0o444);os.chown(selected,0,1000)
                with self.assertRaises(RuntimeError):pin.check()
            finally:pin.close()
            self.assertEqual((state/'generation.dirty').read_bytes(),dirty)

    def test_changed_material_and_divergent_remote_never_publish_selection(self):
        self.run_flow('prepare');path=Path(C.ROOT,'seal.json');path.write_bytes(path.read_bytes()+b' ')
        with self.assertRaises(RuntimeError):self.run_flow('select')
        self.assertFalse(Path(C.ROOT,'selection.json').exists());self.assertEqual(Path(C.MAIN).read_bytes(),self.original)
        self.setUp();self.run_flow('prepare');Path(C.ROOT,'fixture-remote.json').write_text(json.dumps({'state':'OTHER','handover':1,'finalize':1}))
        with self.assertRaises(RuntimeError):self.run_flow('select')
        self.assertFalse(Path(C.ROOT,'selection.json').exists());self.assertEqual(Path(C.MAIN).read_bytes(),self.original)

if __name__=='__main__':unittest.main()
