"""Supervisor policy 10: policy 9 plus the pinned V5 owner launcher (lab only)."""
import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import socket
import sys
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock, patch

from tests.posta_supervisor_owner_launcher_test import VECTORS, selection_for

ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


E = load('posta_policy10_entry_under_test', 'scripts/posta-supervisor-operational-v2.py')
R = load('posta_policy10_role_profile_under_test', 'scripts/posta_supervisor_role_profile_v2.py')
WITNESS = {'publicKeyEd25519': 'A' * 42 + 'A'}
OWNER_FILES = {
    E.OWNER_LAUNCHER: 'scripts/posta_supervisor_owner_launcher.py',
    E.OWNER_REVISION: 'scripts/posta_supervisor_owner_revision.py',
    E.OWNER_BINDING: 'scripts/posta_supervisor_owner_binding.py',
    E.OWNER_DISPATCH: 'scripts/posta_supervisor_owner_dispatch.py',
    E.OWNER_LIMITER: 'scripts/posta_owner_login_limiter.py',
}
V4_ANCHOR = VECTORS['v4']['canonical'].encode('ascii')
V5_ANCHOR = VECTORS['v5']['canonical'].encode('ascii')


def manifest(version=10, *, succession=True):
    value = {'version': 1, 'profile': 'RoleProfileV2', 'policyVersion': version,
             'interpreter': {'path': '/usr/bin/python3.11', 'sha256': 'a' * 64},
             'sources': {p: 'b' * 64 for p in E.sources_for_policy(version, succession=succession)},
             'fragments': {p: 'c' * 64 for p in E.fragments_for_policy(version, succession=succession)},
             'rolePolicy': {'path': E.POLICY, 'sha256': 'd' * 64}}
    if succession:
        value['protocol'] = E.SUCCESSION_PROTOCOL
    if version in (9, 10):
        value['ingressWitness'] = dict(WITNESS)
    if version == 10:
        value['ownerSessionProfile'] = 'owner-session-v5'
        value['ownerLoginLimitPath'] = E.OWNER_LOGIN_LIMIT_PATH
    return value


def captured_owner_bytes():
    return {path: (ROOT / relative).read_bytes() for path, relative in OWNER_FILES.items()}


def isolated_modules():
    """Hide test-imported scripts.* names; patch.dict restores them afterwards."""
    hidden = {name: None for name in sys.modules if name == 'scripts' or name.startswith('scripts.')}
    context = patch.dict(sys.modules)
    context.start()
    for name in hidden:
        sys.modules.pop(name, None)
    return context


class ManifestPolicy10Tests(TestCase):
    def test_policy_10_is_policy_9_plus_owner_sources_and_fixed_constants(self):
        self.assertEqual(E.OWNER_LAUNCHER_POLICY, 10)
        for succession in (False, True):
            self.assertEqual(E.sources_for_policy(10, succession=succession),
                             E.sources_for_policy(9, succession=succession) + E.OWNER_SOURCES)
            self.assertEqual(E.fragments_for_policy(10, succession=succession),
                             E.fragments_for_policy(9, succession=succession))
        for version in (4, 5, 6, 7, 8, 9):
            for succession in (False, True):
                self.assertFalse(set(E.OWNER_SOURCES) & set(E.sources_for_policy(version, succession=succession)))
        self.assertEqual(set(E.OWNER_SOURCES), set(OWNER_FILES))
        E.validate_manifest(manifest())
        recovery = {**manifest(), 'protocol': E.RECOVERY_V3_PROTOCOL, 'normalManifestSha256': 'e' * 64,
                    'selectionSha256': 'e' * 64, 'recoveryRequestSha256': 'e' * 64}
        E.validate_manifest(recovery)

    def test_missing_launcher_sources_v4_profile_or_limiter_pin_are_refused(self):
        mutations = [lambda m, path=path: m['sources'].pop(path) for path in E.OWNER_SOURCES]
        mutations += [
            lambda m: m.update(ownerSessionProfile='owner-session-v4'),
            lambda m: m.update(ownerSessionProfile=None),
            lambda m: m.pop('ownerSessionProfile'),
            lambda m: m.pop('ownerLoginLimitPath'),
            lambda m: m.update(ownerLoginLimitPath='/tmp/owner-login-limit.sqlite3'),
            lambda m: m.update(ownerLoginLimitPath=E.OWNER_LOGIN_LIMIT_PATH + '\0'),
            lambda m: m['sources'].update({'/opt/posta-supervisor/lib/posta_supervisor_owner_v4.py': 'b' * 64}),
        ]
        for mutate in mutations:
            bad = copy.deepcopy(manifest())
            mutate(bad)
            with self.assertRaises(RuntimeError):
                E.validate_manifest(bad)

    def test_policy_10_with_ingress_proof_closed_is_refused(self):
        for mutate in (lambda m: m.pop('ingressWitness'), lambda m: m['sources'].pop(E.INGRESS_PROOF),
                       lambda m: m.pop('protocol')):
            bad = copy.deepcopy(manifest())
            mutate(bad)
            with self.assertRaises(RuntimeError):
                E.validate_manifest(bad)
        with self.assertRaises(RuntimeError):
            E.validate_manifest(manifest(succession=False))

    def test_owner_fields_never_enter_policies_6_to_9(self):
        for version in (6, 7, 8, 9):
            E.validate_manifest(manifest(version))
            for field, value in (('ownerSessionProfile', 'owner-session-v5'),
                                 ('ownerLoginLimitPath', E.OWNER_LOGIN_LIMIT_PATH)):
                with self.assertRaises(RuntimeError):
                    E.validate_manifest({**manifest(version), field: value})

    def test_altered_launcher_bytes_fail_the_capture_before_any_execution(self):
        pinned = manifest()
        owner = captured_owner_bytes()
        files = {}
        for name in ('sources', 'fragments'):
            for path in pinned[name]:
                files[path] = owner.get(path, path.encode())
                pinned[name][path] = hashlib.sha256(files[path]).hexdigest()
        files[E.POLICY] = b'policy'
        pinned['rolePolicy']['sha256'] = hashlib.sha256(b'policy').hexdigest()
        files['/usr/bin/python3.11'] = b'python'
        pinned['interpreter']['sha256'] = hashlib.sha256(b'python').hexdigest()
        raw_manifest = json.dumps(pinned).encode('ascii')

        class Reached(Exception):
            pass

        def reader(contents):
            def read(path, *_args, **_kwargs):
                if path == E.MANIFEST:
                    return raw_manifest, ('manifest',)
                return contents[path], (path,)
            return read

        with patch.object(E, 'read_protected', side_effect=reader(files)), \
                patch.object(E.os, 'open', side_effect=Reached):
            with self.assertRaises(Reached):
                E.capture_chain()
        for path in E.OWNER_SOURCES:
            altered = dict(files, **{path: files[path] + b'\n# altered\n'})
            with patch.object(E, 'read_protected', side_effect=reader(altered)), \
                    patch.object(E.os, 'open', side_effect=Reached):
                with self.assertRaises(RuntimeError):
                    E.capture_chain()


