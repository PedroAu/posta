"""Independent verification of a disposable baseline artifact, never a release."""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
import unittest


class BaselineBuilderBoundaryTest(unittest.TestCase):
    def test_rejects_non_elf_and_non_private_output_before_build(self):
        builder = Path(__file__).resolve().parent / 'linux/build-spool-v5-fd-baseline-fixture.py'
        with tempfile.TemporaryDirectory() as workspace:
            root = Path(workspace)
            node = root / 'not-node'
            node.write_bytes(b'not-an-elf')
            output = root / 'output'
            output.mkdir(mode=0o700)
            command = [sys.executable, '-B', str(builder), str(output), str(node)]
            first = subprocess.run(command, capture_output=True, text=True, timeout=10)
            self.assertNotEqual(first.returncode, 0)
            self.assertEqual(list(output.iterdir()), [])
            output.chmod(0o755)
            second = subprocess.run(command, capture_output=True, text=True, timeout=10)
            self.assertNotEqual(second.returncode, 0)
            self.assertEqual(list(output.iterdir()), [])


@unittest.skipUnless(os.environ.get('POSTA_V5_BASELINE_PATH'), 'requires built disposable baseline')
class BaselineFixtureTest(unittest.TestCase):
    def test_manifest_binds_each_artifact_without_enabling_v5(self):
        directory = Path(os.environ['POSTA_V5_BASELINE_PATH'])
        raw = (directory / 'manifest.json').read_bytes()
        self.assertEqual(directory.name, 'sha256-' + hashlib.sha256(raw).hexdigest())
        manifest = json.loads(raw)
        self.assertFalse(manifest['candidateV5'])
        self.assertFalse(manifest['selectionAllowed'])
        self.assertFalse(manifest['grantsAllowed'])
        self.assertEqual(set(manifest['artifacts']), {'node', 'bundle', 'loader', 'bootstrap'})
        for name, item in manifest['artifacts'].items():
            content = (directory / name).read_bytes()
            self.assertEqual(item, {'sha256': hashlib.sha256(content).hexdigest(), 'bytes': len(content)})
        self.assertTrue((directory / 'node').read_bytes().startswith(b'\x7fELF'))


if __name__ == '__main__': unittest.main()
