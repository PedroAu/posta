"""Lab lot: sock_diag peer proof for the fd 35 pairing (inert helper scripts/posta_unix_diag.py).

Parser and call-shape tests run everywhere (the netlink socket is mocked); the real-socketpair tests need Linux.
The cross-netns test also needs CAP_SYS_ADMIN (`unshare(CLONE_NEWNET)`/`setns`) and is skipped, visibly, otherwise.
"""
import ast
import importlib.util
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import threading
import time
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('posta_unix_diag', ROOT / 'scripts/posta_unix_diag.py')
DIAG = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(DIAG)
LINUX = sys.platform == 'linux'


def attribute(kind, payload):
    raw = struct.pack('=HH', 4 + len(payload), kind) + payload
    return raw + b'\0' * (-len(raw) % 4)


def reply(inode, attributes=b'', kind=20, seq=DIAG.SEQUENCE, family=1, length=None):
    body = struct.pack('=BBBBIII', family, 5, 1, 0, inode, 0, 0) + attributes
    size = 16 + len(body) if length is None else length
    return struct.pack('=IHHII', size, kind, 0, seq, 4242) + body


def peer_attribute(peer):
    return attribute(2, struct.pack('=I', peer))


class FakeChannel:
    def __init__(self, data, address=(0, 0), sent=None):
        self.data, self.address, self.sent, self.closed = data, address, sent, False
        self.requests = []

    def sendto(self, request, target):
        self.requests.append((request, target))
        return len(request) if self.sent is None else self.sent

    def recvfrom(self, size):
        return self.data, self.address

    def close(self):
        self.closed = True


class RequestAndParserTest(unittest.TestCase):
    def test_request_is_one_exact_unix_diag_query_for_the_peer_attribute(self):
        request = DIAG.build_request(777)
        self.assertEqual(len(request), 40)
        length, kind, flags, seq, port = struct.unpack_from('=IHHII', request)
        self.assertEqual((length, kind, flags, port), (40, 20, 1, 0))
        family, protocol, pad, states, inode, show, c0, c1 = struct.unpack_from('=BBHIIIII', request, 16)
        self.assertEqual((family, protocol, pad, inode, show, c0, c1), (1, 0, 0, 777, 0x14, 0xFFFFFFFF, 0xFFFFFFFF))
        self.assertEqual(states, 0xFFFFFFFF)
        for bad in (0, -1, 2 ** 32, True, '5', None):
            with self.assertRaises(DIAG.UnixDiagError):
                DIAG.build_request(bad)

    def test_peer_present_absent_and_padding(self):
        self.assertEqual(DIAG.parse_reply(reply(10, peer_attribute(11)), 10), 11)
        self.assertIsNone(DIAG.parse_reply(reply(10), 10))
        self.assertIsNone(DIAG.parse_reply(reply(10, peer_attribute(0)), 10))  # what a real kernel sends for a closed peer
        self.assertEqual(DIAG.parse_reply(reply(10, attribute(0, b'ab') + peer_attribute(12)), 10), 12)
        self.assertIsNone(DIAG.parse_reply(reply(10, attribute(4, struct.pack('=I', 9))), 10))

    def test_shutdown_attribute(self):
        shut = attribute(6, b'\x03')
        self.assertEqual(DIAG.parse_detail(reply(10, peer_attribute(11) + shut), 10), (11, 3))
        self.assertEqual(DIAG.parse_detail(reply(10, peer_attribute(11)), 10), (11, None))
        self.assertEqual(DIAG.parse_detail(reply(10, attribute(6, b'\x00')), 10), (None, 0))
        for bad in (attribute(6, b'\x03\x00'), attribute(6, b''), shut + shut):
            with self.assertRaises(DIAG.UnixDiagError):
                DIAG.parse_detail(reply(10, bad), 10)

    def test_other_attribute_types_are_not_a_peer(self):
        for kind in (0, 1, 3, 4, 5, 2 | 0x8000, 2 | 0x4000):
            self.assertIsNone(DIAG.parse_reply(reply(10, attribute(kind, struct.pack('=I', 11))), 10), kind)

    def test_malformed_and_short_replies_are_refused(self):
        good = reply(10, peer_attribute(11))
        cases = {
            'empty': b'', 'header only short': good[:8], 'cut inside attribute': good[:-2],
            'length lies (long)': reply(10, peer_attribute(11), length=len(good) + 4),
            'length lies (short)': reply(10, peer_attribute(11), length=len(good) - 4),
            'no diag body': struct.pack('=IHHII', 16, 20, 0, DIAG.SEQUENCE, 0),
            'wrong seq': reply(10, peer_attribute(11), seq=1), 'wrong type': reply(10, peer_attribute(11), kind=3),
            'wrong family': reply(10, peer_attribute(11), family=2), 'wrong inode': reply(99, peer_attribute(11)),
            'peer too short': attribute(2, b'ab'), 'peer too long': attribute(2, struct.pack('=QI', 1, 2)),
            'duplicate peer': peer_attribute(11) + peer_attribute(12),
            'attribute length below header': struct.pack('=HH', 2, 2) + b'\0' * 4,
            'attribute past end': struct.pack('=HH', 64, 2) + b'\0' * 4, 'dangling bytes': b'\1\2',
        }
        for name, value in cases.items():
            data = value if name in ('empty', 'header only short', 'cut inside attribute') or name.startswith('length') \
                or name.startswith('wrong') or name == 'no diag body' else reply(10, value)
            with self.subTest(name), self.assertRaises(DIAG.UnixDiagError):
                DIAG.parse_reply(data, 10)
        with self.assertRaises(DIAG.UnixDiagError):
            DIAG.parse_reply('text', 10)

    def test_kernel_errors_are_refused_and_never_read_as_no_peer(self):
        for code, reason in ((-2, 'no-such-socket'), (-1, 'kernel-error'), (0, 'kernel-error')):
            data = struct.pack('=IHHII', 24, 2, 0, DIAG.SEQUENCE, 0) + struct.pack('=i', code) + b'\0' * 4
            with self.subTest(code), self.assertRaisesRegex(DIAG.UnixDiagError, reason):
                DIAG.parse_reply(data, 10)
        with self.assertRaises(DIAG.UnixDiagError):
            DIAG.parse_reply(struct.pack('=IHHII', 16, 2, 0, DIAG.SEQUENCE, 0), 10)


