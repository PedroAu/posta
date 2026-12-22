"""Lot S4b-3b (second slice): inert installer functions for the v11 owner SES sender bundle.

Lab only. Nothing here reaches the installer from a catalog, role profile or the E7 orchestrator.
"""
import ast
import re
import hashlib
import importlib.util
import inspect
import json
import os
from pathlib import Path
import shutil
import stat
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


INSTALL = load('owner_ses_v11_install_under_test', 'scripts/install-owner-ses-v11-bundle.py')
PACKAGE = INSTALL.PACKAGER
LAUNCHER = load('owner_ses_v11_launcher_for_install_test', 'scripts/posta-owner-ses-v11-supervised-openat.py')
UNIT = ROOT / 'infra/aws/candidates/owner-ses-v11/posta-owner-ses.service'
INERT_UNIT = ROOT / 'infra/aws/candidates/owner-ses-inert/posta-owner-ses.service'
HANDOFF = '/opt/posta/libexec/posta_owner_ses_handoff_pair.py'
CREDENTIAL = '/etc/posta/intake/posta-owner-ses-handoff-pair-sha256'
PINS = dict(PACKAGE.pins())


def resolved_unit():
    """The candidate with its one E4 placeholder replaced by a fixture file name."""
    return UNIT.read_bytes().replace(b'@POSTA_OWNER_SES_CREDENTIAL_SOURCE@', b'posta-owner-ses-credentials.fixture')


class Base(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp(prefix='s4b3b2-install-'))
        self.addCleanup(shutil.rmtree, self.directory)
        inputs = self.directory / 'inputs'
        inputs.mkdir()
        PACKAGE.collect_inputs(ROOT, inputs)
        self.bundle = self.directory / 'bundle'
        self.digest = PACKAGE.build_bundle(inputs, self.bundle)
        self.root = self.directory / 'host'
        for path in list(PINS) + [CREDENTIAL, INSTALL.UNIT]:
            (self.root / path.lstrip('/')).parent.mkdir(parents=True, exist_ok=True)
        self.owner = os.geteuid()

    def file(self, path):
        return self.bundle / 'files' / path.lstrip('/')

    def unlock(self, path):
        for part in (path, *path.parents):
            if part == self.directory:
                break
            os.chmod(part, 0o755 if part.is_dir() else 0o644)

    def install(self, unit=None, digest=None):
        return INSTALL.install(self.bundle, digest or self.digest, resolved_unit() if unit is None else unit,
                               root=self.root, owner=self.owner)

    def installed(self):
        return sorted(path.relative_to(self.root).as_posix() for path in self.root.rglob('*') if path.is_file())


class InstallSignatureTest(unittest.TestCase):
    def test_install_takes_no_caller_candidate(self):
        # The unit is always compared with the reviewed repo candidate: a caller-supplied
        # candidate would let any unit through (QA round 2, N1).
        import inspect
        self.assertEqual(list(inspect.signature(INSTALL.install).parameters),
                         ['bundle', 'expected_manifest_sha256', 'unit', 'root', 'owner'])


