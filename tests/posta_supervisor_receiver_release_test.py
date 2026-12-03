import hashlib
import importlib.util
import os
from pathlib import Path
import stat
import subprocess
import sys
import types
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    'receiver_verifier_test', ROOT / 'scripts/posta_supervisor_receiver_release.py'
)
VERIFIER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(VERIFIER)


class FakeReleaseVerifier:
    def __init__(self, **_options):
        pass

    def _open_read(self, path, limit):
        return b'socket unit\n', (1, 2, 0, 0, stat.S_IFREG | 0o644, 1, 12, 0, 0)

    def _socket_fd(self, pid, descriptor):
        if (pid, descriptor) != (123, 3):
            raise RuntimeError('unexpected socket')

    def _proc_path(self, pid, name):
        return f'/proc/{pid}/{name}'


class ReceiverVerifierTest(unittest.TestCase):
    @unittest.skipUnless(sys.platform == 'linux', 'requires Linux /proc/net/unix')
    def test_actual_unix_listener_is_visible_from_supervisor_namespace(self):
        script = '''
import os, pathlib, socket, tempfile
from unittest import mock
from tests.posta_supervisor_receiver_release_test import VERIFIER, ReceiverVerifierTest
with tempfile.TemporaryDirectory() as directory:
    path=str(pathlib.Path(directory)/'http.sock')
    listener=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
    listener.bind(path); os.chmod(path,0o600); listener.listen()
    os.dup2(listener.fileno(),3,inheritable=True)
    verifier=ReceiverVerifierTest()._verifier()
    verifier._socket_fd=lambda pid,fd: os.fstat(fd)
    verifier._proc_path=lambda pid,name: '/proc/self/'+name
    with mock.patch.object(VERIFIER,'SOCKET_PATH',path):
        verifier._verify_listener(os.getpid(),os.geteuid(),os.getegid())
    listener.close()
'''
        result = subprocess.run([sys.executable, '-c', script], cwd=ROOT,
                                stdin=subprocess.DEVNULL, capture_output=True, timeout=10, check=False)
        self.assertEqual(result.returncode, 0, result.stderr.decode())

    def _verifier(self):
        base = b'pass\n'
        socket_unit = b'socket unit\n'
        manifest = {'sources': {VERIFIER.BASE: hashlib.sha256(base).hexdigest()},
                    'fragments': {VERIFIER.SOCKET_UNIT: hashlib.sha256(socket_unit).hexdigest()}}
        return VERIFIER.ReceiverReleaseVerifier(
            read_protected=lambda *_: None, manifest=manifest,
            captured={VERIFIER.BASE: base, VERIFIER.SOCKET_UNIT: socket_unit},
            base_release_module=types.SimpleNamespace(ReleaseVerifier=FakeReleaseVerifier),
        )

    def test_listener_requires_matching_live_stream_and_unchanged_path(self):
        verifier = self._verifier()
        edge = types.SimpleNamespace(st_dev=1, st_ino=42, st_uid=110, st_gid=110,
                                     st_mode=stat.S_IFSOCK | 0o600)
        row = ('Num RefCount Protocol Flags Type St Inode Path\n'
               '000: 00000002 00000000 00010000 0001 01 99 '
               + VERIFIER.SOCKET_PATH + '\n')
        with mock.patch.object(VERIFIER.os, 'stat', return_value=types.SimpleNamespace(st_ino=99)), \
             mock.patch.object(VERIFIER.os, 'lstat', return_value=edge), \
             mock.patch('builtins.open', mock.mock_open(read_data=row)):
            verifier._verify_listener(123, 110, 110)
            edge.st_ino = 43
            with self.assertRaises(RuntimeError):
                verifier._verify_listener(123, 110, 110)

    def test_listener_rejects_wrong_path_and_non_listening_socket(self):
        edge = types.SimpleNamespace(st_dev=1, st_ino=42, st_uid=110, st_gid=110,
                                     st_mode=stat.S_IFSOCK | 0o600)
        header = 'Num RefCount Protocol Flags Type St Inode Path\n'
        rows = (
            '000: 00000002 00000000 00010000 0001 01 99 /run/other.sock\n',
            '000: 00000002 00000000 00000000 0001 01 99 ' + VERIFIER.SOCKET_PATH + '\n',
        )
        for row in rows:
            verifier = self._verifier()
            with self.subTest(row=row), \
                 mock.patch.object(VERIFIER.os, 'stat', return_value=types.SimpleNamespace(st_ino=99)), \
                 mock.patch.object(VERIFIER.os, 'lstat', return_value=edge), \
                 mock.patch('builtins.open', mock.mock_open(read_data=header + row)):
                with self.assertRaises(RuntimeError):
                    verifier._verify_listener(123, 110, 110)


if __name__ == '__main__':
    unittest.main()
