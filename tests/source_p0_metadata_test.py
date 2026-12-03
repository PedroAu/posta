"""Synthetic-only tests: no Docker, systemd, /proc, SQLite DB or AWS calls."""
import importlib.util
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
from unittest import TestCase
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('source_p0', ROOT/'infra/aws/candidates/source-p0/collector.py')
M = importlib.util.module_from_spec(spec)
spec.loader.exec_module(M)


def container_json(role, suffix, pid):
    return json.dumps({'id': suffix*64, 'imageId': 'sha256:'+'a'*64,
        'imageRef': 'posta/app:v1' if role == 'app' else 'caddy:2',
        'pid': pid, 'startedAt': '2026-12-03T00:00:00Z', 'status': 'running',
        'restart': 'unless-stopped', 'project': 'aws', 'service': role,
        'workingDir': '/opt/posta/app/infra/aws',
        'mounts': ([{'Type':'bind','Source':'/opt/posta/data','Destination':'/app/data','RW':True}]
                   if role == 'app' else []) +
                  [{'Type':'bind','Source':'/private/unrelated-secret','Destination':'/run/secret','RW':False}]})


def unit_text():
    values = {name:'' for name in M.PROPERTIES}
    values.update(LoadState='loaded', ActiveState='active', SubState='running', MainPID='0',
                  ControlGroup='/system.slice/posta.service',
                  FragmentPath='/etc/systemd/system/posta.service', Restart='no', NeedDaemonReload='no',
                  Requires='docker.service', After='docker.service')
    return '\n'.join(f'{key}={value}' for key,value in values.items())+'\n'


class FakeInventory:
    PROCESS_SCAN_SECONDS = 15

    def __init__(self):
        self.calls=[]

    def query(self, argv, *, timeout, output_limit):
        self.calls.append(tuple(argv))
        if argv[:3] == list(M.DOCKER):
            if argv[3] == 'ps':
                role = 'app' if 'label=com.docker.compose.service=app' in argv else 'caddy'
                return {'value': ('1' if role == 'app' else '2')*64+'\n', 'reason':None}
            if argv[3] == 'inspect':
                role = 'app' if argv[-1] == '1'*64 else 'caddy'
                record=json.loads(container_json(role, '1' if role=='app' else '2', 100 if role=='app' else 200))
                if argv[-2] == M.MOUNT_FORMAT:
                    selected=[x for x in record['mounts'] if x['Source']=='/opt/posta/data' or x['Destination']=='/app/data']
                    return {'value':'\n'.join(json.dumps(x) for x in selected), 'reason':None}
                record.pop('mounts')
                return {'value':json.dumps(record), 'reason':None}
            if argv[3] == 'version':
                return {'value':'27.0.3|27.0.3\n','reason':None}
        if argv[0] == '/usr/bin/systemctl':
            requested=argv[-2].removeprefix('--property=').split(',')
            rows={line.split('=',1)[0]:line for line in unit_text().splitlines()}
            return {'value':'\n'.join(rows[name] for name in requested)+'\n', 'reason':None}
        raise AssertionError('unexpected command: '+repr(argv))

    def process_inventory(self, proc_root, identities):
        assert proc_root == '/proc' and identities == {'database':(1,2)}
        rows=[{'pid':100,'start_tick':'10','ppid':1,'uid':0,'gid':0,
               'executable_class':'docker','network_namespace':'123','matching_fds':[]},
              {'pid':101,'start_tick':'11','ppid':100,'uid':1000,'gid':1000,
               'executable_class':'node','network_namespace':'456',
               'matching_fds':[{'fd':7,'resource':'database'}]},
              {'pid':200,'start_tick':'20','ppid':1,'uid':0,'gid':0,
               'executable_class':'caddy','network_namespace':'789','matching_fds':[]},
              {'pid':300,'start_tick':'30','ppid':1,'uid':0,'gid':0,
               'executable_class':'other','network_namespace':'999','matching_fds':[],
               'unreviewed_secret':'DO_NOT_OUTPUT'}]
        return {'value':rows,'reason':'partial_proc_visibility',
                'unavailable_observations':1,'unavailable_by_kind':{'executable':1}}

    def boot_identity(self, proc_root):
        assert proc_root == '/proc'
        return {'value':'e6e758f5-90e9-46b0-a36b-c7289ff20008','reason':None}