class VerifyBundleTest(Base):
    def test_the_packaged_bundle_is_accepted_and_returns_the_pinned_bytes(self):
        contents = INSTALL.verify_bundle(self.bundle, self.digest)
        self.assertEqual(set(contents), set(PINS))
        for path, raw in contents.items():
            self.assertEqual(raw, self.file(path).read_bytes())

    def test_a_wrong_or_malformed_manifest_digest_is_refused(self):
        for value in ('0' * 64, self.digest.upper(), self.digest[:-1], '', None, 7, self.digest + '\n'):
            with self.subTest(value=value), self.assertRaises(PACKAGE.PackageError):
                INSTALL.verify_bundle(self.bundle, value)

    def test_a_tampered_file_is_refused_even_with_the_manifest_digest_unchanged(self):
        for path in PINS:
            with self.subTest(path=path):
                target = self.file(path)
                self.unlock(target)
                original = target.read_bytes()
                target.write_bytes(original + b'#')
                try:
                    with self.assertRaises(PACKAGE.PackageError):
                        INSTALL.verify_bundle(self.bundle, self.digest)
                finally:
                    target.write_bytes(original)
                    os.chmod(target, PINS[path])

    def test_a_changed_mode_is_refused_by_the_verifier(self):
        for path, mode in PINS.items():
            for wrong in (0o644, 0o755, 0o400, mode ^ 0o111, mode | 0o022):
                with self.subTest(path=path, wrong=oct(wrong)):
                    os.chmod(self.file(path), wrong)
                    try:
                        with self.assertRaises(RuntimeError):
                            INSTALL.verify_bundle(self.bundle, self.digest)
                    finally:
                        os.chmod(self.file(path), mode)

    def test_an_extra_missing_or_linked_entry_is_refused(self):
        files = self.bundle / 'files'
        for kind in ('file', 'dir', 'symlink', 'nested-file', 'root-file', 'missing', 'swapped-for-link', 'files-link'):
            with self.subTest(kind=kind):
                undo = []
                if kind == 'file':
                    extra = files / 'opt/posta/libexec/extra.py'
                    extra.write_bytes(b'x')
                    undo.append(extra.unlink)
                elif kind == 'dir':
                    extra = files / 'etc'
                    extra.mkdir()
                    undo.append(extra.rmdir)
                elif kind == 'symlink':
                    extra = files / 'opt/posta/libexec/link.py'
                    extra.symlink_to('posta_owner_ses_pair_peer.py')
                    undo.append(extra.unlink)
                elif kind == 'nested-file':
                    extra = files / 'opt/posta/libexec/sub'
                    extra.mkdir()
                    (extra / 'a').write_bytes(b'x')
                    undo.append(lambda extra=extra: shutil.rmtree(extra))
                elif kind == 'root-file':
                    extra = self.bundle / 'extra.json'
                    extra.write_bytes(b'{}')
                    undo.append(extra.unlink)
                elif kind == 'missing':
                    target = self.file(HANDOFF)
                    saved = target.read_bytes()
                    target.unlink()
                    undo.append(lambda target=target, saved=saved: (target.write_bytes(saved), os.chmod(target, PINS[HANDOFF])))
                elif kind == 'swapped-for-link':
                    target = self.file(HANDOFF)
                    saved = target.read_bytes()
                    target.unlink()
                    elsewhere = self.directory / 'elsewhere'
                    elsewhere.write_bytes(saved)
                    target.symlink_to(elsewhere)
                    undo.append(lambda target=target, saved=saved: (target.unlink(), target.write_bytes(saved),
                                                                    os.chmod(target, PINS[HANDOFF])))
                else:
                    moved = self.directory / 'real-files'
                    files.rename(moved)
                    files.symlink_to(moved)
                    undo.append(lambda moved=moved: (files.unlink(), moved.rename(files)))
                try:
                    with self.assertRaises((PACKAGE.PackageError, OSError)):
                        INSTALL.verify_bundle(self.bundle, self.digest)
                finally:
                    for action in undo:
                        action()
        INSTALL.verify_bundle(self.bundle, self.digest)

    def test_a_hard_linked_file_is_refused(self):
        os.link(self.file(HANDOFF), self.directory / 'second-name')
        with self.assertRaises((PACKAGE.PackageError, RuntimeError)):
            INSTALL.verify_bundle(self.bundle, self.digest)

    def test_a_consistently_rewritten_manifest_is_refused_when_it_is_not_the_approved_one(self):
        manifest = json.loads((self.bundle / 'manifest.json').read_bytes())
        manifest['sources'][HANDOFF] = '0' * 64
        self.unlock(self.bundle / 'manifest.json')
        (self.bundle / 'manifest.json').write_bytes(PACKAGE.canonical(manifest))
        with self.assertRaises(PACKAGE.PackageError):
            INSTALL.verify_bundle(self.bundle, self.digest)
        # Even when the attacker also supplies the digest of the rewritten manifest the bytes disagree.
        new = hashlib.sha256((self.bundle / 'manifest.json').read_bytes()).hexdigest()
        with self.assertRaises(PACKAGE.PackageError):
            INSTALL.verify_bundle(self.bundle, new)

    def test_manifest_shape_variants_are_refused_even_with_their_own_digest(self):
        good = json.loads((self.bundle / 'manifest.json').read_bytes())
        variants = {
            'extra-key': {**good, 'x': 1},
            'wrong-protocol': {**good, 'protocol': 'OTHER'},
            'dropped-source': {**good, 'sources': {k: v for k, v in good['sources'].items() if k != HANDOFF}},
            'extra-source': {**good, 'sources': {**good['sources'], '/opt/posta/libexec/extra.py': '1' * 64}},
            'wrong-mode-field': {**good, 'files': [{**item, 'mode': '0777'} for item in good['files']]},
        }
        self.unlock(self.bundle / 'manifest.json')
        original = (self.bundle / 'manifest.json').read_bytes()
        for name, value in variants.items():
            with self.subTest(name=name):
                raw = PACKAGE.canonical(value)
                (self.bundle / 'manifest.json').write_bytes(raw)
                with self.assertRaises(PACKAGE.PackageError):
                    INSTALL.verify_bundle(self.bundle, hashlib.sha256(raw).hexdigest())
        for name, raw in {'not-canonical': json.dumps(good, indent=2).encode(), 'duplicate-key':
                          original.replace(b'{"files"', b'{"protocol":"x","files"', 1), 'garbage': b'{', 'non-ascii': b'\xff'}.items():
            with self.subTest(name=name):
                (self.bundle / 'manifest.json').write_bytes(raw)
                with self.assertRaises(PACKAGE.PackageError):
                    INSTALL.verify_bundle(self.bundle, hashlib.sha256(raw).hexdigest())

    def test_the_v11_verifier_decides_and_a_refusal_there_refuses_the_install_before_any_write(self):
        class Refusing(PACKAGE._load_verifier()):
            def _load_helper_contracts(self):
                raise RuntimeError('refused')
        with patch.object(PACKAGE, '_load_verifier', lambda: Refusing):
            with self.assertRaises(RuntimeError):
                self.install()
        self.assertEqual(self.installed(), [])

    def test_the_verifier_used_is_the_v11_class_not_the_parent(self):
        seen = []
        cls = PACKAGE._load_verifier()

        class Spy(cls):
            def _load_helper_contracts(self):
                seen.append(type(self).helper_pins)
                return super()._load_helper_contracts()
        with patch.object(PACKAGE, '_load_verifier', lambda: Spy):
            INSTALL.verify_bundle(self.bundle, self.digest)
        self.assertEqual(len(seen), 1)
        self.assertEqual(dict(seen[0]), PINS)


