"""Protocol and real Linux credential framing; systemd identity is mocked."""
import contextlib
import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import socket
import struct
import sys
import tempfile
import time
import types
import unittest
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[1]
def load(name,path):
    spec=importlib.util.spec_from_file_location(name,ROOT/path);value=importlib.util.module_from_spec(spec);spec.loader.exec_module(value);return value
H=load('checkpoint_peer','scripts/posta_main_checkpoint_preauthorization.py')
E=load('checkpoint_entry','scripts/posta-supervisor-operational-v2.py')
B=load('checkpoint_bootstrap','scripts/posta-supervisor-bootstrap.py')

class ProtocolTest(unittest.TestCase):
    def test_exact_challenge_schema_nonce_and_canonical_bytes(self):
        bindings={'bootId':'11111111-1111-4111-8111-111111111111','supervisorInvocation':'a'*32,**{k:'b'*64 for k in ('predecessorSha256','selectionSha256','mainAnchorSha256','supervisorManifestSha256','handoverSha256')},'head':{'position':'0','version':'42','commitment':'c'*64,'snapshot':'d'*64}}
        first=H.challenge(bindings);second=H.challenge(bindings)
        self.assertNotEqual(first['nonce'],second['nonce']);self.assertEqual(H.parse(H.canonical(first)),first)
        for changes in ({'nonce':'bad'},{'supervisorInvocation':'bad'},{'op':'claim'},{'extra':True},{'head':{'position':'0','version':42,'commitment':'c'*64,'snapshot':'d'*64}}):
            with self.assertRaises((RuntimeError,TypeError)):H.validate_challenge({**first,**changes})
        with self.assertRaises(RuntimeError):H.parse(b'{"x":1,"x":1}\n')
        with self.assertRaises(RuntimeError):H.parse(b'{"x": 1}\n')
    def test_manifest_variant_is_exact_and_legacy_sets_remain_unchanged(self):
        for version in (4,5,6):
            value={'version':1,'profile':'RoleProfileV2','policyVersion':version,'interpreter':{'path':'/usr/bin/python3.11','sha256':'a'*64},'sources':{p:'b'*64 for p in E.sources_for_policy(version)},'fragments':{p:'c'*64 for p in E.fragments_for_policy(version)},'rolePolicy':{'path':E.POLICY,'sha256':'d'*64}}
            E.validate_manifest(value)
            if version==6:
                candidate=copy.deepcopy(value);candidate['protocol']=E.SUCCESSION_PROTOCOL
                candidate['sources'].update({p:'e'*64 for p in (E.PREAUTHORIZATION,E.PREAUTHORIZATION_ENTRY,E.ADMINISTRATIVE_RELEASE)})
                candidate['fragments'][E.PREAUTHORIZATION_FRAGMENT]='f'*64;E.validate_manifest(candidate)
                for mutation in (lambda p:p.pop('protocol'),lambda p:p['sources'].pop(E.PREAUTHORIZATION),lambda p:p['fragments'].pop(E.PREAUTHORIZATION_FRAGMENT),lambda p:p.update(policyVersion=5),lambda p:p.update(recoveryRequest={})):
                    bad=copy.deepcopy(candidate);mutation(bad)
                    with self.assertRaises(RuntimeError):E.validate_manifest(bad)
            self.assertNotIn(E.PREAUTHORIZATION,value['sources'])