class QueryShapeTest(unittest.TestCase):
    def test_one_datagram_to_the_kernel_and_the_channel_is_always_closed(self):
        channel = FakeChannel(reply(10, peer_attribute(11)))
        self.assertEqual(DIAG.peer_inode(10, opener=lambda: channel), 11)
        self.assertEqual(channel.requests, [(DIAG.build_request(10), (0, 0))])
        self.assertTrue(channel.closed)
        channel = FakeChannel(reply(10))
        self.assertIsNone(DIAG.peer_inode(10, opener=lambda: channel))

    def test_not_kernel_short_send_and_os_errors_are_refused(self):
        good = reply(10, peer_attribute(11))
        for channel in (FakeChannel(good, address=(1234, 0)), FakeChannel(good, address=None),
                        FakeChannel(good, sent=3), FakeChannel(b'x' * DIAG.RECV_BYTES)):
            with self.subTest(channel.address), self.assertRaises(DIAG.UnixDiagError):
                DIAG.peer_inode(10, opener=lambda: channel)
            self.assertTrue(channel.closed)

        def broken():
            raise OSError('no netlink')
        with self.assertRaises(DIAG.UnixDiagError):
            DIAG.peer_inode(10, opener=broken)

        class Dead(FakeChannel):
            def recvfrom(self, size):
                raise socket.timeout()
        with self.assertRaises(DIAG.UnixDiagError):
            DIAG.peer_inode(10, opener=lambda: Dead(b''))

    def test_a_possibly_truncated_reply_is_refused_even_when_it_parses(self):
        filler = attribute(0, b'\0' * (DIAG.RECV_BYTES - 16 - 16 - 8 - 4))
        data = reply(10, peer_attribute(11) + filler)
        self.assertEqual(len(data), DIAG.RECV_BYTES)
        self.assertEqual(DIAG.parse_reply(data, 10), 11)
        with self.assertRaisesRegex(DIAG.UnixDiagError, 'not-kernel'):
            DIAG.peer_inode(10, opener=lambda: FakeChannel(data))

    def test_a_worker_that_produced_nothing_is_refused(self):
        class Idle:
            def __init__(self, *args, **kwargs):
                pass

            def start(self):
                pass

            def join(self):
                pass
        with mock.patch.object(DIAG.threading, 'Thread', Idle):
            with self.assertRaisesRegex(DIAG.UnixDiagError, 'worker'):
                DIAG.peer_inode_in_netns(10, 7, setns=lambda a, b: None, opener=lambda: self.fail('opened'))

    def test_paired_needs_both_directions_and_both_peers_alive(self):
        def table(**peers):
            return lambda inode: (peers[f'i{inode}'], peers.get(f's{inode}', 0))
        self.assertTrue(DIAG.paired(1, 2, query=table(i1=2, i2=1)))
        self.assertFalse(DIAG.paired(1, 2, query=table(i1=3, i2=1)))     # wrong peer
        self.assertFalse(DIAG.paired(1, 2, query=table(i1=2, i2=3)))
        self.assertFalse(DIAG.paired(1, 2, query=table(i1=2, i2=None)))  # peer closed
        self.assertFalse(DIAG.paired(1, 2, query=table(i1=None, i2=1)))
        self.assertFalse(DIAG.paired(1, 2, query=table(i1=None, i2=None)))
        # a shut-down end, or an unreported shutdown mask, is not the open channel
        self.assertFalse(DIAG.paired(1, 2, query=table(i1=2, i2=1, s1=3)))
        self.assertFalse(DIAG.paired(1, 2, query=table(i1=2, i2=1, s2=1)))
        self.assertFalse(DIAG.paired(1, 2, query=table(i1=2, i2=1, s2=None)))
        for bad in ((1, 1), (1, '2'), (True, 2)):
            with self.assertRaises(DIAG.UnixDiagError):
                DIAG.paired(*bad, query=table())

    def test_netns_variant_enters_in_a_worker_thread_before_the_socket_exists(self):
        events = []
        main = threading.get_ident()

        def setns(fd, flags):
            events.append(('setns', fd, flags, threading.get_ident() != main))

        def opener():
            events.append(('open',))
            return FakeChannel(reply(10, peer_attribute(11)))
        self.assertEqual(DIAG.peer_inode_in_netns(10, 7, setns=setns, opener=opener), 11)
        self.assertEqual(events, [('setns', 7, 0x40000000, True), ('open',)])

    def test_any_worker_exception_is_a_refusal_without_a_thread_traceback(self):
        def broken(fd, flags):
            raise ValueError('boom')
        with mock.patch('sys.stderr') as stderr, mock.patch('threading.excepthook') as hook:
            with self.assertRaisesRegex(DIAG.UnixDiagError, 'worker') as raised:
                DIAG.peer_inode_in_netns(10, 7, setns=broken, opener=lambda: self.fail('opened'))
        self.assertIsInstance(raised.exception.__cause__, ValueError)
        hook.assert_not_called()
        self.assertEqual(stderr.write.call_count, 0)

        def exploding():
            raise KeyboardInterrupt()
        with self.assertRaisesRegex(DIAG.UnixDiagError, 'worker'):
            DIAG.peer_inode_in_netns(10, 7, setns=lambda a, b: None, opener=exploding)

    def test_libc_fallback_only_when_os_setns_is_missing(self):
        with mock.patch.object(DIAG.os, 'setns', None, create=True):
            self.assertIs(DIAG._enter_function(None), DIAG._libc_setns)
        marker = object()
        self.assertIs(DIAG._enter_function(marker), marker)
        if hasattr(DIAG.os, 'setns'):
            self.assertIs(DIAG._enter_function(None), DIAG.os.setns)

    def test_libc_fallback_surfaces_errno_and_fails_closed(self):
        calls = []

        class Function:
            def __call__(self, descriptor, flags):
                calls.append((descriptor, flags, self.argtypes, self.restype))
                DIAG.ctypes.set_errno(1)
                return -1

        class Libc:
            setns = Function()
        with mock.patch.object(DIAG.ctypes, 'CDLL', return_value=Libc()) as cdll:
            with self.assertRaises(OSError) as raised:
                DIAG._libc_setns(7, 0x40000000)
        cdll.assert_called_once_with(None, use_errno=True)
        self.assertEqual(raised.exception.errno, 1)
        self.assertEqual(calls, [(7, 0x40000000, [DIAG.ctypes.c_int, DIAG.ctypes.c_int], DIAG.ctypes.c_int)])
        with mock.patch.object(DIAG.ctypes, 'CDLL', return_value=object()):
            with self.assertRaises(OSError) as raised:
                DIAG._libc_setns(7, 0x40000000)
        self.assertEqual(raised.exception.errno, DIAG.errno.ENOSYS)
        with mock.patch.object(DIAG.os, 'setns', None, create=True), \
                mock.patch.object(DIAG.ctypes, 'CDLL', return_value=object()):
            with self.assertRaisesRegex(DIAG.UnixDiagError, 'setns'):
                DIAG.peer_inode_in_netns(10, 7, opener=lambda: self.fail('opened'))

    def test_pid_variant_checks_the_start_time_after_pidfd_open_and_closes_the_pidfd(self):
        order = []
        closed = []
        with mock.patch.object(DIAG.os, 'pidfd_open', side_effect=lambda pid: order.append('pidfd') or 99, create=True), \
                mock.patch.object(DIAG, 'start_time', side_effect=lambda pid: order.append('start') or 555), \
                mock.patch.object(DIAG.os, 'close', side_effect=closed.append):
            def setns(fd, flags):
                order.append(('setns', fd, flags))
            value = DIAG.peer_inode_for_pid(10, 4242, 555, setns=setns,
                                            opener=lambda: FakeChannel(reply(10, peer_attribute(11))))
            self.assertEqual(value, 11)
            self.assertEqual(order, ['pidfd', 'start', ('setns', 99, 0x40000000)])
            self.assertEqual(closed, [99])
            order.clear()
            closed.clear()
            with self.assertRaisesRegex(DIAG.UnixDiagError, 'start-time'):
                DIAG.peer_inode_for_pid(10, 4242, 556, setns=setns, opener=lambda: self.fail('opened'))
            self.assertEqual((order, closed), (['pidfd', 'start'], [99]))
        for bad in ((0, 1), (-1, 1), (True, 1), (4242, '5'), (4242, None)):
            with self.assertRaises(DIAG.UnixDiagError):
                DIAG.peer_inode_for_pid(10, *bad, setns=lambda a, b: None, opener=lambda: self.fail('opened'))
        with mock.patch.object(DIAG.os, 'pidfd_open', side_effect=ProcessLookupError, create=True):
            with self.assertRaisesRegex(DIAG.UnixDiagError, 'pidfd'):
                DIAG.peer_inode_for_pid(10, 4242, 555, setns=lambda a, b: None)

    def test_netns_variant_fails_closed(self):
        def denied(fd, flags):
            raise PermissionError()
        with self.assertRaises(DIAG.UnixDiagError):
            DIAG.peer_inode_in_netns(10, 7, setns=denied, opener=lambda: self.fail('opened after a refused setns'))
        for fd in (-1, True, '7', None):
            with self.assertRaises(DIAG.UnixDiagError):
                DIAG.peer_inode_in_netns(10, fd, setns=lambda a, b: None, opener=lambda: self.fail('opened'))
        with self.assertRaises(DIAG.UnixDiagError):
            DIAG.peer_inode_in_netns(10, 7, setns=lambda a, b: None, opener=lambda: FakeChannel(reply(10, peer_attribute(11) + peer_attribute(12))))
        with self.assertRaises(DIAG.UnixDiagError):
            DIAG.peer_inode_in_netns(10, 7, setns=lambda a, b: None, opener=lambda: FakeChannel(reply(99)))