class UnitTest(Base):
    def test_the_candidate_as_it_is_still_carries_the_e4_placeholder_and_is_refused(self):
        with self.assertRaises(PACKAGE.PackageError):
            INSTALL.check_unit(UNIT.read_bytes())
        with self.assertRaises(PACKAGE.PackageError):
            self.install(unit=UNIT.read_bytes())
        self.assertEqual(self.installed(), [])

    def test_the_resolved_candidate_is_accepted(self):
        self.assertEqual(INSTALL.check_unit(resolved_unit()), resolved_unit())

    def test_any_left_over_token_is_refused_wherever_it_sits(self):
        base = resolved_unit()
        for token in (b'@POSTA_X@', b'@a@', b'@lower.case-1@', b'@POSTA_OWNER_SES_CREDENTIAL_SOURCE@', b'@%@',
                      b'@A B@', b'@@', b'@', b'@POSTA\\\nX@'):
            for where in ('start', 'end', 'comment', 'value', 'source'):
                unit = {'start': token + b'\n' + base, 'end': base + b'\n' + token,
                        'comment': base + b'\n# ' + token + b'\n',
                        'value': base.replace(b'PrivateNetwork=yes', b'PrivateNetwork=' + token),
                        'source': UNIT.read_bytes().replace(b'@POSTA_OWNER_SES_CREDENTIAL_SOURCE@', token)}[where]
                with self.subTest(token=token, where=where), self.assertRaises(PACKAGE.PackageError):
                    INSTALL.check_unit(unit)

    def test_the_evil_units_the_qa_found_are_refused(self):
        launcher = INSTALL.LAUNCHER.encode()
        base = resolved_unit()
        exec_line = b'ExecStart=/usr/bin/python3 -I -B ' + launcher
        evil = {
            'shell-wrapper': base.replace(exec_line, b'ExecStart=/bin/sh -c "exec /tmp/evil" /usr/bin/python3 -I -B ' + launcher),
            'exec-start-pre': base.replace(exec_line, b'ExecStartPre=+/tmp/evil\n' + exec_line),
            'two-line-root': b'[Service]\nUser=root\n' + exec_line + b'\n',
            'launcher-in-description': b'[Service]\nDescription=' + launcher + b'\nExecStart=/bin/true\n',
            'hardening-dropped': base.replace(b'PrivateNetwork=yes', b'PrivateNetwork=no'),
            'af-inet-added': base.replace(b'RestrictAddressFamilies=AF_UNIX', b'RestrictAddressFamilies=AF_UNIX AF_INET'),
            'appended-line': base + b'ExecStartPost=/tmp/evil\n',
            'trailing-newline-less': base.rstrip(b'\n'),
            'inert-unit': INERT_UNIT.read_bytes(),
        }
        for name, unit in evil.items():
            with self.subTest(name=name):
                self.assertNotEqual(unit, base)
                with self.assertRaises(PACKAGE.PackageError):
                    INSTALL.check_unit(unit)
                with self.assertRaises(PACKAGE.PackageError):
                    self.install(unit=unit)
                self.assertEqual(self.installed(), [])

    def test_only_a_plain_file_name_may_replace_the_placeholder(self):
        source = UNIT.read_bytes()
        for good in (b'posta-owner-ses-credentials.fixture', b'a', b'A_1.b-c'):
            INSTALL.check_unit(source.replace(b'@POSTA_OWNER_SES_CREDENTIAL_SOURCE@', good))
        for bad in (b'', b'../x', b'a/../b', b'a..b', b'/abs', b'a b', b'a\tb', b'a\nExecStartPre=/x', b'-x', b'.hidden',
                    b'a/b', b'x' * 129, b'\xc3\xa9', b'a@b'):
            with self.subTest(bad=bad), self.assertRaises(PACKAGE.PackageError):
                INSTALL.check_unit(source.replace(b'@POSTA_OWNER_SES_CREDENTIAL_SOURCE@', bad))

    def test_the_comparison_candidate_must_have_exactly_one_placeholder_and_no_other_at_sign(self):
        for candidate in (b'x', UNIT.read_bytes() + b'@POSTA_OWNER_SES_CREDENTIAL_SOURCE@', UNIT.read_bytes() + b'@',
                          'text'):
            with self.subTest(candidate=str(candidate)[:20]), self.assertRaises(PACKAGE.PackageError):
                INSTALL.check_unit(resolved_unit(), candidate)

    def test_the_unit_that_is_not_bytes_or_is_oversized_is_refused(self):
        for unit in ('text', None, b'', resolved_unit() + b'#' * INSTALL.UNIT_LIMIT):
            with self.subTest(unit=str(unit)[:20]), self.assertRaises(PACKAGE.PackageError):
                INSTALL.check_unit(unit)

    def test_the_launcher_path_matches_the_unit_candidate_and_the_pin(self):
        self.assertIn(INSTALL.LAUNCHER, PINS)
        self.assertEqual(INSTALL.LAUNCHER, LAUNCHER.LAUNCHER)
        self.assertIn(b'ExecStart=/usr/bin/python3 -I -B ' + INSTALL.LAUNCHER.encode(), UNIT.read_bytes())


