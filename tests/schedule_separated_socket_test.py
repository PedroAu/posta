"""Linux-only synthetic AF_UNIX/FD7 integration smoke; no AWS or sender."""
import json
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

@unittest.skipUnless(sys.platform == 'linux', 'AF_UNIX FD7 workload fixture is Linux-only')
class SeparatedSocketTest(unittest.TestCase):
    def test_separate_processes_and_closed_ingress(self):
        proc = subprocess.run([sys.executable, 'tests/bench/run-schedule-separated.py', '--reviewed-identity-0018', '1'], cwd=ROOT, capture_output=True, text=True, timeout=200)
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
        self.assertTrue(phases)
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

if __name__ == '__main__':
    unittest.main()
