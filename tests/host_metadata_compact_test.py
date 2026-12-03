import copy
import importlib.util
import json
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('compact_inspection', ROOT/'infra/aws/candidates/inspection/host-metadata-compact.py')
M = importlib.util.module_from_spec(spec)
spec.loader.exec_module(M)


def fixture(count=500):
    rows = [{'pid':n+1, 'start_tick':'123456789', 'ppid':1, 'uid':0, 'gid':0,
             'executable_class':'other', 'network_namespace':'4026531993', 'matching_fds':[]} for n in range(count)]
    rows[-1].update(executable_class='node', matching_fds=[{'fd':7,'resource':'database'}])
    report = {'units': {'posta.service': {'value':{'load':'loaded','installed':True,'active':'active','sub':'running','unit_file':'enabled','main_pid':count,'cgroup_reported':True},'reason':None}},
              'containers': {'value':[{'id':'a'*12,'pid':count,'restart_policy':'unless-stopped'}],'reason':None,'unavailable_count':0},
              'processes': {'value':rows,'reason':'partial_proc_visibility','unavailable_observations':2,'unavailable_by_kind':{'descriptor':2}},
              'files': {k:{'value':{'dev':1,'ino':2,'size':100},'reason':None} for k in ('database','wal','shm')},
              'mount': {'value':{'filesystem':'ext4','read_only':False},'reason':None},
              'backup_execution': {'value':{'outcome':'reported_success','exit_status':0},'reason':None},
              'ports': {'value':{'tcp':[80,443],'tcp6':[]},'reason':None},
              'boot_identity': {'value':'b'*36,'reason':None}}
    return {'protocol':'POSTA_HOST_METADATA_REVIEW_V1','checkedAtUnix':1,'ready':False,
            'reports':{'/opt/posta/data/posta.sqlite':report,'/var/lib/posta-intake-coordinator/main.sqlite':copy.deepcopy(report)},
            'publicMaterials':{'selection.json':{'value':{'declared':{'selectionGenesisOnly':{'position':'0'}}},'reason':None}},
            'clock':{'value':{'source':'linux-adjtimex','kernelState':0},'reason':None},
            'currentDatabaseHead':{'value':None,'reason':'database_not_opened'},
            'currentDatabaseSchema':{'value':None,'reason':'database_not_opened'},
            'authenticatedAuthorityHead':{'value':None,'reason':'authority_not_contacted'},'backupRestoreVerified':False}


class CompactTest(unittest.TestCase):
    def test_large_unrelated_process_lists_preserve_decisive_metadata(self):
        raw=fixture(); self.assertGreater(M.byte_size(raw),20000)
        out=M.project(raw);self.assertLess(M.byte_size(out),20000);self.assertFalse(out['ready'])
        self.assertEqual(out['overflowSections'],[])
        for s in out['sections']['processes'].values():
            v=s['value'];self.assertEqual(v['observedRecords'],500);self.assertEqual(v['rows'][0][0],500)
            self.assertEqual(v['rows'][0][-3:],[1,0,0]);self.assertEqual(v['notListedUnrelatedRecords'],499)
            self.assertEqual(v['visibilityReason'],'partial_proc_visibility');self.assertEqual(v['unavailableObservations'],2)
        self.assertEqual(out['sections']['clock']['value'],raw['clock'])
        self.assertEqual(out['sections']['backupMetadata']['value'],raw['reports']['/opt/posta/data/posta.sqlite']['backup_execution'])
        self.assertEqual(out['currentDatabaseHead']['reason'],'database_not_opened')

    def test_relevant_overflow_has_explicit_omission_counts(self):
        raw=fixture(60)
        for report in raw['reports'].values():
            for row in report['processes']['value']:row['matching_fds']=[{'fd':3,'resource':'wal'}]
        out=M.project(raw)
        for s in out['sections']['processes'].values():
            v=s['value'];self.assertEqual(len(v['rows']),12);self.assertEqual(v['omittedRelevantRecords'],48)
            self.assertEqual(v['omittedDatabaseMatchProcesses'],48);self.assertFalse(v['completeHostInventory'])

    def test_one_section_overflow_does_not_discard_others(self):
        raw=fixture();raw['publicMaterials']={'synthetic':'x'*4000};out=M.project(raw)
        self.assertIn('publicSelectionClaims',out['overflowSections'])
        self.assertIsNone(out['sections']['publicSelectionClaims']['value'])
        self.assertIsNotNone(out['sections']['units']['value']);self.assertIsNotNone(out['sections']['clock']['value'])

    def test_shared_change_and_unknown_processes_remain_explicit(self):
        raw=fixture();second=raw['reports']['/var/lib/posta-intake-coordinator/main.sqlite']
        second['units']['posta.service']['value']['main_pid']=999
        second['processes']={'value':None,'reason':'file_identity_changed_during_process_scan'}
        out=M.project(raw);self.assertIn('units',out['sharedMetadataChangedBetweenScans'])
        self.assertEqual(out['sections']['processes']['/var/lib/posta-intake-coordinator/main.sqlite']['value']['visibilityReason'],'file_identity_changed_during_process_scan')

    def test_projection_excludes_unselected_extra_fields(self):
        raw=fixture()
        for report in raw['reports'].values():
            for row in report['processes']['value']:row['unreviewed_field']='DO_NOT_OUTPUT'
        self.assertNotIn('DO_NOT_OUTPUT',json.dumps(M.project(raw)))

if __name__=='__main__':unittest.main()