class InstallTest(Base):
    def test_installs_the_eight_files_the_credential_and_the_unit_with_the_expected_modes(self):
        paths = self.install()
        self.assertEqual(len(paths), 10)
        for path, mode in PINS.items():
            target = self.root / path.lstrip('/')
            self.assertEqual(target.read_bytes(), self.file(path).read_bytes())
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), mode)
        unit = self.root / INSTALL.UNIT.lstrip('/')
        self.assertEqual(unit.read_bytes(), resolved_unit())
        self.assertEqual(stat.S_IMODE(unit.stat().st_mode), 0o644)
        self.assertEqual(len(self.installed()), 10)

    def test_the_unit_mode_is_the_one_the_launcher_and_the_supervisor_require(self):
        text = (ROOT / 'scripts/posta-owner-ses-v11-supervised-openat.py').read_text()
        match = re.search(r"base\._open_absolute_file\(UNIT_PATH, \(0,\), (0o[0-7]+), ", text)
        self.assertEqual(int(match.group(1), 8), INSTALL.UNIT_MODE)
        self.assertEqual(LAUNCHER.UNIT_PATH, INSTALL.UNIT)
        release = (ROOT / 'scripts/posta_supervisor_release_v2.py').read_text()
        self.assertIn('0o644', release)

    def test_an_ancestor_symlink_cannot_redirect_a_write_out_of_root(self):
        outside = self.directory / 'outside'
        outside.mkdir()
        shutil.move(self.root / 'etc', outside / 'etc')
        (self.root / 'etc').symlink_to(outside / 'etc')
        with self.assertRaises(OSError):
            self.install()
        self.assertEqual([p for p in outside.rglob('*') if p.is_file()], [])
        self.assertEqual(self.installed(), [])

    def test_a_symlinked_root_or_a_symlinked_middle_component_is_refused(self):
        link = self.directory / 'rootlink'
        link.symlink_to(self.root)
        with self.assertRaises(OSError):
            INSTALL.install(self.bundle, self.digest, resolved_unit(), root=link, owner=self.owner)
        moved = self.directory / 'moved-opt'
        (self.root / 'opt/posta').rename(moved)
        (self.root / 'opt/posta').symlink_to(moved)
        with self.assertRaises(OSError):
            self.install()
        self.assertEqual([p for p in moved.rglob('*') if p.is_file()], [])

    def test_a_foreign_owned_or_group_writable_directory_anywhere_in_the_chain_is_refused(self):
        with self.assertRaises(PACKAGE.PackageError):
            INSTALL.install(self.bundle, self.digest, resolved_unit(), root=self.root, owner=self.owner + 1)
        self.assertEqual(self.installed(), [])
        for relative in ('', 'opt', 'opt/posta', 'etc', 'etc/posta'):
            with self.subTest(relative=relative):
                directory = self.root / relative
                os.chmod(directory, 0o775)
                try:
                    with self.assertRaises(PACKAGE.PackageError):
                        self.install()
                finally:
                    os.chmod(directory, 0o755)
                self.assertEqual(self.installed(), [])

    def test_a_differing_existing_target_anywhere_leaves_nothing_written(self):
        for path in list(PINS) + [CREDENTIAL, INSTALL.UNIT]:
            with self.subTest(path=path):
                shutil.rmtree(self.root)
                for item in list(PINS) + [CREDENTIAL, INSTALL.UNIT]:
                    (self.root / item.lstrip('/')).parent.mkdir(parents=True, exist_ok=True)
                target = self.root / path.lstrip('/')
                target.write_bytes(b'other')
                os.chmod(target, 0o644)
                with self.assertRaises(RuntimeError):
                    self.install()
                self.assertEqual(self.installed(), [path.lstrip('/')])
                self.assertEqual(target.read_bytes(), b'other')

    def test_an_existing_file_of_the_same_size_but_other_bytes_is_refused_and_nothing_is_written(self):
        self.install()
        for path in list(PINS) + [CREDENTIAL, INSTALL.UNIT]:
            with self.subTest(path=path):
                target = self.root / path.lstrip('/')
                original, mode = target.read_bytes(), stat.S_IMODE(target.stat().st_mode)
                os.chmod(target, 0o600)
                target.write_bytes(original[:-1] + bytes([original[-1] ^ 1]))
                os.chmod(target, mode)
                other = self.root / HANDOFF.lstrip('/') if path != HANDOFF else self.root / CREDENTIAL.lstrip('/')
                other.unlink()
                try:
                    with self.assertRaises(RuntimeError):
                        self.install()
                    self.assertFalse(other.exists())
                finally:
                    os.chmod(target, 0o600)
                    target.write_bytes(original)
                    os.chmod(target, mode)
                    self.install()

    def test_the_write_never_replaces_a_file_that_appeared_after_the_plan(self):
        self.install()
        with patch.object(INSTALL, '_plan', lambda *args: 'write'):
            with self.assertRaises(FileExistsError):
                self.install()

    def test_an_existing_identical_file_with_another_mode_is_refused_and_nothing_else_is_written(self):
        self.install()
        unit = self.root / INSTALL.UNIT.lstrip('/')
        os.chmod(unit, 0o444)
        credential = self.root / CREDENTIAL.lstrip('/')
        credential.unlink()
        with self.assertRaises(RuntimeError):
            self.install()
        self.assertFalse(credential.exists())

    def test_the_credential_equals_the_pinned_handoff_pair_digest(self):
        self.install()
        credential = self.root / CREDENTIAL.lstrip('/')
        pinned = json.loads((self.bundle / 'manifest.json').read_bytes())['sources'][HANDOFF]
        repo = hashlib.sha256((ROOT / 'scripts/posta_owner_ses_handoff_pair.py').read_bytes()).hexdigest()
        self.assertEqual(credential.read_bytes(), (pinned + '\n').encode('ascii'))
        self.assertEqual(pinned, repo)
        self.assertEqual(pinned, hashlib.sha256((self.root / HANDOFF.lstrip('/')).read_bytes()).hexdigest())
        self.assertEqual(stat.S_IMODE(credential.stat().st_mode), 0o400)
        self.assertEqual(INSTALL.credential_for(b'x'), (hashlib.sha256(b'x').hexdigest() + '\n').encode())
        self.assertEqual(CREDENTIAL, INSTALL.HANDOFF_PAIR_DIGEST)

    def test_the_launcher_reads_the_installed_credential_back_as_the_pinned_digest(self):
        self.install()
        directory = os.open(self.root / CREDENTIAL.lstrip('/').rsplit('/', 1)[0], os.O_RDONLY | os.O_DIRECTORY)
        try:
            self.assertEqual(LAUNCHER._credential_digest(directory, 'posta-owner-ses-handoff-pair-sha256'),
                             hashlib.sha256((ROOT / 'scripts/posta_owner_ses_handoff_pair.py').read_bytes()).hexdigest())
        finally:
            os.close(directory)

    def test_the_credential_name_and_path_are_the_ones_the_unit_loads(self):
        line = ('LoadCredential=posta-owner-ses-handoff-pair-sha256:' + CREDENTIAL).encode()
        self.assertIn(line, UNIT.read_bytes().splitlines())

    def test_is_idempotent(self):
        self.install()
        before = {path: (self.root / path).stat().st_ino for path in self.installed()}
        self.install()
        self.assertEqual(before, {path: (self.root / path).stat().st_ino for path in self.installed()})

    def test_an_existing_different_file_is_never_replaced(self):
        for path in list(PINS) + [CREDENTIAL, INSTALL.UNIT]:
            with self.subTest(path=path):
                shutil.rmtree(self.root)
                for item in list(PINS) + [CREDENTIAL, INSTALL.UNIT]:
                    (self.root / item.lstrip('/')).parent.mkdir(parents=True, exist_ok=True)
                target = self.root / path.lstrip('/')
                target.write_bytes(b'other')
                os.chmod(target, 0o444)
                with self.assertRaises(RuntimeError):
                    self.install()
                self.assertEqual(target.read_bytes(), b'other')

    def test_a_bad_bundle_unit_or_digest_writes_nothing(self):
        os.chmod(self.file(HANDOFF), 0o644)
        with self.assertRaises(RuntimeError):
            self.install()
        os.chmod(self.file(HANDOFF), PINS[HANDOFF])
        with self.assertRaises(PACKAGE.PackageError):
            self.install(digest='1' * 64)
        with self.assertRaises(PACKAGE.PackageError):
            self.install(unit=UNIT.read_bytes())
        self.assertEqual(self.installed(), [])

    def test_a_missing_or_unsafe_destination_directory_refuses_before_any_write(self):
        shutil.rmtree(self.root / 'etc/systemd')
        with self.assertRaises(OSError):
            self.install()
        self.assertEqual(self.installed(), [])
        (self.root / 'etc/systemd/system').mkdir(parents=True)
        os.chmod(self.root / 'etc/systemd/system', 0o777)
        with self.assertRaises(PACKAGE.PackageError):
            self.install()
        self.assertEqual(self.installed(), [])

    def test_a_symlinked_destination_is_refused(self):
        target = self.root / HANDOFF.lstrip('/')
        elsewhere = self.directory / 'elsewhere'
        elsewhere.write_bytes(b'x')
        target.symlink_to(elsewhere)
        with self.assertRaises((RuntimeError, OSError)):
            self.install()
        self.assertEqual(elsewhere.read_bytes(), b'x')


