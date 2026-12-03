import importlib.util
import hashlib
import json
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
    def manifest(self):
        return {'version': 1, 'interpreter': {'path': '/usr/bin/python3.11', 'sha256': 'a' * 64},
                'sources': {p: 'b' * 64 for p in entry.SOURCES},
                'fragments': {p: 'c' * 64 for p in entry.FRAGMENTS}}

    def test_accepts_generated_manifest_shape_and_rejects_missing_fragments(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'manifest.json'
            for changed in (False, True):
                payload = self.manifest()
                if changed: payload['fragments'].pop(entry.FRAGMENTS[0])
                path.write_text(json.dumps(payload))
                with patch.object(entry, '_open_protected', side_effect=lambda _: os.open(path, os.O_RDONLY)):
                    if changed:
                        with self.assertRaises(RuntimeError): entry._load_manifest()
                    else: self.assertEqual(entry._load_manifest(), payload)

    def test_bootstrap_replacement_after_chain_check_is_rejected_before_execution(self):
        original = b'loaded = True\n'
        manifest = self.manifest()
        manifest['sources'][entry.SOURCE] = hashlib.sha256(original).hexdigest()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'bootstrap.py'
            path.write_bytes(b'raise AssertionError("executed unverified source")\n')
            real_fstat = os.fstat
            def root_stat(fd):
                from types import SimpleNamespace
                info = real_fstat(fd)
                fields = ('st_dev', 'st_ino', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
                return SimpleNamespace(st_uid=0, **{key: getattr(info, key) for key in fields})
            with patch.object(entry, 'verify_chain', return_value=manifest), \
                    patch.object(entry, '_open_protected', side_effect=lambda _: os.open(path, os.O_RDONLY)), \
                    patch.object(entry.os, 'fstat', side_effect=root_stat):
                with self.assertRaises(RuntimeError): entry.load_bootstrap()
                path.write_bytes(original)
                self.assertTrue(entry.load_bootstrap().loaded)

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
