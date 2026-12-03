import importlib.util,os,signal,subprocess,sys,time,unittest
from pathlib import Path
spec=importlib.util.spec_from_file_location('entry_review','/workspace/tests/source_p1_entry_test.py')
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
original_command=module.EntryTest.command
original_run=module.EntryTest.run_entry

def command(self,mode='snapshot',scenario='normal'):
    value=original_command(self,mode,scenario)
    if scenario in ('timeout','kill'):
        value=value.replace('--kill-after=0.2s 0.2s','--kill-after=0.2s 240s')
    if scenario=='timeout':
        value=value.replace('  signal.signal(signal.SIGTERM,signal.SIG_IGN)\n','  signal.signal(signal.SIGTERM,signal.SIG_IGN)\n  open('+repr(str(self.path/'ready'))+',\'w\').write(\'ready\')\n')
    return value

def run_entry(self,mode='snapshot',scenario='normal'):
    if scenario!='timeout':return original_run(self,mode,scenario)
    process=subprocess.Popen(['/bin/sh','-c',self.command(mode,scenario)],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
    deadline=time.monotonic()+10
    timeout_pid=None
    try:
        while not (self.path/'ready').exists():
            if process.poll() is not None:raise AssertionError('entry exited before READY')
            if time.monotonic()>=deadline:raise AssertionError('fixture startup did not reach READY')
            time.sleep(.01)
        claim=self.path/'stage'/self.config['packageId']
        self.assertTrue((claim/'00-intent.json').is_file())
        self.assertFalse((claim/'03-complete.json').exists())
        python_pid=int((self.path/'pid').read_text())
        fields=Path('/proc/'+str(python_pid)+'/stat').read_text().rsplit(')',1)[1].split()
        timeout_pid=int(fields[1])
        self.assertEqual(Path('/proc/'+str(timeout_pid)+'/exe').resolve(),Path('/usr/bin/timeout').resolve())
        self.assertFalse(Path('/proc/'+str(python_pid)+'/task/'+str(python_pid)+'/children').read_text().strip())
        os.kill(timeout_pid,signal.SIGALRM)
        out,err=process.communicate(timeout=5)
        self.assertFalse(Path('/proc/'+str(python_pid)).exists())
        self.assertFalse(Path('/proc/'+str(timeout_pid)).exists())
        self.assertNotIn('SECRET',out+err);self.assertNotIn('private@example.invalid',out+err)
        print('READY+intent observed before alarm; timeout and Python reaped.',flush=True)
        return subprocess.CompletedProcess(process.args,process.returncode,out,err)
    finally:
        if process.poll() is None:
            if timeout_pid:
                try:os.kill(timeout_pid,signal.SIGALRM)
                except ProcessLookupError:pass
            try:process.communicate(timeout=3)
            except subprocess.TimeoutExpired:process.kill();process.communicate()

module.EntryTest.command=command
module.EntryTest.run_entry=run_entry
suite=unittest.defaultTestLoader.loadTestsFromTestCase(module.EntryTest)
result=unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(not result.wasSuccessful())
