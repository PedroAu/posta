"""Linux counterexample: generic eventfd identity does not pin an epoll watch."""

import os
from pathlib import Path
import re
import select
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from posta_supervisor_spool_closed_inventory import compare_exact_inventory


@unittest.skipUnless(sys.platform == 'linux' and hasattr(os, 'eventfd'), 'requires Linux eventfd')
class EventfdReuseLimitTest(unittest.TestCase):
    def test_generic_identity_accepts_new_eventfd_while_epoll_watches_old(self):
        old = os.eventfd(0, os.EFD_NONBLOCK)
        epoll = select.epoll()
        held = None
        replacement = None
        try:
            slot = old
            epoll.register(slot, select.EPOLLIN)
            held = os.dup(slot)
            os.close(old)
            old = None
            replacement = os.eventfd(0, os.EFD_NONBLOCK)
            if replacement != slot:
                os.dup2(replacement, slot)
                os.close(replacement)
                replacement = slot

            line = next(line for line in Path(f'/proc/self/fdinfo/{epoll.fileno()}').read_text().splitlines()
                        if line.startswith('tfd:'))
            tfd = int(re.search(r'tfd:\s*(\d+)', line)[1])
            inode = int(re.search(r'\bino:\s*([0-9a-fA-F]+)', line)[1], 16)
            raw_sdev = int(re.search(r'\bsdev:\s*([0-9a-fA-F]+)', line)[1], 16)
            device = os.makedev(raw_sdev >> 20, raw_sdev & 0xfffff)
            self.assertEqual(tfd, slot)
            original = os.fstat(held)
            fresh = os.fstat(replacement)
            if (original.st_dev, original.st_ino) != (fresh.st_dev, fresh.st_ino):
                self.skipTest('eventfd identities distinguish separate objects on this host')
            self.assertEqual((device, inode), (original.st_dev, original.st_ino))

            rows = []
            rules = []
            for fd, kind, role in ((replacement, 'anon:eventfd', 'replacement'),
                                   (held, 'anon:eventfd', 'oldHeld'),
                                   (epoll.fileno(), 'anon:eventpoll', 'poll')):
                stat = os.fstat(fd)
                info = Path(f'/proc/self/fdinfo/{fd}').read_text()
                flags = format(int(re.search(r'^flags:\s*([0-7]+)$', info, re.M)[1], 8), 'o')
                row = {'fd': fd, 'kind': kind, 'device': stat.st_dev, 'inode': stat.st_ino,
                       'flagsOctal': flags,
                       'epollWatchTargets': [{'fd': slot, 'device': device, 'inode': inode}]
                       if role == 'poll' else []}
                rows.append(row)
                rules.append({**{key: value for key, value in row.items() if key != 'epollWatchTargets'},
                              'role': role, 'epollWatchRoles': ['replacement'] if role == 'poll' else []})
            # Acceptance is the limitation being documented, not a V5 safety proof.
            compare_exact_inventory(rows, rules)
            os.eventfd_write(held, 1)
            self.assertTrue(any(fd == slot for fd, _ in epoll.poll(0)))
            with self.assertRaises(BlockingIOError):
                os.eventfd_read(replacement)
        finally:
            epoll.close()
            if old is not None:
                os.close(old)
            if held is not None:
                os.close(held)
            if replacement is not None:
                os.close(replacement)


if __name__ == '__main__':
    unittest.main()