@unittest.skipUnless(sys.platform=='linux' and os.geteuid()==0 and Path('/.dockerenv').exists(),'disposable Linux root only')
class LinuxPeerTest(unittest.TestCase):
    def setUp(self):
        self.directory=tempfile.TemporaryDirectory();self.addCleanup(self.directory.cleanup)
        Path(H.ADMIN_ENTRY).parent.mkdir(parents=True,exist_ok=True);Path('/etc/systemd/system').mkdir(parents=True,exist_ok=True)
        Path(H.ADMIN_ENTRY).write_text('# fixed fixture peer\n');os.chmod(H.ADMIN_ENTRY,0o555)
        self.fragment='/etc/systemd/system/'+H.ADMIN_UNIT;Path(self.fragment).write_text('[Service]\nRestart=no\n');os.chmod(self.fragment,0o644)
        exe=os.readlink('/proc/self/exe');self.manifest={'sources':{H.ADMIN_ENTRY:H.digest(Path(H.ADMIN_ENTRY).read_bytes())},'fragments':{self.fragment:H.digest(Path(self.fragment).read_bytes())},'interpreter':{'path':exe,'sha256':H.digest(Path(exe).read_bytes())}}
    @contextlib.contextmanager
    def peer(self,*,wrong=None,grandchild=False,send=True):
        path=self.directory.name+'/peer';listener=socket.socket(socket.AF_UNIX);listener.setsockopt(socket.SOL_SOCKET,socket.SO_PASSCRED,1);listener.bind(path);listener.listen(1)
        read_end,write_end=os.pipe();pid=os.fork()
        if pid==0:
            os.close(write_end);listener.close();channel=socket.socket(socket.AF_UNIX);channel.connect(path)
            def transmit():
                raw=H.canonical({'hello':'world'});channel.sendall(struct.pack('!I',len(raw))+raw)
            if send:
                if grandchild:
                    other=os.fork()
                    if other==0:transmit();os._exit(0)
                    os.waitpid(other,0)
                else:transmit()
            os.read(read_end,1);channel.close();os._exit(0)
        os.close(read_end);channel,_=listener.accept();channel.setsockopt(socket.SOL_SOCKET,socket.SO_PASSCRED,1)
        original_text=Path.read_text;original_bytes=Path.read_bytes
        def read_text(p,*args,**kwargs):
            if str(p)==f'/proc/{pid}/cgroup':return '0::/system.slice/'+('other.service' if wrong=='cgroup' else H.ADMIN_UNIT)+'\n'
            return original_text(p,*args,**kwargs)
        def read_bytes(p):
            if str(p)==f'/proc/{pid}/cmdline':return b'/usr/bin/python3\0-I\0-B\0'+(b'/tmp/wrong.py' if wrong=='cmdline' else H.ADMIN_ENTRY.encode())+b'\0'
            return original_bytes(p)
        view='\n'.join(['ActiveState=active','MainPID='+str(pid if wrong!='pid' else pid+1),'InvocationID='+('bad' if wrong=='invocation' else 'a'*32),'ControlGroup=/system.slice/'+H.ADMIN_UNIT,'Restart=no','FragmentPath='+self.fragment,'DropInPaths='])+'\n'
        peer=None
        try:
            with patch.object(Path,'read_text',read_text),patch.object(Path,'read_bytes',read_bytes),patch.object(H.subprocess,'run',return_value=types.SimpleNamespace(stdout=view)):
                peer=H.Peer(channel,H.ADMIN_UNIT,H.ADMIN_ENTRY,self.manifest,time.monotonic()+2)
                yield peer,pid
        finally:
            if peer:peer.close()
            channel.close();listener.close();os.write(write_end,b'1');os.close(write_end);os.waitpid(pid,0);os.unlink(path)
    def test_real_credentials_frame_and_live_pidfd(self):
        with self.peer() as (peer,pid):
            self.assertEqual(peer.credentials,(pid,0,0));self.assertEqual(peer.receive(),{'hello':'world'});self.assertEqual(peer.check()[0],pid)
    def test_wrong_identity_and_replaced_source_are_refused(self):
        for wrong in ('cgroup','cmdline','pid','invocation'):
            with self.assertRaises(RuntimeError):
                with self.peer(wrong=wrong):pass
        with self.peer() as (peer,_):
            Path(H.ADMIN_ENTRY).write_text('# changed\n')
            with self.assertRaises(RuntimeError):peer.check()
    def test_root_grandchild_cannot_write_the_attested_peer_response(self):
        with self.peer(grandchild=True) as (peer,_):
            with self.assertRaises(RuntimeError):peer.receive()
    def test_missing_response_times_out_without_reusable_proof(self):
        with self.peer(send=False) as (peer,_):
            peer.end=time.monotonic()+0.03
            with self.assertRaises((RuntimeError,TimeoutError)):peer.receive()

class BootstrapSuccessionTest(unittest.TestCase):
    def run_case(self,finish_error=False):
        events=[];before=('11111111-1111-4111-8111-111111111111','a'*32)
        stop=types.SimpleNamespace(is_set=lambda:False,wait=lambda _:True)
        class Material:
            request_raw=b'fixture';bindings={}
            def __init__(self,*_):events.append('material')
            def check_predecessor(self):events.append('material-check');return True
            def check(self):return True
            def close(self):events.append('material-close')
        claim=types.SimpleNamespace(check=lambda:True,close=lambda:events.append('claim-close'),claim_sha256='b'*64)
        peer=types.SimpleNamespace(check=lambda:events.append('peer-check'))
        @contextlib.contextmanager
        def obtain(**kwargs):
            events.append('observe');kwargs['recheck']();yield peer;events.append('peer-close')
        def finish(*_):
            events.append('finish')
            if finish_error:raise RuntimeError('lost ack')
        adapter=types.SimpleNamespace(SuccessionMaterial=Material,obtain_authorization=obtain,SuccessionPin=H.SuccessionPin,finish_claim=finish)
        ledger=types.SimpleNamespace(claim_succession=lambda *_:(events.append('claim') or claim))
        profile=types.SimpleNamespace(succession_adapter=adapter,succession_manifest={},ledger=ledger,allowed_generation_units=())
        with patch.object(B,'identity',return_value=before),patch.object(B,'inspect_allowlisted_generation',return_value={}),patch.object(B,'prove_recovery_containment',side_effect=lambda _:events.append('contained')),patch.object(B,'prepare',side_effect=AssertionError('legacy dirty must not be rewritten')),patch.object(B,'_pin_generation',side_effect=AssertionError('legacy pin forbidden')),patch.object(B,'_note_reconciliation',side_effect=AssertionError('must preserve original dirty')),patch.object(B,'_retire_slice_if_present',side_effect=lambda _:events.append('retire')),patch.object(B.subprocess,'run'):
            if finish_error:
                with self.assertRaises(RuntimeError):B.supervise_allowlisted(stop,lambda _:True,profile=profile)
            else:self.assertEqual(B.supervise_allowlisted(stop,lambda _:True,profile=profile)['send'],False)
        return events
    def test_observation_precedes_claim_and_claim_precedes_ready(self):
        events=self.run_case();self.assertLess(events.index('observe'),events.index('claim'));self.assertLess(events.index('claim'),events.index('finish'));self.assertLess(events.index('retire'),events.index('claim-close'))
    def test_ack_loss_preserves_consumed_claim_and_retires_before_pin_close(self):
        events=self.run_case(True);self.assertEqual(events.count('claim'),1);self.assertLess(events.index('retire'),events.index('claim-close'))

if __name__=='__main__':unittest.main()
