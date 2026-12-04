"""Independent fail-closed checks for the unselected V5 diagnostic collector."""

import sys
import unittest
from unittest.mock import patch

from tests import spool_v5_structural_collector_test as author

collector = author.collector


@unittest.skipUnless(sys.platform == 'linux', 'Linux /proc required')
class StructuralCollectorReviewTest(unittest.TestCase):
    def setUp(self):
        self.fixture = author.StructuralCollectorTest(
            'test_six_process_phase_captures_all_fds_and_watch_line_identity')
        self.fixture.setUp()
        self.addCleanup(self.fixture._cleanup)

    def test_missing_eventpoll_base_inode_must_be_rejected(self):
        original = collector._read
        removed = []

        def partial_fdinfo(path):
            raw = original(path)
            if '/fdinfo/' in str(path) and b'tfd:' in raw:
                lines = raw.splitlines()
                if any(line.startswith(b'ino:') for line in lines):
                    removed.append(str(path))
                return b'\n'.join(line for line in lines if not line.startswith(b'ino:')) + b'\n'
            return raw

        with patch.object(collector, '_read', side_effect=partial_fdinfo):
            with self.assertRaises(collector.IncompleteInventory):
                collector.capture_process(self.fixture.children[0].pid,
                                          str(self.fixture.source), 'phase')
        self.assertTrue(removed, 'fixture must contain an actual eventpoll ino line')

    def test_cgroup_population_change_between_passes_fails(self):
        original = collector._cgroup_members
        calls = []

        def changed(lines):
            members = original(lines)
            calls.append(members)
            return members if len(calls) == 1 else members + [999999]

        with patch.object(collector, '_cgroup_members', side_effect=changed):
            with self.assertRaises(collector.IncompleteInventory):
                collector.capture_phase(self.fixture._roles(),
                    (self.fixture.children[5].pid, str(self.fixture.source)), 'phase')
        self.assertEqual(len(calls), 2)

    def test_fd_identity_change_between_aggregate_passes_fails(self):
        original = collector._descriptors
        calls = []

        def changed(pid, abi):
            rows = original(pid, abi)
            calls.append(pid)
            if len(calls) == 7:
                rows[0] = dict(rows[0], inode=rows[0]['inode'] + 1)
            return rows

        with patch.object(collector, '_descriptors', side_effect=changed):
            with self.assertRaises(collector.IncompleteInventory):
                collector.capture_phase(self.fixture._roles(),
                    (self.fixture.children[5].pid, str(self.fixture.source)), 'phase')
        self.assertGreaterEqual(len(calls), 7)


if __name__ == '__main__':
    unittest.main()
