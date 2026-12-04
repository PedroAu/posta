"""Closed handoff tests; the fixture verifier is not a selected V5 release."""
import importlib.util
import grp
import os
from pathlib import Path
import socket
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@unittest.skipUnless(sys.platform == 'linux', 'pidfd and SCM_CREDENTIALS require Linux')
class OriginalPairHandoffTest(unittest.TestCase):
    def setUp(self):
        self.pair_module = load(ROOT / 'scripts/posta_supervisor_spool_closed_pair.py')
        self.monitor_module = load(ROOT / 'scripts/posta_supervisor_spool_closed_monitor.py')
        pair = self.pair_module.SupervisorSpoolClosedPair.__new__(self.pair_module.SupervisorSpoolClosedPair)
        self.endpoints = [item for _ in range(2) for item in socket.socketpair()]
        for endpoint in self.endpoints:
            endpoint.setblocking(False)
            endpoint.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        pair.closed, pair.acked = False, True
        pair.control = pair.listener = None
        pair.pidfd = os.pidfd_open(os.getpid(), 0)
        pair.owner, pair.generation = ('fixture-owner',), 'fixture-generation'
        pair.endpoints = list(self.endpoints)
        pair.identities = tuple((os.fstat(item.fileno()).st_dev, os.fstat(item.fileno()).st_ino)
                                for item in self.endpoints)
        pair._receipt = self.pair_module._OriginalPairReceipt(
            pair.owner, pair.generation, pair.endpoints, pair.identities)
        def fresh():
            if pair.closed:
                raise RuntimeError('fixture pair closed')
        pair._fresh = fresh
        self.pair = pair
        self.stop = threading.Event()

        def topology(candidate):
            if candidate is not pair:
                return False
            receipt = pair._resolve_receipt(self.verifier)
            return (receipt.phase in ('created', 'b_closed') and
                    receipt.pairs == ((self.endpoints[0], self.endpoints[1]),
                                      (self.endpoints[2], self.endpoints[3])))

        self.verifier = SimpleNamespace(closed_pair=pair,
            closed_generation=pair.generation, verify_bootstrap_topology=topology,
            verified_spool_peers=lambda: {
                'spoolAuthority': (os.getpid(), os.getuid(), os.getgid()),
                'spoolWitness': (os.getpid(), os.getuid(), os.getgid())})
        self.profile = SimpleNamespace(spool_closed_pair=pair, spool_closed_verifier=self.verifier)
        pair.profile = self.profile

    def tearDown(self):
        self.pair.close()
        for endpoint in self.endpoints:
            endpoint.close()

    def test_original_a_ends_transfer_once_to_monitor_and_close_on_teardown(self):
        monitor = self.monitor_module.SpoolClosedPeerMonitor.from_original_pair(
            profile=self.profile, pair=self.pair, generation=self.pair.generation, stop=self.stop)
        self.assertIs(monitor.channels['spoolAuthority'], self.endpoints[0])
        self.assertIs(monitor.channels['spoolWitness'], self.endpoints[2])
        self.assertEqual(self.pair.endpoints, [])
        self.assertEqual((self.endpoints[1].fileno(), self.endpoints[3].fileno()), (-1, -1))
        self.assertEqual(self.pair._receipt.phase, 'monitor')
        self.assertIs(self.pair._receipt.monitor, monitor)
        self.assertTrue(self.pair._receipt.monitor_consumed)
        with self.assertRaises(RuntimeError):
            self.monitor_module.SpoolClosedPeerMonitor.from_original_pair(
                profile=self.profile, pair=self.pair, generation=self.pair.generation, stop=self.stop)
        self.assertTrue(self.pair.closed)
        self.assertTrue(monitor.closed)
        self.assertEqual([endpoint.fileno() for endpoint in self.endpoints], [-1] * 4)
        monitor.close()
        self.pair.close()

    def test_direct_pair_close_after_handoff_revokes_monitor_and_a_ends(self):
        monitor = self.monitor_module.SpoolClosedPeerMonitor.from_original_pair(
            profile=self.profile, pair=self.pair, generation=self.pair.generation, stop=self.stop)
        self.pair.close()
        self.assertTrue(monitor.closed)
        self.assertEqual([endpoint.fileno() for endpoint in self.endpoints], [-1] * 4)
        self.pair.close()
        monitor.close()

    def test_constructor_failure_after_take_closes_both_a_and_generation(self):
        with self.assertRaises(RuntimeError):
            self.monitor_module.SpoolClosedPeerMonitor.from_original_pair(
                profile=self.profile, pair=self.pair, generation='wrong-generation', stop=self.stop)
        self.assertTrue(self.pair.closed)
        self.assertEqual(self.pair.endpoints, [])
        self.assertEqual([endpoint.fileno() for endpoint in self.endpoints], [-1] * 4)

    def test_prevalidation_failure_after_take_closes_both_a_and_generation(self):
        other_profile = SimpleNamespace(spool_closed_pair=object(), spool_closed_verifier=self.verifier)
        with self.assertRaises(RuntimeError):
            self.monitor_module.SpoolClosedPeerMonitor.from_original_pair(
                profile=other_profile, pair=self.pair, generation=self.pair.generation, stop=self.stop)
        self.assertTrue(self.pair.closed)
        self.assertEqual([endpoint.fileno() for endpoint in self.endpoints], [-1] * 4)

    def test_pre_take_failure_closes_original_four_ends(self):
        self.verifier.verify_bootstrap_topology = lambda candidate: False
        with self.assertRaises(RuntimeError):
            self.monitor_module.SpoolClosedPeerMonitor.from_original_pair(
                profile=self.profile, pair=self.pair, generation=self.pair.generation, stop=self.stop)
        self.assertTrue(self.pair.closed)
        self.assertEqual([endpoint.fileno() for endpoint in self.endpoints], [-1] * 4)

    def test_probe_failure_revokes_monitor_and_pair(self):
        monitor = self.monitor_module.SpoolClosedPeerMonitor.from_original_pair(
            profile=self.profile, pair=self.pair, generation=self.pair.generation, stop=self.stop)
        self.verifier.closed_generation = 'changed-generation'
        with self.assertRaises(RuntimeError):
            monitor.start_probe('spoolAuthority')
        self.assertTrue(monitor.closed)
        self.assertTrue(self.pair.closed)
        self.assertEqual([endpoint.fileno() for endpoint in self.endpoints], [-1] * 4)

    def test_poll_failure_revokes_monitor_and_pair(self):
        monitor = self.monitor_module.SpoolClosedPeerMonitor.from_original_pair(
            profile=self.profile, pair=self.pair, generation=self.pair.generation, stop=self.stop)
        self.stop.set()
        with self.assertRaises(RuntimeError):
            monitor.poll()
        self.assertTrue(monitor.closed)
        self.assertTrue(self.pair.closed)
        self.assertEqual([endpoint.fileno() for endpoint in self.endpoints], [-1] * 4)

    def test_first_a_close_error_still_closes_other_a_and_generation(self):
        monitor = self.monitor_module.SpoolClosedPeerMonitor.from_original_pair(
            profile=self.profile, pair=self.pair, generation=self.pair.generation, stop=self.stop)
        first = self.endpoints[0]
        original_close = socket.socket.close
        injected = False
        def close_with_one_error(endpoint):
            nonlocal injected
            if endpoint is first and not injected:
                injected = True
                raise OSError('injected close error')
            return original_close(endpoint)
        with mock.patch.object(socket.socket, 'close', close_with_one_error):
            with self.assertRaisesRegex(OSError, 'injected close error'):
                monitor.close()
        self.assertTrue(injected)
        self.assertTrue(monitor.closed)
        self.assertTrue(self.pair.closed)
        self.assertEqual([endpoint.fileno() for endpoint in self.endpoints], [-1] * 4)


