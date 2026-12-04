"""Independent I1 review; acceptance is structural, never OFD authority."""
import copy
import os
from pathlib import Path
import re
import select
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from posta_supervisor_spool_closed_inventory import InventoryUnavailable, compare_exact_inventory


def row(fd, kind, device, inode, targets=()):
    return dict(fd=fd, kind=kind, device=device, inode=inode,
                flagsOctal='2', epollWatchTargets=list(targets))


def rule(item, name, watches=()):
    result = {key: value for key, value in item.items() if key != 'epollWatchTargets'}
    return dict(result, role=name, epollWatchRoles=list(watches))


class WatchIdentityReviewTest(unittest.TestCase):
    def fixture(self):
        target = dict(fd=29, device=0x100000, inode=31)
        rows = [row(29, 'socket', 0x100000, 31), row(30, 'socket', 0x801, 31),
                row(11, 'anon:eventpoll', 0, 52, [target])]
        rules = [rule(rows[0], 'watched'), rule(rows[1], 'other'), rule(rows[2], 'poll', ['watched'])]
        return rows, rules

    def test_same_inode_other_device_and_raw_kernel_encoding_are_not_equivalent(self):
        rows, rules = self.fixture()
        before = copy.deepcopy((rows, rules))
        compare_exact_inventory(rows, rules)
        self.assertEqual((rows, rules), before)
        for device in (0x801, 0x100):
            changed = copy.deepcopy(rows)
            changed[-1]['epollWatchTargets'][0]['device'] = device
            with self.subTest(device=device), self.assertRaisesRegex(InventoryUnavailable, 'identity mismatch'):
                compare_exact_inventory(changed, rules)

    def test_valid_identity_does_not_authorize_different_role(self):
        rows, rules = self.fixture()
        rows[-1]['epollWatchTargets'][0] = dict(fd=30, device=0x801, inode=31)
        with self.assertRaisesRegex(InventoryUnavailable, 'role mismatch'):
            compare_exact_inventory(rows, rules)

    def test_old_mixed_and_partial_schemas_fail_without_filling_metadata(self):
        rows, rules = self.fixture()
        for mode in ('old', 'mixed', 'partial'):
            changed = copy.deepcopy(rows)
            if mode != 'partial':
                changed[-1]['epollWatchFds'] = [29]
            if mode == 'old':
                del changed[-1]['epollWatchTargets']
            if mode == 'partial':
                del changed[-1]['epollWatchTargets'][0]['device']
            with self.subTest(mode=mode), self.assertRaises(InventoryUnavailable):
                compare_exact_inventory(changed, rules)
        for field in ('fd', 'device', 'inode'):
            for value in (True, 1.0, '1', -1, None):
                changed = copy.deepcopy(rows)
                changed[-1]['epollWatchTargets'][0][field] = value
                with self.subTest(field=field, value=value), self.assertRaises(InventoryUnavailable):
                    compare_exact_inventory(changed, rules)

    @unittest.skipUnless(sys.platform == 'linux' and hasattr(os, 'eventfd'), 'Linux eventfd/OFD limit')
    def test_generic_anon_inode_can_still_hide_reuse_despite_matching_device_inode(self):
        old = os.eventfd(0, os.EFD_NONBLOCK | os.EFD_CLOEXEC)
        held = os.dup(old)
        epoll = select.epoll()
        replacement = None
        try:
            epoll.register(old, select.EPOLLIN)
            os.close(old)
            replacement = os.eventfd(0, os.EFD_NONBLOCK | os.EFD_CLOEXEC)
            self.assertEqual(replacement, old)
            old_stat, new_stat = os.fstat(held), os.fstat(replacement)
            self.assertEqual((old_stat.st_dev, old_stat.st_ino), (new_stat.st_dev, new_stat.st_ino))
            line = next(line for line in Path(f'/proc/self/fdinfo/{epoll.fileno()}').read_text().splitlines() if line.startswith('tfd:'))
            fd = int(re.search(r'tfd:\s*(\d+)', line)[1])
            inode = int(re.search(r'\bino:([0-9a-f]+)', line)[1], 16)
            kernel_device = int(re.search(r'\bsdev:([0-9a-f]+)', line)[1], 16)
            device = os.makedev(kernel_device >> 20, kernel_device & 0xfffff)
            self.assertEqual((fd, device, inode), (replacement, new_stat.st_dev, new_stat.st_ino))
            rows, rules = [], []
            for number, kind, name in ((replacement, 'anon:eventfd', 'replacement'),
                                       (held, 'anon:eventfd', 'heldOriginal'),
                                       (epoll.fileno(), 'anon:eventpoll', 'poll')):
                stat = os.fstat(number)
                item = row(number, kind, stat.st_dev, stat.st_ino,
                           [dict(fd=fd, device=device, inode=inode)] if name == 'poll' else [])
                info = Path(f'/proc/self/fdinfo/{number}').read_text()
                item['flagsOctal'] = format(int(re.search(r'^flags:\s*([0-7]+)$', info, re.M)[1], 8), 'o')
                rows.append(item)
                rules.append(rule(item, name, ['replacement'] if name == 'poll' else []))
            # Intentional acceptance exposes a documented limit, not a bypass of
            # a selected profile: these are separate eventfd open descriptions.
            compare_exact_inventory(rows, rules)
            os.eventfd_write(held, 1)
            self.assertTrue(any(number == replacement for number, _ in epoll.poll(0)))
            with self.assertRaises(BlockingIOError):
                os.eventfd_read(replacement)
            self.assertEqual(os.eventfd_read(held), 1)
        finally:
            epoll.close()
            os.close(held)
            if replacement is not None:
                os.close(replacement)


if __name__ == '__main__':
    unittest.main()
