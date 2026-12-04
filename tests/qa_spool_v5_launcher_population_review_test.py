"""Independent race and command-shape probes for the unselected V5 producer."""
import importlib.util
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest import mock


SOURCE = Path(__file__).resolve().parents[1] / 'scripts/posta_spool_closed_launcher_population.py'
SPEC = importlib.util.spec_from_file_location('qa_spool_launcher_population', SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


@unittest.skipUnless(sys.platform == 'linux', 'requires Linux process and cgroup semantics')
class LauncherPopulationReviewTest(unittest.TestCase):
    def setUp(self):
        self.pid = 2345
        self.props = {
            'MainPID': str(self.pid), 'ControlPID': '0',
            'ControlGroup': MODULE.CONTROL_GROUP, 'InvocationID': 'a' * 32,
            'ActiveState': 'active', 'Restart': 'no', 'LoadState': 'loaded',
            'FragmentPath': '/run/systemd/transient/posta-intake-coordinator.service',
        }
        self.process = (123456, 1, (65534,) * 4, (65534,) * 4,
                        ('0::' + MODULE.CONTROL_GROUP,))
        self.producer = MODULE.ClosedSpoolLauncherPopulation(
            fragment_path=self.props['FragmentPath'], invocation_id=self.props['InvocationID'],
            uid=65534, gid=65534)

    def test_systemctl_uses_absolute_path_fixed_argv_and_environment(self):
        stdout = ''.join(f'{key}={self.props[key]}\n' for key in MODULE._PROPERTIES).encode('ascii')
        with mock.patch.object(MODULE.subprocess, 'run', return_value=SimpleNamespace(
                returncode=0, stderr=b'', stdout=stdout)) as call:
            self.assertEqual(MODULE._properties(), self.props)
        call.assert_called_once_with(
            ['/usr/bin/systemctl', '--system', 'show', '--all',
             '--property=' + ','.join(MODULE._PROPERTIES), MODULE.UNIT],
            capture_output=True, timeout=10, check=False,
            env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'})

    def test_systemctl_requires_exact_property_set_and_empty_stderr(self):
        lines = [f'{key}={self.props[key]}' for key in MODULE._PROPERTIES]
        outputs = [lines[:-1], lines + [lines[0]], lines + ['Unexpected=x']]
        for values in outputs:
            with mock.patch.object(MODULE.subprocess, 'run', return_value=SimpleNamespace(
                    returncode=0, stderr=b'', stdout=('\n'.join(values) + '\n').encode('ascii'))):
                with self.assertRaisesRegex(RuntimeError, 'population unavailable'):
                    MODULE._properties()
        with mock.patch.object(MODULE.subprocess, 'run', return_value=SimpleNamespace(
                returncode=0, stderr=b'warning', stdout=('\n'.join(lines) + '\n').encode('ascii'))):
            with self.assertRaisesRegex(RuntimeError, 'population unavailable'):
                MODULE._properties()

    def test_changes_between_two_reads_fail_closed(self):
        changed_props = dict(self.props, InvocationID='b' * 32)
        changed_process = (self.process[0] + 1, *self.process[1:])
        changed_cgroup = (*self.process[:4], ('0::/system.slice/other.service',))
        cases = [
            ([self.props, changed_props], [self.process] * 2, [(self.pid,)] * 2),
            ([self.props] * 2, [self.process, changed_process], [(self.pid,)] * 2),
            ([self.props] * 2, [self.process, changed_cgroup], [(self.pid,)] * 2),
            ([self.props] * 2, [self.process] * 2, [(self.pid,), (self.pid, self.pid + 1)]),
        ]
        for props, process, members in cases:
            with self.subTest(props=props[-1], process=process[-1], members=members[-1]):
                with mock.patch.object(MODULE.os, 'geteuid', return_value=0), \
                     mock.patch.object(MODULE, '_properties', side_effect=props), \
                     mock.patch.object(MODULE, '_process', side_effect=process), \
                     mock.patch.object(MODULE, '_members', side_effect=members):
                    with self.assertRaisesRegex(RuntimeError, 'population unavailable'):
                        self.producer.launcher_process_population(self.pid)


if __name__ == '__main__':
    unittest.main()
