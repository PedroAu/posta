"""Linux-only synthetic AF_UNIX/FD7 integration smoke; no AWS or sender."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

@unittest.skipUnless(sys.platform == 'linux', 'AF_UNIX FD7 workload fixture is Linux-only')
class SeparatedSocketTest(unittest.TestCase):
    def test_loader_rejects_source_drift(self):
        script = "import {load} from './tests/bench/ac9-schedule-phase-loader.mjs'; await load('file:///workspace/server/intake/schedule-materialization-v2.mjs', {}, async()=>({source:'drift'}));"
        proc = subprocess.run(['node', '--input-type=module', '-e', script], cwd=ROOT, capture_output=True, text=True)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn('source hash drift', proc.stderr)

    @unittest.skipUnless(getattr(os, "geteuid", lambda: -1)() == 0, "sealed MAIN preparation requires Linux container UID 0")
    def test_separate_processes_and_closed_ingress(self):
        proc = subprocess.run([sys.executable, 'tests/bench/run-schedule-separated.py', '--reviewed-identity-0018', '--fd7-two-rounds', '3'], cwd=ROOT, capture_output=True, text=True, timeout=200)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout)
        self.assertTrue(result['completed'])
        self.assertFalse(result['timedOut'])
        self.assertFalse(result['ac9Accepted'])
        self.assertEqual(result['externalMessagesSent'], 0)
        self.assertTrue(result['processSeparationVerified'])
        self.assertEqual(result['fd7Transport'], 'AF_UNIX_socketpair_fixture')
        self.assertEqual(result['exit']['code'], 0)
        self.assertEqual(result['applicationExit']['code'], 0)
        self.assertEqual(result['metrics']['commits']['schedule'], 5)
        self.assertGreater(result['metrics']['heartbeatSamples'], 0)
        self.assertGreater(result['applicationMetrics']['heartbeatSamples'], 0)
        phases = result['fd7Phases']
        self.assertEqual(len(phases), 80)
        self.assertEqual({row['round'] for row in result['samples']}, {0, 1})
        self.assertTrue(all(probe['samples'] == 2 for probe in result['probes']))
        self.assertTrue(any(row['role'] == 'application' for row in phases))
        self.assertTrue(any(row['role'] == 'coordinator' for row in phases))
        for row in phases:
            self.assertEqual(row['phase'], 'fd7')
            self.assertEqual(len(row['operationDigest']), 64)
            self.assertLessEqual(row['startedAtMs'], row['endedAtMs'])
            self.assertIn(row['headSource'], ('driver-monitor', 'coordinator-observation'))
            self.assertNotIn('payload', row)
            self.assertNotIn('session', row)
        probes = {row['name']: row for row in result['probes']}
        for name, status in [('session','200'), ('queue-report','200'), ('queue-pause','200'), ('queue-resume','200')]:
            self.assertTrue(probes[name]['implemented'])
            self.assertGreater(probes[name]['statuses'].get(status, 0), 0)
            self.assertNotIn('request-failed', probes[name]['statuses'])
        for name in ('unsubscribe', 'feedback'):
            self.assertFalse(probes[name]['implemented'])
            self.assertNotIn('200', probes[name]['statuses'])
            for sample in (row for row in result['samples'] if row['name'] == name and row['status'] in (404, 503)):
                self.assertEqual(sample['classification'], 'ingress-absent')
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'diagnostic.json'
            path.write_text(proc.stdout)
            checked = subprocess.run([sys.executable, 'tests/bench/qa-check-fd7-diagnostic.py', str(path)], cwd=ROOT, capture_output=True, text=True)
            self.assertEqual(checked.returncode, 0, checked.stderr)
            internal_checked = subprocess.run([sys.executable, 'tests/bench/qa-check-schedule-ac2-phases.py', str(path)], cwd=ROOT, capture_output=True, text=True)
            self.assertEqual(internal_checked.returncode, 0, internal_checked.stderr)
            malformed = json.loads(proc.stdout)
            malformed['fd7Phases'].pop()
            path.write_text(json.dumps(malformed))
            missing = subprocess.run([sys.executable, 'tests/bench/qa-check-fd7-diagnostic.py', str(path)], cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(missing.returncode, 0)
            malformed = json.loads(proc.stdout)
            malformed['fd7Phases'][0]['token'] = 'forbidden'
            path.write_text(json.dumps(malformed))
            sensitive = subprocess.run([sys.executable, 'tests/bench/qa-check-fd7-diagnostic.py', str(path)], cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(sensitive.returncode, 0)
            malformed = json.loads(proc.stdout)
            malformed['schedulePhases'].pop(next(i for i, row in enumerate(malformed['schedulePhases']) if row['phase'] == 'selection-read'))
            path.write_text(json.dumps(malformed))
            missing_internal = subprocess.run([sys.executable, 'tests/bench/qa-check-schedule-ac2-phases.py', str(path)], cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(missing_internal.returncode, 0)
            malformed = json.loads(proc.stdout)
            next(row for row in malformed['schedulePhases'] if row['phase'] == 'step-execute-inclusive')['operationDigest'] = '0' * 64
            path.write_text(json.dumps(malformed))
            wrong_digest = subprocess.run([sys.executable, 'tests/bench/qa-check-schedule-ac2-phases.py', str(path)], cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(wrong_digest.returncode, 0)

    @unittest.skipUnless(getattr(os, "geteuid", lambda: -1)() == 0, "sealed MAIN preparation requires Linux container UID 0")
    def test_diagnostic_callback_failure_invalidates_result(self):
        proc = subprocess.run([sys.executable, 'tests/bench/run-schedule-separated.py', '--reviewed-identity-0018', '--fd7-two-rounds', '--inject-fd7-callback-failure', '3'], cwd=ROOT, capture_output=True, text=True, timeout=200)
        self.assertNotEqual(proc.returncode, 0)
        result = json.loads(proc.stdout)
        self.assertTrue(result['completed'])
        self.assertFalse(result['diagnosticValid'])
        self.assertEqual(result['externalMessagesSent'], 0)
        self.assertFalse(result['ac9Accepted'])
        self.assertEqual(result['metrics']['commits']['schedule'], 5)
        self.assertEqual(len(result['fd7Phases']), 79)
        app = next(row for row in result['diagnosticStates'] if row['role'] == 'application')
        self.assertFalse(app['ok'])
        self.assertEqual(app['reason'], 'phase-callback-failed')

if __name__ == '__main__':
    unittest.main()