class CapturedOwnerModuleTests(TestCase):
    def setUp(self):
        self.addCleanup(isolated_modules().stop)

    def test_owner_modules_execute_only_from_captured_bytes(self):
        launcher = E.load_owner_launcher(captured_owner_bytes())
        self.assertEqual(launcher.__file__, E.OWNER_LAUNCHER)
        revision = sys.modules['scripts.posta_supervisor_owner_revision']
        self.assertEqual(revision.__file__, E.OWNER_REVISION)
        self.assertIs(launcher.OwnerRevisionWriteNegotiation, revision.OwnerRevisionWriteNegotiation)
        self.assertEqual(sys.modules['scripts'].__path__, [])
        # The lazy limiter import inside the charged pair resolves to the capture.
        from scripts.posta_owner_login_limiter import serve_once
        self.assertEqual(sys.modules['scripts.posta_owner_login_limiter'].__file__, E.OWNER_LIMITER)
        self.assertTrue(callable(serve_once))
        self.assertEqual(launcher.select_owner_profile_from_anchor(V5_ANCHOR, selection_for(V5_ANCHOR)),
                         launcher.V5)

    def test_missing_capture_or_preloaded_name_is_refused_and_cleaned(self):
        partial = captured_owner_bytes()
        partial.pop(E.OWNER_LIMITER)
        with self.assertRaises(RuntimeError):
            E.load_owner_launcher(partial)
        self.assertFalse([name for name in sys.modules if name == 'scripts' or name.startswith('scripts.')])
        sys.modules['scripts.posta_supervisor_owner_revision'] = SimpleNamespace()
        with self.assertRaises(RuntimeError):
            E.load_owner_launcher(captured_owner_bytes())


