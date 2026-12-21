"""Supervisor policy 11 (lote E1): policy 10 plus the INERT owner SES sender (lab only)."""
import ast
import copy
import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import socket
import sys
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import MagicMock, patch

from tests.posta_supervisor_owner_policy10_test import (
    E, R, WITNESS, captured_owner_bytes, isolated_modules, manifest as policy10_manifest,
)

ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


RELEASE = load('posta_policy11_release_under_test', 'scripts/posta_supervisor_release_v2.py')
PAIR = load('posta_policy11_pair_under_test', 'scripts/posta_supervisor_owner_ses_pair.py')
PEER = load('posta_policy11_peer_under_test', 'scripts/posta_owner_ses_pair_peer.py')
LAUNCHER = load('posta_policy11_launcher_under_test', 'scripts/posta-owner-ses-supervised-openat.py')
INTEGRITY = load('posta_policy11_integrity_under_test', 'scripts/prepare-supervisor-integrity.py')
BOOTSTRAP_SOURCE = (ROOT / 'scripts/posta-supervisor-bootstrap.py').read_text()
INERT_ENTRY = ROOT / 'scripts/posta-operational-owner-ses-inert.mjs'
INERT_UNIT = ROOT / 'infra/aws/candidates/owner-ses-inert/posta-owner-ses.service'
V11_UNIT = ROOT / 'infra/aws/candidates/owner-ses-v11/posta-owner-ses.service'
WRITER_UNIT = ROOT / 'infra/aws/candidates/owner-ses-writer/posta-owner-ses-writer.service'
PINS = ['52.94.0.10', '52.94.0.11']


def provisioned_v11_unit():
    """The candidate after the installer replaced its E4 placeholder (a synthetic file name)."""
    return V11_UNIT.read_bytes().replace(b'@POSTA_OWNER_SES_CREDENTIAL_SOURCE@', b'posta-owner-ses-credentials.json')


def provisioned_writer_unit(pins=PINS):
    lines = b'\n'.join(b'IPAddressAllow=%s/32' % pin.encode() for pin in pins)
    return WRITER_UNIT.read_bytes().replace(b'IPAddressAllow=@POSTA_OWNER_SES_PINNED_ADDRESSES@', lines)


# The real policy 11 additions of lot S4b-4a (design 2.8 plus the handoff receiver the v11
# verifier already pins, the session module and the sock_diag helper).
REAL_SOURCES = {
    '/opt/posta-supervisor/lib/posta_supervisor_owner_ses_veto.py',
    '/opt/posta-supervisor/lib/posta_owner_ses_writer_verifier.py',
    '/opt/posta/libexec/posta_owner_ses_tls_writer.py',
    '/opt/posta/libexec/posta-owner-ses-writer-openat.py',
    '/opt/posta/libexec/posta-owner-ses-v11-supervised-openat.py',
    '/opt/posta/libexec/posta_owner_ses_handoff_pair.py',
    '/opt/posta-supervisor/lib/posta_supervisor_owner_ses_handoff.py',
    '/opt/posta-supervisor/lib/posta_supervisor_owner_ses_session.py',
    '/opt/posta-supervisor/lib/posta_unix_diag.py',
    '/etc/posta/intake/posta-owner-ses-handoff-pair-sha256',
    # Lot S4b-4b-1: the approved owner SES config and its pin, bound to the sender's hello.
    '/etc/posta/intake/posta-owner-ses-config.json',
    '/etc/posta/intake/posta-owner-ses-config-sha256',
}
SENDER_SOURCES = {
    E.OWNER_SES_PAIR: 'scripts/posta_supervisor_owner_ses_pair.py',
    '/opt/posta/libexec/posta-owner-ses-supervised-openat.py': 'scripts/posta-owner-ses-supervised-openat.py',
    '/opt/posta/libexec/posta_owner_ses_pair_peer.py': 'scripts/posta_owner_ses_pair_peer.py',
}
# sha256('\n'.join(sources) + '|' + '\n'.join(fragments)) at HEAD 5b281bd, before lote E1.
LEGACY = {
    (4, False): '3a9cc6d58180d88bb3d134fe43fe42e7085e42f092b1f44db27e9e442204896f',
    (4, True): 'd22fd6f6b772808374566c47e406cae009f927c16a16bd1ebd2fe73463535214',
    (5, False): '3a9cc6d58180d88bb3d134fe43fe42e7085e42f092b1f44db27e9e442204896f',
    (5, True): 'd22fd6f6b772808374566c47e406cae009f927c16a16bd1ebd2fe73463535214',
    (6, False): '7794e1ce43fdfce5990ee12c2a2eafc4a8a39c97339e669304ddb2c79891e12f',
    (6, True): 'bc21def893573f16478d107e818f17a5242c24533093cd6339aa39dd0befd002',
    (7, False): '175cc1544fa312a38beec3f47cc87a576f49fcc8f957f44792639d2ea182a7da',
    (7, True): '8c0dee4ad4b5f4b6b5646fa244362e39876f4ed0161a861017f89985b4bce579',
    (8, False): '07d2bb99e65d6be0af757838da305ec5dbd0e4796c20bf0dbacf361e978a00c3',
    (8, True): '0be447200b6422457743bb7a02902ad683c2e801bc8d105cfd86aacf54dc388a',
    (9, False): 'c47844c0489dc8e8ef2ae49c6c86b609155b55ef2490bdabf201c495af9b578a',
    (9, True): '66cfa0ec2fa0f33dac3176d81af714e8fa7331f89e64c871bf0c065c6f47aa4d',
    (10, False): 'eb6a401ee3ea46376fffadf7ad7100342b8d572f4942509fc2f93787870ff7dc',
    (10, True): 'fe4608cc3452b33bdd20991f2b118af3a5470743f4fbe169ee6aafbed5bf4f8b',
}


def manifest(version=11, *, succession=True):
    value = policy10_manifest(10, succession=succession)
    value['policyVersion'] = version
    value['sources'] = {p: 'b' * 64 for p in E.sources_for_policy(version, succession=succession)}
    value['fragments'] = {p: 'c' * 64 for p in E.fragments_for_policy(version, succession=succession)}
    return value


