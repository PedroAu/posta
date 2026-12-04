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
        self.assertTrue(result['processSeparationVerified'])
        self.assertEqual(result['fd7Transport'], 'AF_UNIX_socketpair_fixture')
        self.assertEqual(result['exit']['code'], 0)
        self.assertEqual(result['applicationExit']['code'], 0)
        self.assertEqual(result['metrics']['commits']['schedule'], 5)
        self.assertGreater(result['metrics']['heartbeatSamples'], 0)
        self.assertGreater(result['applicationMetrics']['heartbeatSamples'], 0)
        probes = {row['name']: row for row in result['probes']}
        for name, status in [('session','200'), ('queue-report','200'), ('queue-pause','200'), ('queue-resume','200')]:
            self.assertTrue(probes[name]['implemented'])
            self.assertGreater(probes[name]['statuses'].get(status, 0), 0)
            self.assertNotIn('request-failed', probes[name]['statuses'])
        for name in ('unsubscribe', 'feedback'):
            self.assertFalse(probes[name]['implemented'])
            self.assertNotIn('200', probes[name]['statuses'])

if __name__ == '__main__':
    unittest.main()
