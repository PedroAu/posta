"""Independent pure-comparison negatives and one Linux representation limit."""
import copy
import os
from pathlib import Path
import re
import select
import socket
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from posta_supervisor_spool_closed_inventory import InventoryUnavailable, compare_exact_inventory


def watch(fd, inode=31, device=7):
    return dict(fd=fd, device=device, inode=inode)


def observed(fd, kind='socket', inode=31, flags='2', watches=()):
    return dict(fd=fd, kind=kind, device=7, inode=inode,
                flagsOctal=flags, epollWatchTargets=list(watches))


def policy(row, role, *, dynamic=False, watches=()):
    result = {key: value for key, value in row.items() if key != 'epollWatchTargets'}
    result.update(role=role, fd=None if dynamic else row['fd'], epollWatchRoles=list(watches))
    return result


class ArchitectInventoryTest(unittest.TestCase):
    @unittest.skipUnless(sys.platform == 'linux', 'real epoll fdinfo requires Linux')
    def test_stable_linux_watch_record_matches_live_target(self):
        left, peer = socket.socketpair()
        epoll = select.epoll()
        try:
            epoll.register(left.fileno(), select.EPOLLIN)
            line = next(line for line in Path(f'/proc/self/fdinfo/{epoll.fileno()}').read_text(encoding='ascii').splitlines()
                        if line.startswith('tfd:'))
            target = int(re.search(r'tfd:\s*(\d+)', line)[1])
            inode = int(re.search(r'\bino:\s*([0-9a-fA-F]+)', line)[1], 16)
            raw_sdev = int(re.search(r'\bsdev:\s*([0-9a-fA-F]+)', line)[1], 16)
            device = os.makedev(raw_sdev >> 20, raw_sdev & 0xfffff)
            self.assertEqual((target, device, inode),
                             (left.fileno(), os.fstat(left.fileno()).st_dev, os.fstat(left.fileno()).st_ino))
            rows, rules = [], []
            for fd, kind, role in ((left.fileno(), 'socket', 'left'),
                                   (peer.fileno(), 'socket', 'peer'),
                                   (epoll.fileno(), 'anon:eventpoll', 'poll')):
                st = os.fstat(fd)
                info = Path(f'/proc/self/fdinfo/{fd}').read_text(encoding='ascii')
                flags = format(int(re.search(r'^flags:\s*([0-7]+)$', info, re.M)[1], 8), 'o')
                item = dict(fd=fd, kind=kind, device=st.st_dev, inode=st.st_ino,
                            flagsOctal=flags,
                            epollWatchTargets=[watch(target, inode, device)] if role == 'poll' else [])
                rows.append(item)
                rules.append(policy(item, role, watches=('left',) if role == 'poll' else ()))
            compare_exact_inventory(rows, rules)
        finally:
            epoll.close(); left.close(); peer.close()

    def test_dynamic_permutation_resolves_identity_and_rejects_watch_swap(self):
        rows = [observed(29), observed(40, inode=32), observed(41, inode=33),
                observed(11, 'anon:eventpoll', 51, watches=(watch(29), watch(40, 32)))]
        rules = [policy(rows[0], 'fixed'), policy(rows[1], 'watched', dynamic=True),
                 policy(rows[2], 'unwatched', dynamic=True),
                 policy(rows[3], 'poll', dynamic=True, watches=('fixed', 'watched'))]
        before = copy.deepcopy((rows, rules))
        compare_exact_inventory(list(reversed(rows)), list(reversed(rules)))
        self.assertEqual((rows, rules), before)
        rows[1]['fd'], rows[2]['fd'] = 41, 40
        with self.assertRaisesRegex(InventoryUnavailable, 'watch identity mismatch'):
            compare_exact_inventory(rows, rules)
        rows[3]['epollWatchTargets'] = [watch(29), watch(41, 32)]
        compare_exact_inventory(rows, rules)

    def test_fixed_slot_cannot_be_consumed_by_dynamic_role_or_repeated(self):
        rows = [observed(29), observed(40, 'pipe', 77)]
        rules = [policy(rows[0], 'fixed'), policy(rows[1], 'internal', dynamic=True)]
        rows[0]['fd'], rows[1]['fd'] = 40, 29
        with self.assertRaises(InventoryUnavailable):
            compare_exact_inventory(rows, rules)
        rows = [observed(29), observed(40, inode=32)]
        rules = [policy(rows[0], 'first'), policy(rows[1], 'second')]
        rules[1]['fd'] = 29
        with self.assertRaises(InventoryUnavailable):
            compare_exact_inventory(rows, rules)

    def test_socket_alias_fails_even_if_policy_explicitly_names_both_slots(self):
        rows = [observed(29), observed(40)]
        with self.assertRaisesRegex(InventoryUnavailable, 'socket endpoint alias'):
            compare_exact_inventory(rows, [policy(rows[0], 'a'), policy(rows[1], 'b')])

    def test_octal_format_and_exact_types_cannot_be_whitelisted_by_matching_bad_policy(self):
        for flags in ('02', '', '8', '+2', '-2', '0o2', '2\n', ' 2', '２', True, 2):
            item = observed(29, flags=flags)
            with self.subTest(flags=flags), self.assertRaises(InventoryUnavailable):
                compare_exact_inventory([item], [policy(item, 'a')])
        for flags in ('0', '2', '2004002'):
            item = observed(29, flags=flags)
            compare_exact_inventory([item], [policy(item, 'a')])
        for key, value in (('fd', True), ('inode', True), ('device', -1)):
            item = observed(29); item[key] = value
            with self.subTest(key=key), self.assertRaises(InventoryUnavailable):
                compare_exact_inventory([item], [policy(item, 'a')])

    def test_generic_anon_inode_does_not_disambiguate_two_dynamic_polls(self):
        rows = [observed(11, 'anon:eventpoll', 51), observed(12, 'anon:eventpoll', 51)]
        rules = [policy(rows[0], 'first', dynamic=True), policy(rows[1], 'second', dynamic=True)]
        with self.assertRaisesRegex(InventoryUnavailable, 'ambiguous dynamic FD roles'):
            compare_exact_inventory(rows, rules)

    @unittest.skipUnless(sys.platform == 'linux', 'real epoll fdinfo requires Linux')
    def test_fdinfo_identity_rejects_reused_numeric_watch_slot(self):
        old, peer = socket.socketpair()
        epoll = select.epoll()
        held = None
        replacement = replacement_peer = None
        try:
            slot = old.fileno()
            epoll.register(slot, select.EPOLLIN)
            held = os.dup(slot)
            old.close()
            replacement, replacement_peer = socket.socketpair()
            if replacement.fileno() != slot:
                os.dup2(replacement.fileno(), slot)
                replacement.close()
                replacement = socket.socket(fileno=slot)
            old_inode = os.fstat(held).st_ino
            new_inode = os.fstat(slot).st_ino
            self.assertNotEqual(old_inode, new_inode)
            info = Path(f'/proc/self/fdinfo/{epoll.fileno()}').read_text(encoding='ascii')
            watches = [line for line in info.splitlines() if line.startswith('tfd:')]
            self.assertEqual(len(watches), 1)
            target = int(re.search(r'tfd:\s*(\d+)', watches[0])[1])
            watched_inode = int(re.search(r'\bino:\s*([0-9a-fA-F]+)', watches[0])[1], 16)
            raw_sdev = int(re.search(r'\bsdev:\s*([0-9a-fA-F]+)', watches[0])[1], 16)
            watched_device = os.makedev(raw_sdev >> 20, raw_sdev & 0xfffff)
            self.assertEqual(target, slot)
            self.assertEqual(watched_inode, old_inode)
            self.assertNotEqual(watched_inode, new_inode)
            # Explicit Linux fdinfo encoding: sdev is hex raw dev_t, not
            # necessarily an st_dev integer. Product collection remains absent.
            self.assertEqual((os.major(watched_device) << 20) | os.minor(watched_device), raw_sdev)
            self.assertEqual(watched_device, os.fstat(held).st_dev)
            rows = []
            resources = [(slot, 'socket', 'replacement'), (held, 'socket', 'oldHeld'),
                         (peer.fileno(), 'socket', 'oldPeer'),
                         (replacement_peer.fileno(), 'socket', 'newPeer'),
                         (epoll.fileno(), 'anon:eventpoll', 'poll')]
            rules = []
            for fd, kind, role in resources:
                stat = os.fstat(fd)
                fdinfo = Path(f'/proc/self/fdinfo/{fd}').read_text(encoding='ascii')
                flags = format(int(re.search(r'^flags:\s*([0-7]+)$', fdinfo, re.M)[1], 8), 'o')
                row = dict(fd=fd, kind=kind, device=stat.st_dev, inode=stat.st_ino,
                           flagsOctal=flags,
                           epollWatchTargets=[watch(slot, watched_inode, watched_device)]
                           if kind == 'anon:eventpoll' else [])
                rows.append(row)
                rules.append(policy(row, role, watches=('replacement',) if role == 'poll' else ()))
            # The fdinfo identity now rejects the replacement even though
            # its numeric slot still matches the watched tfd.
            with self.assertRaisesRegex(InventoryUnavailable, 'watch identity mismatch'):
                compare_exact_inventory(rows, rules)
            peer.send(b'x')
            self.assertTrue(any(fd == slot for fd, _ in epoll.poll(0)))
            with self.assertRaises(BlockingIOError):
                replacement.recv(1, socket.MSG_DONTWAIT)
        finally:
            epoll.close(); old.close(); peer.close()
            if held is not None: os.close(held)
            if replacement is not None: replacement.close()
            if replacement_peer is not None: replacement_peer.close()


if __name__ == '__main__':
    unittest.main()
