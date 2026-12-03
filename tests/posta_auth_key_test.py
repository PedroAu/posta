"""Synthetic contained filesystem core; runtime Linux credential protections."""
import hashlib
import importlib.util
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[1]
def load(name,path):
    spec=importlib.util.spec_from_file_location(name,ROOT/path)
    value=importlib.util.module_from_spec(spec);spec.loader.exec_module(value);return value
P=load('auth_provision','scripts/provision-intake-auth-key.py')
L=load('auth_launcher','scripts/posta_intake_coordinator_openat.py')
R=load('auth_verifier','scripts/posta_supervisor_release_v2.py')
C=load('auth_publisher','scripts/publish-main-checkpoint-migration.py')


class AuthBindingTest(unittest.TestCase):
    def test_v4_unit_adds_only_fixed_credential_and_installer_pins_match(self):
        old=(ROOT/'infra/aws/candidates/checkpoint-v3/posta-intake-coordinator.service').read_bytes()
        new=(ROOT/'infra/aws/candidates/checkpoint-v4/posta-intake-coordinator.service').read_bytes()
        line=b'LoadCredential=posta-intake-auth-key:/etc/posta/intake/posta-intake-auth-key\n'
        self.assertEqual(new.count(line),1)
        self.assertEqual(new.replace(line,b''),old)
        installer=(ROOT/'scripts/install-intake-coordinator-release.py').read_text()
        for path in ('scripts/posta_intake_coordinator_openat.py','infra/aws/candidates/checkpoint-v3/posta-intake-coordinator.service','infra/aws/candidates/checkpoint-v4/posta-intake-coordinator.service'):
            self.assertIn(hashlib.sha256((ROOT/path).read_bytes()).hexdigest(),installer)

    def test_v3_has_no_implicit_auth_and_v4_is_exactly_bound(self):
        self.assertIsNone(L._auth_fingerprint_binding({'protocol':'POSTA_INTAKE_MAIN_ANCHOR_V3'}))
        value={'protocol':'POSTA_INTAKE_MAIN_ANCHOR_V4','authFingerprintKeyId':'key:installation-1','authFingerprintKeySha256':'a'*64}
        self.assertEqual(L._auth_fingerprint_binding(value),('key:installation-1','a'*64))
        for change in ({'protocol':'POSTA_INTAKE_MAIN_ANCHOR_V3'},{'authFingerprintKeyId':'../key'},
                       {'authFingerprintKeyId':''},{'authFingerprintKeySha256':'a'*63}):
            with self.assertRaises(RuntimeError):L._auth_fingerprint_binding({**value,**change})


