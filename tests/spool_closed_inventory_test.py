"""Pure comparison tests; no process or release selection is exercised."""

import copy
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from posta_supervisor_spool_closed_inventory import InventoryUnavailable, compare_exact_inventory


def row(fd, kind='socket', *, inode=31, flags='2', watches=None):
    return {'fd': fd, 'kind': kind, 'device': 7, 'inode': inode,
            'flagsOctal': flags, 'epollWatchFds': [] if watches is None else watches}


def policy(fd, role, kind='socket', *, inode=31, flags='2', watch_roles=None):
    item = row(fd, kind, inode=inode, flags=flags)
    del item['epollWatchFds']
    item['role'] = role
    item['epollWatchRoles'] = [] if watch_roles is None else watch_roles
    return item


class ClosedInventoryTest(unittest.TestCase):
    def setUp(self):
        self.observed = [row(29), row(30, inode=32), row(11, 'anon:eventpoll', inode=51, watches=[29, 30])]
        self.expected = [policy(29, 'spoolAuthority'),
                         policy(30, 'spoolWitness', inode=32),
                         policy(None, 'nodePoll', 'anon:eventpoll', inode=51,
                                watch_roles=['spoolAuthority', 'spoolWitness'])]

    def test_exact_fixed_and_dynamic_roles(self):
        compare_exact_inventory(self.observed, self.expected)
        changed = copy.deepcopy(self.observed)
        changed[2]['fd'] = 12
        compare_exact_inventory(changed, self.expected)

    def test_extras_missing_and_aliases_fail(self):
        for changed in (self.observed + [row(40)], self.observed[:-1],
                        self.observed + [copy.deepcopy(self.observed[0])]):
            with self.subTest(changed=changed), self.assertRaises(InventoryUnavailable):
                compare_exact_inventory(changed, self.expected)

    def test_identity_flags_watch_and_kind_drift_fail(self):
        for index, key, value in ((0, 'inode', 99), (0, 'flagsOctal', '4002'),
                                  (0, 'kind', 'pipe'), (2, 'epollWatchFds', [29]),
                                  (2, 'device', 9), (2, 'kind', 'anon:other')):
            changed = copy.deepcopy(self.observed)
            changed[index][key] = value
            with self.subTest(key=key, value=value), self.assertRaises(InventoryUnavailable):
                compare_exact_inventory(changed, self.expected)

    def test_phantom_watch_and_unapproved_role_fail(self):
        changed = copy.deepcopy(self.observed)
        changed[2]['epollWatchFds'] = [29, 99]
        with self.assertRaisesRegex(InventoryUnavailable, 'watch target unavailable'):
            compare_exact_inventory(changed, self.expected)
        changed = copy.deepcopy(self.expected)
        changed[2]['epollWatchRoles'] = ['phantom', 'spoolAuthority']
        with self.assertRaisesRegex(InventoryUnavailable, 'watch role mismatch'):
            compare_exact_inventory(self.observed, changed)
        for watch_fds in ([11], [29, 29]):
            changed = copy.deepcopy(self.observed)
            changed[2]['epollWatchFds'] = watch_fds
            with self.subTest(watch_fds=watch_fds), self.assertRaises(InventoryUnavailable):
                compare_exact_inventory(changed, self.expected)
        changed = copy.deepcopy(self.expected)
        changed[2]['epollWatchRoles'] = ['spoolAuthority', 'spoolAuthority']
        with self.assertRaises(InventoryUnavailable):
            compare_exact_inventory(self.observed, changed)

    def test_socket_alias_across_fixed_and_dynamic_roles_fails(self):
        observed = [row(29), row(40)]
        expected = [policy(29, 'fixed'), policy(None, 'dynamic')]
        with self.assertRaisesRegex(InventoryUnavailable, 'socket endpoint alias'):
            compare_exact_inventory(observed, expected)

    def test_dynamic_watch_resolves_role_after_fd_reallocation(self):
        observed = [row(29), row(40, inode=72),
                    row(11, 'anon:eventpoll', inode=51, watches=[29, 40])]
        expected = [policy(29, 'fixed'), policy(None, 'dynamic', inode=72),
                    policy(None, 'poll', 'anon:eventpoll', inode=51,
                           watch_roles=['dynamic', 'fixed'])]
        compare_exact_inventory(observed, expected)
        moved = copy.deepcopy(observed)
        moved[1]['fd'] = 41
        moved[2]['epollWatchFds'] = [29, 41]
        compare_exact_inventory(moved, expected)
        moved[2]['epollWatchFds'] = [29, 40]
        with self.assertRaisesRegex(InventoryUnavailable, 'watch target unavailable'):
            compare_exact_inventory(moved, expected)

    def test_schema_and_policy_ambiguity_fail(self):
        for key, value in (('path', '/tmp/private'), ('fd', True), ('flagsOctal', '02'),
                           ('flagsOctal', '8'),
                           ('epollWatchFds', [30, 29]), ('kind', 'unknown'),
                           ('kind', 'anon:other')):
            changed = copy.deepcopy(self.observed)
            changed[0][key] = value
            with self.subTest(key=key), self.assertRaises(InventoryUnavailable):
                compare_exact_inventory(changed, self.expected)
        duplicate = copy.deepcopy(self.expected)
        duplicate[1]['role'] = duplicate[0]['role']
        with self.assertRaises(InventoryUnavailable):
            compare_exact_inventory(self.observed, duplicate)
        ambiguous = copy.deepcopy(self.expected)
        ambiguous[0]['fd'] = None
        ambiguous[1]['fd'] = None
        ambiguous[1]['inode'] = ambiguous[0]['inode']
        with self.assertRaisesRegex(InventoryUnavailable, 'ambiguous dynamic FD roles'):
            compare_exact_inventory(self.observed, ambiguous)
        with self.assertRaises(InventoryUnavailable):
            compare_exact_inventory(self.observed, [])


if __name__ == '__main__':
    unittest.main()
