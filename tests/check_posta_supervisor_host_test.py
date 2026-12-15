from pathlib import Path
import importlib.util
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location(
    'supervisor_check', Path(__file__).resolve().parents[1] / 'scripts/check_posta_supervisor_host.py')
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


class HostCheckTest(unittest.TestCase):
    def test_fixed_fields_and_units_only(self):
        blocks = [f'Id={unit}\nLoadState=not-found\nActiveState=inactive' for unit in check.UNITS]
        with mock.patch.object(check.subprocess, 'run') as run:
            run.return_value.stdout = '\n\n'.join(blocks)
            self.assertEqual(check.units(), {unit: ['not-found', 'inactive'] for unit in check.UNITS})
            args = run.call_args.args[0]
            self.assertEqual(args[4:], ['--no-pager', '--property=Id,LoadState,ActiveState', *check.UNITS])
            for changed in [blocks[:-1], blocks + [blocks[0]], [blocks[0] + '\nUnexpected=private', *blocks[1:]],
                            [blocks[0].replace('inactive', 'private'), *blocks[1:]],
                            [blocks[0].replace('posta.service', 'other.service'), *blocks[1:]]]:
                run.return_value.stdout = '\n\n'.join(changed)
                self.assertIsNone(check.units())

    def test_unsupported_libc_never_creates_child(self):
        with mock.patch.object(check.os, 'pidfd_open', create=True), \
             mock.patch.object(check.ctypes, 'CDLL', return_value=object()), mock.patch.object(check.os, 'fork') as fork:
            self.assertEqual(check.child_socket_check(), 'libc_pidfd_unavailable')
            fork.assert_not_called()