class P0Test(TestCase):
    def test_stdout_budget_includes_lf_and_shell_exits_nonzero(self):
        document=json.loads((ROOT/'infra/aws/candidates/source-p0/document.json').read_text())
        shell=document['mainSteps'][0]['inputs']['runCommand'][0]
        fixed='if /usr/bin/timeout --signal=TERM --kill-after=5s 220s /usr/bin/python3 -I -B -'
        self.assertIn(fixed,shell)
        shell=shell.replace(fixed,'if '+shlex.quote(sys.executable)+' -I -B -')
        self.assertIn('result=mods[1].collect(mods[0])',shell)
        empty_size=len(M.render_stdout({'pad':''}).encode())
        for total in (19999,20000,20001):
            with self.subTest(stdout_bytes_with_lf=total):
                length=total-empty_size
                self.assertGreaterEqual(length,0)
                if total<=M.MAX_STDOUT:
                    self.assertEqual(len(M.render_stdout({'pad':'x'*length}).encode()),total)
                else:
                    with self.assertRaisesRegex(ValueError,'report_exceeds_ssm_budget'):
                        M.render_stdout({'pad':'x'*length})
                candidate=shell.replace('result=mods[1].collect(mods[0])',
                                        "result={'pad':'x'*"+str(length)+'}')
                run=subprocess.run(['/bin/sh'],input=candidate.encode(),capture_output=True,check=False)
                if total<=M.MAX_STDOUT:
                    self.assertEqual(run.returncode,0,run.stderr.decode())
                    self.assertEqual(len(run.stdout),total)
                    self.assertTrue(run.stdout.endswith(b'\n'))
                else:
                    self.assertNotEqual(run.returncode,0)
                    self.assertIn(b'"ready":false',run.stdout)
                    self.assertIn(b'"error":"report_exceeds_ssm_budget"',run.stdout)

    def test_nofollow_source_path_fixture_reads_metadata_only(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as temporary:
            directory=Path(temporary)/'data'
            directory.mkdir()
            (directory/'posta.sqlite').write_bytes(b'fixture metadata only')
            (directory/'target').write_bytes(b'not a wal')
            (directory/'posta.sqlite-wal').symlink_to('target')
            report, identities=M.safe_source_paths(str(directory))
            self.assertIsNone(report['reason'])
            self.assertEqual(report['value']['files']['database']['value']['size'],21)
            self.assertEqual(report['value']['files']['wal']['reason'],'not_single_link_regular_file')
            self.assertEqual(report['value']['files']['shm']['reason'],'not_observed')
            self.assertEqual(identities['database'][0],os.stat(directory/'posta.sqlite').st_dev)
            alias=Path(temporary)/'alias'
            alias.symlink_to(directory,target_is_directory=True)
            self.assertEqual(M.safe_source_paths(str(alias))[0]['reason'],'ancestor_symlink_or_unavailable')
            (directory/'selection.json').write_bytes(b'public fixture')
            (directory/'migration-plan.json').symlink_to('target')
            public=M.safe_public_paths(str(directory))
            self.assertIsNone(public['value']['selection.json']['reason'])
            self.assertEqual(public['value']['rebuild-evidence.json']['reason'],'not_observed')
            self.assertEqual(public['value']['migration-plan.json']['reason'],'not_single_link_regular_file')
            staging=M.safe_staging_parent(str(directory))
            self.assertIsNone(staging['reason'])
            self.assertGreaterEqual(staging['value']['freeBytes'],0)
            self.assertEqual(staging['value']['proposedRoot']['reason'],'not_observed')

    def test_fixed_collector_filters_mounts_and_processes(self):
        inventory=FakeInventory()
        source={'value':{'chain':{'/':{'dev':1,'ino':1}},
                         'files':{'database':{'value':{'dev':1,'ino':2,'size':100},'reason':None}},
                         'freeBytes':10**9},'reason':None}
        with patch.object(M,'safe_source_paths',side_effect=[(source,{'database':(1,2)}),(source,{'database':(1,2)})]),\
             patch.object(M,'safe_public_paths',return_value={'value':{name:{'value':None,'reason':'not_observed'} for name in M.PUBLIC_FILES},'reason':None}),\
             patch.object(M,'safe_staging_parent',return_value={'value':{'freeBytes':10**9},'reason':None}),\
             patch.object(M,'mount_identity',return_value={'value':{'mountId':1,'filesystem':'xfs'},'reason':None}),\
             patch.object(M,'process_extras',return_value={'executableObservation':'observed','namespaceIds':{},'cgroupSha256':None}),\
             patch.object(M,'runtime_versions',return_value={'python':{'version':'3.11'},'node':{'version':{'value':None,'reason':'not_observed'}}}):
            report=M.collect(inventory)
        self.assertLess(len(json.dumps(report,separators=(',',':')).encode()),20000)
        self.assertFalse(report['ready']);self.assertFalse(report['p1ScopeClosed'])
        self.assertEqual(report['containers']['app']['value']['id'],'1'*64)
        self.assertEqual(len(report['containers']['app']['value']['databaseMounts']),1)
        self.assertEqual([r['pid'] for r in report['processes']['rows']],[101,100,200])
        self.assertEqual(report['processes']['rows'][0]['databaseFdCounts']['database'],1)
        self.assertEqual(len(report['units']),19)
        self.assertEqual(tuple(report['publicSelectionPaths']['value']),M.PUBLIC_FILES)
        self.assertEqual(report['stagingParent']['value']['freeBytes'],10**9)
        self.assertIsNone(report['units']['posta-backup.timer']['value']['pid'])
        self.assertEqual(report['dockerVersion']['value']['server'],'27.0.3')
        output=json.dumps(report)
        self.assertNotIn('DO_NOT_OUTPUT',output)
        self.assertNotIn('unrelated-secret',output)
        self.assertNotIn('/run/secret',output)
        self.assertTrue(all('/usr/bin/docker' in call or '/usr/bin/systemctl' in call for call in inventory.calls))
        self.assertFalse(any('exec' in call or 'stop' in call or 'update' in call for call in inventory.calls))
        self.assertFalse(any('{{json .Mounts}}' in call for call in inventory.calls))

    def test_docker_rejects_ambiguous_or_mismatched_identity(self):
        raw=container_json('app','1',100)
        self.assertIsNone(M.parse_container(raw,'app','1'*64)['reason'])
        self.assertEqual(M.parse_container(raw,'caddy','1'*64)['reason'],'inspect_invalid')
        self.assertEqual(M.parse_container(raw,'app','2'*64)['reason'],'inspect_invalid')
        inventory=FakeInventory()
        def ambiguous(argv, **_):return {'value':'1'*64+'\n'+'2'*64+'\n','reason':None}
        inventory.query=ambiguous
        self.assertEqual(M.container(inventory,'app')['reason'],'full_container_id_not_unique')

    def test_units_reject_unfiltered_dependency_and_path(self):
        self.assertIsNone(M.parse_unit(unit_text())['reason'])
        self.assertEqual(M.parse_unit(unit_text().replace('Requires=docker.service',
                     'Requires=docker.service secret=value'))['reason'],'unit_dependency_limit_or_invalid')
        self.assertEqual(M.parse_unit(unit_text().replace('FragmentPath=/etc/systemd/system/posta.service',
                     'FragmentPath=/private/secret file'))['reason'],'unit_response_invalid')

    def test_process_omissions_are_explicit(self):
        rows=[{'pid':i+1,'start_tick':'1','ppid':0,'uid':0,'gid':0,
               'executable_class':'other','network_namespace':None,
               'matching_fds':[{'fd':1,'resource':'wal'}]} for i in range(30)]
        result=M.selected_processes(None,{'value':rows,'reason':None},set())
        self.assertEqual(len(result['rows']),24)
        self.assertEqual(result['omittedRelevantRecords'],6)
        self.assertEqual(result['omittedDatabaseMatchRecords'],6)
        self.assertFalse(result['completeHostInventory'])

    def test_global_budget_fails_closed(self):
        inventory=FakeInventory()
        source={'value':{'chain':{},'files':{},'freeBytes':10**9},'reason':None}
        with patch.object(M,'safe_source_paths',side_effect=[(source,{'database':(1,2)}),(source,{'database':(1,2)})]),\
             patch.object(M,'safe_public_paths',return_value={'value':{},'reason':None}),\
             patch.object(M,'safe_staging_parent',return_value={'value':{'freeBytes':10**9},'reason':None}),\
             patch.object(M,'mount_identity',return_value={'value':{},'reason':None}),\
             patch.object(M,'process_extras',return_value={}),\
             patch.object(M,'runtime_versions',return_value={'value':'x'*21000}):
            with self.assertRaisesRegex(ValueError,'report_exceeds_ssm_budget'):
                M.collect(inventory)
