"""Opt-in Linux Node22 policy probes; no network, process spawn or real DB."""
import base64
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('qa_application_policy', ROOT / 'scripts/package-operational-application-release.py')
PACKAGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PACKAGE)


@unittest.skipUnless(sys.platform == 'linux' and os.environ.get('POSTA_QA_APPLICATION_RUNTIME') == '1',
                     'isolated Linux Node22 opt-in')
class ApplicationRuntimePolicyQA(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.node = shutil.which('node')
        version = subprocess.check_output([cls.node, '--version'], text=True).strip()
        if not version.startswith('v22.'):
            raise unittest.SkipTest('Node22 is required')

    def probe(self, source):
        helper = '''import os,sys
sources=[os.open(path,os.O_RDONLY) for path in sys.argv[2:4]]
for source,target in zip(sources,(20,22)):os.dup2(source,target,inheritable=True)
os.execv(sys.argv[1],[sys.argv[1],'--no-addons','--permission','--allow-worker','--allow-fs-read=/proc/self/fd/20','--allow-fs-read=/proc/self/fd/22','--experimental-loader='+sys.argv[4],'--import=posta:intake-bootstrap','--input-type=module','--eval=import "posta:intake-entry";'])
'''
        loader = 'data:text/javascript;base64,' + base64.b64encode(PACKAGE._loader_source(())).decode()
        with tempfile.TemporaryDirectory() as directory:
            entry, bootstrap = Path(directory)/'entry.mjs', Path(directory)/'bootstrap.mjs'
            entry.write_text(PACKAGE._banner() + source)
            bootstrap.write_bytes(PACKAGE._bootstrap_source())
            value = subprocess.run([sys.executable, '-I', '-c', helper, self.node,
                                    str(entry), str(bootstrap), loader],
                                   capture_output=True, timeout=10,
                                   env={'NODE_NO_WARNINGS': '1'}, check=False)
        self.assertEqual(value.returncode, 0, value.stderr.decode())
        self.assertEqual(value.stdout, b'PASS\n')
        self.assertEqual(value.stderr, b'')

    def test_denied_modules_cannot_be_imported_dynamically_or_required(self):
        for name in ('node:module', 'node:sqlite', 'node:child_process', 'node:worker_threads',
                     'module', 'sqlite', 'child_process', 'data:text/javascript,export default 1'):
            with self.subTest(name=name):
                import json
                encoded = json.dumps(name)
                self.probe(f"const name={encoded};let denied=0;try{{await import(name)}}catch{{denied++}};try{{require(name)}}catch{{denied++}};if(denied!==2)process.exit(9);process.stdout.write('PASS\\n');")

    def test_hidden_require_capability_and_process_native_entrypoints_are_unavailable(self):
        self.probe("if(typeof applicationBaseRequire!=='undefined'||typeof applicationCreateRequire!=='undefined')process.exit(9);for(const name of ['dlopen','getBuiltinModule','binding','_linkedBinding'])if(process[name]!==undefined)process.exit(8);process.stdout.write('PASS\\n');")

    def test_allowed_fs_cannot_read_outside_the_two_pinned_files(self):
        self.probe("const fs=require('fs');let blocked=false;try{fs.readFileSync('/etc/passwd')}catch(error){blocked=error.code==='ERR_ACCESS_DENIED'}if(!blocked)process.exit(9);if(typeof require('node:http').createServer!=='function')process.exit(8);process.stdout.write('PASS\\n');")


if __name__ == '__main__':
    unittest.main()
