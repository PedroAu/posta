import importlib.util
import os
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    'posta_supervisor_allowlisted',
    Path(__file__).resolve().parents[1] / 'scripts/posta-supervisor-allowlisted.py')
entry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(entry)


class AllowlistedSupervisorEntryTest(unittest.TestCase):
    def test_notifier_requires_fixed_systemd_socket_and_fixed_messages(self):
        for value in ('', 'relative', 'x' * 108):
            with self.subTest(value=value), patch.dict(os.environ, {'NOTIFY_SOCKET': value}, clear=True):
                with self.assertRaises(RuntimeError): entry.notifier()
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / 'notify.sock')
            receiver = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
            try:
                receiver.bind(path)
                with patch.dict(os.environ, {'NOTIFY_SOCKET': path}, clear=True):
                    notify = entry.notifier()
                    with self.assertRaises(RuntimeError): notify('READY=1')
                    self.assertTrue(notify('WATCHDOG=1'))
                    self.assertEqual(receiver.recv(128), b'WATCHDOG=1')
            finally: receiver.close()

    def test_stop_signal_is_monotonic(self):
        stop = entry.StopSignal()
        self.assertFalse(stop.is_set())
        stop.set()
        self.assertTrue(stop.is_set())
        self.assertTrue(stop.wait(0))


if __name__ == '__main__': unittest.main()
