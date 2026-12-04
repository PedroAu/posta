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


class ClosedInventoryTest(unittest.TestCase):
    def setUp(self):
        self.observed = [row(29), row(30, inode=32), row(11, 'anon:eventpoll', inode=51, watches=[29, 30])]
        self.expected = [dict(row(29), role='spoolAuthority'),
                         dict(row(30, inode=32), role='spoolWitness'),
                         dict(row(None, 'anon:eventpoll', inode=51, watches=[29, 30]), role='nodePoll')]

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

    def test_schema_and_policy_ambiguity_fail(self):
        for key, value in (('path', '/tmp/private'), ('fd', True), ('flagsOctal', '8'),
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