class InertTest(unittest.TestCase):
    def test_install_has_no_default_root_and_the_module_is_not_a_command(self):
        parameter = inspect.signature(INSTALL.install).parameters['root']
        self.assertIs(parameter.default, inspect.Parameter.empty)
        self.assertEqual(parameter.kind, inspect.Parameter.KEYWORD_ONLY)
        text = (ROOT / 'scripts/install-owner-ses-v11-bundle.py').read_text()
        tree = ast.parse(text)
        self.assertEqual([node.name for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'main'], [])
        self.assertNotIn('__main__', text)
        self.assertNotIn('sys.argv', text)

    def test_the_installer_spawns_nothing_and_touches_no_service_manager(self):
        text = (ROOT / 'scripts/install-owner-ses-v11-bundle.py').read_text()
        tree = ast.parse(text)
        imported = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imported |= {alias.name.split('.')[0] for alias in node.names}
            elif isinstance(node, ast.ImportFrom):
                imported.add((node.module or '').split('.')[0])
        self.assertEqual(imported - {'hashlib', 'importlib', 'ipaddress', 'json', 'os', 'pathlib', 're', 'stat'}, set())
        for word in ('subprocess', 'systemctl', 'daemon-reload', 'os.system', 'Popen'):
            self.assertNotIn(word, text)

    def test_neither_the_catalog_nor_the_orchestrator_nor_prepare_reaches_the_new_pieces(self):
        words = ('install-owner-ses-v11', 'package-owner-ses-v11', 'owner-ses-v11/', 'handoff-pair-sha256',
                 'SupervisedOwnerSesV11')
        for name in ('posta_release_catalog.py', 'install-release-bundle.py', 'build-release-bundle.py',
                     'install-owner-ses-inert-release.py', 'install-owner-ses-release.py'):
            text = (ROOT / 'scripts' / name).read_text()
            for word in words:
                self.assertNotIn(word, text, (name, word))
        # Lot S4b-4a wires the real policy 11: prepare requires the handoff-pair pin credential in the
        # v11 unit and the entry measures that pin and builds the v11 verifier. Exact counts, nothing else;
        # neither reaches the v11 installer nor the packager (the catalog switch is S4b-4c).
        wired = {'prepare-supervisor-integrity.py': {'handoff-pair-sha256': 2},
                 'posta-supervisor-operational-v2.py': {'handoff-pair-sha256': 1, 'SupervisedOwnerSesV11': 2}}
        for name, expected in wired.items():
            text = (ROOT / 'scripts' / name).read_text()
            self.assertEqual({word: text.count(word) for word in words if word in text}, expected, name)

    def test_the_catalog_still_selects_the_inert_sender(self):
        catalog = load('catalog_for_v11_install_test', 'scripts/posta_release_catalog.py')
        sender = catalog.CATALOG['owner-ses']
        self.assertEqual(sender['packager'], 'scripts/package-owner-ses-inert-release.py')
        self.assertNotIn('owner-ses-v11', json.dumps(catalog.CATALOG))


class LedgerTest(unittest.TestCase):
    """Lot S4b-4b-3: the operator step that creates the attempt ledger once, never replacing it."""

    def setUp(self):
        self.directory = Path(tempfile.mkdtemp(prefix='s4b4b3-ledger-'))
        self.addCleanup(shutil.rmtree, self.directory)
        self.root = self.directory / 'host'
        self.parent = self.root / INSTALL.LEDGER_PARENT.lstrip('/')
        self.parent.mkdir(parents=True)
        self.marker = self.root / INSTALL.LEDGER_GENESIS.lstrip('/')
        self.marker.parent.mkdir(parents=True)
        self.owner = os.geteuid()
        self.ledger = self.parent / INSTALL.LEDGER_NAME

    def make(self):
        return INSTALL.install_ledger(root=self.root, owner=self.owner)

    def test_the_path_is_the_one_the_session_uses(self):
        session = load('session_for_ledger_install_test', 'scripts/posta_supervisor_owner_ses_session.py')
        self.assertEqual(INSTALL.LEDGER_PARENT + '/' + INSTALL.LEDGER_NAME, session.LEDGER_PATH)

    def test_it_creates_the_ledger_0700_even_under_a_permissive_or_a_restrictive_umask(self):
        for umask in (0o000, 0o077, 0o022, 0o277):
            with self.subTest(umask=oct(umask)):
                if self.ledger.exists():
                    self.ledger.rmdir()
                    self.marker.unlink()  # a deliberate operator step, see test_a_lost_ledger_is_never_recreated
                previous = os.umask(umask)
                try:
                    self.assertEqual(self.make(), (str(self.ledger), True))
                finally:
                    os.umask(previous)
                info = self.ledger.stat()
                self.assertEqual((stat.S_ISDIR(info.st_mode), oct(stat.S_IMODE(info.st_mode)), info.st_uid),
                                 (True, '0o700', self.owner))

    def test_a_second_run_changes_nothing_and_keeps_what_the_ledger_holds(self):
        self.make()
        record = self.ledger / 'attempt-1.outcome'
        record.write_bytes(b'{"outcome":"sent"}\n')
        before = (record.read_bytes(), sorted(os.listdir(self.ledger)))
        self.assertEqual(self.make(), (str(self.ledger), False))
        self.assertEqual((record.read_bytes(), sorted(os.listdir(self.ledger))), before)

    def test_an_existing_ledger_that_is_not_exactly_a_0700_directory_of_the_owner_is_refused_untouched(self):
        for name, build in (('0755', lambda: (self.ledger.mkdir(), os.chmod(self.ledger, 0o755))),
                            ('0770', lambda: (self.ledger.mkdir(), os.chmod(self.ledger, 0o770))),
                            ('0500', lambda: (self.ledger.mkdir(), os.chmod(self.ledger, 0o500))),
                            ('file', lambda: self.ledger.write_bytes(b'x')),
                            ('symlink', lambda: os.symlink(self.parent, self.ledger))):
            with self.subTest(name=name):
                build()
                before = os.lstat(self.ledger)
                with self.assertRaises(Exception) as caught:
                    self.make()
                self.assertIsInstance(caught.exception, (PACKAGE.PackageError, OSError))
                after = os.lstat(self.ledger)
                self.assertEqual((before.st_mode, before.st_ino), (after.st_mode, after.st_ino))
                if self.ledger.is_symlink() or self.ledger.is_file():
                    self.ledger.unlink()
                else:
                    os.chmod(self.ledger, 0o700)
                    self.ledger.rmdir()

    def test_the_parent_must_exist_and_be_safe_and_nothing_is_created_otherwise(self):
        shutil.rmtree(self.parent)
        with self.assertRaises(Exception):
            self.make()
        self.assertFalse(self.parent.exists())
        self.parent.mkdir(parents=True)
        os.chmod(self.parent, 0o777)
        with self.assertRaises(Exception):
            self.make()
        self.assertFalse(self.ledger.exists())
        os.chmod(self.parent, 0o755)
        # an ancestor that is a symlink redirects nothing
        outside = self.directory / 'outside'
        (outside / 'posta-supervisor').mkdir(parents=True)
        shutil.rmtree(self.root / 'var/lib')
        os.symlink(outside, self.root / 'var/lib')
        with self.assertRaises(Exception):
            self.make()
        self.assertFalse((outside / 'posta-supervisor' / INSTALL.LEDGER_NAME).exists())

    def test_a_lost_ledger_is_never_recreated_silently(self):
        # QA P2-1: an empty replacement of a lost ledger would let a job go out twice.
        self.make()
        self.assertEqual((self.marker.read_bytes(), oct(stat.S_IMODE(self.marker.stat().st_mode))),
                         (INSTALL.GENESIS_CONTENT, '0o444'))
        (self.ledger / 'attempt-1.outcome').write_bytes(b'x')
        shutil.rmtree(self.ledger)  # the host lost it (restore from an old backup, a wiped disk)
        with self.assertRaises(Exception):
            self.make()
        self.assertFalse(self.ledger.exists())
        # The operator's decision, taken after checking the SES record: remove the marker by hand.
        self.marker.unlink()
        self.assertEqual(self.make(), (str(self.ledger), True))

    def test_the_marker_is_written_only_when_this_run_created_the_ledger(self):
        self.ledger.mkdir(mode=0o700)  # an existing ledger (from before the marker) is left alone
        self.assertEqual(self.make(), (str(self.ledger), False))
        self.assertFalse(self.marker.exists())

    def test_a_foreign_marker_or_a_missing_marker_directory_refuses_before_creating_anything(self):
        self.marker.write_bytes(b'something else\n')
        os.chmod(self.marker, 0o444)
        with self.assertRaises(Exception):
            self.make()
        self.assertFalse(self.ledger.exists())
        self.marker.unlink()
        shutil.rmtree(self.marker.parent)
        with self.assertRaises(Exception):
            self.make()
        self.assertFalse(self.ledger.exists())

    def test_a_symlinked_ledger_to_a_0700_directory_is_refused_by_nofollow(self):
        target = self.directory / 'elsewhere'
        target.mkdir(mode=0o700)
        os.symlink(target, self.ledger)
        with self.assertRaises(Exception):
            self.make()
        self.assertTrue(self.ledger.is_symlink())
        self.assertFalse(self.marker.exists())

    @unittest.skipUnless(os.geteuid() == 0, 'ownership checks need root')
    def test_a_ledger_of_another_owner_is_refused_and_the_new_one_belongs_to_the_owner(self):
        self.make()
        self.assertEqual(self.ledger.stat().st_uid, self.owner)
        self.assertEqual(self.marker.stat().st_uid, self.owner)
        os.chown(self.ledger, 1000, 1000)
        with self.assertRaises(Exception):
            self.make()


