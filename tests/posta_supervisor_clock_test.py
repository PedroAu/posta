import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('supervisor_clock_tested', Path(__file__).resolve().parents[1] / 'scripts/posta_supervisor_clock.py')
CLOCK = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CLOCK)
BOOT = '11111111-1111-4111-8111-111111111111'


class KernelClockTest(unittest.TestCase):
    def test_exact_kernel_interval_includes_sampling_span(self):
        with patch.object(CLOCK, '_boot_id', return_value=BOOT), \
                patch.object(CLOCK, '_kernel_query', return_value=(0, 0, 1000)), \
                patch.object(CLOCK.time, 'monotonic_ns', side_effect=[10000, 10200]), \
                patch.object(CLOCK.time, 'time_ns', return_value=10000000):
            value = CLOCK.KernelClock().sample()
            self.assertEqual(value['maxErrorNs'], '1200')
            self.assertEqual((value['lowerNs'], value['upperNs']), ('9998800', '10001200'))
            self.assertEqual(value['source'], 'linux-adjtimex')

    def test_continuity_accepts_overlap_and_rejects_steps_both_directions(self):
        for second, accepted in ((10001000, True), (10010000, False), (9990000, False)):
            with self.subTest(second=second), patch.object(CLOCK, '_boot_id', return_value=BOOT), \
                    patch.object(CLOCK, '_kernel_query', return_value=(0, 0, 100)), \
                    patch.object(CLOCK.time, 'monotonic_ns', side_effect=[10000, 10000, 11000, 11000]), \
                    patch.object(CLOCK.time, 'time_ns', side_effect=[10000000, second]):
                clock = CLOCK.KernelClock()
                clock.sample()
                if accepted:
                    clock.sample()
                else:
                    with self.assertRaises(RuntimeError): clock.sample()
                    with self.assertRaises(RuntimeError): clock.sample()

    def test_reboot_syscall_failure_monotonic_reverse_and_slow_sample_close(self):
        for case in ('reboot', 'syscall', 'reverse', 'slow'):
            with self.subTest(case=case), patch.object(CLOCK, '_boot_id', return_value=BOOT) as boot, \
                    patch.object(CLOCK, '_kernel_query', return_value=(0, 0, 100)) as kernel, \
                    patch.object(CLOCK.time, 'monotonic_ns', side_effect=[10000, 10001]) as mono, \
                    patch.object(CLOCK.time, 'time_ns', return_value=10000000):
                clock = CLOCK.KernelClock()
                if case == 'reboot': boot.return_value = '22222222-2222-4222-8222-222222222222'
                elif case == 'syscall': kernel.side_effect = RuntimeError('unavailable')
                elif case == 'reverse': mono.side_effect = [10000, 9999]
                else: mono.side_effect = [10000, 10000 + CLOCK.MAX_AGE_NS]
                with self.assertRaises(RuntimeError): clock.sample()
                self.assertTrue(clock.closed)

    def test_syscall_uses_query_only_and_rejects_unsynchronized_error_or_unknown_state(self):
        for state, flags, accepted in ((0, 0, True), (0, CLOCK.STA_UNSYNC, False),
                                      (5, 0, False), (-1, 0, False), (99, 0, False),
                                      (0, CLOCK.STA_CLOCKERR, False)):
            with self.subTest(state=state, flags=flags):
                class Query:
                    def __call__(self, pointer):
                        value = pointer._obj
                        self.assert_mode = value.modes
                        value.status, value.maxerror, value.esterror = flags, 100, 10
                        return state
                query = Query()
                library = type('Library', (), {'adjtimex': query})()
                with patch.object(CLOCK.sys, 'platform', 'linux'), \
                        patch.object(CLOCK.os, 'geteuid', return_value=0), \
                        patch.object(CLOCK.platform, 'machine', return_value='x86_64'), \
                        patch.object(CLOCK.ctypes, 'CDLL', return_value=library):
                    if accepted:
                        self.assertEqual(CLOCK._kernel_query(), (0, 0, 100000))
                    else:
                        with self.assertRaises(RuntimeError): CLOCK._kernel_query()
                    self.assertEqual(query.assert_mode, 0)

    def test_native_layout_is_known_64_bit_linux_uapi(self):
        self.assertEqual(CLOCK.ctypes.sizeof(CLOCK._Timex), 208)
        self.assertEqual(CLOCK._Timex.maxerror.offset, 24)
        self.assertEqual(CLOCK._Timex.time.offset, 72)
        self.assertEqual(CLOCK._Timex.tai.offset, 160)


if __name__ == '__main__': unittest.main()
