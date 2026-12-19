"""Lot S4b-3b (second slice): the v11 owner SES sender bundle packager.

Lab only. The packager is a pure file builder; nothing here selects it from a catalog.
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import stat
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PACKAGE = load('owner_ses_v11_package_under_test', 'scripts/package-owner-ses-v11-release.py')
EXPECTED = {
    '/opt/posta/libexec/posta-intake-coordinator-openat.py': 0o555,
    '/opt/posta/libexec/posta-owner-ses-v11-supervised-openat.py': 0o555,
    '/opt/posta/libexec/posta_owner_ses_pair_peer.py': 0o444,
    '/opt/posta/libexec/posta_owner_ses_handoff_pair.py': 0o444,
    '/opt/posta/libexec/posta-owner-ses-writer-openat.py': 0o444,
    '/opt/posta/libexec/posta_owner_ses_tls_writer.py': 0o444,
    '/opt/posta-supervisor/lib/posta_supervisor_owner_ses_veto.py': 0o444,
    '/opt/posta-supervisor/lib/posta_supervisor_owner_ses_handoff.py': 0o444,
}


def snapshot(directory):
    """Relative path -> (kind, mode, bytes) of a whole tree, links not followed."""
    out = {}
    for path in sorted(Path(directory).rglob('*')):
        info = os.lstat(path)
        relative = path.relative_to(directory).as_posix()
        if stat.S_ISREG(info.st_mode):
            out[relative] = ('file', stat.S_IMODE(info.st_mode), path.read_bytes())
        elif stat.S_ISDIR(info.st_mode):
            out[relative] = ('dir', stat.S_IMODE(info.st_mode), None)
        else:
            out[relative] = ('other', stat.S_IMODE(info.st_mode), os.readlink(path) if stat.S_ISLNK(info.st_mode) else None)
    return out


class Base(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp(prefix='s4b3b2-package-'))
        self.addCleanup(shutil.rmtree, self.directory)
        self.inputs = self.directory / 'inputs'
        self.inputs.mkdir()
        PACKAGE.collect_inputs(ROOT, self.inputs)

    def build(self, name='out', inputs=None):
        return PACKAGE.build_bundle(self.inputs if inputs is None else inputs, self.directory / name)


class ContentTest(Base):
    def test_the_pins_are_read_from_the_verifier_and_are_the_documented_eight(self):
        self.assertEqual(dict(PACKAGE.pins()), EXPECTED)

    def test_a_verifier_that_pins_a_different_number_or_repeated_paths_is_not_packaged(self):
        from unittest.mock import patch
        pinned = tuple(PACKAGE._load_verifier().helper_pins)
        for name, value in (('seven', pinned[:-1]), ('nine', pinned + (('/opt/posta/libexec/x.py', 0o444),)),
                            ('repeated', pinned[:-1] + (pinned[0],))):
            class Other:
                helper_pins = value
            with self.subTest(name=name), patch.object(PACKAGE, '_load_verifier', lambda: Other):
                with self.assertRaises(PACKAGE.PackageError):
                    PACKAGE.pins()

    def test_the_bundle_holds_exactly_the_eight_files_at_the_pinned_modes_and_the_manifest(self):
        self.build()
        tree = snapshot(self.directory / 'out')
        files = {'/' + key[len('files/'):]: value for key, value in tree.items()
                 if key.startswith('files/') and value[0] == 'file'}
        self.assertEqual({key: value[1] for key, value in files.items()}, EXPECTED)
        self.assertEqual(tree['manifest.json'][1], 0o444)
        self.assertEqual({key for key, value in tree.items() if value[0] == 'file'},
                         {'manifest.json'} | {'files' + key for key in EXPECTED})
        self.assertEqual({key for key, value in tree.items() if value[0] != 'file'} - {'files'},
                         {'files/opt', 'files/opt/posta', 'files/opt/posta/libexec', 'files/opt/posta-supervisor',
                          'files/opt/posta-supervisor/lib'})

    def test_every_file_is_the_checkout_file_and_the_manifest_records_it(self):
        self.build()
        manifest = json.loads((self.directory / 'out/manifest.json').read_bytes())
        self.assertEqual(manifest['protocol'], 'POSTA_OWNER_SES_V11_BUNDLE_V1')
        self.assertEqual(set(manifest), {'protocol', 'files', 'sources'})
        for path, mode in EXPECTED.items():
            name = path.rsplit('/', 1)[1].replace('posta-intake-coordinator-openat', 'posta_intake_coordinator_openat')
            raw = (ROOT / 'scripts' / name).read_bytes()
            self.assertEqual((self.directory / 'out/files' / path.lstrip('/')).read_bytes(), raw)
            self.assertEqual(manifest['sources'][path], hashlib.sha256(raw).hexdigest())
            self.assertIn({'mode': format(mode, '04o'), 'path': path, 'sha256': hashlib.sha256(raw).hexdigest(),
                           'size': len(raw)}, manifest['files'])
        self.assertEqual(len(manifest['files']), 8)
        self.assertEqual(len(manifest['sources']), 8)

    def test_the_returned_digest_is_the_manifest_digest(self):
        digest = self.build()
        self.assertEqual(digest, hashlib.sha256((self.directory / 'out/manifest.json').read_bytes()).hexdigest())

    def test_no_real_identifier_or_secret_shape_is_in_the_manifest(self):
        self.build()
        text = (self.directory / 'out/manifest.json').read_text()
        self.assertNotRegex(text, r'arn:aws|\b\d{12}\b|[\w.+-]+@[\w-]+\.[a-z]{2,}')


class DeterminismTest(Base):
    def test_two_runs_are_byte_identical_even_with_another_umask_and_later_input_times(self):
        first = self.build('one')
        old = os.umask(0o077)
        try:
            for name in os.listdir(self.inputs):
                os.utime(self.inputs / name, (1, 1))
            second = self.build('two')
        finally:
            os.umask(old)
        self.assertEqual(first, second)
        self.assertEqual(snapshot(self.directory / 'one'), snapshot(self.directory / 'two'))

    def test_two_runs_from_the_checkout_cli_path_are_identical(self):
        outputs = []
        for name in ('a', 'b'):
            PACKAGE.main(['x', '--repo', str(ROOT), '--output', str(self.directory / name)])
            outputs.append(snapshot(self.directory / name))
        self.assertEqual(outputs[0], outputs[1])


class RefusalTest(Base):
    def assertRefused(self, inputs=None, name='out'):
        with self.assertRaises((PACKAGE.PackageError, OSError)):
            self.build(name, inputs)
        self.assertFalse(os.path.lexists(self.directory / name))
        self.assertEqual([item for item in os.listdir(self.directory) if item.startswith('.v11-bundle-')], [])

    def test_a_missing_input_is_refused_for_each_of_the_eight(self):
        for name in sorted(os.listdir(self.inputs)):
            with self.subTest(name=name):
                (self.inputs / name).rename(self.directory / 'hold')
                try:
                    self.assertRefused()
                finally:
                    (self.directory / 'hold').rename(self.inputs / name)

    def test_an_extra_file_directory_or_link_is_refused(self):
        for kind in ('file', 'directory', 'symlink', 'hidden', 'pyc'):
            with self.subTest(kind=kind):
                extra = self.inputs / ('.hidden' if kind == 'hidden' else 'x.pyc' if kind == 'pyc' else 'extra.py')
                if kind == 'directory':
                    extra.mkdir()
                elif kind == 'symlink':
                    extra.symlink_to('posta_owner_ses_pair_peer.py')
                else:
                    extra.write_bytes(b'x')
                try:
                    self.assertRefused()
                finally:
                    if kind == 'directory':
                        extra.rmdir()
                    else:
                        extra.unlink()

    def test_a_symlinked_input_is_refused_for_each_of_the_eight(self):
        for name in sorted(os.listdir(self.inputs)):
            with self.subTest(name=name):
                real = self.inputs / name
                saved = real.read_bytes()
                real.unlink()
                target = self.directory / 'elsewhere'
                target.write_bytes(saved)
                real.symlink_to(target)
                try:
                    self.assertRefused()
                finally:
                    real.unlink()
                    real.write_bytes(saved)

    def test_a_directory_hard_link_or_empty_file_in_place_of_an_input_is_refused(self):
        name = 'posta_owner_ses_pair_peer.py'
        path = self.inputs / name
        saved = path.read_bytes()
        path.unlink()
        path.mkdir()
        self.assertRefused()
        path.rmdir()
        path.write_bytes(saved)
        os.link(path, self.directory / 'second-name')
        self.assertRefused()
        os.unlink(self.directory / 'second-name')
        path.write_bytes(b'')
        self.assertRefused()

    def test_an_existing_output_is_never_reused(self):
        self.build()
        before = snapshot(self.directory / 'out')
        with self.assertRaises(PACKAGE.PackageError):
            self.build()
        self.assertEqual(snapshot(self.directory / 'out'), before)

    def test_an_input_directory_that_is_a_symlink_is_refused(self):
        link = self.directory / 'linked'
        link.symlink_to(self.inputs)
        self.assertRefused(link)

    def test_the_checkout_path_refuses_a_symlinked_or_missing_script(self):
        repo = self.directory / 'repo'
        (repo / 'scripts').mkdir(parents=True)
        for name in os.listdir(self.inputs):
            source = 'posta_intake_coordinator_openat.py' if name == 'posta-intake-coordinator-openat.py' else name
            shutil.copyfile(self.inputs / name, repo / 'scripts' / source)
        staging = self.directory / 'stage'
        staging.mkdir()
        PACKAGE.collect_inputs(repo, staging)
        victim = repo / 'scripts/posta_owner_ses_tls_writer.py'
        saved = victim.read_bytes()
        victim.unlink()
        for kind in ('missing', 'symlink'):
            if kind == 'symlink':
                (self.directory / 'real').write_bytes(saved)
                victim.symlink_to(self.directory / 'real')
            with self.subTest(kind=kind):
                stage = self.directory / ('stage-' + kind)
                stage.mkdir()
                with self.assertRaises((PACKAGE.PackageError, OSError)):
                    PACKAGE.collect_inputs(repo, stage)

    def test_an_output_directory_that_appears_in_the_race_window_is_never_replaced(self):
        real = PACKAGE._rename_noreplace
        out = self.directory / 'raced'

        def racing(source, destination):
            Path(destination).mkdir()
            real(source, destination)
        for force_fallback in (False, True):
            with self.subTest(fallback=force_fallback):
                if out.exists():
                    out.rmdir()
                with patch.object(PACKAGE, '_rename_noreplace', racing), \
                        patch.object(PACKAGE.sys, 'platform', 'darwin' if force_fallback else PACKAGE.sys.platform):
                    with self.assertRaises(OSError):
                        PACKAGE.build_bundle(self.inputs, out)
                self.assertEqual(os.listdir(out), [])
                self.assertEqual([i for i in os.listdir(self.directory) if i.startswith('.v11-bundle-')], [])

    def test_the_no_replace_move_refuses_an_existing_target_with_either_implementation(self):
        for index, platform in enumerate((PACKAGE.sys.platform, 'darwin')):
            with self.subTest(platform=platform), patch.object(PACKAGE.sys, 'platform', platform):
                source, target = self.directory / ('s-%d' % index), self.directory / ('t-%d' % index)
                source.mkdir()
                (source / 'f').write_bytes(b'1')
                target.mkdir()
                with self.assertRaises(OSError):
                    PACKAGE._rename_noreplace(source, target)
                self.assertTrue((source / 'f').exists())
                self.assertEqual(os.listdir(target), [])
                target.rmdir()
                PACKAGE._rename_noreplace(source, target)
                self.assertEqual((target / 'f').read_bytes(), b'1')

    def test_the_returned_digest_is_the_in_memory_manifest_even_if_the_file_is_swapped_after_the_move(self):
        real = PACKAGE._rename_noreplace

        def swapping(source, destination):
            real(source, destination)
            os.chmod(Path(destination) / 'manifest.json', 0o644)
            (Path(destination) / 'manifest.json').write_bytes(b'{}')
        with patch.object(PACKAGE, '_rename_noreplace', swapping):
            digest = self.build('swapped')
        expected = hashlib.sha256(PACKAGE.canonical(PACKAGE.manifest_for(PACKAGE._read_inputs(self.inputs)))).hexdigest()
        self.assertEqual(digest, expected)

    def test_a_symlinked_output_parent_is_refused(self):
        real = self.directory / 'real-parent'
        real.mkdir()
        link = self.directory / 'link-parent'
        link.symlink_to(real)
        with self.assertRaises(PACKAGE.PackageError):
            PACKAGE.build_bundle(self.inputs, link / 'out')
        self.assertEqual(os.listdir(real), [])

    def test_a_short_read_is_refused(self):
        target = self.inputs / 'posta_owner_ses_pair_peer.py'
        real_read = os.read
        with patch.object(PACKAGE.os, 'read', lambda fd, n: real_read(fd, 3)):
            with self.assertRaises(PACKAGE.PackageError):
                PACKAGE.read_regular(target)

    def test_a_non_empty_staging_directory_is_refused(self):
        with self.assertRaises(PACKAGE.PackageError):
            PACKAGE.collect_inputs(ROOT, self.inputs)

    def test_the_cli_takes_exactly_repo_and_output(self):
        for argv in (['x'], ['x', '--repo', str(ROOT)], ['x', '--repo', str(ROOT), '--output', 'a', 'b'],
                     ['x', '--output', 'a', '--repo', str(ROOT)]):
            with self.subTest(argv=argv), self.assertRaises(PACKAGE.PackageError):
                PACKAGE.main(argv)


class VerifierRoundTripTest(Base):
    """The bundle manifest verifies under SupervisedOwnerSesV11ReleaseVerifier, and any tampering does not."""

    def verifier(self, bundle, sources=None, files=None):
        cls = PACKAGE._load_verifier()
        manifest = json.loads((bundle / 'manifest.json').read_bytes())
        root = bundle / 'files'

        def read(path, limit, capture=True):
            target = root / path.lstrip('/')
            info = os.lstat(target)
            raw = target.read_bytes()
            return raw, (info.st_dev, info.st_ino, 0, 0, info.st_mode, info.st_nlink, len(raw), 0, 0)
        value = cls.__new__(cls)
        value.captured = {path: (root / path.lstrip('/')).read_bytes() for path in EXPECTED} if files is None else files
        value.manifest = {'sources': manifest['sources'] if sources is None else sources}
        value._closed = False
        value.read_protected = read
        return value

    def test_the_packaged_manifest_is_accepted(self):
        self.build()
        loaded = self.verifier(self.directory / 'out')._load_helper_contracts()
        self.assertEqual(set(loaded), set(EXPECTED))

    def test_tampering_any_file_mode_or_manifest_entry_is_refused(self):
        self.build()
        bundle = self.directory / 'out'
        for path, mode in EXPECTED.items():
            target = bundle / 'files' / path.lstrip('/')
            os.chmod(target.parent, 0o755)
            os.chmod(target, 0o644)
            original = target.read_bytes()
            with self.subTest(case='bytes', path=path):
                target.write_bytes(original + b'#')
                os.chmod(target, mode)
                with self.assertRaises(RuntimeError):
                    self.verifier(bundle)._load_helper_contracts()
            os.chmod(target, 0o644)
            target.write_bytes(original)
            for wrong in (0o644, 0o755, 0o400, mode ^ 0o111):
                with self.subTest(case='mode', path=path, wrong=oct(wrong)):
                    os.chmod(target, wrong)
                    with self.assertRaises(RuntimeError):
                        self.verifier(bundle)._load_helper_contracts()
            os.chmod(target, mode)
            with self.subTest(case='digest', path=path):
                sources = json.loads((bundle / 'manifest.json').read_bytes())['sources']
                sources[path] = '0' * 64
                with self.assertRaises(RuntimeError):
                    self.verifier(bundle, sources=sources)._load_helper_contracts()
            with self.subTest(case='unlisted', path=path):
                sources = json.loads((bundle / 'manifest.json').read_bytes())['sources']
                del sources[path]
                with self.assertRaises(RuntimeError):
                    self.verifier(bundle, sources=sources)._load_helper_contracts()
        self.verifier(bundle)._load_helper_contracts()


class UnreachableTest(unittest.TestCase):
    def test_nothing_but_the_installer_and_the_tests_names_the_packager(self):
        names = ('package-owner-ses-v11-release', 'install-owner-ses-v11-bundle')
        for base in ('scripts', 'infra', 'server', '.github'):
            for path in (ROOT / base).rglob('*'):
                if (path.is_file() and '__pycache__' not in path.parts and path.suffix in (
                        '.py', '.mjs', '.js', '.sh', '.service', '.yaml', '.yml', '.json')):
                    if path.name in ('package-owner-ses-v11-release.py', 'install-owner-ses-v11-bundle.py'):
                        continue
                    text = path.read_text(errors='ignore')
                    for name in names:
                        self.assertNotIn(name, text, (str(path.relative_to(ROOT)), name))

    def test_the_packager_never_spawns_and_has_no_network_or_host_path_writes(self):
        import ast
        tree = ast.parse((ROOT / 'scripts/package-owner-ses-v11-release.py').read_text())
        imports = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imports |= {alias.name.split('.')[0] for alias in node.names}
            elif isinstance(node, ast.ImportFrom):
                imports.add((node.module or '').split('.')[0])
        self.assertEqual(imports - {'ctypes', 'errno', 'hashlib', 'importlib', 'json', 'os', 'pathlib', 'shutil', 'stat', 'sys', 'tempfile'},
                         set())


if __name__ == '__main__':
    unittest.main()