class SupervisorLibsTest(unittest.TestCase):
    """Lot S4b-4b-4: the owner SES supervisor libraries reach /opt/posta-supervisor/lib byte for byte."""

    def setUp(self):
        self.directory = Path(tempfile.mkdtemp(prefix='s4b4b4-libs-'))
        self.addCleanup(shutil.rmtree, self.directory)
        self.root = self.directory / 'host'
        self.lib = self.root / INSTALL.SUPERVISOR_LIB.strip('/')
        self.lib.mkdir(parents=True)
        self.owner = os.geteuid()
        self.libs = INSTALL.supervisor_libs()

    def make(self):
        return INSTALL.install_supervisor_libs(root=self.root, owner=self.owner)

    def test_the_set_is_exactly_the_libraries_the_entry_measures_under_the_supervisor_lib(self):
        entry = load('entry_for_libs_install_test', 'scripts/posta-supervisor-operational-v2.py')
        measured = {path for path in entry.OWNER_SES_SOURCES if path.startswith('/opt/posta-supervisor/lib/')}
        self.assertEqual(set(self.libs), measured)
        self.assertEqual(len(measured), 6)
        for path, source in self.libs.items():
            self.assertEqual(source, ROOT / 'scripts' / Path(path).name)
            self.assertTrue(source.is_file(), source)

    def test_it_installs_every_library_byte_for_byte_root_0444_and_returns_the_paths(self):
        paths = self.make()
        self.assertEqual(sorted(paths), sorted(str(self.root / p.lstrip('/')) for p in self.libs))
        for path, source in self.libs.items():
            target = self.root / path.lstrip('/')
            info = target.stat()
            self.assertEqual((target.read_bytes(), oct(stat.S_IMODE(info.st_mode)), info.st_uid, info.st_nlink),
                             (source.read_bytes(), '0o444', self.owner, 1), path)
        self.assertEqual(sorted(os.listdir(self.lib)), sorted(Path(p).name for p in self.libs))

    def test_a_second_run_changes_nothing(self):
        self.make()
        before = {name: (self.lib / name).stat().st_ino for name in os.listdir(self.lib)}
        self.make()
        self.assertEqual({name: (self.lib / name).stat().st_ino for name in os.listdir(self.lib)}, before)

    def test_a_different_existing_library_refuses_and_leaves_nothing_written(self):
        names = sorted(Path(p).name for p in self.libs)
        for variant in ('bytes', 'mode', 'link'):
            with self.subTest(variant=variant):
                for name in os.listdir(self.lib):
                    (self.lib / name).chmod(0o644)
                    (self.lib / name).unlink()
                victim = self.lib / names[-1]
                good = (ROOT / 'scripts' / names[-1]).read_bytes()
                victim.write_bytes(good + b'#' if variant == 'bytes' else good)
                if variant == 'link':
                    os.link(victim, self.lib / 'extra-name')
                os.chmod(victim, 0o644 if variant == 'mode' else 0o444)
                with self.assertRaises(Exception):
                    self.make()
                self.assertEqual(sorted(set(os.listdir(self.lib)) - {'extra-name'}), [names[-1]])
                if variant == 'link':
                    (self.lib / 'extra-name').unlink()

    def test_a_symlinked_target_or_a_different_owner_or_group_refuses(self):
        names = sorted(Path(p).name for p in self.libs)
        victim = self.lib / names[0]
        real = self.lib / 'elsewhere.py'
        real.write_bytes((ROOT / 'scripts' / names[0]).read_bytes())
        os.chmod(real, 0o444)
        os.symlink(real, victim)  # a symlink to an identical, 0444 copy is still not the file
        with self.assertRaises(Exception):
            self.make()
        self.assertTrue(victim.is_symlink())
        self.assertEqual(sorted(os.listdir(self.lib)), sorted([names[0], 'elsewhere.py']))
        victim.unlink()
        real.unlink()
        if os.geteuid() == 0:
            for uid, gid in ((1000, 0), (0, 1000), (1000, 1000)):
                self.make()
                os.chown(victim, uid, gid)
                with self.assertRaises(Exception, msg=(uid, gid)):
                    self.make()
                for name in os.listdir(self.lib):
                    (self.lib / name).unlink()
        else:
            self.skipTest('the owner and group variants need root')

    def test_an_empty_or_malformed_library_list_refuses_before_anything_is_written(self):
        for name, sources in (('empty', ()), ('traversal', ('/opt/posta-supervisor/lib/../x.py',)),
                              ('not-python', ('/opt/posta-supervisor/lib/x.sh',)),
                              ('nested', ('/opt/posta-supervisor/lib/sub/x.py',))):
            with self.subTest(name=name):
                with patch.object(INSTALL, '_module', lambda *a, _s=sources: SimpleNamespace(OWNER_SES_SOURCES=_s)):
                    with self.assertRaises(Exception):
                        self.make()
                self.assertEqual(os.listdir(self.lib), [])

    def test_a_missing_or_symlinked_or_unsafe_directory_chain_refuses(self):
        shutil.rmtree(self.root / 'opt')
        with self.assertRaises(Exception):
            self.make()
        outside = self.directory / 'outside'
        (outside / 'posta-supervisor' / 'lib').mkdir(parents=True)
        os.symlink(outside, self.root / 'opt')
        with self.assertRaises(Exception):
            self.make()
        self.assertEqual(os.listdir(outside / 'posta-supervisor' / 'lib'), [])
        os.unlink(self.root / 'opt')
        self.lib.mkdir(parents=True)
        os.chmod(self.lib, 0o777)
        with self.assertRaises(Exception):
            self.make()
        self.assertEqual(os.listdir(self.lib), [])

    def test_the_catalog_and_the_policy_paths_still_do_not_reach_the_installer(self):
        text = (ROOT / 'scripts/posta-supervisor-operational-v2.py').read_text()
        self.assertNotIn('install_supervisor_libs', text)
        self.assertNotIn('install-owner-ses-v11', text)


