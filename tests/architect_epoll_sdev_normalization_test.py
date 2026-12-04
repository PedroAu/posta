"""Documentation-only Linux codec examples. Not a collector or runtime issuer."""
import json
import os
from pathlib import Path
import platform
import re
import select
import socket
import sys
import tempfile
import unittest


def reference_device(sdev_hex):
    # Reference for the documented internal Linux 12:20 dev_t format ONLY.
    if sys.platform != 'linux':
        raise ValueError('unsupported OS')
    if type(sdev_hex) is not str or re.fullmatch(r'(?:0|[1-9a-f][0-9a-f]{0,7})', sdev_hex, re.ASCII) is None:
        raise ValueError('invalid kernel device token')
    kernel_device = int(sdev_hex, 16)
    major, minor = kernel_device >> 20, kernel_device & 0xfffff
    native = os.makedev(major, minor)
    if type(native) is not int or native < 0 or (os.major(native), os.minor(native)) != (major, minor):
        raise ValueError('native device round-trip failed')
    if native != ((minor & 0xff) | (major << 8) | ((minor & 0xfff00) << 12)):
        raise ValueError('native ABI differs from this example profile')
    return native


@unittest.skipUnless(sys.platform == 'linux', 'Linux dev_t and fdinfo example')
class EpollSdevNormalizationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        print(json.dumps({'exampleOnly': True, 'selectionAllowed': False,
                          'kernel': platform.release(), 'machine': platform.machine(),
                          'libc': platform.libc_ver(), 'python': platform.python_version(),
                          'byteorder': sys.byteorder}, sort_keys=True))

    def test_golden_vectors_distinguish_kernel_device_from_native_stat_device(self):
        # Literal vectors are independent of the reference's bit operations.
        vectors = [('0', 0, 0, 0), ('1', 0, 1, 1),
                   ('100', 0, 256, 0x100000),
                   ('800001', 8, 1, 0x801),
                   ('12345678', 0x123, 0x45678, 0x45612378),
                   ('abcdef01', 0xabc, 0xdef01, 0xdefabc01),
                   ('ffffffff', 0xfff, 0xfffff, 0xffffffff)]
        for token, major, minor, expected_native in vectors:
            with self.subTest(token=token):
                actual = reference_device(token)
                self.assertEqual(actual, expected_native)
                self.assertEqual(actual, os.makedev(major, minor))
                self.assertEqual((os.major(actual), os.minor(actual)), (major, minor))
        self.assertNotEqual(int('800001', 16), reference_device('800001'))
        self.assertNotEqual(int('100', 16), reference_device('100'))

    def test_strict_ascii_unsigned_32_bit_token_and_no_format_guessing(self):
        for token in ('', '00', '0800001', '0x800001', '+1', '-1', 'A',
                      '1\n', ' 1', '1 ', '１', '100000000', 'fffffffff', 1, True, None):
            with self.subTest(token=token), self.assertRaises(ValueError):
                reference_device(token)

    def test_ascii_numeric_input_does_not_use_host_endian_or_native_device_decoder(self):
        token = '800001'
        value = int(token, 16)
        little = value.to_bytes(4, 'little')
        big = value.to_bytes(4, 'big')
        self.assertNotEqual(little, big)
        self.assertEqual(int.from_bytes(little, 'little'), int.from_bytes(big, 'big'))
        self.assertNotEqual(int.from_bytes(little, 'big'), value)
        self.assertNotEqual((os.major(value), os.minor(value)), (8, 1))
        self.assertEqual(reference_device(token), 0x801)

    def test_real_socket_pipe_and_fifo_watch_devices_match_stat_on_same_objects(self):
        left, right = socket.socketpair()
        pipe_read, pipe_write = os.pipe()
        fifo_read = fifo_write = None
        epoll = select.epoll()
        try:
            with tempfile.TemporaryDirectory(prefix='posta-sdev-example-') as directory:
                path = Path(directory) / 'fifo'
                os.mkfifo(path, 0o600)
                fifo_read = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
                fifo_write = os.open(path, os.O_WRONLY | os.O_NONBLOCK)
                targets = {left.fileno(): 'socket', pipe_read: 'pipe', fifo_read: 'fifo'}
                for fd in targets:
                    epoll.register(fd, select.EPOLLIN)
                lines = [line for line in Path(f'/proc/self/fdinfo/{epoll.fileno()}').read_text(encoding='ascii').splitlines() if line.startswith('tfd:')]
                self.assertEqual(len(lines), len(targets))
                seen, samples = set(), []
                for line in lines:
                    found = re.fullmatch(r'tfd:\s*([0-9]+) events:\s*([0-9a-f]+) data:\s*([0-9a-f]+)\s+pos:(-?[0-9]+) ino:([0-9a-f]+) sdev:([0-9a-f]+)', line, re.ASCII)
                    self.assertIsNotNone(found)
                    fd, inode, raw_device = int(found[1]), int(found[5], 16), found[6]
                    self.assertIn(fd, targets); self.assertNotIn(fd, seen); seen.add(fd)
                    stat = os.fstat(fd)
                    normalized = reference_device(raw_device)
                    self.assertEqual(normalized, stat.st_dev)
                    self.assertEqual(inode, stat.st_ino)
                    self.assertEqual(int(raw_device, 16), (os.major(stat.st_dev) << 20) | os.minor(stat.st_dev))
                    samples.append({'kind': targets[fd], 'rawSdevHex': raw_device,
                                    'normalizedDevice': normalized, 'major': os.major(normalized),
                                    'minor': os.minor(normalized), 'identityMatches': True})
                print(json.dumps({'syntheticLiveExamples': sorted(samples, key=lambda row: row['kind']),
                                  'selectionAllowed': False}, sort_keys=True))
        finally:
            epoll.close(); left.close(); right.close(); os.close(pipe_read); os.close(pipe_write)
            if fifo_read is not None: os.close(fifo_read)
            if fifo_write is not None: os.close(fifo_write)


if __name__ == '__main__':
    unittest.main()
