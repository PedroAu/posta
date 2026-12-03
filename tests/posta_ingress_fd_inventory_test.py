import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import unittest

ROOT=Path(__file__).resolve().parents[1]
CORE=ROOT/'scripts/posta_intake_coordinator_openat.py'


class IngressDescriptorInventoryTests(unittest.TestCase):
    def test_helper_and_legacy_processes_close_reserved_descriptors(self):
        sets=[(0,1,2,23,24,25),(0,1,2,24,26,27),(0,1,2,7,19,20,21,22),
              (0,1,2,8,19,20,21,22),(0,1,2,3,4,5,6,7,8,9,19,20,21,22,23,24,25),
              (0,1,2,3,19,20,21,22,32),
              (0,1,2,3,4,5,6,7,8,19,20,21,22,23,24,25,32,33),
              (0,1,2,3,4,5,6,7,8,9,19,20,21,22,23,24,25,32,33)]
        program='''import importlib.util,json,os,sys
spec=importlib.util.spec_from_file_location('core',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
allowed=frozenset(json.loads(sys.argv[2]));source=os.open('/dev/null',os.O_RDONLY)
for fd in range(3,41):os.dup2(source,fd)
m._close_unlisted_fds(allowed)
opened=[]
for fd in range(41):
 try:os.fstat(fd);opened.append(fd)
 except OSError:pass
print(json.dumps(opened))
'''
        for allowed in sets:
            with self.subTest(allowed=allowed):
                result=subprocess.run([sys.executable,'-B','-c',program,str(CORE),json.dumps(allowed)],capture_output=True,text=True,timeout=10)
                self.assertEqual(result.returncode,0,result.stderr)
                self.assertEqual(json.loads(result.stdout),list(allowed))

    def test_new_descriptor_does_not_broaden_legacy_sets(self):
        spec=importlib.util.spec_from_file_location('core',CORE);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
        for allowed in [(0,1,2,23,24,25,33),(0,1,2,24,26,27,33),(0,1,2,7,19,20,21,22,33),(0,1,2,23,24,25,32),(0,1,2,7,19,20,21,22,32),
                        (0,1,2,3,19,20,21,22,29,30,31,32),(0,1,2,3,19,20,21,22,32,33)]:
            with self.subTest(allowed=allowed),self.assertRaises(RuntimeError):m._close_unlisted_fds(frozenset(allowed))


if __name__=='__main__':unittest.main()