class SourceShapeTest(unittest.TestCase):
    def test_helper_is_stdlib_only_and_nothing_references_it(self):
        text = (ROOT / 'scripts/posta_unix_diag.py').read_text()
        imports = {alias.name for node in ast.walk(ast.parse(text)) if isinstance(node, ast.Import) for alias in node.names}
        self.assertEqual(imports, {'ctypes', 'errno', 'os', 'socket', 'struct', 'threading'})
        # ctypes is allowed only for the setns fallback: one CDLL(None, use_errno=True) and one getattr of 'setns',
        # both inside _libc_setns, and nothing else of the module (no cdll, no byref/CFUNCTYPE/dlopen/...).
        tree = ast.parse(text)
        uses = [(function.name, ast.unparse(node)) for function in ast.walk(tree) if isinstance(function, ast.FunctionDef)
                for node in ast.walk(function) if isinstance(node, ast.Attribute)
                and isinstance(node.value, ast.Name) and node.value.id == 'ctypes']
        self.assertEqual(sorted(use for _, use in uses),
                         ['ctypes.CDLL', 'ctypes.c_int', 'ctypes.c_int', 'ctypes.c_int', 'ctypes.get_errno', 'ctypes.set_errno'])
        self.assertEqual({name for name, _ in uses}, {'_libc_setns'})
        # Every mention of the name anywhere in the module (module level, defaults, decorators, classes,
        # aliases, bare passes) must be one of the attribute uses above, inside _libc_setns.
        allowed = set()
        for function in ast.walk(tree):
            if isinstance(function, ast.FunctionDef) and function.name == '_libc_setns':
                allowed |= {id(node.value) for node in ast.walk(function) if isinstance(node, ast.Attribute)
                            and isinstance(node.value, ast.Name) and node.value.id == 'ctypes'}
        stray = [ast.dump(node) for node in ast.walk(tree)
                 if isinstance(node, ast.Name) and node.id == 'ctypes' and id(node) not in allowed]
        self.assertEqual(stray, [])
        self.assertEqual([ast.unparse(node) for node in ast.walk(tree) if isinstance(node, ast.Call)
                          and ast.unparse(node.func) == 'ctypes.CDLL'], ['ctypes.CDLL(None, use_errno=True)'])
        self.assertEqual([ast.unparse(node) for node in ast.walk(tree) if isinstance(node, ast.Call)
                          and ast.unparse(node.func) == 'getattr' and 'ctypes' in ast.unparse(node)],
                         ["getattr(ctypes.CDLL(None, use_errno=True), 'setns', None)"])
        self.assertFalse([node for node in ast.walk(tree) if isinstance(node, ast.Name) and node.id in ('subprocess',)])
        self.assertFalse([node for node in ast.walk(ast.parse(text)) if isinstance(node, ast.ImportFrom)])
        # S4b-4a: only the policy 11 entry names it (the pinned path and the one _module load); the
        # session receives the loaded module through the profile and passes paired_for_pid only.
        named = {}
        for path in list((ROOT / 'scripts').iterdir()) + list((ROOT / 'infra').rglob('*')):
            if path.is_file() and path.suffix in ('.py', '.mjs', '.sh', '.service', '.json', '.yaml', '.yml') \
                    and path.name != 'posta_unix_diag.py':
                count = path.read_text(errors='replace').count('posta_unix_diag')
                if count:
                    named[path.name] = count
        # The docstrings of the session and of the handoff receiver name it once each.
        self.assertEqual(named, {'posta-supervisor-operational-v2.py': 2, 'posta_supervisor_owner_ses_session.py': 1,
                                 'posta_supervisor_owner_ses_handoff.py': 1})
        handoff = (ROOT / 'scripts/posta_supervisor_owner_ses_handoff.py').read_text()
        self.assertNotIn('import posta_unix_diag', handoff)
        session = (ROOT / 'scripts/posta_supervisor_owner_ses_session.py').read_text()
        # Code only (the docstring names the module): one use of the loaded module, its pair proof.
        code = ast.unparse(ast.Module(body=ast.parse(session).body[1:], type_ignores=[]))
        self.assertEqual(code.count('diag.'), 1)
        self.assertIn('pair_proof=diag.paired_for_pid)', session)