@unittest.skipUnless(sys.platform == 'linux' and os.geteuid() == 0 and
                     os.environ.get('POSTA_V5_ISOLATED_FIXTURE') == '1',
                     'requires disposable Linux root /run')
class OriginalTransportHandoffTest(unittest.TestCase):
    def test_accepted_original_pair_hands_off_to_monitor_once(self):
        pair_module = load(ROOT / 'scripts/posta_supervisor_spool_closed_pair.py')
        peer_module = load(ROOT / 'scripts/posta_spool_closed_pair_peer.py')
        monitor_module = load(ROOT / 'scripts/posta_supervisor_spool_closed_monitor.py')
        os.mkdir('/run/posta-supervisor', 0o755)
        stop = threading.Event()
        bootstrap = SimpleNamespace(identity=lambda: ('fixture-boot', 'fixture-invocation'))
        profile = SimpleNamespace(spool_closed_policy_version=9)
        broker = None
        descriptors = []
        errors = []
        class Base:
            @staticmethod
            def _open_absolute_directory(path, owners, modes):
                return os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
            @staticmethod
            def _scope_supervisor_identity():
                return (os.getpid(), 'fixture-invocation')
            @staticmethod
            def _identity(info):
                return (info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode)
        try:
            with mock.patch.object(grp, 'getgrnam', return_value=SimpleNamespace(gr_gid=0)):
                broker = pair_module.SupervisorSpoolClosedPair(
                    bootstrap=bootstrap, profile=profile, generation='fixture-generation',
                    before=bootstrap.identity(), pin=SimpleNamespace(check=lambda: True), stop=stop)
                # Only the systemd/release owner check is replaced. The offer,
                # accepted, original receipt, take and monitor code are real.
                broker._owner = lambda peer: peer
                def poll_offer():
                    try:
                        deadline = time.monotonic() + 5
                        while not broker.acked and time.monotonic() < deadline:
                            broker.poll()
                            time.sleep(0.001)
                    except BaseException as error:
                        errors.append(error)
                thread = threading.Thread(target=poll_offer)
                thread.start()
                descriptors = list(peer_module.acquire_spool_closed_pair(Base()))
                thread.join(5)
                self.assertFalse(thread.is_alive())
                self.assertEqual(errors, [])
                self.assertTrue(broker.acked)
                self.assertEqual(len(descriptors), 4)
                profile.spool_closed_pair = broker
                def topology(pair):
                    if pair is not broker:
                        return False
                    receipt = broker._resolve_receipt(profile.spool_closed_verifier)
                    return receipt.phase in ('created', 'b_closed')
                profile.spool_closed_verifier = SimpleNamespace(
                    closed_pair=broker, closed_generation=broker.generation,
                    verify_bootstrap_topology=topology,
                    verified_spool_peers=lambda: {})
                monitor = monitor_module.SpoolClosedPeerMonitor.from_original_pair(
                    profile=profile, pair=broker, generation=broker.generation, stop=stop)
                self.assertIs(monitor.channels['spoolAuthority'], broker._receipt.pairs[0][0])
                self.assertIs(monitor.channels['spoolWitness'], broker._receipt.pairs[1][0])
                self.assertEqual(broker._receipt.phase, 'monitor')
                self.assertTrue(broker._receipt.monitor_consumed)
                self.assertEqual((broker._receipt.pairs[0][1].fileno(),
                                  broker._receipt.pairs[1][1].fileno()), (-1, -1))
                broker.close()
                self.assertTrue(monitor.closed)
                self.assertEqual((monitor.channels['spoolAuthority'].fileno(),
                                  monitor.channels['spoolWitness'].fileno()), (-1, -1))
        finally:
            stop.set()
            for descriptor in descriptors:
                os.close(descriptor)
            if broker is not None:
                broker.close()
            try:
                os.unlink('/run/posta-supervisor/spool-closed-pair.sock')
            except FileNotFoundError:
                pass
            os.rmdir('/run/posta-supervisor')


if __name__ == '__main__':
    unittest.main()