@unittest.skipUnless(sys.platform=='linux' and os.geteuid()==0 and Path('/.dockerenv').exists(),'disposable Linux root only')
class AuthKeyLinuxTest(unittest.TestCase):
    def setUp(self):
        self.root=Path(tempfile.mkdtemp(prefix='posta-auth-key-',dir='/var/lib'))
        self.fd=os.open(self.root,os.O_RDONLY|os.O_DIRECTORY)
        self.path=self.root/P.NAME
        self.addCleanup(shutil.rmtree,self.root)
        self.addCleanup(os.close,self.fd)
        self.anchor={'protocol':'POSTA_INTAKE_MAIN_ANCHOR_V3'}
        self.checks=[]
    def provision(self):return P._provision_at(self.fd,self.anchor,lambda:self.checks.append(True))
    def selected(self):
        value=self.provision();self.anchor={'protocol':'POSTA_INTAKE_MAIN_ANCHOR_V4',**{k:value[k]for k in ('authFingerprintKeyId','authFingerprintKeySha256')}}
        return value

    def test_provision_reuses_same_key_inode_and_selected_id(self):
        first=self.selected();identity=P.identity(self.path.stat())
        self.assertEqual(self.provision(),first)
        self.assertEqual(P.identity(self.path.stat()),identity)
        self.assertEqual(len(self.checks),4)
        self.assertFalse(first['admission']);self.assertFalse(first['send'])

    def test_partial_missing_selected_and_wrong_selected_key_never_regenerate(self):
        self.path.write_bytes(b'x'*17);self.path.chmod(0o400)
        with self.assertRaises(RuntimeError):self.provision()
        self.assertEqual(self.path.read_bytes(),b'x'*17)
        self.path.unlink();self.selected();original=self.path.read_bytes()
        self.anchor['authFingerprintKeySha256']='a'*64
        with self.assertRaises(RuntimeError):self.provision()
        self.assertEqual(self.path.read_bytes(),original)
        self.path.unlink()
        with self.assertRaises(RuntimeError):self.provision()
        self.assertFalse(self.path.exists())

    def test_failed_containment_or_postwrite_check_preserves_closed_state(self):
        def no():raise RuntimeError('fixture containment refused')
        with self.assertRaises(RuntimeError):P._provision_at(self.fd,self.anchor,no)
        self.assertFalse(self.path.exists())
        calls=[]
        def after():
            calls.append(True)
            if len(calls)==2:no()
        with self.assertRaises(RuntimeError):P._provision_at(self.fd,self.anchor,after)
        saved=self.path.read_bytes();self.provision()
        self.assertEqual(self.path.read_bytes(),saved)

    def test_runtime_key_pin_refuses_replacement_wrong_bytes_missing_and_writable(self):
        self.selected();os.chown(self.path,1000,1000)
        contract={'credential_directory_fd':self.fd}
        with patch.object(L.os,'geteuid',return_value=1000),patch.object(L.os,'getegid',return_value=1000):
            L._pin_auth_credential(contract,self.anchor)
            saved=self.path.read_bytes();self.path.rename(self.root/'old')
            self.path.write_bytes(saved);self.path.chmod(0o400);os.chown(self.path,1000,1000)
            with self.assertRaises(RuntimeError):L._pin_auth_credential(contract,self.anchor)
            self.path.write_bytes(b'z'*32)
            with self.assertRaises(RuntimeError):L._pin_auth_credential({'credential_directory_fd':self.fd},self.anchor)
            self.path.write_bytes(saved);self.path.chmod(0o600)
            with self.assertRaises(RuntimeError):L._pin_auth_credential({'credential_directory_fd':self.fd},self.anchor)
            self.path.unlink()
            with self.assertRaises(RuntimeError):L._pin_auth_credential(contract,self.anchor)

    def test_supervisor_root_pin_refuses_inode_replacement(self):
        self.selected()
        value=R.ReleaseVerifier.__new__(R.ReleaseVerifier);value.launcher=L
        value._open_read=lambda path,limit:(P.read(str(self.path),limit),R._identity(self.path.stat()))
        value._verify_auth_key(self.anchor)
        raw=self.path.read_bytes();self.path.rename(self.root/'old')
        self.path.write_bytes(raw);self.path.chmod(0o400)
        with self.assertRaises(RuntimeError):value._verify_auth_key(self.anchor)

    def test_successor_cannot_rotate_or_downgrade_auth_binding(self):
        self.selected();host=C.FixedHost.__new__(C.FixedHost)
        source=dict(self.anchor);target={**self.anchor,'protocol':'POSTA_MAIN_CHECKPOINT_TARGET_PLAN_V2'}
        host._source=lambda *args:C.canonical(source)
        def read(path,mode=None,limit=1048576):
            return C.canonical(target) if path.endswith('target-plan.json') else self.path.read_bytes()
        with patch.object(C,'read',side_effect=read),patch.object(C.os,'lstat',return_value=self.path.stat()):
            self.assertEqual(host.auth_binding()['authFingerprintKeySha256'],self.anchor['authFingerprintKeySha256'])
            for changes in ({'authFingerprintKeyId':'new-key'},{'authFingerprintKeySha256':'a'*64},{'protocol':'POSTA_MAIN_CHECKPOINT_TARGET_PLAN_V1'}):
                target={**target,**changes}
                with self.assertRaises(RuntimeError):host.auth_binding()
                target={**self.anchor,'protocol':'POSTA_MAIN_CHECKPOINT_TARGET_PLAN_V2'}


if __name__=='__main__':unittest.main()