def inode(sock):
    return os.fstat(sock.fileno()).st_ino


@unittest.skipUnless(LINUX, 'sock_diag is Linux only')
class RealSocketpairTest(unittest.TestCase):
    def pair(self, kind=socket.SOCK_SEQPACKET):
        a, b = socket.socketpair(socket.AF_UNIX, kind)
        self.addCleanup(a.close)
        self.addCleanup(b.close)
        return a, b

    def test_peer_inode_of_a_real_pair_is_the_other_end_in_both_directions(self):
        for kind in (socket.SOCK_SEQPACKET, socket.SOCK_STREAM, socket.SOCK_DGRAM):
            a, b = self.pair(kind)
            self.assertEqual(DIAG.peer_inode(inode(a)), inode(b))
            self.assertEqual(DIAG.peer_inode(inode(b)), inode(a))
            self.assertTrue(DIAG.paired(inode(a), inode(b)))

    def test_a_closed_peer_is_none_and_not_paired(self):
        a, b = self.pair()
        mine, theirs = inode(a), inode(b)
        b.close()
        self.assertIsNone(DIAG.peer_inode(mine))
        self.assertFalse(DIAG.paired(mine, theirs, query=lambda value: DIAG.describe(value)
                                     if value == mine else (None, 0)))

    def test_a_dup_of_the_peer_keeps_it_alive_and_a_listener_has_no_peer(self):
        a, b = self.pair()
        copy = os.dup(b.fileno())
        self.addCleanup(os.close, copy)
        b.close()
        self.assertIsNotNone(DIAG.peer_inode(inode(a)))
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        self.addCleanup(listener.close)
        listener.bind('\0posta-unix-diag-test-%d' % os.getpid())
        listener.listen(1)
        self.assertIsNone(DIAG.peer_inode(inode(listener)))

    def test_two_unrelated_pairs_do_not_match(self):
        a, b = self.pair()
        c, d = self.pair()
        self.assertEqual(DIAG.peer_inode(inode(a)), inode(b))
        self.assertNotEqual(DIAG.peer_inode(inode(a)), inode(d))
        self.assertFalse(DIAG.paired(inode(a), inode(d)))
        self.assertFalse(DIAG.paired(inode(a), inode(c)))
        self.assertFalse(DIAG.paired(inode(b), inode(c)))
        self.assertTrue(DIAG.paired(inode(c), inode(d)))

    def test_a_shut_down_pair_is_not_paired(self):
        for how in (socket.SHUT_RD, socket.SHUT_WR, socket.SHUT_RDWR):
            a, b = self.pair()
            self.assertEqual(DIAG.describe(inode(a)), (inode(b), 0))
            self.assertTrue(DIAG.paired(inode(a), inode(b)))
            a.shutdown(how)
            self.assertNotEqual(DIAG.describe(inode(a))[1], 0, how)
            self.assertEqual(DIAG.peer_inode(inode(a)), inode(b))
            self.assertFalse(DIAG.paired(inode(a), inode(b)), how)

    def test_an_inode_that_is_not_a_socket_here_is_refused_not_none(self):
        a, b = self.pair()
        with self.assertRaisesRegex(DIAG.UnixDiagError, 'no-such-socket'):
            DIAG.peer_inode(max(inode(a), inode(b)) + 100000)

    def test_netns_variant_in_the_current_namespace_when_permitted(self):
        a, b = self.pair()
        with open('/proc/self/ns/net') as namespace:
            try:
                value = DIAG.peer_inode_in_netns(inode(a), namespace.fileno())
            except DIAG.UnixDiagError as error:
                if str(error) == 'setns':
                    self.skipTest('setns needs CAP_SYS_ADMIN')
                raise
        self.assertEqual(value, inode(b))


