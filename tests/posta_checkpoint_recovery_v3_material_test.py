"""Real Linux root file protections; no authority or systemd attestation seam."""
import importlib.util
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import sys
import unittest

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('checkpoint_recovery_entry',ROOT/'scripts/posta-supervisor-operational-v2.py')
entry=importlib.util.module_from_spec(spec);spec.loader.exec_module(entry)


@unittest.skipUnless(sys.platform=='linux' and os.geteuid()==0 and Path('/.dockerenv').exists()
                    and os.environ.get('POSTA_RECOVERY_V3_MATERIAL_FIXTURE')=='1','explicit disposable Linux root only')
class RecoveryV3MaterialTest(unittest.TestCase):
    def setUp(self):
        try:account=pwd.getpwnam('posta-intake-coordinator')
        except KeyError:
            subprocess.run(['useradd','--no-create-home','--uid','23101','posta-intake-coordinator'],check=True)
            account=pwd.getpwnam('posta-intake-coordinator')
        self.gid=account.pw_gid
        self.root=Path(entry.MIGRATION_DIRECTORY)
        self.root.mkdir(mode=0o550)
        os.chown(self.root,0,self.gid)
        self.addCleanup(shutil.rmtree,self.root)
        self.file=Path(entry.NORMAL_MANIFEST)
        self.file.write_bytes(b'{"fixture":true}\n');self.file.chmod(0o444);os.chown(self.file,0,self.gid)

    def test_fixed_path_read_and_identity_replacement(self):
        raw,identity=entry.read_recovery_material(str(self.file))
        self.assertEqual(raw,b'{"fixture":true}\n')
        self.file.rename(self.root/'old.json')
        self.file.write_bytes(raw);self.file.chmod(0o444);os.chown(self.file,0,self.gid)
        self.assertNotEqual(entry.read_recovery_material(str(self.file))[1],identity)
        with self.assertRaises(RuntimeError):entry.read_recovery_material(str(self.root/'old.json'))

    def test_symlink_hardlink_and_modes_are_refused(self):
        old=self.root/'old.json';self.file.rename(old);self.file.symlink_to(old)
        with self.assertRaises(OSError):entry.read_recovery_material(str(self.file))
        self.file.unlink();os.link(old,self.file)
        with self.assertRaises(RuntimeError):entry.read_recovery_material(str(self.file))
        old.unlink()
        for mode in (0o440,0o464,0o644):
            self.file.chmod(mode)
            with self.assertRaises(RuntimeError):entry.read_recovery_material(str(self.file))

    def test_owner_group_and_parent_write_are_refused(self):
        for uid,gid in ((23101,self.gid),(0,self.gid+1)):
            os.chown(self.file,uid,gid)
            with self.assertRaises(RuntimeError):entry.read_recovery_material(str(self.file))
        os.chown(self.file,0,self.gid)
        self.root.chmod(0o570)
        with self.assertRaises(RuntimeError):entry.read_recovery_material(str(self.file))


if __name__=='__main__':unittest.main()
