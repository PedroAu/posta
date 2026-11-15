import hashlib
import importlib.util
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'scripts/package-iam-transaction-drill.py'
SPEC = importlib.util.spec_from_file_location('iam_drill_package', SCRIPT)
package = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(package)


class IamDrillPackageTest(unittest.TestCase):
    def fixture(self, directory):
        root = Path(directory)
        for index, name in enumerate(package.FILES):
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(f'synthetic source {index}\n')
        return root

    def test_archive_is_reproducible_and_manifest_matches_exact_members(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self.fixture(directory)
            first, manifest = package.build_package(root)
            os.utime(root / package.FILES[0], (1, 1))
            second, second_manifest = package.build_package(root)
            self.assertEqual(first, second)
            self.assertEqual(manifest, second_manifest)
            with zipfile.ZipFile(io.BytesIO(first)) as archive:
                self.assertEqual(set(archive.namelist()), set(package.FILES) | {'manifest.json', 'SHA256SUMS'})
                self.assertEqual(len(archive.namelist()), len(set(archive.namelist())))
                self.assertEqual(json.loads(archive.read('manifest.json')), manifest)
                expected = ''.join(f"{manifest['files'][name]}  {name}\n" for name in package.FILES)
                self.assertEqual(archive.read('SHA256SUMS').decode('ascii'), expected)
                for name in package.FILES:
                    data = archive.read(name)
                    self.assertEqual(data, (root / name).read_bytes())
                    self.assertEqual(hashlib.sha256(data).hexdigest(), manifest['files'][name])
                    self.assertEqual(stat.S_IMODE(archive.getinfo(name).external_attr >> 16), 0o600)
            (root / package.FILES[0]).write_text('modified\n')
            modified, _ = package.build_package(root)
            self.assertNotEqual(hashlib.sha256(first).digest(), hashlib.sha256(modified).digest())

    def test_unavailable_oversized_or_symlink_source_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self.fixture(directory)
            target = root / package.FILES[0]
            target.unlink()
            with self.assertRaises(OSError):
                package.build_package(root)
            target.write_bytes(b'x' * (package.MAX_FILE_BYTES + 1))
            with self.assertRaises(ValueError):
                package.build_package(root)
            target.unlink()
            target.symlink_to(root / package.FILES[1])
            with self.assertRaises(OSError):
                package.build_package(root)

    def test_cli_writes_private_archive_matching_reported_digest(self):
        with tempfile.TemporaryDirectory() as directory:
            result = subprocess.run([sys.executable, str(SCRIPT), '--prepare-local-package'],
                                    check=True, capture_output=True, text=True,
                                    env={**os.environ, 'TMPDIR': directory})
            report = json.loads(result.stdout)
            output = Path(report['path'])
            self.assertEqual(output.parent, Path(directory))
            self.assertEqual(stat.S_IMODE(output.stat().st_mode), 0o600)
            self.assertEqual(hashlib.sha256(output.read_bytes()).hexdigest(), report['sha256'])
            with zipfile.ZipFile(output) as archive:
                self.assertEqual(json.loads(archive.read('manifest.json')), report['manifest'])
        self.assertFalse(output.exists())

    @unittest.skipUnless(shutil.which('sha256sum'), 'sha256sum unavailable')
    def test_exported_checksums_detect_tampering_after_extraction(self):
        with tempfile.TemporaryDirectory() as source, tempfile.TemporaryDirectory() as destination:
            root = self.fixture(source)
            data, _ = package.build_package(root)
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                archive.extractall(destination)
            command = [shutil.which('sha256sum'), '--check', 'SHA256SUMS']
            result = subprocess.run(command, cwd=destination, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            (Path(destination) / package.FILES[1]).write_text('tampered\n')
            result = subprocess.run(command, cwd=destination, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)


if __name__ == '__main__':
    unittest.main()