class ManifestPolicy11Tests(TestCase):
    def test_policies_4_to_10_lists_are_byte_for_byte_unchanged(self):
        for (version, succession), expected in LEGACY.items():
            joined = ('\n'.join(E.sources_for_policy(version, succession=succession)) + '|' +
                      '\n'.join(E.fragments_for_policy(version, succession=succession)))
            self.assertEqual(hashlib.sha256(joined.encode()).hexdigest(), expected, (version, succession))
            self.assertFalse(set(E.OWNER_SES_SOURCES) & set(E.sources_for_policy(version, succession=succession)))
            self.assertFalse(set(E.OWNER_SES_FRAGMENTS) & set(E.fragments_for_policy(version, succession=succession)))

    def test_policy_11_is_policy_10_plus_sender_sources_and_unit_fragment(self):
        self.assertEqual(E.OWNER_SES_POLICY, 11)
        for succession in (False, True):
            self.assertEqual(E.sources_for_policy(11, succession=succession),
                             E.sources_for_policy(10, succession=succession) + E.OWNER_SES_SOURCES)
            self.assertEqual(E.fragments_for_policy(11, succession=succession),
                             E.fragments_for_policy(10, succession=succession) + E.OWNER_SES_FRAGMENTS)
        self.assertEqual(set(SENDER_SOURCES) | {'/etc/posta/intake/posta-owner-ses-pair-peer-sha256'} | REAL_SOURCES,
                         set(E.OWNER_SES_SOURCES))
        self.assertEqual(len(E.OWNER_SES_SOURCES), len(set(E.OWNER_SES_SOURCES)))
        self.assertEqual(E.OWNER_SES_FRAGMENTS, ('/etc/systemd/system/posta-owner-ses.service',
                                                 '/etc/systemd/system/posta-owner-ses-writer.service'))
        # The peer-to-peer launcher and its helper are not part of policy 11.
        for path in ('/opt/posta/libexec/posta-owner-ses-openat.py', '/opt/posta/libexec/posta_owner_ses_peer.py'):
            self.assertNotIn(path, E.sources_for_policy(11, succession=True))
        E.validate_manifest(manifest())
        recovery = {**manifest(), 'protocol': E.RECOVERY_V3_PROTOCOL, 'normalManifestSha256': 'e' * 64,
                    'selectionSha256': 'e' * 64, 'recoveryRequestSha256': 'e' * 64}
        E.validate_manifest(recovery)

    def test_unmeasured_sender_or_missing_policy_10_parts_are_refused(self):
        mutations = [lambda m, path=path: m['sources'].pop(path) for path in E.OWNER_SES_SOURCES]
        mutations += [lambda m, path=path: m['sources'].pop(path) for path in E.OWNER_SOURCES]
        mutations += [
            lambda m: m['fragments'].pop(E.OWNER_SES_FRAGMENTS[0]),
            lambda m: m['sources'].update({'/opt/posta/libexec/posta-owner-ses-openat.py': 'b' * 64}),
            lambda m: m['sources'].update({'/opt/posta/libexec/posta_owner_ses_peer.py': 'b' * 64}),
            lambda m: m['fragments'].update({'/etc/systemd/system/posta-owner-ses-transport.service': 'c' * 64}),
            lambda m: m.pop('ingressWitness'),
            lambda m: m.pop('ownerSessionProfile'),
            lambda m: m.update(ownerSessionProfile='owner-session-v4'),
            lambda m: m.pop('ownerLoginLimitPath'),
            lambda m: m.pop('protocol'),
            lambda m: m.update(ownerSesTransport='ses'),
        ]
        for mutate in mutations:
            bad = copy.deepcopy(manifest())
            mutate(bad)
            with self.assertRaises(RuntimeError):
                E.validate_manifest(bad)
        with self.assertRaises(RuntimeError):
            E.validate_manifest(manifest(succession=False))

    def test_sender_parts_never_enter_policies_4_to_10(self):
        for version in (6, 7, 8, 9, 10):
            value = policy10_manifest(version)
            E.validate_manifest(value)
            with self.assertRaises(RuntimeError):
                E.validate_manifest({**value, 'sources': {**value['sources'], E.OWNER_SES_PAIR: 'b' * 64}})
            with self.assertRaises(RuntimeError):
                E.validate_manifest({**value, 'fragments': {**value['fragments'], E.OWNER_SES_FRAGMENTS[0]: 'c' * 64}})

    def test_swapped_sender_bytes_fail_the_capture_before_any_execution(self):
        pinned = manifest()
        real = {path: (ROOT / relative).read_bytes() for path, relative in SENDER_SOURCES.items()}
        real.update(captured_owner_bytes())
        files = {}
        for name in ('sources', 'fragments'):
            for path in pinned[name]:
                files[path] = real.get(path, path.encode())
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
        for path in (*E.OWNER_SES_SOURCES, *E.OWNER_SES_FRAGMENTS):
            altered = dict(files, **{path: files[path] + b'\n# swapped\n'})
            with patch.object(E, 'read_protected', side_effect=reader(altered)), \
                    patch.object(E.os, 'open', side_effect=Reached):
                with self.assertRaises(RuntimeError):
                    E.capture_chain()


class SenderReleaseVerifierTests(TestCase):
    def test_supervised_verifier_is_an_owner_ses_verifier_with_its_own_launcher_pins(self):
        cls = RELEASE.SupervisedOwnerSesReleaseVerifier
        self.assertTrue(issubclass(cls, RELEASE.OwnerSesReleaseVerifier))
        self.assertEqual((cls.role_name, cls.releases_name, cls.channel_fd, cls.credentials_read),
                         ('posta-owner-ses', 'operational-owner-ses', 34, True))
        self.assertEqual(cls.launcher_name, 'posta-owner-ses-supervised-openat.py')
        self.assertEqual(cls.helper_names, ('posta-intake-coordinator-openat.py',
                                            'posta-owner-ses-supervised-openat.py', 'posta_owner_ses_pair_peer.py'))
        # Policy 11 never runs the coordinator peer check of the peer-to-peer form.
        verifier = cls.__new__(cls)
        with self.assertRaises(RuntimeError):
            verifier.verify_sender_peer(1234, 5678)

    def _verifier(self, captured, sources, files):
        verifier = RELEASE.SupervisedOwnerSesReleaseVerifier.__new__(RELEASE.SupervisedOwnerSesReleaseVerifier)
        verifier.captured = captured
        verifier.manifest = {'sources': sources}
        verifier._closed = False
        verifier.read_protected = lambda path, limit: (files[path], (1, 2, 0, 0, files.get(('mode', path))))
        return verifier

    def test_helper_pins_refuse_swapped_or_unmeasured_bytes(self):
        names = RELEASE.SupervisedOwnerSesReleaseVerifier.helper_names
        files, sources = {}, {}
        for name in names:
            path = '/opt/posta/libexec/' + name
            files[path] = name.encode()
            files[('mode', path)] = 0o100555 if name.endswith('-openat.py') else 0o100444
            sources[path] = hashlib.sha256(files[path]).hexdigest()
        captured = {path: value for path, value in files.items() if isinstance(path, str)}
        self.assertEqual(len(self._verifier(captured, sources, files)._load_helper_contracts()), 3)
        for name in names:
            path = '/opt/posta/libexec/' + name
            with self.assertRaises(RuntimeError):
                self._verifier(captured, sources, {**files, path: b'swapped'})._load_helper_contracts()
            with self.assertRaises(RuntimeError):
                self._verifier(captured, {k: v for k, v in sources.items() if k != path}, files)._load_helper_contracts()
            with self.assertRaises(RuntimeError):
                self._verifier(captured, sources, {**files, ('mode', path): 0o100666})._load_helper_contracts()


