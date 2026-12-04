"""Unselected startup seal refuses missing trust and remains immutable."""

import importlib.util
from contextlib import ExitStack
import os
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest import mock


SOURCE = Path(__file__).resolve().parents[1] / 'scripts/posta_spool_closed_launcher_population.py'
SPEC = importlib.util.spec_from_file_location('posta_spool_closed_launcher_population_test', SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class StartingOwnerBoundaryTest(unittest.TestCase):
    def test_missing_selected_release_fails_before_any_population(self):
        with self.assertRaisesRegex(RuntimeError, 'closed spool launcher population unavailable'):
            MODULE.AuthenticatedStartingOwner(
                profile=SimpleNamespace(release_verifier=None), peer=(23, 1000, 1000))

    def test_invalid_peer_fails_before_selected_release(self):
        for peer in ((23, 0, 0), (23, 1000), [23, 1000, 1000], (True, 1000, 1000)):
            with self.subTest(peer=peer), self.assertRaisesRegex(
                    RuntimeError, 'closed spool launcher population unavailable'):
                MODULE.AuthenticatedStartingOwner(profile=object(), peer=peer)

    def test_seal_cannot_be_reassigned(self):
        unbound = object.__new__(MODULE.AuthenticatedStartingOwner)
        with self.assertRaises(AttributeError):
            unbound._owner = ('forged',)
        with self.assertRaises(AttributeError):
            unbound._props = (('InvocationID', 'forged'),)
        with self.assertRaises(AttributeError):
            unbound.other = True


@unittest.skipUnless(sys.platform == 'linux' and os.geteuid() == 0,
                     'synthetic fault injection requires Linux root')
class StartingOwnerSequencingTest(unittest.TestCase):
    def setUp(self):
        self.pid, self.uid, self.gid = os.getpid(), 23001, 23001
        self.events = []
        self.props = {'MainPID': str(self.pid), 'ControlPID': '0',
                      'ControlGroup': MODULE.CONTROL_GROUP,
                      'InvocationID': 'a' * 32, 'FragmentPath': MODULE.FRAGMENT,
                      'ActiveState': 'active', 'Restart': 'no', 'LoadState': 'loaded'}
        self.members = (self.pid,)
        self.start_tick = 12345
        self.source_valid = True
        self.policy_fail = False
        self.role_result = None

        class Verifier:
            def __init__(inner):
                inner.launcher = SimpleNamespace(FIXED_UNIT=MODULE.FRAGMENT)
                inner._selection = {'value': {'manifestSha256': 'c' * 64,
                                               'unitSha256': 'd' * 64},
                                    'unitIdentity': (1, 2, 3, 4, 5, 6)}
            def _refresh_release(inner):
                self.events.append('refresh')
                if not self.source_valid:
                    raise RuntimeError('synthetic source drift')
            def _proc_stat(inner, pid):
                return (1, self.start_tick)
            def _proc_status_ids(inner, pid):
                return (self.uid, self.gid)
            def verify_starting_process(inner, pid, *, processes):
                self.events.append('verify_starting_process')
                return self.source_valid and pid == self.pid and processes == (self.pid,)

        class Profile:
            def __init__(inner):
                inner.release_verifier = Verifier()
                inner.role_unit_identity = {MODULE.UNIT: (MODULE.ACCOUNT, MODULE.ACCOUNT)}
            def _properties(inner, unit):
                if unit != MODULE.UNIT:
                    raise RuntimeError('wrong unit')
                return dict(self.props)
            def load_policy(inner):
                self.events.append('load_policy')
                if self.policy_fail:
                    raise RuntimeError('synthetic policy unavailable')
                return {'captured': 'synthetic'}
            def role_identity(inner, unit, *, cgroup_processes, allow_starting, policy):
                self.events.append('role_identity')
                if (unit != MODULE.UNIT or cgroup_processes != frozenset((self.pid,)) or
                        allow_starting is not True or policy != {'captured': 'synthetic'}):
                    raise RuntimeError('synthetic role rejected')
                return self.role_result

        self.profile = Profile()
        self.stack = ExitStack()
        self.stack.enter_context(mock.patch.object(MODULE.pwd, 'getpwnam',
            return_value=SimpleNamespace(pw_uid=self.uid)))
        self.stack.enter_context(mock.patch.object(MODULE.grp, 'getgrnam',
            return_value=SimpleNamespace(gr_gid=self.gid)))
        self.stack.enter_context(mock.patch.object(MODULE, '_properties',
            side_effect=lambda: dict(self.props)))
        self.stack.enter_context(mock.patch.object(MODULE, '_process',
            side_effect=lambda pid: (self.start_tick, 1, (self.uid,) * 4,
                                     (self.gid,) * 4, ('0::' + MODULE.CONTROL_GROUP,))))
        self.stack.enter_context(mock.patch.object(MODULE, '_members',
            side_effect=lambda: self.members))

    def tearDown(self):
        self.stack.close()

    def bind(self):
        return MODULE.AuthenticatedStartingOwner(
            profile=self.profile, peer=(self.pid, self.uid, self.gid))

    def test_seal_requires_policy_role_release_and_rechecks_on_read(self):
        owner = self.bind()
        self.assertEqual(owner.authenticated_starting_owner[:2], (self.pid, self.start_tick))
        self.assertLess(self.events.index('load_policy'), self.events.index('role_identity'))
        self.assertLess(self.events.index('role_identity'), self.events.index('verify_starting_process'))
        self.assertGreaterEqual(self.events.count('verify_starting_process'), 3)
        with self.assertRaises(AttributeError):
            owner._owner = ('forged',)
        with self.assertRaises(AttributeError):
            owner._selection = ('forged',)
        with self.assertRaises(AttributeError):
            owner._props = ('forged',)

    def assert_refused_after(self, change):
        owner = self.bind()
        change()
        with self.assertRaises(RuntimeError):
            _ = owner.authenticated_starting_owner

    def test_invocation_drift_does_not_mutate_pin(self):
        owner = self.bind()
        original_props_pin = owner._props
        self.props['InvocationID'] = 'b' * 32
        self.assertEqual(owner._props, original_props_pin)
        with self.assertRaises(RuntimeError):
            _ = owner.authenticated_starting_owner

    def test_selection_drift_refused(self):
        self.assert_refused_after(lambda: self.profile.release_verifier._selection['value'].__setitem__(
            'manifestSha256', 'e' * 64))

    def test_mutable_selection_identity_refused(self):
        self.assert_refused_after(lambda: self.profile.release_verifier._selection.__setitem__(
            'unitIdentity', ([1], 2, 3, 4, 5, 6)))

    def test_start_drift_refused(self):
        def change():
            self.start_tick += 1
        self.assert_refused_after(change)

    def test_uid_drift_refused(self):
        def change():
            self.uid += 1
        self.assert_refused_after(change)

    def test_extra_child_refused(self):
        def change():
            self.members = (self.pid, self.pid + 1)
        self.assert_refused_after(change)

    def test_source_drift_refused(self):
        def change():
            self.source_valid = False
        self.assert_refused_after(change)

    def test_wrong_fragment_and_peer_uid_rejected(self):
        self.profile.release_verifier.launcher.FIXED_UNIT = '/tmp/wrong.service'
        with self.assertRaises(RuntimeError):
            self.bind()
        self.profile.release_verifier.launcher.FIXED_UNIT = MODULE.FRAGMENT
        with self.assertRaises(RuntimeError):
            MODULE.AuthenticatedStartingOwner(
                profile=self.profile, peer=(self.pid, self.uid + 1, self.gid))

    def test_policy_load_failure_refused(self):
        self.policy_fail = True
        with self.assertRaises(RuntimeError):
            self.bind()

    def test_non_none_starting_role_refused(self):
        self.role_result = ('unexpected-owner',)
        with self.assertRaises(RuntimeError):
            self.bind()


if __name__ == '__main__':
    unittest.main()
