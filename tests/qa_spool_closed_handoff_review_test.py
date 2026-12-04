"""Independent close-path fault probes for the local original-pair fixture."""
import os
import socket
import sys
import unittest
from unittest import mock

from tests import spool_closed_handoff_test as fixture


@unittest.skipUnless(sys.platform == 'linux', 'original socket pair requires Linux')
class OriginalPairCloseReviewTest(unittest.TestCase):
    def setUp(self):
        self.source = fixture.OriginalPairHandoffTest(
            'test_original_a_ends_transfer_once_to_monitor_and_close_on_teardown')
        self.source.setUp()

    def tearDown(self):
        self.source.tearDown()

    def assert_no_original_endpoint(self):
        self.assertTrue(self.source.pair.closed)
        self.assertEqual([endpoint.fileno() for endpoint in self.source.endpoints], [-1] * 4)
        with self.assertRaises(OSError):
            os.fstat(self.source.pair.pidfd)

    def test_constructor_failure_and_first_a_close_error_still_close_original_pair(self):
        first = self.source.endpoints[0]
        real_close = socket.socket.close
        injected = False

        def close_once(endpoint):
            nonlocal injected
            if endpoint is first and not injected:
                injected = True
                raise OSError('first A close failed once')
            return real_close(endpoint)

        with mock.patch.object(self.source.monitor_module.SpoolClosedPeerMonitor,
                               '__init__', side_effect=RuntimeError('constructor failed')):
            with mock.patch.object(socket.socket, 'close', close_once):
                with self.assertRaisesRegex(OSError, 'first A close failed once'):
                    self.source.monitor_module.SpoolClosedPeerMonitor.from_original_pair(
                        profile=self.source.profile, pair=self.source.pair,
                        generation=self.source.pair.generation, stop=self.source.stop)
        self.assertTrue(injected)
        self.assert_no_original_endpoint()

    def test_first_b_close_error_during_take_closes_both_a_and_b(self):
        first_b = self.source.endpoints[1]
        real_close = socket.socket.close
        injected = False

        def close_once(endpoint):
            nonlocal injected
            if endpoint is first_b and not injected:
                injected = True
                raise OSError('first B close failed once')
            return real_close(endpoint)

        with mock.patch.object(socket.socket, 'close', close_once):
            with self.assertRaisesRegex(OSError, 'first B close failed once'):
                self.source.monitor_module.SpoolClosedPeerMonitor.from_original_pair(
                    profile=self.source.profile, pair=self.source.pair,
                    generation=self.source.pair.generation, stop=self.source.stop)
        self.assertTrue(injected)
        self.assert_no_original_endpoint()

    def test_pair_close_falls_back_when_registered_monitor_close_raises(self):
        monitor = self.source.monitor_module.SpoolClosedPeerMonitor.from_original_pair(
            profile=self.source.profile, pair=self.source.pair,
            generation=self.source.pair.generation, stop=self.source.stop)
        with mock.patch.object(monitor, 'close', side_effect=OSError('monitor close failed')):
            with self.assertRaisesRegex(OSError, 'monitor close failed'):
                self.source.pair.close()
        self.assert_no_original_endpoint()
        self.assertEqual((monitor.channels['spoolAuthority'].fileno(),
                          monitor.channels['spoolWitness'].fileno()), (-1, -1))
        with self.assertRaises(RuntimeError):
            monitor.start_probe('spoolAuthority')
        self.assertTrue(monitor.closed)


if __name__ == '__main__':
    unittest.main()
