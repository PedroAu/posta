import importlib.util
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / 'scripts'
if not SCRIPTS.exists():
    SCRIPTS = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('certificate_pair', SCRIPTS / 'posta_supervisor_sns_certificate_pair.py')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
REAL_OWNER = m.SupervisorCertificatePair._owner


def starttime(pid):
    return Path(f'/proc/{pid}/stat').read_text().rsplit(')',1)[1].split()[19]


@unittest.skipUnless(sys.platform == 'linux' and os.geteuid() == 0, 'Linux root socket/pidfd fixture')
class CertificatePairTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.directory = self.tmp.name + '/run'
        os.mkdir(self.directory, 0o755)
        self.before = (Path('/proc/sys/kernel/random/boot_id').read_text().strip(), 'a' * 32)
        self.stop = threading.Event()
        self.pin = types.SimpleNamespace(check=lambda: True)
        self.profile = types.SimpleNamespace(certificate_policy_version=8, certificate_verifier=types.SimpleNamespace(verify_certificate_process=lambda *_args, **_kw: True))
        self.bootstrap = types.SimpleNamespace(identity=lambda: self.before, inspect_allowlisted_generation=lambda *_args, **_kw: [])
        self.children = {}
        self.patches = [patch.object(m, 'DIRECTORY', self.directory), patch.object(m, 'SOCKET', self.directory + '/sns-certificate-pair.sock'),
                        patch.object(m.grp, 'getgrnam', return_value=types.SimpleNamespace(gr_gid=0)), patch.object(m.SupervisorCertificatePair, '_owner', self.owner)]
        for value in self.patches:value.start()
        self.server = m.SupervisorCertificatePair(bootstrap=self.bootstrap, profile=self.profile,
                     generation='00000000-0000-4000-8000-000000000001', before=self.before, pin=self.pin, stop=self.stop)

    def tearDown(self):
        self.server.close()
        for child in self.children.values():
            if child.poll() is None:child.kill()
            child.communicate()
        for value in reversed(self.patches):value.stop()
        self.tmp.cleanup()

    def owner(self, role, peer, *, starting=False):
        child = self.children.get(role)
        if child is None or child.pid != peer[0] or peer[1:] != (0,0):
            raise RuntimeError('fixture peer mismatch')
        # Unit/cgroup/release are fixture seams, NOT a production authentication
        # claim. PID, credentials, starttime, pidfd and FD inode are real Linux.
        return peer[0], starttime(peer[0]), ('b' if role=='coordinator' else 'c')*32, '/fixture/'+role, 0, 0, 'd'*64

    def spawn(self, role):
        program = r'''
import importlib.util,os,sys,types,time
from pathlib import Path
spec=importlib.util.spec_from_file_location('peer',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
m.DIRECTORY=sys.argv[2];m.grp.getgrnam=lambda _:types.SimpleNamespace(gr_gid=0)
pid=int(sys.argv[3]);inv='a'*32
start=Path(f'/proc/{pid}/stat').read_text().rsplit(')',1)[1].split()[19]
base=types.SimpleNamespace(_open_absolute_directory=lambda path,*_:os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW),_scope_supervisor_identity=lambda:(pid,inv,start,'/fixture/supervisor'),_identity=lambda x:(x.st_dev,x.st_ino,x.st_mode,x.st_uid,x.st_gid))
role=sys.argv[4];os.environ['INVOCATION_ID']=('b' if role=='coordinator' else 'c')*32
fd,session=m.acquire_certificate_descriptor(base,role,'d'*64)
assert set(session)=={'localGeneration','bootId','supervisorInvocationId'} and session['supervisorInvocationId']==inv
print('ready',flush=True)
command=sys.stdin.read(1)
if command=='x':
 os.close(fd);print('closed',flush=True);sys.stdin.read(1)
'''
        self.children[role] = subprocess.Popen([sys.executable,'-B','-c',program,str(SCRIPTS/'posta_sns_certificate_pair_peer.py'),self.directory,str(os.getpid()),role],
                             stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)

    def establish(self):
        self.spawn('coordinator');self.spawn('certificate')
        deadline = time.monotonic()+5
        while not self.server.established and time.monotonic()<deadline:
            self.server.poll(converged=False);time.sleep(0.005)
        self.assertTrue(self.server.established)
        for child in self.children.values():
            self.assertTrue(select.select([child.stdout],[],[],2)[0])
            self.assertEqual(child.stdout.readline().strip(),'ready')
        self.server.poll(converged=True)

    def test_real_socketpair_rights_and_pidfd_inodes_are_held(self):
        self.establish()
        left=self.server.roles['coordinator']['data_identity'];right=self.server.roles['certificate']['data_identity']
        self.assertNotEqual(left,right)
        self.assertEqual(len(self.server.roles),2)
        self.assertEqual(len(self.server.controls),0)
        self.assertTrue(all(record['acked'] for record in self.server.roles.values()))

    def test_missing_certificate_fd_revokes_both_endpoints(self):
        self.establish()
        child=self.children['certificate'];child.stdin.write('x');child.stdin.flush()
        self.assertTrue(select.select([child.stdout],[],[],2)[0]);self.assertEqual(child.stdout.readline().strip(),'closed')
        with self.assertRaises(OSError):self.server.poll(converged=True)
        self.assertTrue(self.server.closed)
        self.assertTrue(all(value.fileno()==-1 for value in self.server.pair))

    def test_peer_exit_revokes_generation_pair(self):
        self.establish()
        self.children['coordinator'].kill();self.children['coordinator'].wait()
        with self.assertRaises((OSError,RuntimeError)):self.server.poll(converged=True)
        self.assertTrue(self.server.closed)

    def test_pin_loss_and_stop_refuse_before_transfer(self):
        self.pin.check=lambda:False
        with self.assertRaises(RuntimeError):self.server.poll(converged=False)
        self.assertTrue(self.server.closed);self.assertIsNone(self.server.pair)

    def test_wrong_or_recovery_profile_cannot_open_listener(self):
        for profile in [types.SimpleNamespace(),types.SimpleNamespace(certificate_policy_version=7),
                        types.SimpleNamespace(certificate_policy_version=8,recovery_request_bytes=b'x')]:
            with self.assertRaises(RuntimeError):m.SupervisorCertificatePair(bootstrap=self.bootstrap,profile=profile,
                generation='00000000-0000-4000-8000-000000000001',before=self.before,pin=self.pin,stop=self.stop)

    def test_owner_checks_root_spoof_unit_invocation_release_and_starting_verifier(self):
        pid=os.getpid()
        props=dict(MainPID=str(pid),InvocationID='b'*32,ControlGroup='/system.slice/system-posta.slice/posta-intake-coordinator.service',ActiveState='activating',Restart='no')
        verifier=types.SimpleNamespace(_proc_status_ids=lambda _: (1000,1000),_proc_stat=lambda _: (pid,'123'),
            verify_starting_process=lambda *_args,**_kw:True,_selection={'value':{'manifestSha256':'d'*64}})
        self.profile.release_verifier=verifier
        self.profile._properties=lambda _:dict(props)
        self.assertEqual(REAL_OWNER(self.server,'coordinator',(pid,1000,1000),starting=True)[0],pid)
        for field,bad in [('MainPID',str(pid+1)),('InvocationID','bad'),('ControlGroup','/foreign'),('ActiveState','failed'),('Restart','always')]:
            original=props[field];props[field]=bad
            with self.subTest(field=field),self.assertRaises(RuntimeError):REAL_OWNER(self.server,'coordinator',(pid,1000,1000),starting=True)
            props[field]=original
        for peer in [(pid,0,0),(pid,1001,1000)]:
            with self.assertRaises(RuntimeError):REAL_OWNER(self.server,'coordinator',peer,starting=True)
        verifier.verify_starting_process=lambda *_args,**_kw:False
        with self.assertRaises(RuntimeError):REAL_OWNER(self.server,'coordinator',(pid,1000,1000),starting=True)
        verifier.verify_starting_process=lambda *_args,**_kw:True
        verifier._selection['value']['manifestSha256']='bad'
        with self.assertRaises(RuntimeError):REAL_OWNER(self.server,'coordinator',(pid,1000,1000),starting=True)


if __name__=='__main__':unittest.main()
