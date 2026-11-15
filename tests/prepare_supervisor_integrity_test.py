import importlib.util
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    'prepare_supervisor_integrity',
    Path(__file__).resolve().parents[1] / 'scripts/prepare-supervisor-integrity.py')
integrity = importlib.util.module_from_spec(spec)
spec.loader.exec_module(integrity)


class PrepareSupervisorIntegrityTest(unittest.TestCase):
    def test_manifest_binds_real_interpreter_path_and_all_fixed_sources(self):
        values = {path: str(index + 1) * 64 for index, path in enumerate(integrity.SOURCES)}
        values['/usr/bin/python3.11'] = 'f' * 64
        with patch.object(integrity.os.path, 'realpath', return_value='/usr/bin/python3.11'), \
                patch.object(integrity, '_digest', side_effect=lambda path, owner=0: values[path]):
            payload = integrity.build_manifest(owner=123)
        self.assertEqual(payload, {
            'version': 1,
            'interpreter': {'path': '/usr/bin/python3.11', 'sha256': 'f' * 64},
            'sources': {path: values[path] for path in integrity.SOURCES},
        })

    def test_manifest_refuses_source_set_or_unprivileged_cli(self):
        with self.assertRaisesRegex(RuntimeError, 'integrity manifest unavailable'):
            integrity.build_manifest(sources=integrity.SOURCES[:-1], owner=os.getuid())
        with patch.object(integrity.sys, 'platform', 'linux'), patch.object(integrity.os, 'geteuid', return_value=1000):
            with self.assertRaisesRegex(RuntimeError, 'integrity manifest unavailable'):
                integrity.main()

    def test_written_shape_is_canonical_ascii(self):
        payload = {'version': 1, 'interpreter': {'path': '/x', 'sha256': 'a' * 64}, 'sources': {}}
        with tempfile.TemporaryDirectory() as directory:
            sources = tuple(str(Path(directory) / name) for name in ('entry.py', 'bootstrap.py', 'ledger.py'))
            for source in sources:
                Path(source).write_text('source', encoding='ascii')
            output = str(Path(directory) / 'integrity.json')
            with patch.object(integrity, 'SOURCES', sources), \
                    patch.object(integrity, '_open_protected',
                                 side_effect=lambda path, owner=0: os.open(path, os.O_RDONLY)):
                self.assertIs(integrity.write_manifest(payload, output, owner=os.getuid()), payload)
            self.assertEqual(json.loads(Path(output).read_text(encoding='ascii')), payload)
            self.assertEqual(stat.S_IMODE(Path(output).stat().st_mode), 0o600)


if __name__ == '__main__':
    unittest.main()
