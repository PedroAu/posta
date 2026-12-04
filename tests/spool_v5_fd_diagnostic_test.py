"""Checks the disposable diagnostic contract, not any runtime allowlist."""
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(sys.platform == 'linux' and os.environ.get('POSTA_V5_DIAGNOSTIC_FIXTURE') == '1', 'requires isolated Linux diagnostic')
class SpoolFdDiagnosticTest(unittest.TestCase):
    def test_synthetic_phases_are_redacted_and_never_enable_selection(self):
        result = subprocess.run([sys.executable, '-B', str(ROOT / 'tests/linux/run-spool-v5-node-fd-diagnostic.py')],
                                capture_output=True, text=True, check=True, timeout=15)
        report = json.loads(result.stdout)
        self.assertFalse(report['selectionAllowed'])
        self.assertFalse(report['allowlistGenerated'])
        self.assertFalse(report['candidateBundle'])
        self.assertEqual(report['scope'], 'synthetic-node-sqlite-only')
        self.assertNotIn('/tmp/', result.stdout)
        phases = report['phases']
        self.assertEqual(set(phases), {'node_initialized', 'main_open', 'spool_open', 'teardown'})
        for rows in phases.values():
            self.assertEqual(len(rows), len({row['fd'] for row in rows}))
            self.assertTrue(all(set(row) == {'fd', 'kind', 'device', 'inode', 'flagsOctal', 'epollWatchFds', 'syntheticRole'} for row in rows))
        for phase in ('main_open', 'spool_open'):
            self.assertTrue(any(row['kind'] == 'regular' for row in phases[phase]))
        self.assertIn('main:db', {row['syntheticRole'] for row in phases['main_open']})
        self.assertIn('spool:db', {row['syntheticRole'] for row in phases['spool_open']})


if __name__ == '__main__': unittest.main()