class WriterUnitTest(unittest.TestCase):
    """Lot S4b-4b-5: the writer unit is rendered from the config on the host, so IPAddressAllow is its pins."""

    PINS = ['52.94.0.10', '52.94.0.11']
    CONFIG = {'protocol': 'POSTA_OWNER_SES_WRITER_CONFIG_V1', 'pinnedAddresses': PINS, 'endpoint': '52.94.0.10'}

    def setUp(self):
        self.directory = Path(tempfile.mkdtemp(prefix='s4b4b5-writer-'))
        self.addCleanup(shutil.rmtree, self.directory)
        self.root = self.directory / 'host'
        self.config = self.root / INSTALL.WRITER_CONFIG.lstrip('/')
        self.unit = self.root / INSTALL.WRITER_UNIT.lstrip('/')
        self.config.parent.mkdir(parents=True)
        self.unit.parent.mkdir(parents=True)
        self.owner = os.geteuid()
        self.put(self.CONFIG)

    def put(self, value, mode=0o444):
        if self.config.exists() or self.config.is_symlink():
            self.config.chmod(0o644)
            self.config.unlink()
        raw = value if isinstance(value, bytes) else json.dumps(value).encode()
        self.config.write_bytes(raw)
        os.chmod(self.config, mode)

    def make(self):
        return INSTALL.install_writer_unit(root=self.root, owner=self.owner)

    def test_the_rendered_unit_is_the_candidate_with_one_allow_line_per_pin(self):
        candidate = (ROOT / 'infra/aws/candidates/owner-ses-writer/posta-owner-ses-writer.service').read_bytes()
        expected = candidate.replace(b'IPAddressAllow=@POSTA_OWNER_SES_PINNED_ADDRESSES@',
                                     b'IPAddressAllow=52.94.0.10/32\nIPAddressAllow=52.94.0.11/32')
        self.assertEqual(INSTALL.render_writer_unit(self.PINS), expected)

    def test_prepare_accepts_the_installed_unit_and_its_allow_lines_are_the_config_pins(self):
        integrity = load('integrity_for_writer_install_test', 'scripts/prepare-supervisor-integrity.py')
        unit = INSTALL.render_writer_unit(self.PINS)
        lines, _ = integrity._unit_lines(unit, integrity.OWNER_SES_WRITER_LINES,
                                         integrity.OWNER_SES_WRITER_CREDENTIAL_LINES)
        allowed = sorted(line for line in lines if line.split(b'=', 1)[0].strip() == b'IPAddressAllow')
        self.assertEqual(allowed, sorted(b'IPAddressAllow=%s/32' % pin.encode() for pin in self.PINS))
        self.assertTrue(all(b'@' not in line or line.startswith(b'SystemCallFilter=') for line in lines))

    def test_it_installs_0644_from_the_host_config_and_a_second_run_changes_nothing(self):
        path, pins = self.make()
        self.assertEqual((path, pins), (str(self.unit), self.PINS))
        info = self.unit.stat()
        self.assertEqual((self.unit.read_bytes(), oct(stat.S_IMODE(info.st_mode)), info.st_uid),
                         (INSTALL.render_writer_unit(self.PINS), '0o644', self.owner))
        inode = info.st_ino
        self.make()
        self.assertEqual(self.unit.stat().st_ino, inode)

    def test_changing_the_config_pins_changes_the_unit_but_never_replaces_an_installed_one(self):
        self.put({**self.CONFIG, 'pinnedAddresses': ['52.94.0.10'], 'endpoint': '52.94.0.10'})
        self.make()
        self.assertEqual(self.unit.read_bytes().count(b'IPAddressAllow=52.94.'), 1)
        self.put(self.CONFIG)
        before = self.unit.read_bytes()
        with self.assertRaises(Exception):
            self.make()
        self.assertEqual(self.unit.read_bytes(), before)

    def test_bad_pins_are_refused_and_nothing_is_written(self):
        big = ['52.94.0.%d' % number for number in range(1, 18)]
        cases = {'empty': [], 'seventeen': big, 'duplicate': ['52.94.0.10', '52.94.0.10'],
                 'leading-zero': ['052.94.0.10'], 'private': ['10.0.0.1'], 'loopback': ['127.0.0.1'],
                 'link-local': ['169.254.169.254'], 'ipv6': ['2600:1f18::1'], 'cidr': ['52.94.0.0/24'],
                 'name': ['email.us-east-2.amazonaws.com'], 'number': [3232235777], 'bool': [True],
                 'wildcard': ['any'], 'whitespace': [' 52.94.0.10'], 'multicast': ['224.0.0.251'], 'multicast-high': ['239.255.255.250'],
                 'reserved': ['240.0.0.1'], 'unspecified': ['0.0.0.0'], 'cgnat': ['100.64.0.1']}
        for name, pins in cases.items():
            with self.subTest(name=name):
                self.put({**self.CONFIG, 'pinnedAddresses': pins})
                with self.assertRaises(Exception):
                    self.make()
                self.assertFalse(self.unit.exists())
        for name, raw in (('not-json', b'nope'), ('list', b'[]'), ('no-pins', b'{}'), ('pins-string', b'{"pinnedAddresses":"52.94.0.10"}'),
                          ('duplicate-key', b'{"pinnedAddresses":["10.0.0.1"],"pinnedAddresses":["52.94.0.10"]}'),
                          ('oversized', b'{"pinnedAddresses":["52.94.0.10"],"x":"' + b'a' * 17000 + b'"}')):
            with self.subTest(name=name):
                self.put(raw)
                with self.assertRaises(Exception):
                    self.make()
                self.assertFalse(self.unit.exists())

    def test_the_pin_shape_is_checked_here_even_when_ipaddress_is_lenient(self):
        # Older CPython accepts leading zeros and stray blanks in IPv4Address (CVE-2024-4032 family): the
        # canonical-form and shape checks must not depend on the interpreter's parser.
        class Lenient:
            def __init__(self, value):
                try:
                    self.parts = [int(item) for item in value.split('.')]
                except ValueError:
                    raise ValueError(value) from None
                if len(self.parts) != 4 or any(not 0 <= item < 256 for item in self.parts):
                    raise ValueError(value)
                self.is_global = True
                self.is_loopback = self.is_private = self.is_link_local = False
                self.is_unspecified = self.is_multicast = self.is_reserved = False

            def __str__(self):
                return '.'.join(str(item) for item in self.parts)

        for pin in ('052.94.0.10', ' 52.94.0.10', '52.94.0.10 ', '52.094.0.10', '+52.94.0.10'):
            with self.subTest(pin=pin), patch.object(INSTALL.ipaddress, 'IPv4Address', Lenient):
                with self.assertRaises(Exception):
                    INSTALL.pinned_addresses(json.dumps({'pinnedAddresses': [pin]}).encode())
        with patch.object(INSTALL.ipaddress, 'IPv4Address', Lenient):
            self.assertEqual(INSTALL.pinned_addresses(json.dumps({'pinnedAddresses': self.PINS}).encode()), self.PINS)

    def test_render_never_trusts_the_callers_pins(self):
        for pins in (['any'], ['0.0.0.0/0'], ['224.0.0.251'], ['10.0.0.1'], ['52.94.0.10', '52.94.0.10'],
                     ['052.94.0.10']):
            with self.subTest(pins=pins):
                with self.assertRaises(Exception):
                    INSTALL.render_writer_unit(pins)

    def test_the_pin_rule_is_the_one_the_writer_and_prepare_use(self):
        writer = load('writer_for_pin_rule_test', 'scripts/posta_owner_ses_tls_writer.py')
        integrity = load('integrity_for_pin_rule_test', 'scripts/prepare-supervisor-integrity.py')
        import ipaddress
        for text in ('52.94.0.10', '3.5.140.2', '224.0.0.251', '239.255.255.250', '240.0.0.1', '10.0.0.1', '127.0.0.1',
                     '169.254.169.254', '100.64.0.1', '0.0.0.0', '255.255.255.255', '192.0.2.1', '198.51.100.7',
                     '203.0.113.9', '192.88.99.1', '198.18.0.1'):
            address = ipaddress.IPv4Address(text)
            expected = writer._pinnable(text, 'production')
            self.assertEqual(INSTALL._pinnable(address), expected, text)
            self.assertEqual(integrity._pinnable(address), expected, text)

    @unittest.skipUnless(os.geteuid() == 0, 'ownership checks need root')
    def test_a_config_or_unit_or_directory_of_another_owner_or_group_is_refused(self):
        self.make()
        for name, change in (('config-owner', lambda: os.chown(self.config, 1000, 0)),
                             ('config-group', lambda: os.chown(self.config, 0, 1000)),
                             ('unit-owner', lambda: os.chown(self.unit, 1000, 0)),
                             ('unit-group', lambda: os.chown(self.unit, 0, 1000)),
                             ('directory', lambda: os.chown(self.config.parent, 1000, 0))):
            with self.subTest(name=name):
                change()
                with self.assertRaises(Exception):
                    self.make()
                os.chown(self.config, 0, 0)
                os.chown(self.unit, 0, 0)
                os.chown(self.config.parent, 0, 0)

    def test_an_unsafe_config_file_is_refused(self):
        for name, build in (('missing', lambda: self.config.unlink()),
                            ('writable', lambda: self.put(self.CONFIG, 0o666)),
                            ('group-writable', lambda: self.put(self.CONFIG, 0o664)),
                            ('symlink', lambda: (self.config.chmod(0o644), self.config.rename(self.config.with_name('real')),
                                                 os.symlink('real', self.config))),
                            ('hardlink', lambda: os.link(self.config, self.config.with_name('second')))):
            with self.subTest(name=name):
                self.put(self.CONFIG)
                for extra in self.config.parent.iterdir():
                    if extra != self.config:
                        extra.unlink()
                build()
                with self.assertRaises(Exception):
                    self.make()
                self.assertFalse(self.unit.exists())

    def test_the_candidate_must_have_exactly_one_placeholder_and_no_other_token(self):
        candidate = (ROOT / 'infra/aws/candidates/owner-ses-writer/posta-owner-ses-writer.service').read_bytes()
        placeholder = b'IPAddressAllow=@POSTA_OWNER_SES_PINNED_ADDRESSES@'
        for name, bad in (('none', candidate.replace(placeholder, b'IPAddressAllow=any')),
                          ('two', candidate + b'\n' + placeholder),
                          ('other-token', candidate.replace(b'Restart=no', b'Restart=@ON_FAILURE@'))):
            with self.subTest(name=name):
                with self.assertRaises(Exception):
                    INSTALL.render_writer_unit(self.PINS, candidate=bad)

    def test_a_different_existing_unit_refuses_and_is_untouched(self):
        self.unit.write_bytes(b'[Service]\nExecStart=/bin/true\n')
        os.chmod(self.unit, 0o644)
        with self.assertRaises(Exception):
            self.make()
        self.assertEqual(self.unit.read_bytes(), b'[Service]\nExecStart=/bin/true\n')

    def test_the_installer_is_still_unreferenced_by_the_policy_paths(self):
        for name in ('posta-supervisor-operational-v2.py', 'prepare-supervisor-integrity.py'):
            self.assertNotIn('install_writer_unit', (ROOT / 'scripts' / name).read_text())


if __name__ == '__main__':
    unittest.main()
