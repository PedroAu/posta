"""Independent negative checks for the closed V5 source-graph fixture."""

import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'tests/linux/run-spool-v5-source-graph-fixture.py'
SPEC = importlib.util.spec_from_file_location('posta_v5_source_fixture', SOURCE)
fixture = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fixture)


@unittest.skipUnless(sys.platform == 'linux' and os.geteuid() == 0,
                     'closed V5 source fixture needs root in Linux Docker')
class V5SourceGraphReviewTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='posta-v5-qa-')
        self.addCleanup(self.temporary.cleanup)
        self.stage = Path(self.temporary.name)
        os.chmod(self.stage, 0o700)
        self.values = {Path(source).name: (fixture.ROOT / source).read_bytes()
                       for source in fixture.SOURCES}
        self.values[fixture.CHILD] = fixture.CHILD_BYTES
        self.anchor = self.populate(self.stage, self.values)
        self.pins = fixture.verify_graph(self.stage, self.anchor)

    @staticmethod
    def populate(stage, values, *, candidate=False, selected=False):
        for name, raw in values.items():
            fixture.write(stage / name, raw)
        manifest = fixture.canonical({
            'protocol': fixture.PROTOCOL,
            'candidateV5': candidate,
            'selectionAllowed': selected,
            'sources': {name: fixture.digest(raw) for name, raw in values.items()},
        })
        fixture.write(stage / 'manifest.json', manifest)
        return fixture.digest(manifest)

    def assert_rejected(self, anchor=None, pins=None):
        with self.assertRaises((RuntimeError, OSError, ValueError, TypeError)):
            fixture.verify_graph(self.stage, anchor or self.anchor, pins)

    def test_rejects_bad_anchor_and_untrusted_selection_flags(self):
        self.assert_rejected('0' * 64)
        (self.stage / 'manifest.json').unlink()
        selected = fixture.canonical({
            'protocol': fixture.PROTOCOL,
            'candidateV5': True,
            'selectionAllowed': True,
            'sources': {name: fixture.digest(raw) for name, raw in self.values.items()},
        })
        fixture.write(self.stage / 'manifest.json', selected)
        self.assert_rejected(fixture.digest(selected))

    def test_rejects_mode_owner_and_link_count(self):
        path = self.stage / Path(fixture.SOURCES[0]).name
        os.chmod(path, 0o600)
        self.assert_rejected()
        os.chmod(path, 0o400)
        os.chown(path, 1, 0)
        self.assert_rejected()
        os.chown(path, 0, 0)
        with tempfile.TemporaryDirectory(prefix='posta-v5-qa-link-') as outside:
            os.link(path, Path(outside) / 'alias')
            self.assertEqual(os.stat(path).st_nlink, 2)
            self.assert_rejected()

    def test_rejects_extra_symlink_and_directory_mode(self):
        fixture.write(self.stage / 'unexpected', b'extra')
        self.assert_rejected()
        (self.stage / 'unexpected').unlink()
        path = self.stage / Path(fixture.SOURCES[0]).name
        path.unlink()
        path.symlink_to(self.stage / Path(fixture.SOURCES[1]).name)
        self.assert_rejected()
        path.unlink()
        fixture.write(path, self.values[path.name])
        os.chmod(self.stage, 0o750)
        self.assert_rejected()

    def test_restored_bytes_do_not_reuse_old_identity_pin(self):
        path = self.stage / fixture.CHILD
        path.unlink()
        fixture.write(path, self.values[fixture.CHILD])
        self.assert_rejected(pins=self.pins)
        self.assertEqual(fixture.verify_graph(self.stage, self.anchor)[fixture.CHILD][1],
                         self.pins[fixture.CHILD][1])

    def test_self_generated_replacement_anchor_is_accepted(self):
        """A coherent regenerated manifest is not a trusted release anchor."""
        with tempfile.TemporaryDirectory(prefix='posta-v5-qa-replaced-') as replacement:
            stage = Path(replacement)
            os.chmod(stage, 0o700)
            values = dict(self.values)
            first = Path(fixture.SOURCES[0]).name
            values[first] += b'\n# fixture-replacement\n'
            anchor = self.populate(stage, values)
            self.assertNotEqual(anchor, self.anchor)
            self.assertEqual(fixture.verify_graph(stage, anchor)[first][1],
                             fixture.digest(values[first]))

    def test_pinned_anchor_rejects_regenerated_other_source(self):
        """The fixed fixture pin rejects a coherent non-launcher source change."""
        self.assertEqual(self.anchor, fixture.FIXTURE_TRUSTED_MANIFEST_SHA256)
        with tempfile.TemporaryDirectory(prefix='posta-v5-qa-repinned-') as replacement:
            stage = Path(replacement)
            os.chmod(stage, 0o700)
            values = dict(self.values)
            name = Path(fixture.SOURCES[-1]).name
            values[name] += b'\n# changed fixture collector\n'
            new_anchor = self.populate(stage, values)
            self.assertNotEqual(new_anchor, self.anchor)
            self.assertEqual(fixture.verify_graph(stage, new_anchor)[name][1],
                             fixture.digest(values[name]))
            with self.assertRaises(RuntimeError):
                fixture.verify_pinned_graph(stage)

    def test_wrong_process_is_rejected(self):
        process = subprocess.Popen(['/bin/sleep', '5'], stdin=subprocess.DEVNULL,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            with self.assertRaises((RuntimeError, OSError, ValueError, TypeError)):
                fixture.verify_running_child(process.pid, self.stage / fixture.CHILD,
                                             self.pins[fixture.CHILD], self.stage, self.pins)
        finally:
            process.terminate()
            process.wait(timeout=5)


if __name__ == '__main__':
    unittest.main()
