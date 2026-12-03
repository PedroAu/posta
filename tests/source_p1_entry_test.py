"""Instrumented candidate entry in Linux; only synthetic temp SQLite paths.

Bundle source bytes/hashes stay exact. Fixture inputs substitute historical host
metadata and executable pin; interpreter path/deadline differ for compatibility
and short timeout probes. This does not execute the actual host candidate.
"""
import copy
import importlib.util
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('build',ROOT/'scripts/build-source-p1-package.py')
B=importlib.util.module_from_spec(spec);spec.loader.exec_module(B)

@unittest.skipUnless(sys.platform=='linux' and os.geteuid()==0,'Linux isolated root fixtures')
class EntryTest(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.path=Path(self.tmp.name)
        self.source=self.path/'live.sqlite';self.conn=sqlite3.connect(self.source)
        self.conn.execute('PRAGMA journal_mode=WAL');self.conn.execute('PRAGMA wal_autocheckpoint=0')
        self.conn.execute('CREATE TABLE contacts(value TEXT)');self.conn.execute('INSERT INTO contacts VALUES(?)',('SECRET private@example.invalid',));self.conn.commit()
        self.files=B.build();self.config=json.loads(self.files[B.OUT+'config.json'])
        self.config.update(source=str(self.source),stagingParent=str(self.path/'stage'),minFreeBytes=0)
        self.metadata=json.loads((ROOT/B.P0).read_bytes());self.metadata['runtimes']['python']['executableSha256']['value']=hashlib.sha256(Path(sys.executable).read_bytes()).hexdigest();self.metadata.update(containerIdentityStable=None,containers={'value':None,'reason':'not_reobserved_in_p1'})
    def tearDown(self):
        self.conn.close();self.tmp.cleanup()
    def command(self,mode='snapshot',scenario='normal'):
        doc=json.loads(self.files[B.OUT+mode+'.document.json']);command=doc['mainSteps'][0]['inputs']['runCommand'][0]
        command=command.replace('/usr/bin/python3 -I -B -',sys.executable+' -I -B -')
        input_override=" data=json.loads(raw); mods=[]\n data['config']="+repr(self.config)+"\n data['expected']['runtimes']['python']['executableSha256']['value']=hashlib.sha256(open(sys.executable,'rb').read()).hexdigest()"
        command=command.replace(' data=json.loads(raw); mods=[]',input_override)
        line=" report=mods[3]."+('execute' if mode=='snapshot' else 'reconcile')
        extra=" mods[3].collect_local_metadata=lambda *args: "+repr(self.metadata)+'\n'
        # Audit observes the full imported production bundle and all P1 phases;
        # intentional attempts are refused before they can launch anything.
        extra+=" import os,signal,time\n"
        if scenario=='forbidden':
            extra+=" import subprocess\n subprocess.Popen(['/bin/true'])\n"
        if scenario in ('timeout','kill'):
            extra+=" def held(*args,**kwargs):\n  open("+repr(str(self.path/'pid'))+",'w').write(str(os.getpid()))\n  assert not open('/proc/self/task/'+str(os.getpid())+'/children').read().strip()\n"
            if scenario=='kill':extra+="  os.kill(os.getpid(),signal.SIGKILL)\n"
            else:extra+="  signal.signal(signal.SIGTERM,signal.SIG_IGN)\n  while True: time.sleep(0.05)\n"
            extra+=" mods[2].diagnostic_snapshot=held\n"
            command=command.replace('--kill-after=5s 240s','--kill-after=0.2s 0.2s')
        # Run the real local-observation function under the hook on a safe
        # nonexistent source in this container: no Docker/systemctl subprocess.
        if scenario=='observation_error':
            extra=" import os\n mods[1].safe_source_paths=lambda: ({'value':None,'reason':'fixture_absent'}, {})\n"
        command=command.replace(line,extra+line)
        return command
    def run_entry(self,mode='snapshot',scenario='normal'):
        result=subprocess.run(['/bin/sh','-c',self.command(mode,scenario)],capture_output=True,text=True,timeout=15)
        self.assertNotIn('SECRET',result.stdout+result.stderr);self.assertNotIn('private@example.invalid',result.stdout+result.stderr)
        return result
    def test_generated_bundle_snapshot_restore_reconcile_with_no_python_children(self):
        result=self.run_entry();self.assertEqual(result.returncode,0,result.stderr)
        report=json.loads(result.stdout);self.assertTrue(report['diagnosticComplete']);self.assertEqual(report['limits']['subprocessesLaunched'],0)
        reconciled=self.run_entry('reconcile');self.assertEqual(reconciled.returncode,0,reconciled.stderr);self.assertEqual(json.loads(reconciled.stdout),report)
        retry=self.run_entry();self.assertNotEqual(retry.returncode,0);self.assertFalse(json.loads(retry.stdout)['diagnosticComplete'])
    def test_process_launch_refused_before_claim_and_real_observation_error_has_no_children(self):
        for scenario in ('forbidden','observation_error'):
            result=self.run_entry(scenario=scenario);self.assertNotEqual(result.returncode,0)
            self.assertFalse(json.loads(result.stdout)['migrationSourceEligible'])
            self.assertFalse((self.path/'stage').exists())
    def test_external_term_then_kill_retains_uncertain_claim_and_no_python_descendants(self):
        result=self.run_entry(scenario='timeout');self.assertNotEqual(result.returncode,0)
        self.assertFalse(json.loads(result.stdout)['diagnosticComplete'])
        pid=int((self.path/'pid').read_text());self.assertFalse(Path('/proc/'+str(pid)).exists())
        claim=self.path/'stage'/self.config['packageId'];self.assertTrue((claim/'00-intent.json').is_file());self.assertFalse((claim/'03-complete.json').exists())
        self.assertNotEqual(self.run_entry().returncode,0)
        self.assertNotEqual(self.run_entry('reconcile').returncode,0)
    def test_python_sigkill_leaves_claim_and_no_subprocess_to_outlive_it(self):
        result=self.run_entry(scenario='kill');self.assertNotEqual(result.returncode,0)
        pid=int((self.path/'pid').read_text());self.assertFalse(Path('/proc/'+str(pid)).exists())
        self.assertFalse(json.loads(result.stdout)['diagnosticComplete']);self.assertNotEqual(self.run_entry().returncode,0)
