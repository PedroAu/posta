import hashlib
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('compat_probe', ROOT / 'scripts/prepare-supervisor-compat-probe.py')
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)


class CompatibilityTest(unittest.TestCase):
    def test_document_matches_the_only_reviewed_command(self):
        d = probe.document()
        self.assertEqual(d['parameters'], {})
        self.assertEqual(len(d['mainSteps']), 1)
        commands = d['mainSteps'][0]['inputs']['runCommand']
        self.assertEqual(len(commands), 1)
        command, = commands
        for prop in (*probe.PROPERTIES, 'PrivateNetwork=yes', 'RestrictAddressFamilies=AF_UNIX', 'RuntimeMaxSec=15s'):
            self.assertIn('--property=' + prop + ' ', command)
        self.assertIn('--wait --pipe --collect ', command)
        self.assertIn('pid = os.fork()', command)
        self.assertIn('_duplicate_helper_socket(handle)', command)
        self.assertNotIn('systemctl', command)
        self.assertNotIn('/opt/posta', command)
        self.assertEqual(hashlib.sha256(json.dumps(d, separators=(',', ':')).encode()).hexdigest(),
                         '974173d4a828e8e79e8d88354b26033b3e0448dd61a802f4d0ae3ac238f67f8e')

    def test_missing_service_protections_or_helper_blocks_packaging(self):
        with patch.object(probe, 'SERVICE') as service:
            service.read_text.return_value = 'PrivateTmp=yes'
            with self.assertRaises(ValueError):
                probe.document()
        with patch.object(probe, 'SOURCE') as source:
            source.read_text.return_value = 'def _fail(): pass'
            with self.assertRaises(ValueError):
                probe.document()
