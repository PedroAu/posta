"""Linux-only diagnostic collector checks; no V5 release selection."""

import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    'spool_v5_structural_collector', ROOT / 'tests/linux/spool_v5_structural_collector.py')
collector = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(collector)


@unittest.skipUnless(sys.platform == 'linux', 'Linux /proc required')
class StructuralCollectorTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='posta-v5-structural-')
        self.source = Path(self.directory.name) / 'closed-child.py'
        self.source.write_text(
            'import os,select,time\n'
            'read_fd,write_fd=os.pipe()\n'
            'other_read,other_write=os.pipe()\n'
            'epoll=select.epoll()\n'
            'epoll.register(read_fd,select.EPOLLIN)\n'
            'epoll.register(other_read,select.EPOLLIN)\n'
            'while True: time.sleep(1)\n')
        self.children = [subprocess.Popen(
            [sys.executable, '-B', str(self.source)], stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            close_fds=True) for _ in range(6)]
        self.addCleanup(self._cleanup)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if all(child.poll() is None and len(os.listdir(f'/proc/{child.pid}/fd')) >= 6
                   for child in self.children):
                break
            time.sleep(.01)
        else:
            self.fail('fixture children did not initialize')

    def _cleanup(self):
        for child in self.children:
            if child.poll() is None:
                child.terminate()
        for child in self.children:
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                child.kill(); child.wait(timeout=3)
        self.directory.cleanup()

    def _roles(self):
        return {role: (child.pid, str(self.source)) for role, child in
                zip(sorted(collector.ROLES), self.children[:5])}

    def test_six_process_phase_captures_all_fds_and_watch_line_identity(self):
        first = collector.capture_phase(self._roles(),
            (self.children[5].pid, str(self.source)), 'node-structural')
        second = collector.capture_phase(self._roles(),
            (self.children[5].pid, str(self.source)), 'post-probes')
        print('V5_STRUCTURAL_COUNTS ' + json.dumps({
            'phaseCounts': {
                snapshot['phase']: {
                    'supervisor': len(snapshot['supervisor']['fds']),
                    **{role: len(row['fds']) for role, row in snapshot['processes'].items()}
                } for snapshot in (first, second)
            },
            'cgroupMembers': len(first['cgroupMembers']),
        }, sort_keys=True), flush=True)
        self.assertEqual(len(first['processes']), 5)
        self.assertEqual(first['supervisor']['identity']['pid'], self.children[5].pid)
        self.assertTrue({child.pid for child in self.children}.issubset(set(first['cgroupMembers'])))
        with self.assertRaises(TypeError):
            first['processes']['authority']['identity']['pid'] = 1
        for role, row in first['processes'].items():
            self.assertEqual(row['source']['path'], str(self.source))
            self.assertEqual(row['identity'], second['processes'][role]['identity'])
            fds = {entry['fd']: entry for entry in row['fds']}
            self.assertEqual(set(fds), set(int(fd) for fd in os.listdir(f'/proc/{row["identity"]["pid"]}/fd')))
            watches = [watch for entry in row['fds'] for watch in entry['epollWatches']]
            self.assertEqual(len(watches), 2)
            for watch in watches:
                self.assertEqual(watch['device'], fds[watch['fd']]['device'])
                self.assertEqual(watch['inode'], fds[watch['fd']]['inode'])
            for entry in row['fds']:
                self.assertEqual(entry['flagsOctal'], format(int(entry['rawFlagsDiagnostic'], 8), 'o'))

    def test_missing_alias_and_source_substitution_fail_closed(self):
        roles = self._roles()
        roles['authority'] = roles['witness']
        with self.assertRaises(collector.IncompleteInventory):
            collector.capture_five_processes(roles, 'phase')
        roles = self._roles()
        role = next(iter(roles))
        roles[role] = (roles[role][0], '/tmp/unselected-source.py')
        with self.assertRaises(collector.IncompleteInventory):
            collector.capture_five_processes(roles, 'phase')
        self.children[0].kill(); self.children[0].wait()
        with self.assertRaises(collector.IncompleteInventory):
            collector.capture_five_processes(self._roles(), 'phase')

    def test_partial_proc_and_unknown_abi_fail_closed(self):
        with patch.object(collector, '_read', side_effect=OSError('partial')):
            with self.assertRaises(collector.IncompleteInventory):
                collector.capture_process(self.children[0].pid, str(self.source), 'phase')
        with self.assertRaises(collector.IncompleteInventory):
            collector.capture_process(self.children[0].pid, str(self.source), 'phase', 'unknown')
        self.assertEqual(collector.decode_sdev('800001', 'linux-internal-12-20-glibc'), 0x801)
        self.assertEqual(collector.decode_sdev('100', 'linux-internal-12-20-glibc'), 0x100000)
        for bad in ('00', '0x1', 'FFFFFFFF', '100000000', ''):
            with self.subTest(bad=bad), self.assertRaises(collector.IncompleteInventory):
                collector.decode_sdev(bad, 'linux-internal-12-20-glibc')

    def test_role_missing_from_observed_cgroup_fails_closed(self):
        with patch.object(collector, '_cgroup_members', return_value=[self.children[5].pid]):
            with self.assertRaises(collector.IncompleteInventory):
                collector.capture_phase(self._roles(),
                    (self.children[5].pid, str(self.source)), 'phase')

    def test_eventpoll_base_ino_removal_fails_closed(self):
        original = collector._read
        def without_base_ino(path):
            raw = original(path)
            if '/fdinfo/' not in str(path) or b'tfd:' not in raw:
                return raw
            lines = raw.splitlines()
            self.assertEqual(sum(line.startswith(b'ino:') for line in lines), 1)
            return b'\n'.join(line for line in lines if not line.startswith(b'ino:')) + b'\n'
        with patch.object(collector, '_read', side_effect=without_base_ino):
            with self.assertRaises(collector.IncompleteInventory):
                collector.capture_process(self.children[0].pid, str(self.source), 'phase')

    def test_eventpoll_unknown_malformed_duplicate_and_field_order_fail(self):
        original = collector._read
        def corrupt(path, mode):
            raw = original(path)
            if '/fdinfo/' not in str(path) or b'tfd:' not in raw:
                return raw
            lines = raw.splitlines()
            slots = [i for i, line in enumerate(lines) if line.startswith(b'tfd:')]
            self.assertEqual(len(slots), 2)
            if mode == 'leading': lines[slots[0]] = b' ' + lines[slots[0]]
            elif mode == 'duplicate': lines.append(lines[slots[0]])
            elif mode == 'field-order': lines[slots[0]] = re.sub(
                rb'ino:([0-9a-f]+)\s+sdev:([0-9a-f]+)', rb'sdev:\2 ino:\1', lines[slots[0]])
            elif mode == 'sdev': lines[slots[0]] = re.sub(rb'sdev:[0-9a-f]+', b'sdev:0x1', lines[slots[0]])
            elif mode == 'unknown': lines.append(b'unknown: 1')
            elif mode == 'flags-duplicate': lines.append(next(line for line in lines if line.startswith(b'flags:')))
            elif mode == 'flags-invalid':
                slot = next(i for i, line in enumerate(lines) if line.startswith(b'flags:'))
                lines[slot] = b'flags: 08'
            return b'\n'.join(lines) + b'\n'
        for mode in ('leading', 'duplicate', 'field-order', 'sdev', 'unknown',
                     'flags-duplicate', 'flags-invalid'):
            with self.subTest(mode=mode), patch.object(
                    collector, '_read', side_effect=lambda path, mode=mode: corrupt(path, mode)):
                with self.assertRaises(collector.IncompleteInventory):
                    collector.capture_process(self.children[0].pid, str(self.source), 'phase')


if __name__ == '__main__':
    unittest.main()
