"""Independent opt-in Node22 probes of the diagnostics loader and permissions."""
import importlib.util
import os
from pathlib import Path
import sys
import types
import unittest

ROOT = Path(__file__).resolve().parents[1]
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

HELPER = load('qa_diagnostics_runtime_helper', ROOT / 'tests/qa_application_runtime_policy_test.py')
DIAGNOSTICS = load('qa_diagnostics_runtime_package', ROOT / 'scripts/package-provider-diagnostics-release.py')
HELPER.PACKAGE = types.SimpleNamespace(_loader_source=lambda _: DIAGNOSTICS.APP._loader_source(("node:process",)), _banner=DIAGNOSTICS.APP._banner, _bootstrap_source=DIAGNOSTICS.APP._bootstrap_source)

@unittest.skipUnless(sys.platform == 'linux' and os.environ.get('POSTA_QA_DIAGNOSTICS_RUNTIME') == '1', 'isolated Linux Node22 opt-in')
class DiagnosticsRuntimeQA(unittest.TestCase):
    setUpClass = classmethod(HELPER.ApplicationRuntimePolicyQA.setUpClass.__func__)
    probe = HELPER.ApplicationRuntimePolicyQA.probe

    def test_all_subprocess_entrypoints_are_denied_by_permissions(self):
        for method, args in [('spawnSync', "'/bin/true'"), ('execFileSync', "'/bin/true'"),
                             ('execSync', "'/bin/true'"), ('spawn', "'/bin/true'"),
                             ('execFile', "'/bin/true'"), ('exec', "'/bin/true'"),
                             ('fork', "'/does-not-exist.js'")]:
            with self.subTest(method=method):
                self.probe("const cp=require('node:child_process');let blocked=false;try{cp." + method + '(' + args + ");}catch(e){blocked=e.code==='ERR_ACCESS_DENIED'}if(!blocked)process.exit(9);process.stdout.write('PASS\\n');")

    def test_module_workers_sqlite_and_raw_require_remain_inaccessible(self):
        self.probe("for(const name of ['node:module','node:sqlite','node:worker_threads','data:text/javascript,export default 1']){let count=0;try{await import(name)}catch{count++}try{require(name)}catch{count++}if(count!==2)process.exit(9)}if(typeof applicationBaseRequire!=='undefined')process.exit(8);for(const key of ['getBuiltinModule','binding','_linkedBinding','dlopen'])if(process[key]!==undefined)process.exit(7);process.stdout.write('PASS\\n');")

    def test_process_esm_namespace_cannot_recover_hidden_native_methods(self):
        self.probe("import * as nativeProcess from 'node:process';for(const key of ['getBuiltinModule','binding','_linkedBinding','dlopen'])if(nativeProcess[key]!==undefined||nativeProcess.default[key]!==undefined)process.exit(9);process.stdout.write('PASS\\n');")

    def test_filesystem_does_not_gain_access_from_sdk_imports(self):
        self.probe("const fs=require('node:fs');for(const path of ['/etc/passwd','/etc/posta/intake/posta-provider-diagnostics-credentials.json']){let blocked=false;try{fs.readFileSync(path)}catch(e){blocked=e.code==='ERR_ACCESS_DENIED'}if(!blocked)process.exit(9)}process.stdout.write('PASS\\n');")

if __name__ == '__main__':
    unittest.main()