class RoleProfilePolicy11Tests(TestCase):
    def setUp(self):
        self.addCleanup(isolated_modules().stop)
        self.launcher = E.load_owner_launcher(captured_owner_bytes())

    def profile(self, *, owner=True, recovery=False):
        value = R.RoleProfileV2(chain_verifier=lambda: None, ledger=object(),
                                release_verifier=SimpleNamespace(recovery_only=recovery))
        value.application_verifier = object()
        value.diagnostics_verifier = object()
        value.receiver_verifier = object()
        value.certificate_verifier = object()
        value.ingress_proof = object()
        if owner:
            value.enable_owner_launcher(self.launcher, session_profile='owner-session-v5',
                                        limit_path=R.OWNER_LOGIN_LIMIT_PATH)
        return value

    @staticmethod
    def sender():
        return SimpleNamespace(verify_sender_process=lambda *_a, **_k: True, channel_fd=34)

    def test_constants_and_sender_and_writer_sandboxes(self):
        self.assertEqual((R.OWNER_SES_POLICY_VERSION, R.OWNER_SES_UNIT), (E.OWNER_SES_POLICY, 'posta-owner-ses.service'))
        sandbox = R.SANDBOX[R.OWNER_SES_UNIT]
        self.assertEqual(set(sandbox), set(R.ROLE_SANDBOX_PROPERTIES))
        self.assertEqual((sandbox['PrivateNetwork'], sandbox['RestrictAddressFamilies']), ('yes', 'AF_UNIX'))
        for family in ('AF_UNIX AF_INET', 'AF_INET6', 'AF_UNIX AF_INET AF_INET6'):
            self.assertFalse(R.sandbox_property_matches('RestrictAddressFamilies', family, sandbox['RestrictAddressFamilies']))
        self.assertEqual(R.ROLE_IDENTITIES[R.OWNER_SES_UNIT], ('posta-owner-ses', 'posta-owner-ses'))
        # The v11 sender also hides D-Bus and systemd-resolved; the values are the candidate unit's.
        raw = V11_UNIT.read_text()
        self.assertEqual(sandbox['InaccessiblePaths'].split(), ' '.join(
            line.split('=', 1)[1] for line in raw.splitlines() if line.startswith('InaccessiblePaths=')).split())
        writer = R.SANDBOX[R.OWNER_SES_WRITER_UNIT]
        self.assertEqual(set(writer), set(R.ROLE_SANDBOX_PROPERTIES))
        self.assertEqual((writer['PrivateNetwork'], writer['RestrictAddressFamilies']), ('no', 'AF_UNIX AF_INET'))
        for family in ('AF_UNIX AF_INET AF_INET6', 'AF_INET AF_INET6', 'AF_INET'):
            self.assertFalse(R.sandbox_property_matches('RestrictAddressFamilies', family, writer['RestrictAddressFamilies']))
        raw = WRITER_UNIT.read_text()
        self.assertEqual(writer['InaccessiblePaths'], next(
            line.split('=', 1)[1] for line in raw.splitlines() if line.startswith('InaccessiblePaths=')))
        self.assertEqual(R.ROLE_IDENTITIES[R.OWNER_SES_WRITER_UNIT], ('posta-owner-ses-writer', 'posta-owner-ses-writer'))
        self.assertEqual(len({value for value in R.ROLE_IDENTITIES.values()}), len(R.ROLE_IDENTITIES))
        self.assertEqual(R.RoleProfileV2.optional_generation_units, ())

    def test_enable_owner_ses_requires_policy_10_and_a_fd34_sender_verifier(self):
        value = self.profile()
        value.enable_owner_ses(self.sender())
        self.assertEqual(value.allowed_generation_units[-1], R.OWNER_SES_UNIT)
        self.assertEqual(value.configured_generation_units, value.allowed_generation_units)
        self.assertEqual(value.owner_ses_policy_version, 11)
        with self.assertRaises(RuntimeError):
            value.enable_owner_ses(self.sender())
        with self.assertRaises(RuntimeError):
            self.profile(owner=False).enable_owner_ses(self.sender())
        for bad in (SimpleNamespace(channel_fd=34), SimpleNamespace(verify_sender_process=lambda *_a, **_k: True, channel_fd=7)):
            with self.assertRaises(RuntimeError):
                self.profile().enable_owner_ses(bad)

    def test_profiles_4_to_10_never_allow_the_sender_unit(self):
        value = self.profile()
        self.assertNotIn(R.OWNER_SES_UNIT, value.allowed_generation_units)
        self.assertNotIn(R.OWNER_SES_UNIT, R.UNITS)
        with self.assertRaises(RuntimeError):
            value.role_identity(R.OWNER_SES_UNIT, cgroup_processes=frozenset((4321,)))

    def test_policy_payload_version_must_be_11_with_the_sender(self):
        value = self.profile()
        value.enable_owner_ses(self.sender())
        manifest_value = {'rolePolicy': {'path': '/p'}, 'sources': {}, 'fragments': {}}
        for version in (10, 9, 12):
            payload = {'version': version, 'profile': 'RoleProfileV2', 'units': {}, 'helpers': {},
                       'artifacts': {}, 'fragments': {}}
            value._verify_chain = lambda: (manifest_value, {})
            with self.assertRaises(RuntimeError):
                value.load_policy(payload)

    def _inspect(self, value, *, cmdline, established, identity=(1, 99), starting_allowed=True, processes=(4321,)):
        policy = {'units': {R.OWNER_SES_UNIT: {'ExecStart': ((
            '/usr/bin/python3', ('/usr/bin/python3', '-I', '-B', '/opt/posta/libexec/posta-owner-ses-supervised-openat.py'), False),)}}}
        value.owner_ses_pair = SimpleNamespace(established=established, data_identity=(1, 99))
        props = {'InvocationID': 'a' * 32}
        with patch.object(R, '_proc_cgroup', return_value='0::/system.slice/system-posta.slice/posta-owner-ses.service\n'), \
                patch.object(R, '_proc_cmdline', return_value=cmdline), \
                patch.object(R, '_proc_fd_identity', return_value=identity), \
                patch.object(R, '_proc_starttime', return_value=777):
            return value._inspect_owner_ses(R.OWNER_SES_UNIT, props, main_pid=4321, control_pid=0,
                                            cgroup_processes=frozenset(processes), allow_starting=starting_allowed,
                                            policy=policy,
                                            expected_cgroup='/system.slice/system-posta.slice/posta-owner-ses.service')

    def test_sender_inspection_requires_broker_fd34_and_single_process(self):
        calls = []
        value = self.profile()
        value.enable_owner_ses(SimpleNamespace(channel_fd=34,
            verify_sender_process=lambda pid, *, starting: calls.append((pid, starting)) or True))
        launcher = ['/usr/bin/python3', '-I', '-B', '/opt/posta/libexec/posta-owner-ses-supervised-openat.py']
        node = ['/proc/self/fd/19', '--no-addons']
        self.assertIsNone(self._inspect(value, cmdline=launcher, established=False))
        self.assertEqual(calls[-1], (4321, True))
        with self.assertRaises(RuntimeError):
            self._inspect(value, cmdline=launcher, established=False, starting_allowed=False)
        # Node without the supervisor pair established is refused before any release check.
        count = len(calls)
        with self.assertRaises(RuntimeError):
            self._inspect(value, cmdline=node, established=False)
        self.assertEqual(len(calls), count)
        # FD34 swapped for another socket: refused.
        with self.assertRaises(RuntimeError):
            self._inspect(value, cmdline=node, established=True, identity=(1, 100))
        with self.assertRaises(RuntimeError):
            self._inspect(value, cmdline=node, established=True, processes=(4321, 4322))
        role = self._inspect(value, cmdline=node, established=True)
        self.assertEqual(role[:3], (R.OWNER_SES_UNIT, 4321, 'a' * 32))
        self.assertEqual(calls[-1], (4321, False))
        self.assertEqual(value.owner_ses_owner, (4321, 777, 'a' * 32))
        # A different sender process later is refused (owner pinned).
        value.owner_ses_owner = (4321, 776, 'a' * 32)
        with self.assertRaises(RuntimeError):
            self._inspect(value, cmdline=node, established=True)