FOREIGN = (
    'import ctypes, os, socket, sys\n'
    'if ctypes.CDLL(None, use_errno=True).unshare(0x40000000) != 0: sys.exit(3)\n'
    'a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)\n'
    'print(os.fstat(a.fileno()).st_ino, os.fstat(b.fileno()).st_ino, flush=True)\n'
    'sys.stdin.read()\n')


@unittest.skipUnless(LINUX, 'cross-netns proof needs Linux')
class ForeignNetnsTest(unittest.TestCase):
    def start(self):
        child = subprocess.Popen([sys.executable, '-I', '-c', FOREIGN], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 text=True)
        self.addCleanup(child.wait)
        self.addCleanup(child.stdout.close)
        self.addCleanup(child.stdin.close)
        line = child.stdout.readline()
        if not line:
            self.skipTest('unshare(CLONE_NEWNET) needs CAP_SYS_ADMIN')
        first, second = (int(value) for value in line.split())
        return child, first, second

    def skip_without_setns(self, call):
        try:
            return call()
        except DIAG.UnixDiagError as error:
            if str(error) == 'setns':
                self.skipTest('setns needs CAP_SYS_ADMIN')
            raise

    def test_the_pair_is_invisible_from_here_and_proven_from_its_own_netns(self):
        child, first, second = self.start()
        with self.assertRaisesRegex(DIAG.UnixDiagError, 'no-such-socket'):
            DIAG.peer_inode(first)
        with open('/proc/%d/ns/net' % child.pid) as namespace:
            descriptor = namespace.fileno()
            self.assertEqual(self.skip_without_setns(lambda: DIAG.peer_inode_in_netns(first, descriptor)), second)
            self.assertTrue(DIAG.paired(first, second, query=lambda value: DIAG.describe_in_netns(value, descriptor)))

    def test_the_libc_fallback_enters_the_foreign_netns_too(self):
        # What CPython 3.9 (no os.setns) runs: force the ctypes path even where os.setns exists.
        child, first, second = self.start()
        with open('/proc/%d/ns/net' % child.pid) as namespace:
            self.assertEqual(self.skip_without_setns(
                lambda: DIAG.peer_inode_in_netns(first, namespace.fileno(), setns=DIAG._libc_setns)), second)
            with self.assertRaisesRegex(DIAG.UnixDiagError, 'setns'):
                DIAG.peer_inode_in_netns(first, 2 ** 20, setns=DIAG._libc_setns)  # EBADF, never a silent pass

    def test_pid_variant_uses_a_pidfd_bound_to_the_start_time(self):
        if not hasattr(os, 'pidfd_open'):
            self.skipTest('os.pidfd_open needs Python 3.9 on Linux 5.3+')
        child, first, second = self.start()
        pinned = DIAG.start_time(child.pid)
        self.assertEqual(self.skip_without_setns(lambda: DIAG.peer_inode_for_pid(first, child.pid, pinned)), second)
        self.assertEqual(DIAG.peer_inode_for_pid(second, child.pid, pinned), first)
        self.assertTrue(DIAG.paired_for_pid(first, second, child.pid, pinned))
        with self.assertRaisesRegex(DIAG.UnixDiagError, 'no-such-socket'):  # an end that is not there is refused
            DIAG.paired_for_pid(first, first + 100000, child.pid, pinned)
        for wrong in (pinned + 1, pinned - 1):
            with self.assertRaisesRegex(DIAG.UnixDiagError, 'start-time'):
                DIAG.peer_inode_for_pid(first, child.pid, wrong)
            with self.assertRaisesRegex(DIAG.UnixDiagError, 'start-time'):
                DIAG.paired_for_pid(first, second, child.pid, wrong)
        # No leaked pidfd, and this thread never changed namespace.
        before = len(os.listdir('/proc/self/fd'))
        DIAG.peer_inode_for_pid(first, child.pid, pinned)
        self.assertEqual(len(os.listdir('/proc/self/fd')), before)
        with self.assertRaisesRegex(DIAG.UnixDiagError, 'no-such-socket'):
            DIAG.peer_inode(first)
        child.stdin.close()
        child.wait()
        with self.assertRaises(DIAG.UnixDiagError):  # the process is gone: pidfd_open or start time refuses
            DIAG.peer_inode_for_pid(first, child.pid, pinned)

    def test_pid_variant_refuses_an_unrelated_live_process(self):
        if not hasattr(os, 'pidfd_open'):
            self.skipTest('os.pidfd_open needs Python 3.9 on Linux 5.3+')
        other = subprocess.Popen([sys.executable, '-I', '-c', 'import sys; sys.stdin.read()'], stdin=subprocess.PIPE)
        self.addCleanup(other.wait)
        self.addCleanup(other.stdin.close)
        time.sleep(0.1)  # start times tick every 10 ms: make the two differ
        child, first, second = self.start()
        # pid of `other` with the start time pinned for `child`: a recycled-pid shape.
        with self.assertRaisesRegex(DIAG.UnixDiagError, 'start-time'):
            DIAG.peer_inode_for_pid(first, other.pid, DIAG.start_time(child.pid))


if __name__ == '__main__':
    unittest.main()
