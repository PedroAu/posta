"""Independent revalidation probes for the unselected starting-owner bridge."""
import os
import sys
import unittest

from tests import spool_closed_starting_owner_test as fixture


@unittest.skipUnless(sys.platform == 'linux' and os.geteuid() == 0,
                     'requires disposable Linux root fixture')
class StartingOwnerReviewTest(unittest.TestCase):
    def setUp(self):
        self.source = fixture.StartingOwnerSequencingTest('test_seal_requires_policy_role_release_and_rechecks_on_read')
        self.source.setUp()

    def tearDown(self):
        self.source.tearDown()

    def test_every_seal_read_reloads_policy_before_role_and_release_verification(self):
        owner = self.source.bind()
        self.source.events.clear()
        self.assertEqual(owner.authenticated_starting_owner[0], self.source.pid)
        self.assertLess(self.source.events.index('load_policy'),
                        self.source.events.index('role_identity'))
        self.assertLess(self.source.events.index('role_identity'),
                        self.source.events.index('verify_starting_process'))
        self.assertGreaterEqual(self.source.events.count('refresh'), 1)
        self.source.events.clear()
        self.assertEqual(owner.authenticated_starting_owner[0], self.source.pid)
        self.assertGreaterEqual(self.source.events.count('verify_starting_process'), 1)

    def test_swapped_verifier_and_changed_control_pid_fail_after_seal(self):
        owner = self.source.bind()
        original = self.source.profile.release_verifier
        self.source.profile.release_verifier = object()
        with self.assertRaisesRegex(RuntimeError, 'population unavailable'):
            _ = owner.authenticated_starting_owner
        self.source.profile.release_verifier = original
        self.source.props['ControlPID'] = '2345'
        with self.assertRaisesRegex(RuntimeError, 'population unavailable'):
            _ = owner.authenticated_starting_owner


if __name__ == '__main__':
    unittest.main()