class EntryPolicy11Tests(TestCase):
    def setUp(self):
        self.addCleanup(isolated_modules().stop)

    def _load(self, version, *, sender_error=None, writer_error=None):
        import collections
        entry = load('posta_policy11_entry_runtime', 'scripts/posta-supervisor-operational-v2.py')
        modules, events = {}, []

        class Profile:
            def __init__(self, **kwargs):
                self.kwargs = kwargs

            def __getattr__(self, name):
                if name.startswith('enable_'):
                    return lambda *args, **kwargs: events.append((name, args))
                raise AttributeError(name)

        def module(name, path, raw):
            value = modules.setdefault(name, MagicMock(name=name))
            if name == 'posta_supervisor_role_profile_v2':
                value.RoleProfileV2 = Profile
            if name == 'posta_supervisor_release_v2':
                def sender(**kwargs):
                    events.append(('sender-verifier',))
                    if sender_error is not None:
                        raise sender_error
                    return 'sender-verifier'
                value.SupervisedOwnerSesV11ReleaseVerifier = sender
                value.SupervisedOwnerSesReleaseVerifier = lambda **kwargs: events.append(('inert-verifier',))
                value.ReleaseVerifier.return_value.close = lambda: events.append(('release-close',))
            if name == 'posta_owner_ses_writer_verifier':
                def writer(**kwargs):
                    events.append(('writer-verifier', kwargs['python_sha256']))
                    if writer_error is not None:
                        raise writer_error
                    return SimpleNamespace(close=lambda: events.append(('writer-close',)))
                value.OwnerSesWriterReleaseVerifier = writer
            return value

        chain = manifest(version)
        with patch.object(entry, 'capture_chain', return_value=(chain, collections.defaultdict(bytes))), \
                patch.object(entry, '_module', side_effect=module), \
                patch.object(entry, 'load_owner_launcher', return_value='owner-launcher'):
            try:
                result = entry.load_runtime()
            except RuntimeError as error:
                result = error
        return result, modules, events

    def test_load_runtime_measures_the_sender_before_any_ready(self):
        """A sender verifier failure (swapped pin, unmeasured release) aborts load_runtime."""
        (bootstrap, profile, _), modules, events = self._load(11)
        names = [event[0] for event in events]
        self.assertLess(names.index('enable_owner_launcher'), names.index('sender-verifier'))
        self.assertLess(names.index('sender-verifier'), names.index('enable_owner_ses'))
        self.assertIn(('enable_owner_ses', ('sender-verifier',)), events)
        self.assertIs(profile.owner_ses_pair_class, modules['posta_supervisor_owner_ses_pair'].SupervisorOwnerSesPair)
        # Real policy 11: the v11 sender verifier, never the inert one, then the writer verifier on the
        # manifest's interpreter digest, then enable_owner_ses_writer with the four pinned modules.
        self.assertNotIn('inert-verifier', names)
        self.assertIn(('writer-verifier', manifest(11)['interpreter']['sha256']), events)
        self.assertLess(names.index('enable_owner_ses'), names.index('writer-verifier'))
        self.assertLess(names.index('writer-verifier'), names.index('enable_owner_ses_writer'))
        call = [event for event in events if event[0] == 'enable_owner_ses_writer']
        self.assertEqual(len(call), 1)
        self.assertEqual(set(modules) >= {'posta_supervisor_owner_ses_veto', 'posta_supervisor_owner_ses_handoff',
                                          'posta_unix_diag', 'posta_supervisor_owner_ses_session'}, True)
        # A writer verifier failure aborts load_runtime and closes the release verifier.
        error, _, events = self._load(11, writer_error=RuntimeError('unmeasured writer'))
        self.assertIsInstance(error, RuntimeError)
        self.assertNotIn('enable_owner_ses_writer', [event[0] for event in events])
        self.assertIn(('release-close',), events)
        # The failing verifier never reaches enable_owner_ses nor a runtime result.
        error, _, events = self._load(11, sender_error=RuntimeError('unmeasured'))
        self.assertIsInstance(error, RuntimeError)
        self.assertNotIn('enable_owner_ses', [event[0] for event in events])
        self.assertIn(('release-close',), events)
        # Policy 10 never builds the sender verifier or the broker class.
        (_, profile10, _), _, events = self._load(10)
        self.assertNotIn('sender-verifier', [event[0] for event in events])
        self.assertNotIn('writer-verifier', [event[0] for event in events])
        self.assertFalse(hasattr(profile10, 'owner_ses_pair_class'))

    def _supervise(self, pair_class, *, stops=(True,), pair_poll=None):
        events = []
        bootstrap_module = load('posta_policy11_bootstrap_runtime', 'scripts/posta-supervisor-bootstrap.py')
        identity = ('boot', 'invocation', '7', bootstrap_module.GROUP)
        stop = MagicMock()
        stop.is_set.return_value = False
        stop.wait.side_effect = list(stops)
        pin = MagicMock()
        pin.check.return_value = True
        pin.close.side_effect = lambda: events.append('pin-close')
        pair = MagicMock()
        pair.poll.side_effect = pair_poll or (lambda **kw: events.append(('poll', kw)))
        pair.close.side_effect = lambda: events.append('pair-close')
        scope = MagicMock()
        scope.close.side_effect = lambda: events.append('scope-close')
        pair_factory = MagicMock(return_value=pair)
        profile = SimpleNamespace(operation_scope_server_class=MagicMock(return_value=scope),
                                  allowed_generation_units=('posta-intake-coordinator.service',))
        if pair_class:
            profile.owner_ses_pair_class = pair_factory
        with patch.object(bootstrap_module, 'identity', return_value=identity), \
                patch.object(bootstrap_module, 'prepare', return_value={'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(bootstrap_module, '_pin_generation', return_value=pin), \
                patch.object(bootstrap_module, 'inspect_allowlisted_generation', return_value=()), \
                patch.object(bootstrap_module, '_note_reconciliation', return_value=True), \
                patch.object(bootstrap_module, '_retire_slice_if_present', side_effect=lambda _: events.append('retire')):
            try:
                bootstrap_module.supervise_allowlisted(
                    stop, lambda message: events.append(message) or True, profile=profile, startup_timeout=5)
                error = None
            except RuntimeError as failure:
                error = failure
        return events, pair_factory, pair, profile, error, pin, identity, stop

    def test_bootstrap_builds_the_fd34_broker_only_for_a_profile_that_carries_it(self):
        ready = 'READY=1\nSTATUS=authority and application admission remain closed'
        events, factory, pair, profile, error, pin, identity, stop = self._supervise(True, stops=(False, True))
        self.assertIsNone(error)
        kwargs = factory.call_args.kwargs
        self.assertEqual((kwargs['profile'], kwargs['before'], kwargs['pin'], kwargs['stop']), (profile, identity, pin, stop))
        self.assertIs(profile.owner_ses_pair, pair)
        # The broker is polled only after READY, and closed before the slice and pin are released.
        self.assertLess(events.index(ready), events.index(('poll', {'converged': False})))
        self.assertLess(events.index('pair-close'), events.index('retire'))
        self.assertLess(events.index('retire'), events.index('pin-close'))
        # A profile without the class never builds it.
        events, factory, _, profile, error, *_ = self._supervise(False, stops=(False, True))
        self.assertIsNone(error)
        factory.assert_not_called()
        self.assertFalse(hasattr(profile, 'owner_ses_pair'))
        self.assertFalse(any(isinstance(event, tuple) for event in events))

    def test_broker_failure_fails_the_generation_and_still_revokes(self):
        def refuse(**kwargs):
            raise RuntimeError('pair refused')
        events, _, _, _, error, *_ = self._supervise(True, stops=(False, True), pair_poll=refuse)
        self.assertEqual(str(error), 'pair refused')
        self.assertEqual([e for e in events if isinstance(e, str) and e != 'WATCHDOG=1' and not e.startswith('READY')],
                         ['pair-close', 'scope-close', 'retire', 'pin-close'])


class IntegrityPolicy11Tests(TestCase):
    def _contract(self):
        return load('posta_policy11_contract', 'scripts/posta-supervisor-operational-v2.py')

    ACCOUNTS = {'posta-owner-ses': 23001, 'posta-owner-ses-writer': 23002, 'posta-intake-coordinator': 23003}

    def _files(self, unit=None, writer=None, config=None):
        return {'/etc/systemd/system/posta-owner-ses.service': provisioned_v11_unit() if unit is None else unit,
                '/etc/systemd/system/posta-owner-ses-writer.service':
                    provisioned_writer_unit() if writer is None else writer,
                INTEGRITY.OWNER_SES_WRITER_CONFIG: json.dumps(
                    {'pinnedAddresses': PINS, 'sender': {'uid': 23001, 'gid': 23001}} if config is None else config
                ).encode()}

    def _accounts(self, accounts=None):
        accounts = self.ACCOUNTS if accounts is None else accounts
        return (patch.object(INTEGRITY.pwd, 'getpwnam', side_effect=lambda name: SimpleNamespace(pw_uid=accounts[name])),
                patch.object(INTEGRITY.grp, 'getgrnam', side_effect=lambda name: SimpleNamespace(gr_gid=accounts[name])))

    def _manifest(self, contract, unit=None, *, writer=None, config=None, accounts=None, **options):
        files = self._files(unit, writer, config)
        users, groups = self._accounts(accounts)
        with patch.object(INTEGRITY, '_load_v2_contract', return_value=(contract, 'a' * 64)), \
                patch.object(INTEGRITY, '_digest', return_value='a' * 64), \
                patch.object(INTEGRITY, '_read_owner_ses_file', side_effect=lambda path: files[path]), \
                users, groups, \
                patch.object(INTEGRITY.os.path, 'realpath', return_value='/usr/bin/python3.11'):
            return INTEGRITY.build_v2_manifest(**options)

    def test_policy_11_manifest_adds_only_sender_sources_and_fragment(self):
        contract = self._contract()
        base = dict(diagnostics=True, succession=True, ingress=True, certificate=True,
                    ingress_witness=WITNESS['publicKeyEd25519'], owner_launcher=True)
        ten = self._manifest(contract, **base)
        eleven = self._manifest(contract, owner_ses=True, **base)
        self.assertEqual((ten['policyVersion'], eleven['policyVersion']), (10, 11))
        self.assertEqual(set(eleven['sources']), set(ten['sources']) | set(contract.OWNER_SES_SOURCES))
        self.assertEqual(set(eleven['fragments']), set(ten['fragments']) | set(contract.OWNER_SES_FRAGMENTS))
        self.assertEqual({k: v for k, v in eleven.items() if k not in ('sources', 'fragments', 'policyVersion')},
                         {k: v for k, v in ten.items() if k not in ('sources', 'fragments', 'policyVersion')})
        with self.assertRaises(RuntimeError):
            self._manifest(contract, owner_ses=True, **{**base, 'owner_launcher': False})

    BASE = dict(diagnostics=True, succession=True, ingress=True, certificate=True,
                ingress_witness=WITNESS['publicKeyEd25519'], owner_launcher=True, owner_ses=True)

    def test_only_the_v11_sender_and_a_pinned_writer_are_measured(self):
        contract = self._contract()
        self.assertEqual(self._manifest(contract, **self.BASE)['policyVersion'], 11)
        v11 = provisioned_v11_unit()
        ses = b'LoadCredential=posta-owner-ses-credentials:/etc/posta/intake/posta-owner-ses-credentials.json\n'
        launcher = b'ExecStart=/usr/bin/python3 -I -B /opt/posta/libexec/posta-owner-ses-v11-supervised-openat.py\n'
        senders = {
            'inert-unit-under-real-11': INERT_UNIT.read_bytes(),
            'peer-to-peer-unit': (ROOT / 'infra/aws/candidates/owner-ses/posta-owner-ses.service').read_bytes(),
            'unprovisioned-placeholder': V11_UNIT.read_bytes(),
            'private-network-no': v11.replace(b'PrivateNetwork=yes\n', b'PrivateNetwork=no\n'),
            'second-private-network': v11 + b'PrivateNetwork=no\n',
            'af-inet': v11.replace(b'RestrictAddressFamilies=AF_UNIX\n', b'RestrictAddressFamilies=AF_UNIX AF_INET\n'),
            'af-inet6': v11 + b'RestrictAddressFamilies=AF_INET6\n',
            'restart-always': v11.replace(b'Restart=no\n', b'Restart=always\n'),
            'restart-on-failure-added': v11 + b'Restart=on-failure\n',
            'restart-missing': v11.replace(b'Restart=no\n', b''),
            'wrong-account': v11.replace(b'User=posta-owner-ses\n', b'User=posta-owner-ses-writer\n'),
            'legacy-account': v11.replace(b'User=posta-owner-ses\n', b'User=posta-intake-coordinator\n'),
            'wrong-group': v11.replace(b'Group=posta-owner-ses\n', b'Group=posta-owner-ses-writer\n'),
            'dynamic-user': v11 + b'DynamicUser=yes\n',
            'inert-launcher': v11.replace(launcher, b'ExecStart=/usr/bin/python3 -I -B /opt/posta/libexec/posta-owner-ses-supervised-openat.py\n'),
            'no-ses-credential': v11.replace(ses, b''),
            'second-ses-credential': v11 + ses.replace(b'credentials.json', b'credentials-2.json'),
            'ses-credential-elsewhere': v11.replace(ses, ses.replace(b'/etc/posta/intake/', b'/var/lib/legacy/')),
            'encrypted-credential': v11 + b'LoadCredentialEncrypted=x:/etc/x\n',
            'set-credential': v11 + b'SetCredential=posta-owner-ses-credentials:legacy\n',
            'extra-credential': v11 + b'LoadCredential=extra:/etc/posta/intake/extra\n',
            'missing-handoff-pin': v11.replace(b'LoadCredential=posta-owner-ses-handoff-pair-sha256:/etc/posta/intake/posta-owner-ses-handoff-pair-sha256\n', b''),
            'netns-join': v11 + b'NetworkNamespacePath=/run/netns/lab\n',
            'ipc-join': v11 + b'IPCNamespacePath=/run/ipc\n',
            'joins-namespace': v11 + b'JoinsNamespaceOf=posta-intake-coordinator.service\n',
            'continuation': v11.replace(b'PrivateNetwork=yes\n', b'PrivateNetwork=\\\nyes\n'),
            'ip-deny-missing': v11.replace(b'IPAddressDeny=any\n', b''),
            'capabilities': v11.replace(b'CapabilityBoundingSet=\n', b'CapabilityBoundingSet=CAP_NET_RAW\n'),
        }
        for name, unit in senders.items():
            with self.subTest(sender=name):
                self.assertNotEqual(unit, v11)
                with self.assertRaises(RuntimeError):
                    self._manifest(contract, unit, **self.BASE)
        writer = provisioned_writer_unit()
        allow = b'IPAddressAllow=52.94.0.10/32\nIPAddressAllow=52.94.0.11/32'
        writers = {
            'unprovisioned-placeholder': WRITER_UNIT.read_bytes(),
            'restart-always': writer.replace(b'Restart=no\n', b'Restart=always\n'),
            'restart-missing': writer.replace(b'Restart=no\n', b''),
            'af-inet6': writer.replace(b'RestrictAddressFamilies=AF_UNIX AF_INET\n',
                                       b'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6\n'),
            # AF_INET6 anywhere on a directive line, not only in the (exactly matched) family list.
            'af-inet6-elsewhere': writer + b'SocketBindAllow=AF_INET6\n',
            'tasksmax-missing': writer.replace(b'TasksMax=1\n', b''),
            'tasksmax-2': writer.replace(b'TasksMax=1\n', b'TasksMax=2\n'),
            'wrong-account': writer.replace(b'User=posta-owner-ses-writer\n', b'User=posta-owner-ses\n'),
            'wrong-group': writer.replace(b'Group=posta-owner-ses-writer\n', b'Group=posta-owner-ses\n'),
            'missing-pin': writer.replace(allow, b'IPAddressAllow=52.94.0.10/32'),
            'extra-pin': writer.replace(allow, allow + b'\nIPAddressAllow=52.94.0.12/32'),
            'wider-prefix': writer.replace(allow, b'IPAddressAllow=52.94.0.10/32\nIPAddressAllow=52.94.0.0/16'),
            'any': writer.replace(allow, allow + b'\nIPAddressAllow=any'),
            'ip-deny-missing': writer.replace(b'IPAddressDeny=any\n', b''),
            'private-network': writer + b'PrivateNetwork=yes\n',
            'ses-credential': writer + b'LoadCredential=posta-owner-ses-credentials:/etc/posta/intake/x\n',
            'launcher-swapped': writer.replace(b'posta-owner-ses-writer-openat.py\n', b'posta_owner_ses_tls_writer.py\n'),
        }
        for name, unit in writers.items():
            with self.subTest(writer=name):
                self.assertNotEqual(unit, writer)
                with self.assertRaises(RuntimeError):
                    self._manifest(contract, writer=unit, **self.BASE)
        configs = {
            'pins-differ': {'pinnedAddresses': ['52.94.0.10'], 'sender': {'uid': 23001, 'gid': 23001}},
            'loopback-pin': {'pinnedAddresses': ['127.0.0.1'], 'sender': {'uid': 23001, 'gid': 23001}},
            'private-pin': {'pinnedAddresses': ['10.0.0.1'], 'sender': {'uid': 23001, 'gid': 23001}},
            'ipv6-pin': {'pinnedAddresses': ['2001:db8::1'], 'sender': {'uid': 23001, 'gid': 23001}},
            'non-canonical-pin': {'pinnedAddresses': ['052.94.0.10', '52.94.0.11'], 'sender': {'uid': 23001, 'gid': 23001}},
            'sender-is-coordinator': {'pinnedAddresses': PINS, 'sender': {'uid': 23003, 'gid': 23003}},
            'sender-is-writer': {'pinnedAddresses': PINS, 'sender': {'uid': 23002, 'gid': 23002}},
            'no-sender': {'pinnedAddresses': PINS},
        }
        for name, config in configs.items():
            with self.subTest(config=name):
                with self.assertRaises(RuntimeError):
                    self._manifest(contract, config=config, **self.BASE)
        # E4: the sender account must be its own (distinct uid and gid from the writer and the coordinator).
        for name, accounts in (('shared-uid', {**self.ACCOUNTS, 'posta-owner-ses-writer': 23001}),
                               ('shared-with-coordinator', {**self.ACCOUNTS, 'posta-intake-coordinator': 23001})):
            with self.subTest(accounts=name), self.assertRaises(RuntimeError):
                self._manifest(contract, accounts=accounts, **self.BASE)

    def test_role_policy_11_adds_only_the_sender_role(self):
        identities = {}
        users = ['posta-intake-coordinator', 'posta-witness-observer', 'posta-witness-egress-main',
                 'posta-witness-egress-dlq', 'posta-application', 'posta-provider-diagnostics',
                 'posta-receiver', 'posta-sns-certificate', 'posta-owner-ses', 'posta-owner-ses-writer']
        for index, user in enumerate(users):
            identities[user] = 22000 + index
        with patch.object(INTEGRITY.pwd, 'getpwnam', side_effect=lambda name: SimpleNamespace(pw_uid=identities[name])), \
                patch.object(INTEGRITY.grp, 'getgrnam', side_effect=lambda name: SimpleNamespace(gr_gid=identities[name])), \
                patch.object(INTEGRITY, '_digest', return_value='a' * 64), \
                patch.object(INTEGRITY, '_require_owner_ses_v11_units'):
            base = dict(diagnostics=True, ingress=True, certificate=True, ingress_proof=True, owner_launcher=True)
            ten = INTEGRITY.build_v2_policy(**base)
            eleven = INTEGRITY.build_v2_policy(owner_ses=True, **base)
            with self.assertRaises(RuntimeError):
                INTEGRITY.build_v2_policy(owner_ses=True, **{**base, 'owner_launcher': False})
        self.assertEqual((ten['version'], eleven['version']), (10, 11))
        unit, writer = 'posta-owner-ses.service', 'posta-owner-ses-writer.service'
        launcher = '/opt/posta/libexec/posta-owner-ses-v11-supervised-openat.py'
        writer_launcher = '/opt/posta/libexec/posta-owner-ses-writer-openat.py'
        self.assertEqual(eleven['units'][unit]['ExecStart'],
                         [{'path': INTEGRITY.PYTHON, 'argv': [INTEGRITY.PYTHON, '-I', '-B', launcher], 'ignoreFailure': False}])
        self.assertEqual(eleven['units'][writer]['ExecStart'],
                         [{'path': INTEGRITY.PYTHON, 'argv': [INTEGRITY.PYTHON, '-I', '-B', writer_launcher],
                           'ignoreFailure': False}])
        self.assertEqual(set(eleven['units']) - set(ten['units']), {unit, writer})
        self.assertEqual(set(eleven['artifacts']) - set(ten['artifacts']), {launcher, writer_launcher})
        self.assertEqual(set(eleven['fragments']) - set(ten['fragments']), {unit, writer})
        # Every artifact of the role policy is a pinned source of the real policy 11 manifest.
        self.assertLessEqual({launcher, writer_launcher}, set(E.OWNER_SES_SOURCES))
        # The writer must not share the sender's account (E4).
        with patch.object(INTEGRITY.pwd, 'getpwnam', side_effect=lambda name: SimpleNamespace(
                pw_uid=identities['posta-owner-ses' if name == 'posta-owner-ses-writer' else name])), \
                patch.object(INTEGRITY.grp, 'getgrnam', side_effect=lambda name: SimpleNamespace(gr_gid=identities[name])), \
                patch.object(INTEGRITY, '_digest', return_value='a' * 64), \
                patch.object(INTEGRITY, '_require_owner_ses_v11_units'):
            with self.assertRaises(RuntimeError):
                INTEGRITY.build_v2_policy(owner_ses=True, **base)
        self.assertEqual(eleven['helpers'], ten['helpers'])


class InertSenderTests(TestCase):
    def test_inert_entry_imports_nothing_and_never_touches_fd34_or_ses(self):
        text = INERT_ENTRY.read_text()
        code = '\n'.join(line for line in text.splitlines() if not line.lstrip().startswith('//'))
        for forbidden in ('import', 'require(', '@aws-sdk', 'SES', 'fetch(', 'net', 'http', 'tls', 'dgram',
                          'credentials', '34', 'readSync', 'writeSync', 'fs.'):
            self.assertNotIn(forbidden, code, forbidden)
        self.assertIn('"send":false', code)

    def test_inert_unit_is_the_supervised_launcher_without_network_or_ses_material(self):
        raw = INERT_UNIT.read_text()
        self.assertIn('ExecStart=/usr/bin/python3 -I -B /opt/posta/libexec/posta-owner-ses-supervised-openat.py\n', raw)
        self.assertIn('PrivateNetwork=yes\n', raw)
        self.assertIn('RestrictAddressFamilies=AF_UNIX\n', raw)
        self.assertIn('Restart=no\n', raw)
        self.assertNotIn('posta-owner-ses-credentials', raw)
        self.assertNotIn('AF_INET', raw)
        self.assertNotIn('posta-owner-ses-peer', raw)
        sandbox = R.SANDBOX[R.OWNER_SES_UNIT]
        for key in ('UMask', 'ProtectSystem', 'NoNewPrivileges', 'PrivateTmp', 'PrivateDevices', 'ProtectHome',
                    'ProtectControlGroups', 'PrivateNetwork'):
            self.assertIn(f'{key}={sandbox[key]}\n', raw)
        # Real policy 11 (S4b-4a): the inert unit survives only as a negative. Its sandbox lacks the
        # v11 D-Bus/resolved paths and its ExecStart is not the launcher the v11 verifier pins.
        self.assertNotIn(f"InaccessiblePaths={sandbox['InaccessiblePaths']}\n", raw)
        self.assertNotIn(RELEASE.SupervisedOwnerSesV11ReleaseVerifier.launcher_name, raw)

    def test_launcher_refuses_ses_credentials_or_an_ip_capable_sandbox(self):
        self.enterContext(patch.object(LAUNCHER.socket, 'SOCK_CLOEXEC', 0o2000000, create=True))
        with patch.object(LAUNCHER.os, 'stat', side_effect=FileNotFoundError), \
                patch.object(LAUNCHER.socket, 'socket', side_effect=OSError(errno.EAFNOSUPPORT, 'no')):
            LAUNCHER._assert_inert_sandbox(5)
        with patch.object(LAUNCHER.os, 'stat', return_value=object()), \
                patch.object(LAUNCHER.socket, 'socket', side_effect=OSError(errno.EAFNOSUPPORT, 'no')):
            with self.assertRaises(RuntimeError):
                LAUNCHER._assert_inert_sandbox(5)
        probe = SimpleNamespace(close=lambda: None)
        with patch.object(LAUNCHER.os, 'stat', side_effect=FileNotFoundError), \
                patch.object(LAUNCHER.socket, 'socket', return_value=probe):
            with self.assertRaises(RuntimeError):
                LAUNCHER._assert_inert_sandbox(5)

    def test_launcher_execs_exactly_the_argv_the_verifier_expects(self):
        text = (ROOT / 'scripts/posta-owner-ses-supervised-openat.py').read_text()
        for flag in ("'--allow-fs-read=/proc/self/fd/20', '--allow-fs-read=/proc/self/fd/22'",
                     "'--allow-fs-read=/proc/self/fdinfo/34', '--allow-fs-read=' + CREDENTIALS"):
            self.assertIn(flag, text)
        self.assertEqual(RELEASE.SupervisedOwnerSesReleaseVerifier.channel_read_flags, ('--allow-fs-read=/proc/self/fdinfo/34',))
        self.assertNotIn('posta_owner_ses_peer', text)
        self.assertNotIn('owner-ses-runtime', text)

    def test_pair_modules_share_one_protocol_and_never_touch_the_data_socket(self):
        self.assertEqual((PAIR.PROTOCOL, PAIR.CHANNEL_FD, PAIR.GROUP), (PEER.PROTOCOL, PEER.CHANNEL_FD, PEER.GROUP))
        self.assertEqual(PAIR.SOCKET, PEER.DIRECTORY + '/' + PEER.NAME)
        self.assertEqual((PAIR.UNIT, PAIR.POLICY_VERSION), (R.OWNER_SES_UNIT, 11))
        tree = ast.parse((ROOT / 'scripts/posta_supervisor_owner_ses_pair.py').read_text())
        # The data pair (self.pair) is only created, shut down and closed: never sent on or received from.
        for node in ast.walk(tree):
            if isinstance(node, ast.Attribute) and node.attr in ('send', 'sendall', 'recv', 'recvmsg', 'sendmsg', 'write', 'read'):
                base = ast.unparse(node.value)
                self.assertNotIn('pair', base, base)

    def test_pair_broker_refuses_profiles_other_than_policy_11(self):
        for profile in (SimpleNamespace(owner_ses_policy_version=10, owner_ses_verifier=SimpleNamespace(verify_sender_process=print)),
                        SimpleNamespace(owner_ses_policy_version=11, owner_ses_verifier=None),
                        SimpleNamespace(owner_ses_policy_version=11, recovery_request_bytes=b'x',
                                        owner_ses_verifier=SimpleNamespace(verify_sender_process=print))):
            with patch.object(PAIR.os, 'geteuid', return_value=0):
                with self.assertRaises(RuntimeError):
                    PAIR.SupervisorOwnerSesPair(bootstrap=None, profile=profile, generation='g', before=None, pin=None, stop=None)

    def test_duplicate_descriptor_scan_counts_every_fd_of_the_inode(self):
        if sys.platform != 'linux':
            self.skipTest('procfs descriptor scan')
        left, right = socket.socketpair()
        self.addCleanup(left.close)
        self.addCleanup(right.close)
        info = os.fstat(right.fileno())
        identity = (info.st_dev, info.st_ino)
        self.assertEqual(PAIR.descriptors_for(os.getpid(), identity), [right.fileno()])
        copy_fd = os.dup(right.fileno())
        self.addCleanup(os.close, copy_fd)
        self.assertEqual(PAIR.descriptors_for(os.getpid(), identity), sorted((right.fileno(), copy_fd)))


class SupervisorOwnerSesPairBrokerTests(TestCase):
    """Host-level behavior of the FD34 broker: protocol, pinning, deadline and revocation."""
    PEER = (4321, 1234, 1234)
    REQUEST = 'a' * 32

    def setUp(self):
        import tempfile
        import threading
        import time as clock
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.directory = self.tmp.name
        self.sock_path = self.directory + '/owner-ses-pair.sock'
        Path(self.sock_path).write_bytes(b'')
        os.chmod(self.directory, 0o755)
        for target, value in ((PAIR, 'DIRECTORY'), (PAIR, 'SOCKET')):
            original = getattr(target, value)
            self.addCleanup(setattr, target, value, original)
        PAIR.DIRECTORY, PAIR.SOCKET = self.directory, self.sock_path
        # Linux-only constants and syscalls are stood in on other hosts.
        for name in ('SOCK_NONBLOCK', 'SOCK_CLOEXEC'):
            if not hasattr(socket, name):
                patcher = patch.object(socket, name, 0, create=True)
                patcher.start()
                self.addCleanup(patcher.stop)
        self.pidfd_pipe = os.pipe()
        for descriptor in self.pidfd_pipe:
            self.addCleanup(lambda d=descriptor: self._close(d))
        patcher = patch.object(PAIR.os, 'pidfd_open', create=True,
                               side_effect=lambda pid, flags: os.dup(self.pidfd_pipe[0]))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.props = {'MainPID': str(self.PEER[0]), 'InvocationID': 'b' * 32,
                      'ControlGroup': '/system.slice/system-posta.slice/' + PAIR.UNIT,
                      'ActiveState': 'active', 'Restart': 'no'}
        self.sender_checks = []
        verifier = SimpleNamespace(
            _proc_status_ids=lambda pid: self.PEER[1:], _proc_stat=lambda pid: (pid, '777'),
            _selection={'value': {'manifestSha256': 'c' * 64}},
            verify_sender_process=lambda pid, *, starting: self.sender_checks.append((pid, starting)) or True)
        self.profile = SimpleNamespace(owner_ses_policy_version=11, recovery_request_bytes=None,
                                       owner_ses_verifier=verifier, _properties=lambda unit: dict(self.props))
        self.before = ('boot', 'd' * 32, '99', '/system.slice/posta-coordinator-supervisor.service')
        self.inspections = []
        self.bootstrap = SimpleNamespace(
            identity=lambda: self.before,
            inspect_allowlisted_generation=lambda *a, **k: self.inspections.append(k))
        self.stop = threading.Event()
        self.clock = clock

    @staticmethod
    def _close(descriptor):
        try:
            os.close(descriptor)
        except OSError:
            pass

    def broker(self):
        if not os.path.exists(self.sock_path):
            Path(self.sock_path).write_bytes(b'')
        with patch.object(PAIR.os, 'geteuid', return_value=0):
            value = PAIR.SupervisorOwnerSesPair.__new__(PAIR.SupervisorOwnerSesPair)
        value.bootstrap, value.profile, value.generation = self.bootstrap, self.profile, '00000000-0000-4000-8000-000000000000'
        value.before, value.pin, value.stop = self.before, SimpleNamespace(check=lambda: True), self.stop
        value.listener = SimpleNamespace(accept=lambda: (_ for _ in ()).throw(BlockingIOError()), close=lambda: None)
        value.control = value.record = value.pair = value.data_identity = None
        value.closed = value.established = False
        value.deadline = self.clock.monotonic() + 20
        value.session = 's' * 64
        value.directory_identity = PAIR._edge(os.lstat(self.directory))
        value.socket_identity = PAIR._edge(os.lstat(self.sock_path))
        self.addCleanup(value.close)
        return value

    def connect(self, value):
        """Attach a control connection from the sender; returns the sender's end."""
        ours, theirs = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        ours.setblocking(False)
        value.control = ours
        value.record = dict(socket=ours, peer=self.PEER, buffer=b'', pidfd=-1, requestId=None, acked=False)
        self.addCleanup(theirs.close)
        self.addCleanup(ours.close)
        return theirs

    def acquire(self, request_id=None, **changes):
        frame = dict(protocol=PAIR.PROTOCOL, op='acquire', requestId=request_id or self.REQUEST, role='sender')
        frame.update(changes)
        return PAIR._canonical(frame)

    def descriptor_frame(self, theirs):
        raw, ancillary, _, _ = theirs.recvmsg(PAIR.LIMIT, socket.CMSG_SPACE(4))
        received = []
        for level, kind, data in ancillary:
            self.assertEqual((level, kind), (socket.SOL_SOCKET, socket.SCM_RIGHTS))
            received.append(int.from_bytes(data[:4], 'little'))
        for descriptor in received:
            self.addCleanup(self._close, descriptor)
        return json.loads(raw), received

    def test_acquire_sends_one_descriptor_bound_to_the_sender_owner(self):
        value = self.broker()
        theirs = self.connect(value)
        value._request(self.acquire())
        frame, received = self.descriptor_frame(theirs)
        self.assertEqual(len(received), 1)
        self.assertEqual((frame['op'], frame['requestId'], frame['fd'], frame['peerInvocationId'], frame['peerArtifactSha256']),
                         ('descriptor', self.REQUEST, 34, 'b' * 32, 'c' * 64))
        self.assertEqual(self.sender_checks, [(4321, True)])
        self.assertIsNotNone(value.pair)
        self.assertFalse(value.record['acked'])

    def test_wrong_request_id_on_installed_is_refused(self):
        value = self.broker()
        theirs = self.connect(value)
        value._request(self.acquire())
        self.descriptor_frame(theirs)
        installed = PAIR._canonical(dict(protocol=PAIR.PROTOCOL, op='installed', requestId='e' * 32,
                                         session=value.session, fd=34))
        with self.assertRaises(RuntimeError):
            value._request(installed)
        self.assertFalse(value.record['acked'])

    def test_installed_before_acquire_is_refused_and_creates_no_pair(self):
        value = self.broker()
        self.connect(value)
        installed = PAIR._canonical(dict(protocol=PAIR.PROTOCOL, op='installed', requestId=self.REQUEST,
                                         session=value.session, fd=34))
        with self.assertRaises(RuntimeError):
            value._request(installed)
        self.assertIsNone(value.pair)

    def test_acquire_with_a_bad_shape_or_role_is_refused(self):
        for raw in (self.acquire(role='receiver'), self.acquire(protocol='X'), self.acquire(request_id='zz'),
                    self.acquire(extra=1), self.acquire(op='installed')):
            with self.subTest(raw=raw):
                value = self.broker()
                self.connect(value)
                with self.assertRaises(RuntimeError):
                    value._request(raw)
                self.assertIsNone(value.pair)

    def test_non_canonical_json_is_refused(self):
        canonical = self.acquire()
        for raw in (canonical.replace(b'{', b'{ ', 1), canonical[:-1], b'\n', b'{}\n',
                    json.dumps(dict(json.loads(canonical)), sort_keys=False, indent=1).encode() + b'\n',
                    canonical.replace(b'"role":"sender"', b'"role":"sender","role":"sender"'),
                    b'x' * (PAIR.LIMIT + 1)):
            with self.subTest(raw=raw[:40]):
                value = self.broker()
                self.connect(value)
                with self.assertRaises(RuntimeError):
                    value._request(raw)
                self.assertIsNone(value.pair)

    def test_peer_pid_other_than_the_unit_main_pid_is_refused(self):
        self.props['MainPID'] = '4322'
        value = self.broker()
        self.connect(value)
        with self.assertRaises(RuntimeError):
            value._request(self.acquire())
        self.assertIsNone(value.pair)
        self.assertEqual(self.sender_checks, [])

    def test_sender_outside_its_unit_cgroup_or_inactive_is_refused(self):
        for key, bad in (('ControlGroup', '/system.slice/other.service'), ('ActiveState', 'failed'),
                         ('Restart', 'always'), ('InvocationID', 'nope')):
            with self.subTest(key=key):
                self.props = dict(self.props, **{key: bad})
                value = self.broker()
                self.connect(value)
                with self.assertRaises(RuntimeError):
                    value._request(self.acquire())

    def test_second_connection_fails_the_generation_and_revokes(self):
        value = self.broker()
        theirs = self.connect(value)
        theirs.send(self.acquire())
        second = SimpleNamespace(closed=False, setblocking=lambda flag: None,
                                 close=lambda: setattr(second, 'closed', True))
        value.listener = SimpleNamespace(accept=lambda: (second, None), close=lambda: None)
        value.control = None
        with self.assertRaises(RuntimeError):
            value.poll(converged=True)
        self.assertTrue(value.closed)
        # The unit is only accepted once: the extra connection is closed, never read.
        self.assertTrue(second.closed)

    def test_poll_reads_exactly_one_newline_terminated_frame(self):
        value = self.broker()
        theirs = self.connect(value)
        theirs.send(self.acquire() + self.acquire())
        with self.assertRaises(RuntimeError):
            value.poll(converged=True)
        self.assertTrue(value.closed)

    def test_deadline_fails_the_generation_even_without_a_connection(self):
        value = self.broker()
        value.deadline = self.clock.monotonic() - 1
        with self.assertRaises(RuntimeError):
            value.poll(converged=True)
        self.assertTrue(value.closed)
        self.assertEqual(len(self.inspections), 1)

    def test_poll_before_the_deadline_with_no_connection_stays_open(self):
        value = self.broker()
        value.poll(converged=False)
        self.assertFalse(value.closed)
        self.assertEqual(self.inspections, [{'require_all': False, 'profile': self.profile}])

    def test_stop_request_or_a_changed_supervisor_identity_fails_closed(self):
        value = self.broker()
        self.stop.set()
        with self.assertRaises(RuntimeError):
            value.poll(converged=True)
        self.assertTrue(value.closed)
        self.stop.clear()
        value = self.broker()
        self.before = self.before[:1] + ('f' * 32,) + self.before[2:]
        with self.assertRaises(RuntimeError):
            value.poll(converged=True)

    def test_check_refuses_a_dead_sender_or_a_changed_owner(self):
        value = self.broker()
        self.connect(value)
        value._request(self.acquire())
        value._check()
        self.props['InvocationID'] = 'f' * 32
        with self.assertRaises(RuntimeError):
            value._check()
        self.props['InvocationID'] = 'b' * 32
        value._check()
        os.close(self.pidfd_pipe[1])
        with self.assertRaises(RuntimeError):
            value._check()

    def test_swapped_sender_start_time_is_refused(self):
        value = self.broker()
        self.connect(value)
        value._request(self.acquire())
        self.profile.owner_ses_verifier._proc_stat = lambda pid: (pid, '778')
        with self.assertRaises(RuntimeError):
            value._check()

    def test_close_revokes_the_pair_and_removes_only_its_own_socket(self):
        value = self.broker()
        theirs = self.connect(value)
        value._request(self.acquire())
        _, received = self.descriptor_frame(theirs)
        pair = value.pair
        pidfd = value.record['pidfd']
        value.close()
        self.assertTrue(value.closed)
        self.assertEqual([channel.fileno() for channel in pair], [-1, -1])
        with self.assertRaises(OSError):
            os.fstat(pidfd)
        self.assertFalse(os.path.exists(self.sock_path))
        # The sender's copy of its end observes EOF/reset: the pair is revoked.
        sender_end = socket.socket(fileno=received[0])
        self.addCleanup(sender_end.detach)
        sender_end.settimeout(1)
        try:
            self.assertEqual(sender_end.recv(1), b'')
        except ConnectionResetError:
            pass
        value.close()
        # A replaced socket path is never unlinked.
        other = self.broker()
        Path(self.sock_path).write_bytes(b'')
        other.socket_identity = (0, 0, 0, 0, 0)
        other.close()
        self.assertTrue(os.path.exists(self.sock_path))