class RoleProfilePolicy10Tests(TestCase):
    def setUp(self):
        self.addCleanup(isolated_modules().stop)
        self.launcher = E.load_owner_launcher(captured_owner_bytes())

    def profile(self, *, ingress=True, recovery=False):
        value = R.RoleProfileV2(chain_verifier=lambda: None, ledger=object(),
                                release_verifier=SimpleNamespace(recovery_only=recovery))
        if ingress:
            value.receiver_verifier = object()
            value.certificate_verifier = object()
            value.ingress_proof = object()
        return value

    def enable(self, value, **changes):
        options = {'session_profile': 'owner-session-v5', 'limit_path': R.OWNER_LOGIN_LIMIT_PATH, **changes}
        value.enable_owner_launcher(self.launcher, **options)
        return value

    def test_constants_match_the_entry(self):
        self.assertEqual((R.OWNER_LAUNCHER_POLICY_VERSION, R.OWNER_SESSION_PROFILE, R.OWNER_LOGIN_LIMIT_PATH),
                         (E.OWNER_LAUNCHER_POLICY, E.OWNER_SESSION_PROFILE, E.OWNER_LOGIN_LIMIT_PATH))

    def test_v5_anchor_yields_charged_v5_only_pair_and_fd9_socket(self):
        value = self.enable(self.profile())
        owner, application = value.owner_login_negotiation(
            V5_ANCHOR, selection_for(V5_ANCHOR), clock_sampler=Mock())
        self.addCleanup(application.close)
        self.addCleanup(owner._login_peer[0].close)
        self.assertIs(owner._v5_only, True)
        channel, limit_path = owner._login_peer
        self.assertEqual(limit_path, E.OWNER_LOGIN_LIMIT_PATH)
        self.assertEqual((application.family, application.type), (socket.AF_UNIX, socket.SOCK_STREAM))
        self.assertNotEqual(application.fileno(), channel.fileno())

    def test_v4_anchor_wrong_selection_or_recovery_are_refused_without_a_pair(self):
        value = self.enable(self.profile())
        with patch.object(R.socket, 'socketpair', side_effect=AssertionError('pair created')):
            for anchor, selection in ((V4_ANCHOR, selection_for(V4_ANCHOR)), (V5_ANCHOR, selection_for(V4_ANCHOR)),
                                      (b'', selection_for(V5_ANCHOR)), (V5_ANCHOR, None)):
                with self.assertRaises(RuntimeError):
                    value.owner_login_negotiation(anchor, selection, clock_sampler=Mock())
            recovering = self.enable(self.profile(recovery=True))
            with self.assertRaises(RuntimeError):
                recovering.owner_login_negotiation(V5_ANCHOR, selection_for(V5_ANCHOR), clock_sampler=Mock())
        with self.assertRaises(RuntimeError):
            self.profile().owner_login_negotiation(V5_ANCHOR, selection_for(V5_ANCHOR), clock_sampler=Mock())

    def test_unexpected_launcher_exception_is_normalized_before_any_pair(self):
        value = self.enable(self.profile())

        class Unexpected(Exception):
            pass

        for error in (Unexpected('secret detail'), KeyError('k'), OSError('o')):
            with self.subTest(error=type(error).__name__), \
                    patch.object(self.launcher, 'select_owner_profile_from_anchor', side_effect=error), \
                    patch.object(R.socket, 'socketpair', side_effect=AssertionError('pair created')):
                with self.assertRaises(RuntimeError) as caught:
                    value.owner_login_negotiation(V5_ANCHOR, selection_for(V5_ANCHOR), clock_sampler=Mock())
                self.assertNotIsInstance(caught.exception, Unexpected)
                self.assertNotIn('secret', str(caught.exception))
                self.assertIsNone(caught.exception.__cause__)

    def test_profile_and_negotiation_use_the_selection_object_the_supervisor_passes(self):
        # Structural: the only selection input is the supervisor-captured argument;
        # no request payload parameter exists and the same object reaches both launcher calls.
        import inspect
        self.assertEqual(list(inspect.signature(R.RoleProfileV2.owner_login_negotiation).parameters),
                         ['self', 'anchor_bytes', 'selection', 'clock_sampler'])
        value = self.enable(self.profile())
        pinned = selection_for(V5_ANCHOR)
        request_supplied = dict(pinned, archive=dict(pinned['archive'], anchorSha256='0' * 64))
        seen = []
        real_profile = self.launcher.select_owner_profile_from_anchor
        real_negotiation = self.launcher.select_owner_negotiation

        def profile_spy(anchor, selection):
            seen.append(selection)
            return real_profile(anchor, selection)

        def negotiation_spy(profile, selection, **kwargs):
            seen.append(selection)
            return real_negotiation(profile, selection, **kwargs)

        with patch.object(self.launcher, 'select_owner_profile_from_anchor', side_effect=profile_spy), \
                patch.object(self.launcher, 'select_owner_negotiation', side_effect=negotiation_spy):
            owner, application = value.owner_login_negotiation(V5_ANCHOR, pinned, clock_sampler=Mock())
            self.addCleanup(application.close)
            self.addCleanup(owner._login_peer[0].close)
            self.assertEqual(len(seen), 3)  # profile, then the pair's own re-derivation + negotiation
            self.assertTrue(all(item is pinned for item in seen))
            self.assertFalse(any(item is request_supplied for item in seen))
            with self.assertRaises(RuntimeError):
                value.owner_login_negotiation(V5_ANCHOR, request_supplied, clock_sampler=Mock())

    def test_enable_refuses_ingress_closed_v4_profile_or_other_limiter(self):
        closed = self.profile(ingress=False)
        with self.assertRaises(RuntimeError):
            self.enable(closed)
        for missing in ('receiver_verifier', 'certificate_verifier', 'ingress_proof'):
            value = self.profile()
            setattr(value, missing, None)
            with self.assertRaises(RuntimeError):
                self.enable(value)
        for changes in (dict(session_profile='owner-session-v4'), dict(limit_path='/tmp/limit.sqlite3')):
            with self.assertRaises(RuntimeError):
                self.enable(self.profile(), **changes)
        with self.assertRaises(RuntimeError):
            self.profile().enable_owner_launcher(SimpleNamespace(V5='owner-session-v5'),
                session_profile='owner-session-v5', limit_path=R.OWNER_LOGIN_LIMIT_PATH)
        twice = self.enable(self.profile())
        with self.assertRaises(RuntimeError):
            self.enable(twice)
