"""Closed fixture pin rejects coherent source replacement with a new manifest."""

import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'tests/linux/run-spool-v5-source-graph-fixture.py'
SPEC = importlib.util.spec_from_file_location('posta_v5_pinned_fixture', SOURCE)
fixture = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fixture)


@unittest.skipUnless(sys.platform == 'linux' and os.geteuid() == 0,
                     'closed source pin requires root in Linux Docker')
class PinnedSourceFixtureTest(unittest.TestCase):
    def test_reviewed_pin_refuses_regenerated_manifest(self):
        values = {Path(source).name: (fixture.ROOT / source).read_bytes()
                  for source in fixture.SOURCES}
        values[fixture.CHILD] = fixture.CHILD_BYTES

        def stage(directory, entries):
            os.chmod(directory, 0o700)
            for name, raw in entries.items():
                fixture.write(directory / name, raw)
            manifest = fixture.canonical({
                'protocol': fixture.PROTOCOL,
                'candidateV5': False,
                'selectionAllowed': False,
                'sources': {name: fixture.digest(raw) for name, raw in entries.items()},
            })
            fixture.write(directory / 'manifest.json', manifest)
            return fixture.digest(manifest)

        with tempfile.TemporaryDirectory(prefix='posta-v5-reviewed-pin-') as original:
            original = Path(original)
            self.assertEqual(stage(original, values), fixture.FIXTURE_TRUSTED_MANIFEST_SHA256)
            self.assertEqual(len(fixture.verify_pinned_graph(original)), len(values) + 1)

        with tempfile.TemporaryDirectory(prefix='posta-v5-regenerated-') as replacement:
            replacement = Path(replacement)
            changed = dict(values)
            launcher = 'posta_intake_coordinator_openat.py'
            changed[launcher] += b'\n# changed fixture source\n'
            regenerated = stage(replacement, changed)
            self.assertNotEqual(regenerated, fixture.FIXTURE_TRUSTED_MANIFEST_SHA256)
            self.assertEqual(len(fixture.verify_graph(replacement, regenerated)), len(values) + 1)
            with self.assertRaises(RuntimeError):
                fixture.verify_pinned_graph(replacement)


if __name__ == '__main__':
    unittest.main()
