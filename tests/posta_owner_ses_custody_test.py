"""Lot S4b-3a: custody of fds 35-38 (host-runnable) plus the Linux real-process harness.

Covers the supervisor handoff receiver (broker V2), the writer broker, the writer
and v11 sender launchers, the cross-module wire contracts, byte-stability pins of
the inert pieces and the structural guards. The real-process part
(tests/linux/owner_ses_custody.py: sender in its own network namespace) runs on
Linux when `unshare -n` works (Docker: `--cap-add SYS_ADMIN --cap-add SYS_PTRACE`)
and is skipped, visibly, otherwise.
"""
import array
import ast
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
LINUX = sys.platform == 'linux'
HARNESS = ROOT / 'tests/linux/owner_ses_custody.py'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


HANDOFF = load('custody_test_handoff', 'scripts/posta_supervisor_owner_ses_handoff.py')
PAIR = load('custody_test_pair', 'scripts/posta_owner_ses_handoff_pair.py')
WRITER_LAUNCHER = load('custody_test_writer_launcher', 'scripts/posta-owner-ses-writer-openat.py')
SENDER_LAUNCHER = load('custody_test_sender_launcher', 'scripts/posta-owner-ses-v11-supervised-openat.py')
INERT_LAUNCHER = load('custody_test_inert_launcher', 'scripts/posta-owner-ses-supervised-openat.py')
VERIFIER = load('custody_test_verifier', 'scripts/posta_owner_ses_writer_verifier.py')
TLS_WRITER = load('custody_test_tls_writer', 'scripts/posta_owner_ses_tls_writer.py')
VT = load('custody_test_veto_fixture', 'tests/posta_supervisor_owner_ses_veto_test.py')
VETO = VT.VETO  # One module object: the Fixture's VetoOwner must be the class WriterBroker checks against.
SENDER_PID, SENDER_UID, SENDER_GID, SENDER_START = 4321, 991, 991, 777


class FakeProc:
    """The /proc and SO_PEERCRED view of the sender, scripted per test."""

    def __init__(self):
        self.starts = {SENDER_PID: SENDER_START}
        self.creds = {}
        self.node = None
        self.nonblock = True
        self.holders = {}
        self.listed_set = set()
        self.seq = True

    def start(self, pid):
        return self.starts[pid]

    def fd_inode(self, pid, fd):
        return self.node if fd == 35 else None

    def fds_for(self, pid, inode):
        return list(self.holders.get(inode, []))

    def nonblocking(self, pid, fd):
        return self.nonblock

    def listed(self, pid):
        return set(self.listed_set)

    def peercred(self, sock):
        return self.creds[os.fstat(sock.fileno()).st_ino]

    def seqpacket(self, sock):
        return self.seq


class FakeListener:
    def __init__(self):
        self.queue = []

    def accept(self):
        if not self.queue:
            raise BlockingIOError()
        return self.queue.pop(0), None

    def close(self):
        pass


def ino(sock):
    return os.fstat(sock.fileno()).st_ino


class ReceiverRig:
    """One receiver, one scripted sender process and one handoff pair."""

    def pair_proof(self, node, writer, pid, start):
        self.proofs.append((node, writer, pid, start, self.receiver.state))
        if isinstance(self.proof, BaseException):
            raise self.proof
        return self.proof

    def __init__(self, case):
        self.case = case
        self.proc = FakeProc()
        self.listener = FakeListener()
        self.now = [0.0]
        self.sender = {'pid': SENDER_PID, 'uid': SENDER_UID, 'gid': SENDER_GID, 'start': SENDER_START}
        self.proofs = []
        self.proof = True
        self.receiver = HANDOFF.HandoffReceiver(path='/run/posta-test/handoff.sock', sender=lambda: self.sender,
                                                pair_proof=self.pair_proof, proc=self.proc, listener=self.listener,
                                                clock=lambda: self.now[0])
        self.node, self.writer = socket.socketpair()
        for sock in (self.node, self.writer):
            case.addCleanup(sock.close)
        creds = (SENDER_PID, SENDER_UID, SENDER_GID)
        self.proc.creds[ino(self.writer)] = creds
        self.proc.node = ino(self.node)
        self.proc.holders = {ino(self.node): [35], ino(self.writer): []}
        self.proc.listed_set = {ino(self.node), ino(self.writer)}
        self.channel, self.theirs = socket.socketpair()
        for sock in (self.channel, self.theirs):
            case.addCleanup(sock.close)
        self.proc.creds[ino(self.channel)] = creds
        self.connected = False

    def connect(self):
        self.listener.queue.append(self.channel)
        self.connected = True

    def handoff(self, descriptors=None, **changes):
        frame = json.loads(PAIR.handoff_frames(ino(self.node), ino(self.writer))[0])
        frame.update(changes)
        wire = HANDOFF.canonical(frame)
        fds = [self.writer.fileno()] if descriptors is None else descriptors
        ancillary = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', fds))] if fds else []
        self.theirs.sendmsg([wire], ancillary)

    def closed(self):
        self.theirs.send(PAIR.handoff_frames(ino(self.node), ino(self.writer))[1])

    def poll(self):
        return self.receiver.poll()

    def refused(self, reason, step=None):
        with self.case.assertRaises(HANDOFF.HandoffRefused) as caught:
            (step or self.poll)()
        self.case.assertEqual(str(caught.exception), reason)
        self.case.assertEqual(self.receiver.state, 'revoked')
        self.case.assertIsNone(self.receiver._writer, 'custody ended on refusal')
        with self.case.assertRaises(HANDOFF.HandoffRefused):
            self.receiver.take_writer_end()

    def ready_frame(self):
        self.theirs.setblocking(False)
        return self.theirs.recv(4096)

    def nothing_sent(self):
        """No byte was sent: either nothing to read yet or only the EOF of a closed channel."""
        self.theirs.setblocking(False)
        try:
            data = self.theirs.recv(4096)
        except BlockingIOError:
            return
        self.case.assertEqual(data, b'')


def copies(inode):
    """How many descriptors of this process are the socket with `inode` (fstat over the fd table)."""
    import resource
    import stat as stat_module
    found = 0
    for number in range(min(resource.getrlimit(resource.RLIMIT_NOFILE)[0], 4096)):
        try:
            info = os.fstat(number)
        except OSError:
            continue
        if stat_module.S_ISSOCK(info.st_mode) and info.st_ino == inode:
            found += 1
    return found


def namespace(module, **replacements):
    """A stand-in for a module attribute (`HANDOFF.os`, `HANDOFF.socket`) with some members replaced."""
    import types
    return types.SimpleNamespace(**{**{name: getattr(module, name) for name in dir(module)}, **replacements})


class ReceiverTest(unittest.TestCase):
    def rig(self):
        return ReceiverRig(self)

    def test_any_unexpected_exception_revokes_and_drops_the_writer_end(self):
        # P2-1: like WriterBroker.poll, not only OSError/ValueError/struct.error.
        ready = self.rig()
        self.to_handed(ready)
        ready.closed()
        self.assertEqual(ready.poll(), 'ready')
        self.assertIsNotNone(ready.receiver._writer)

        def broken():
            raise RuntimeError('injected')
        ready.receiver._sender = broken  # raises inside _check_alive
        ready.refused('error')
        during = self.rig()
        during.connect()
        during.poll()
        during.handoff()
        del during.proc.starts[SENDER_PID]  # KeyError from proc.start while the handoff is processed
        during.refused('error')
        number = ino(during.writer)
        self.assertEqual(copies(number), 1, 'only the sender copy of the writer end is left')

    def holders_after(self, rig, send, reason, *, step=None):
        """Run `send` (puts frames on the channel), expect the refusal, return copies left of the writer end."""
        before = copies(ino(rig.writer))
        send()
        rig.refused(reason, step)
        after = copies(ino(rig.writer))
        self.assertEqual(after, before, 'the supervisor holds no copy of the writer end after the refusal')
        return after

    def test_two_descriptors_in_a_handoff_are_refused_and_no_copy_stays(self):
        rig = self.rig()
        rig.connect()
        rig.poll()
        self.holders_after(rig, lambda: rig.handoff(descriptors=[rig.writer.fileno(), rig.writer.fileno()]),
                           'handoff-shape')

    def test_an_extra_descriptor_with_closed_is_refused_and_no_copy_stays(self):
        rig = self.rig()
        self.to_handed(rig)
        rig.closed()  # drained below: replace by a closed frame that carries a copy of the writer end
        rig.theirs.setblocking(False)
        rig.channel.setblocking(False)
        rig.channel.recv(4096)
        base = copies(ino(rig.writer))
        self.assertEqual(base, 2, 'the sender copy plus the end the receiver holds')
        rig.theirs.sendmsg([PAIR.handoff_frames(ino(rig.node), ino(rig.writer))[1]],
                           [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [rig.writer.fileno()]))])
        rig.refused('unexpected-descriptor')
        self.assertEqual(copies(ino(rig.writer)), 1, 'neither the held end nor the extra copy survives')

    @unittest.skipUnless(LINUX, 'MSG_CTRUNC of a SEQPACKET control message is Linux behaviour (the host socketpair is a stream)')
    def test_five_descriptors_are_truncated_refused_and_no_copy_stays(self):
        rig = self.rig()
        rig.connect()
        rig.poll()
        self.holders_after(rig, lambda: rig.handoff(descriptors=[rig.writer.fileno()] * 5), 'truncated')

    def test_a_foreign_message_ahead_of_the_descriptors_closes_every_descriptor(self):
        # P3: collect every SCM_RIGHTS descriptor before failing on an unexpected cmsg.
        rig = self.rig()
        rig.connect()
        rig.poll()
        mine = os.dup(rig.writer.fileno())
        real = rig.receiver.channel

        class Foreign:
            def recvmsg(self, *args):
                return (b'x', [(socket.SOL_SOCKET, 999, b'\0\0\0\0'),
                               (socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [mine]).tobytes())], 0, None)

            def close(self):
                real.close()
        rig.receiver.channel = Foreign()
        rig.refused('ancillary')
        with self.assertRaises(OSError):
            os.fstat(mine)

    def test_adoption_failures_never_leak_the_received_descriptor(self):
        # P3: adopt before anything that can raise; a failure afterwards is still custody (revoke closes it).
        for name, patched, reason in (
                ('socket-wrapper', lambda: mock.patch.object(HANDOFF, 'socket', namespace(
                    socket, socket=mock.Mock(side_effect=OSError('adopt')))), 'writer-end'),
                ('fstat', lambda: mock.patch.object(HANDOFF, 'os', namespace(
                    os, fstat=mock.Mock(side_effect=OSError('fstat')))), 'error')):
            with self.subTest(name=name):
                rig = self.rig()
                rig.connect()
                rig.poll()
                before = copies(ino(rig.writer))
                rig.handoff()
                with patched():
                    rig.refused(reason)
                self.assertEqual(copies(ino(rig.writer)), before)

    def to_handed(self, rig):
        rig.connect()
        rig.handoff()
        self.assertEqual(rig.poll(), 'handed')

    def test_order_handoff_then_closed_then_ready_and_take_once(self):
        rig = self.rig()
        rig.connect()
        rig.handoff()
        self.assertEqual(rig.poll(), 'handed')
        rig.nothing_sent()
        rig.closed()
        self.assertEqual(rig.poll(), 'ready')
        self.assertEqual(json.loads(rig.ready_frame()),
                         {'op': 'ready', 'protocol': HANDOFF.PROTOCOL, 'role': 'sender', 'session': rig.receiver.session})
        end = rig.receiver.take_writer_end()
        self.addCleanup(end.close)
        self.assertEqual(ino(end), ino(rig.writer))
        self.assertIsNone(rig.receiver._writer)
        with self.assertRaises(HANDOFF.HandoffRefused):
            rig.receiver.take_writer_end()
        self.assertEqual(rig.poll(), 'taken')

    def test_closed_before_handoff_and_take_before_ready_are_refused(self):
        rig = self.rig()
        rig.connect()
        rig.closed()
        rig.refused('order')
        rig.nothing_sent()
        again = self.rig()
        self.addCleanup(again.receiver.close)  # It still holds the writer end: close it, no ResourceWarning.
        self.to_handed(again)
        with self.assertRaises(HANDOFF.HandoffRefused):
            again.receiver.take_writer_end()
        self.assertIsNotNone(again.receiver._writer, 'a refused take does not drop custody by itself')

    def test_a_second_handoff_message_revokes_and_closes_the_held_end(self):
        rig = self.rig()
        self.to_handed(rig)
        number = rig.receiver._writer.fileno()
        rig.handoff()
        rig.refused('duplicate-handoff')
        with self.assertRaises(OSError):
            os.fstat(number)
        rig.nothing_sent()

    def test_a_writer_end_the_sender_did_not_create_is_refused(self):
        rig = self.rig()
        rig.proc.creds[ino(rig.writer)] = (SENDER_PID + 1, SENDER_UID, SENDER_GID)
        rig.connect()
        rig.handoff()
        rig.refused('wrong-creator')
        for index, creds in enumerate(((SENDER_PID, SENDER_UID + 1, SENDER_GID), (SENDER_PID, SENDER_UID, SENDER_GID + 1))):
            other = self.rig()
            other.proc.creds[ino(other.writer)] = creds
            other.connect()
            other.handoff()
            other.refused('wrong-creator')
        wrong_type = self.rig()
        wrong_type.proc.seq = False
        wrong_type.connect()
        wrong_type.handoff()
        wrong_type.refused('wrong-creator')

    def test_a_connection_from_another_process_is_refused(self):
        for creds in ((SENDER_PID + 1, SENDER_UID, SENDER_GID), (SENDER_PID, 0, SENDER_GID)):
            rig = self.rig()
            rig.proc.creds[ino(rig.channel)] = creds
            rig.connect()
            rig.refused('connection-peer')

    def test_a_recycled_pid_is_refused_at_every_step(self):
        # Same pid, different start time: at connect, at handoff and at closed.
        rig = self.rig()
        rig.proc.starts[SENDER_PID] = SENDER_START + 1
        rig.connect()
        rig.refused('connection-peer')
        at_handoff = self.rig()
        at_handoff.connect()
        at_handoff.poll()
        at_handoff.handoff()
        at_handoff.proc.starts[SENDER_PID] = SENDER_START + 1
        at_handoff.refused('sender-start')
        at_closed = self.rig()
        self.to_handed(at_closed)
        at_closed.closed()
        at_closed.proc.starts[SENDER_PID] = SENDER_START + 1
        at_closed.refused('custody')
        after_ready = self.rig()
        self.to_handed(after_ready)
        after_ready.closed()
        self.assertEqual(after_ready.poll(), 'ready')
        after_ready.proc.starts[SENDER_PID] = SENDER_START + 1
        after_ready.refused('sender-start')

    def test_the_writer_end_left_in_the_sender_is_refused_and_ready_is_never_sent(self):
        for name, change in (
                ('writer-end-held', lambda r: r.proc.holders.update({ino(r.writer): [40]})),
                ('node-end-duplicated', lambda r: r.proc.holders.update({ino(r.node): [35, 36]})),
                ('node-end-not-at-35', lambda r: r.proc.holders.update({ino(r.node): [36]})),
                ('node-inode-not-at-35', lambda r: setattr(r.proc, 'node', ino(r.node) + 1000)),
                ('node-end-blocking', lambda r: setattr(r.proc, 'nonblock', False)),
                ('not-listed-in-the-sender-netns', lambda r: r.proc.listed_set.discard(ino(r.writer))),
                ('node-not-listed', lambda r: r.proc.listed_set.discard(ino(r.node)))):
            with self.subTest(name=name):
                rig = self.rig()
                self.to_handed(rig)
                change(rig)
                rig.closed()
                rig.refused('custody')
                rig.nothing_sent()

    def test_ready_needs_the_kernel_pair_proof_after_the_proc_checks(self):
        # S4b-4a: posta_unix_diag.paired_for_pid at _on_closed, with the pinned sender pid and start.
        rig = self.rig()
        self.addCleanup(rig.receiver.close)  # ready still holds the writer end
        self.to_handed(rig)
        rig.closed()
        self.assertEqual(rig.poll(), 'ready')
        self.assertEqual(rig.proofs, [(ino(rig.node), ino(rig.writer), SENDER_PID, SENDER_START, 'handed')])
        for name, proof in (('false', False), ('none', None), ('truthy', 1), ('error', OSError('diag')),
                            ('unix-diag-error', RuntimeError('UnixDiagError'))):
            with self.subTest(name=name):
                rig = self.rig()
                rig.proof = proof
                self.to_handed(rig)
                rig.closed()
                rig.refused('pair-proof')
                rig.nothing_sent()
                self.assertEqual(len(rig.proofs), 1)
        # A failed /proc check never reaches the proof.
        rig = self.rig()
        self.to_handed(rig)
        rig.proc.holders.update({ino(rig.writer): [40]})
        rig.closed()
        rig.refused('custody')
        self.assertEqual(rig.proofs, [])

    def test_the_pair_proof_is_required(self):
        with self.assertRaises(HANDOFF.HandoffRefused):
            HANDOFF.HandoffReceiver(path='/run/posta-test/handoff.sock', sender=lambda: {}, pair_proof=None,
                                    listener=FakeListener())

    def test_a_second_connection_revokes_and_closes_the_held_end(self):
        rig = self.rig()
        self.to_handed(rig)
        number = rig.receiver._writer.fileno()
        extra, extra_peer = socket.socketpair()
        self.addCleanup(extra.close)
        self.addCleanup(extra_peer.close)
        rig.listener.queue.append(extra)
        rig.refused('second-connection')
        with self.assertRaises(OSError):
            os.fstat(number)
        late = self.rig()
        self.to_handed(late)
        late.closed()
        self.assertEqual(late.poll(), 'ready')
        late.listener.queue.append(extra)
        late.refused('second-connection')

    def test_malformed_messages_revoke(self):
        shapes = {
            'extra-field': dict(extra=1),
            'protocol': dict(protocol='POSTA_SUPERVISOR_OWNER_SES_PAIR_V1'),
            'role': dict(role='writer'),
            'fd': dict(fd=36),
            'writer-inode': dict(writerInode=1),
            'node-equals-writer': None,
            'string-inode': dict(nodeInode='1'),
        }
        for name, change in shapes.items():
            with self.subTest(name=name):
                rig = self.rig()
                rig.connect()
                if change is None:
                    rig.handoff(nodeInode=ino(rig.writer))
                else:
                    rig.handoff(**change)
                rig.refused('handoff-shape' if name not in ('writer-inode',) else 'writer-end')
        for name, descriptors in (('none', []), ('two', None)):
            with self.subTest(descriptors=name):
                rig = self.rig()
                rig.connect()
                rig.handoff(descriptors=[] if name == 'none' else [rig.writer.fileno(), rig.node.fileno()])
                rig.refused('handoff-shape')

    def test_non_canonical_unknown_and_descriptor_carrying_frames_revoke(self):
        good = json.loads(PAIR.handoff_frames(1, 2)[1])
        for name, wire, fds in (
                ('spaces', json.dumps(good, sort_keys=True).encode(), []),
                ('duplicate-key', b'{"op":"closed","op":"closed"}', []),
                ('unknown-op', HANDOFF.canonical({**good, 'op': 'other'}), []),
                ('closed-with-fd', HANDOFF.canonical(good), None),
                ('closed-extra-field', HANDOFF.canonical({**good, 'x': 1}), []),
                ('garbage', b'\xff\xfe', []),
                ('oversize', b'x' * (HANDOFF.LIMIT + 1), [])):
            with self.subTest(name=name):
                rig = self.rig()
                self.to_handed(rig)
                use = [rig.node.fileno()] if fds is None else fds
                ancillary = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', use))] if use else []
                rig.theirs.sendmsg([wire], ancillary)
                with self.assertRaises(HANDOFF.HandoffRefused):
                    rig.poll()
                self.assertEqual(rig.receiver.state, 'revoked')

    def test_the_deadline_revokes(self):
        rig = self.rig()
        self.to_handed(rig)
        rig.now[0] = HANDOFF.DEADLINE + 1
        rig.refused('deadline')

    def test_a_malformed_sender_pin_is_refused(self):
        rig = self.rig()
        rig.sender = {'pid': SENDER_PID}
        rig.connect()
        rig.refused('sender')

    def test_a_revoked_receiver_stays_revoked(self):
        rig = self.rig()
        rig.connect()
        rig.closed()
        rig.refused('order')
        with self.assertRaises(HANDOFF.HandoffRefused):
            rig.poll()


class BrokerRig:
    PEER = (4242, 990, 990)

    def __init__(self, case, dispatch=True):
        self.case = case
        self.fx = VT.Fixture(case)
        self.owner = self.fx.owner
        self.start_of = {4242: 5555}
        self.main = (4242, 5555)
        self.peer = self.PEER
        self.listener = FakeListener()
        self.events = []
        self.end_a, self.end_b = socket.socketpair()
        for sock in (self.end_a, self.end_b):
            case.addCleanup(sock.close)
        self.taken = None
        self.identities = {}
        self.launcher_calls, self.launcher_answer = [], True
        self.broker = VETO.WriterBroker(
            self.owner, writer_main=lambda: self.main, process_start=lambda pid: self.start_of.get(pid, -1),
            writer_ids=(990, 990), handoff=self.take, listener=self.listener, peercred=lambda sock: self.peer,
            launcher_proof=self.launcher_proof, trace=self.trace)
        case.addCleanup(self.broker.close)
        self.attempt = self.fx.arm()
        if dispatch:
            self.owner.dispatch(self.attempt, self.start)

    def trace(self, *event):
        if event[0] == 'ready':
            numbers = self.numbers
            closed = []
            for number in numbers:
                try:
                    os.fstat(number)
                    closed.append(False)
                except OSError:
                    closed.append(True)
            event = ('ready', tuple(closed), self.broker.held)
        self.events.append(event)

    def take(self):
        self.taken = self.end_b
        return self.end_b

    def launcher_proof(self, pid):
        self.launcher_calls.append(pid)
        if isinstance(self.launcher_answer, BaseException):
            raise self.launcher_answer
        return self.launcher_answer

    def start(self, attempt):
        self.identities = {'control': ino(attempt.writer_end), 'material': os.fstat(attempt.material_fd).st_ino,
                           'handoff': ino(self.end_b)}
        self.broker.stage(attempt)
        self.numbers = self.broker.held
        return 4242

    def connect(self, request=None):
        ours, theirs = socket.socketpair()
        self.case.addCleanup(theirs.close)
        self.case.addCleanup(ours.close)
        self.listener.queue.append(ours)
        if request is not False:
            theirs.send(WRITER_LAUNCHER.REQUEST if request is None else request)
        return theirs

    def receive(self, theirs):
        try:
            theirs.setblocking(False)
            body, ancillary, _flags, _ = theirs.recvmsg(len(WRITER_LAUNCHER.DESCRIPTORS), socket.CMSG_SPACE(12))
        except (BlockingIOError, ConnectionError, OSError):
            return b'', []
        descriptors = []
        for _level, _kind, data in ancillary:
            received = array.array('i')
            received.frombytes(data[:len(data) - len(data) % 4])
            descriptors.extend(received)
        for descriptor in descriptors:
            self.case.addCleanup(os.close, descriptor)
        return body, descriptors


class BrokerTest(unittest.TestCase):
    def test_three_descriptors_in_one_message_then_ready_after_every_copy_is_closed(self):
        rig = BrokerRig(self)
        self.assertEqual(len(rig.broker.held), 3)
        theirs = rig.connect()
        self.assertEqual(rig.broker.poll(), 'acquired')
        body, descriptors = rig.receive(theirs)
        self.assertEqual(body, WRITER_LAUNCHER.DESCRIPTORS)
        self.assertEqual(len(descriptors), 3)
        self.assertEqual([os.fstat(fd).st_ino for fd in descriptors],
                         [rig.identities['handoff'], rig.identities['control'], rig.identities['material']])
        self.assertEqual(theirs.recv(512), WRITER_LAUNCHER.READY)
        # The order, and nothing held at the moment `ready` was about to be sent.
        self.assertEqual([event[0] for event in rig.events], ['staged', 'sent', 'closed', 'ready'])
        self.assertEqual(rig.events[-1][1:], ((True, True, True), ()))
        self.assertEqual(rig.broker.held, ())
        self.assertTrue(rig.taken.fileno() == -1, 'the broker closed the handoff end it took')
        self.assertFalse(rig.owner.revoked)
        self.assertEqual(rig.attempt.phase, 'dispatched')

    def test_a_second_connection_revokes_the_generation_and_sends_no_descriptor(self):
        rig = BrokerRig(self)
        first = rig.connect()
        self.assertEqual(rig.broker.poll(), 'acquired')
        rig.receive(first)
        second = rig.connect()
        self.assertEqual(rig.broker.poll(), 'violation')
        self.assertEqual(rig.receive(second), (b'', []))
        self.assertTrue(rig.owner.revoked)
        self.assertEqual(rig.attempt.forced, 'writer-broker-second-connection')

    def test_the_acquisition_latch_alone_refuses_a_later_connection(self):
        # Defense in depth: even with the connection counter reset, one acquisition per generation.
        rig = BrokerRig(self)
        rig.receive(rig.connect())
        self.assertEqual(rig.broker.poll(), 'acquired')
        rig.broker.connections = 0
        second = rig.connect()
        self.assertEqual(rig.broker.poll(), 'violation')
        self.assertEqual(rig.receive(second), (b'', []))
        self.assertEqual(rig.attempt.forced, 'writer-broker-second-connection')
        self.assertEqual(rig.owner.finish(rig.attempt, 1), {'outcome': 'uncertain',
                                                            'reason': 'writer-broker-second-connection'})

    def test_a_connection_before_dispatch_revokes_and_sends_nothing(self):
        for name, dispatch in (('armed', False),):
            with self.subTest(name=name):
                rig = BrokerRig(self, dispatch=dispatch)
                theirs = rig.connect()
                self.assertEqual(rig.broker.poll(), 'violation')
                self.assertEqual(rig.receive(theirs), (b'', []))
                self.assertTrue(rig.owner.revoked)
                self.assertEqual(rig.attempt.forced, 'writer-broker-not-dispatched')
        rig = BrokerRig(self)
        rig.attempt.phase = 'challenged'  # Past DISPATCHED: no acquisition any more.
        theirs = rig.connect()
        self.assertEqual(rig.broker.poll(), 'violation')
        self.assertEqual(rig.receive(theirs), (b'', []))
        self.assertEqual(rig.broker.held, ())
        self.assertTrue(rig.taken.fileno() == -1)

    def test_stage_refuses_unless_the_attempt_is_dispatched_and_custody_is_single(self):
        rig = BrokerRig(self, dispatch=False)
        with self.assertRaises(VETO.VetoUnavailable):
            rig.broker.stage(rig.attempt)  # still ARMED
        self.assertEqual(rig.broker.held, ())
        rig = BrokerRig(self)
        with self.assertRaises(VETO.VetoUnavailable):
            rig.broker.stage(rig.attempt)  # staged already
        gone = BrokerRig(self, dispatch=False)
        gone.broker._handoff = lambda: (_ for _ in ()).throw(VETO.VetoUnavailable('no handoff'))
        with self.assertRaises(VETO.VetoUnavailable):
            gone.owner.dispatch(gone.attempt, gone.start)
        # The failed start is settled: provably never authorized, the job stays consumed.
        self.assertEqual(gone.attempt.outcome, {'outcome': 'refused', 'reason': 'never-authorized'})
        junk = BrokerRig(self, dispatch=False)
        junk.broker._handoff = lambda: object()
        with self.assertRaises(VETO.VetoUnavailable):
            junk.owner.dispatch(junk.attempt, junk.start)

    def test_a_peer_that_is_not_the_pinned_writer_never_receives_descriptors(self):
        cases = {
            'pid': lambda rig: setattr(rig, 'peer', (4243, 990, 990)),
            'uid': lambda rig: setattr(rig, 'peer', (4242, 991, 990)),
            'gid': lambda rig: setattr(rig, 'peer', (4242, 990, 991)),
            'unit-main-pid-moved': lambda rig: setattr(rig, 'main', (4243, 5555)),
            'recycled-pid-start-time': lambda rig: rig.start_of.update({4242: 5556}),
            'no-unit-main-pid': lambda rig: setattr(rig, 'main', None)}
        for name, change in cases.items():
            with self.subTest(name=name):
                rig = BrokerRig(self)
                change(rig)
                theirs = rig.connect()
                self.assertEqual(rig.broker.poll(), 'violation')
                self.assertEqual(rig.receive(theirs), (b'', []))
                self.assertEqual(rig.broker.held, ())
                self.assertTrue(rig.owner.revoked)
                self.assertTrue(rig.taken.fileno() == -1)
                self.assertEqual(rig.attempt.forced, 'writer-broker-peer')

    def test_the_launcher_proof_runs_after_the_second_pin_and_before_any_descriptor(self):
        # S4b-4a carry-forward: verify_writer_process(launcher=True) between the second _pinned and sendmsg.
        for name, answer in (('false', False), ('none', None), ('error', OSError('proc'))):
            with self.subTest(name=name):
                rig = BrokerRig(self)
                rig.launcher_answer = answer
                theirs = rig.connect()
                self.assertEqual(rig.broker.poll(), 'violation')
                self.assertEqual(rig.receive(theirs), (b'', []))
                self.assertEqual(rig.broker.held, ())
                self.assertTrue(rig.owner.revoked)
                self.assertEqual(rig.attempt.forced, 'writer-broker-launcher')
                self.assertEqual(rig.launcher_calls, [4242])
        rig = BrokerRig(self)
        theirs = rig.connect()
        self.assertEqual(rig.broker.poll(), 'acquired')
        self.assertEqual(rig.launcher_calls, [4242])
        rig.receive(theirs)

    def test_a_start_time_that_changes_while_the_request_is_read_is_refused(self):
        rig = BrokerRig(self)
        starts = iter((5555, 6000))  # equal at the first check, moved at the second
        rig.broker._process_start = lambda pid: next(starts)
        theirs = rig.connect()
        self.assertEqual(rig.broker.poll(), 'violation')
        self.assertEqual(rig.receive(theirs), (b'', []))
        self.assertEqual(rig.attempt.forced, 'writer-broker-peer')

    def test_a_bad_or_missing_request_sends_nothing(self):
        good = WRITER_LAUNCHER.REQUEST
        for name, request in (('missing', False), ('empty', b''), ('padded', good + b' '),
                              ('other-op', good.replace(b'acquire', b'release')), ('json-order', b'{"protocol":"x"}')):
            with self.subTest(name=name):
                rig = BrokerRig(self)
                theirs = rig.connect(request)
                if request is False:
                    theirs.close()
                self.assertEqual(rig.broker.poll(), 'violation')
                self.assertEqual(rig.receive(theirs), (b'', []))
                self.assertEqual(rig.broker.held, ())
                self.assertEqual(rig.attempt.forced, 'writer-broker-request')

    def test_a_failed_start_releases_the_staged_descriptors_and_revokes(self):
        # P3: the dispatch that staged the custody failed after stage(): nothing may stay held.
        rig = BrokerRig(self, dispatch=False)

        def failing(attempt):
            rig.broker.stage(attempt)
            raise RuntimeError('start failed after staging')
        with self.assertRaises(RuntimeError):
            rig.owner.dispatch(rig.attempt, failing)
        self.assertEqual(len(rig.broker.held), 3)
        theirs = rig.connect()
        self.assertEqual(rig.broker.poll(), 'violation')
        self.assertEqual(rig.broker.held, ())
        self.assertEqual(rig.receive(theirs), (b'', []))
        self.assertTrue(rig.owner.revoked)
        self.assertTrue(rig.taken.fileno() == -1)

    def test_a_failed_dispatch_through_the_broker_releases_the_custody_at_once(self):
        # P3: no wait for the next poll; the three fds are closed before the error leaves dispatch().
        rig = BrokerRig(self, dispatch=False)
        seen = {}

        def failing(attempt):
            rig.broker.stage(attempt)
            seen['numbers'] = rig.broker.held
            raise RuntimeError('start failed after staging')
        with self.assertRaises(RuntimeError):
            rig.broker.dispatch(rig.attempt, failing)
        self.assertEqual(len(seen['numbers']), 3)
        self.assertEqual(rig.broker.held, ())
        self.assertTrue(rig.broker.revoked and rig.owner.revoked)
        self.assertTrue(rig.taken.fileno() == -1)
        for number in seen['numbers']:
            with self.assertRaises(OSError):
                os.fstat(number)
        self.assertEqual(rig.broker.poll(), 'idle')  # nothing left to release

    def test_a_failed_dispatch_that_staged_nothing_does_not_touch_a_live_custody(self):
        rig = BrokerRig(self)  # dispatched and staged
        held = rig.broker.held
        with self.assertRaises(Exception):
            rig.broker.dispatch(rig.attempt, rig.start)  # not armed any more: refused before start
        self.assertEqual(rig.broker.held, held)
        self.assertFalse(rig.broker.revoked)

    def test_a_dispatched_attempt_that_is_not_the_staged_one_is_refused(self):
        rig = BrokerRig(self)
        rig.broker._staged = object()
        self.assertEqual(rig.broker.poll(), 'violation')  # even with nobody connected
        self.assertEqual(rig.broker.held, ())
        self.assertTrue(rig.taken.fileno() == -1)
        direct = BrokerRig(self)
        direct.broker._staged = object()
        theirs = direct.connect()
        peer = direct.listener.queue.pop()
        with peer:
            self.assertEqual(direct.broker._serve(peer), 'violation')  # `_serve` checks it on its own
        self.assertEqual(direct.receive(theirs), (b'', []))
        self.assertEqual(direct.attempt.forced, 'writer-broker-stale-attempt')
        self.assertEqual(direct.broker.held, ())

    def test_close_releases_custody_and_the_listener(self):
        rig = BrokerRig(self)
        rig.broker.close()
        self.assertEqual(rig.broker.held, ())
        self.assertTrue(rig.taken.fileno() == -1)
        self.assertEqual(rig.broker.poll(), 'closed')

    def test_constructor_requires_every_injected_fact(self):
        fx = VT.Fixture(self)
        for name in ('writer_main', 'process_start', 'handoff', 'launcher_proof'):
            kwargs = dict(writer_main=lambda: None, process_start=lambda pid: 0, writer_ids=(990, 990),
                          handoff=lambda: None, launcher_proof=lambda pid: True, listener=FakeListener())
            kwargs[name] = None
            with self.subTest(name=name), self.assertRaises(VETO.VetoUnavailable):
                VETO.WriterBroker(fx.owner, **kwargs)
        for ids in ((0, 990), (990,), 'x'):
            with self.subTest(ids=ids), self.assertRaises(VETO.VetoUnavailable):
                VETO.WriterBroker(fx.owner, writer_main=lambda: None, process_start=lambda pid: 0, writer_ids=ids,
                                  handoff=lambda: None, launcher_proof=lambda pid: True, listener=FakeListener())


class LauncherTest(unittest.TestCase):
    def test_wire_constants_equal_what_the_broker_speaks(self):
        self.assertEqual(WRITER_LAUNCHER.REQUEST,
                         VETO.canonical({'op': 'acquire', 'protocol': VETO.BROKER_PROTOCOL, 'role': 'writer'}))
        self.assertEqual(WRITER_LAUNCHER.DESCRIPTORS, VETO.canonical(
            {'fds': list(VETO.BROKER_FDS), 'op': 'descriptors', 'protocol': VETO.BROKER_PROTOCOL}))
        self.assertEqual(WRITER_LAUNCHER.READY, VETO.canonical({'op': 'ready', 'protocol': VETO.BROKER_PROTOCOL}))
        self.assertEqual(WRITER_LAUNCHER.BROKER, VETO.BROKER_SOCKET)
        self.assertEqual(WRITER_LAUNCHER.TARGETS if hasattr(WRITER_LAUNCHER, 'TARGETS') else VETO.BROKER_FDS,
                         VETO.BROKER_FDS)
        self.assertEqual((WRITER_LAUNCHER.HANDOFF_FD, WRITER_LAUNCHER.CONTROL_FD, WRITER_LAUNCHER.ATTEMPT_FD),
                         VETO.BROKER_FDS)

    def test_the_launcher_execs_exactly_what_the_verifier_and_the_writer_expect(self):
        self.assertEqual((WRITER_LAUNCHER.PYTHON, '-I', '-B', WRITER_LAUNCHER.WRITER),
                         VERIFIER.OwnerSesWriterReleaseVerifier.argv)
        self.assertEqual(WRITER_LAUNCHER.WRITER, VERIFIER.SOURCE)
        self.assertEqual(WRITER_LAUNCHER.FINAL_FDS, VERIFIER.STARTING_FDS)
        self.assertEqual(WRITER_LAUNCHER.FINAL_FDS, TLS_WRITER.INHERITED)
        self.assertEqual(WRITER_LAUNCHER.ARBITRATION, TLS_WRITER.PRODUCTION_ARBITRATION)
        self.assertEqual(WRITER_LAUNCHER.ARBITRATION_FD, TLS_WRITER.ARBITRATION_FD)
        self.assertEqual(VERIFIER.OwnerSesWriterReleaseVerifier.launcher_argv[3], VERIFIER.LAUNCHER)
        source = (ROOT / 'scripts/posta-owner-ses-writer-openat.py').read_text()
        self.assertEqual(source.count('os.execve('), 1)
        self.assertIn("os.execve(python, (python, '-I', '-B', writer), dict(os.environ))", source)

    def test_run_refuses_before_any_descriptor_work_unless_the_unit_environment_holds(self):
        environment = {'NODE_ENV': 'production', 'POSTA_INTAKE_ROLE': 'owner-ses-writer'}
        for name, patches in {
                'platform': dict(platform='darwin'),
                'argv': dict(argv=['launcher', 'extra']),
                'root': dict(geteuid=0),
                'node-env': dict(env={**environment, 'NODE_ENV': 'development'}),
                'role': dict(env={**environment, 'POSTA_INTAKE_ROLE': 'owner-ses'}),
                'no-role': dict(env={'NODE_ENV': 'production'})}.items():
            with self.subTest(name=name), mock.patch.object(WRITER_LAUNCHER.os, 'execve',
                                                            side_effect=AssertionError('exec')), \
                    mock.patch.object(WRITER_LAUNCHER, '_acquire', side_effect=AssertionError('connect')), \
                    mock.patch.object(WRITER_LAUNCHER.sys, 'platform', patches.get('platform', 'linux')), \
                    mock.patch.object(WRITER_LAUNCHER.sys, 'argv', patches.get('argv', ['launcher'])), \
                    mock.patch.object(WRITER_LAUNCHER.os, 'geteuid', return_value=patches.get('geteuid', 990)), \
                    mock.patch.object(WRITER_LAUNCHER.os, 'getegid', return_value=990), \
                    mock.patch.object(WRITER_LAUNCHER.os, 'getresuid', return_value=(990,) * 3, create=True), \
                    mock.patch.object(WRITER_LAUNCHER.os, 'getresgid', return_value=(990,) * 3, create=True), \
                    mock.patch.dict(WRITER_LAUNCHER.os.environ, patches.get('env', environment), clear=True):
                with self.assertRaises(RuntimeError):
                    WRITER_LAUNCHER.run()

    def test_run_refuses_an_unexpected_inherited_descriptor_before_it_connects(self):
        with mock.patch.object(WRITER_LAUNCHER, '_fd_table', return_value=[0, 1, 2, 5]), \
                mock.patch.object(WRITER_LAUNCHER.sys, 'platform', 'linux'), \
                mock.patch.object(WRITER_LAUNCHER.sys, 'argv', ['launcher']), \
                mock.patch.object(WRITER_LAUNCHER.os, 'geteuid', return_value=990), \
                mock.patch.object(WRITER_LAUNCHER.os, 'getegid', return_value=990), \
                mock.patch.object(WRITER_LAUNCHER.os, 'getresuid', return_value=(990,) * 3, create=True), \
                mock.patch.object(WRITER_LAUNCHER.os, 'getresgid', return_value=(990,) * 3, create=True), \
                mock.patch.dict(WRITER_LAUNCHER.os.environ, {'NODE_ENV': 'production',
                                                              'POSTA_INTAKE_ROLE': 'owner-ses-writer'}, clear=True), \
                mock.patch.object(WRITER_LAUNCHER, '_acquire', side_effect=AssertionError('connect')):
            with self.assertRaises(RuntimeError):
                WRITER_LAUNCHER.run()

    def run_with(self, tables, *, received=(10, 11, 12), regular=True, access=os.O_RDONLY, arbitration_fd=13,
                 seqpacket=None):
        """Drive `run()` with every descriptor operation replaced; returns the recorded calls."""
        import stat as stat_module
        record = mock.Mock()
        queue = iter(tables)
        info = mock.Mock(st_mode=(stat_module.S_IFREG if regular else stat_module.S_IFSOCK) | 0o444)
        stack = [
            mock.patch.object(WRITER_LAUNCHER, '_fd_table', side_effect=lambda: next(queue)),
            mock.patch.object(WRITER_LAUNCHER, '_acquire', return_value=list(received)),
            mock.patch.object(WRITER_LAUNCHER, '_seqpacket', side_effect=seqpacket),
            mock.patch.object(WRITER_LAUNCHER.os, 'fstat', return_value=info),
            mock.patch.object(WRITER_LAUNCHER.fcntl, 'fcntl', return_value=access),
            mock.patch.object(WRITER_LAUNCHER.os, 'open', record.open, create=True),
            mock.patch.object(WRITER_LAUNCHER.os, 'dup2', record.dup2),
            mock.patch.object(WRITER_LAUNCHER.os, 'set_inheritable', record.set_inheritable),
            mock.patch.object(WRITER_LAUNCHER.os, 'closerange', record.closerange),
            mock.patch.object(WRITER_LAUNCHER.os, 'close', record.close),
            mock.patch.object(WRITER_LAUNCHER.os, 'execve', record.execve),
            mock.patch.object(WRITER_LAUNCHER.sys, 'platform', 'linux'),
            mock.patch.object(WRITER_LAUNCHER.sys, 'argv', ['launcher']),
            mock.patch.object(WRITER_LAUNCHER.os, 'geteuid', return_value=990),
            mock.patch.object(WRITER_LAUNCHER.os, 'getegid', return_value=990),
            mock.patch.object(WRITER_LAUNCHER.os, 'getresuid', return_value=(990,) * 3, create=True),
            mock.patch.object(WRITER_LAUNCHER.os, 'getresgid', return_value=(990,) * 3, create=True),
            mock.patch.dict(WRITER_LAUNCHER.os.environ, {'NODE_ENV': 'production', 'POSTA_INTAKE_ROLE': 'owner-ses-writer',
                                                          'EXTRA': '1'}, clear=True)]
        record.open.return_value = arbitration_fd
        for item in stack:
            item.start()
            self.addCleanup(item.stop)
        return record

    FINAL = [0, 1, 2, 35, 36, 37, 38]

    def test_run_installs_35_36_38_opens_37_itself_closes_the_rest_and_execs_once(self):
        record = self.run_with([[0, 1, 2], self.FINAL])
        WRITER_LAUNCHER.run(broker='/b', arbitration='/a', python='/usr/bin/python3', writer='/w.py')
        self.assertEqual(record.mock_calls[0], mock.call.open('/a', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK))
        self.assertEqual([item for item in record.mock_calls if item[0] == 'dup2'],
                         [mock.call.dup2(10, 35, inheritable=True), mock.call.dup2(11, 36, inheritable=True),
                          mock.call.dup2(13, 37, inheritable=True), mock.call.dup2(12, 38, inheritable=True)])
        self.assertEqual([item for item in record.mock_calls if item[0] == 'closerange'],
                         [mock.call.closerange(3, 35), mock.call.closerange(39, WRITER_LAUNCHER.HIGHEST)])
        self.assertEqual([item for item in record.mock_calls if item[0] == 'set_inheritable'],
                         [mock.call.set_inheritable(fd, True) for fd in (35, 36, 37, 38)])
        # The environment passes through untouched and the argv is exactly the writer's.
        self.assertEqual(record.execve.call_args_list,
                         [mock.call('/usr/bin/python3', ('/usr/bin/python3', '-I', '-B', '/w.py'),
                                    {'NODE_ENV': 'production', 'POSTA_INTAKE_ROLE': 'owner-ses-writer', 'EXTRA': '1'})])
        # Closing happens after every dup2 and before the exec.
        names = [item[0] for item in record.mock_calls]
        self.assertLess(max(index for index, name in enumerate(names) if name == 'dup2'),
                        min(index for index, name in enumerate(names) if name == 'closerange'))
        self.assertLess(max(index for index, name in enumerate(names) if name == 'closerange'), names.index('execve'))

    def test_run_never_execs_when_the_final_descriptor_table_is_not_exactly_the_contract(self):
        for name, table in (('leaked-fd', self.FINAL + [40]), ('missing-38', [0, 1, 2, 35, 36, 37]),
                            ('extra-low', [0, 1, 2, 3, 35, 36, 37, 38])):
            with self.subTest(name=name):
                record = self.run_with([[0, 1, 2], table])
                with self.assertRaises(RuntimeError):
                    WRITER_LAUNCHER.run(broker='/b', arbitration='/a', python='/usr/bin/python3', writer='/w.py')
                record.execve.assert_not_called()

    def test_run_refuses_received_descriptors_of_the_wrong_kind_or_number(self):
        cases = {
            'attempt-not-a-regular-file': dict(regular=False),
            'attempt-writable': dict(access=os.O_RDWR),
            'received-at-a-target-number': dict(received=(35, 11, 12)),
            'received-at-stdio': dict(received=(1, 11, 12)),
            'arbitration-lands-on-a-target': dict(arbitration_fd=37),
            'not-a-seqpacket': dict(seqpacket=RuntimeError('socket'))}
        for name, options in cases.items():
            with self.subTest(name=name):
                record = self.run_with([[0, 1, 2], self.FINAL], **options)
                with self.assertRaises(RuntimeError):
                    WRITER_LAUNCHER.run(broker='/b', arbitration='/a', python='/usr/bin/python3', writer='/w.py')
                record.execve.assert_not_called()

    def test_a_wrong_or_missing_ready_never_execs_and_closes_every_received_descriptor(self):
        devnull = [os.open(os.devnull, os.O_RDONLY) for _ in range(3)]
        self.addCleanup(lambda: [os.close(fd) for fd in devnull if self.is_open(fd)])

        def rights(numbers):
            return [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', numbers).tobytes())]
        for name, ready in (('wrong', (b'{"op":"ready"}', [], 0)), ('missing', (b'', [], 0)),
                            ('extra-descriptor', (WRITER_LAUNCHER.READY, 'extra', 0)),
                            ('truncated', (WRITER_LAUNCHER.READY, [], socket.MSG_CTRUNC))):
            with self.subTest(name=name):
                numbers = [os.dup(fd) for fd in devnull]
                extra = [os.dup(devnull[0])] if ready[1] == 'extra' else []
                second = ready if ready[1] != 'extra' else (ready[0], rights(extra), 0)
                answers = iter([(WRITER_LAUNCHER.DESCRIPTORS, rights(numbers), 0, None),
                                (second[0], second[1], second[2], None)])

                class Channel:
                    def settimeout(self, _value): pass
                    def connect(self, _path): pass
                    def getsockopt(self, *_args): return bytes(12)
                    def send(self, data): return len(data)
                    def recvmsg(self, *_args): return next(answers)
                    def close(self): pass
                fake = namespace(socket, socket=lambda *_args: Channel(), SOCK_CLOEXEC=getattr(socket, 'SOCK_CLOEXEC', 0),
                                 SO_PEERCRED=getattr(socket, 'SO_PEERCRED', 17),
                                 MSG_CMSG_CLOEXEC=getattr(socket, 'MSG_CMSG_CLOEXEC', 0x40000))
                edge = mock.Mock(st_mode=0o140660, st_uid=0)
                with mock.patch.object(WRITER_LAUNCHER, 'socket', fake), \
                        mock.patch.object(WRITER_LAUNCHER.os, 'lstat', return_value=edge), \
                        mock.patch.object(WRITER_LAUNCHER.os, 'execve', side_effect=AssertionError('exec')):
                    # `_acquire` itself refuses (it is what run() calls before any descriptor work or exec).
                    with self.assertRaises(RuntimeError):
                        WRITER_LAUNCHER._acquire('/b', 0)
                for number in numbers + extra:
                    self.assertFalse(self.is_open(number), 'received descriptor %d was left open' % number)

    @staticmethod
    def is_open(number):
        try:
            os.fstat(number)
            return True
        except OSError:
            return False

    def test_sender_launcher_is_the_inert_flow_with_only_the_documented_differences(self):
        inert = ast.parse((ROOT / 'scripts/posta-owner-ses-supervised-openat.py').read_text())
        v11 = ast.parse((ROOT / 'scripts/posta-owner-ses-v11-supervised-openat.py').read_text())

        def functions(tree):
            return {node.name: ast.unparse(node) for node in tree.body if isinstance(node, ast.FunctionDef)}
        old, new = functions(inert), functions(v11)
        # The pinned-load and file-reading helpers are byte-for-byte the inert ones.
        for name in ('_unavailable', '_identity', '_protected_file', '_credential_digest', '_load_pinned', '_overrides'):
            self.assertEqual(old[name], new[name], name)
        for name in ('_assert_inert_sandbox', '_isolate_sender', '_reserve_slot', '_run', 'main'):
            self.assertIn(name, old)
        self.assertNotIn('_assert_inert_sandbox', new)
        self.assertIn('_assert_no_ip_sockets', new)
        for name in ('_isolate_sender', '_reserve_slot', '_run'):
            self.assertNotEqual(old[name], new[name], name)
        text = (ROOT / 'scripts/posta-owner-ses-v11-supervised-openat.py').read_text()
        self.assertNotIn('FORBIDDEN_CREDENTIALS', text)
        self.assertNotIn('posta-owner-ses-credentials', text)
        self.assertIn('socket.AF_INET, socket.AF_INET6', text)  # the probe refusal stays
        self.assertEqual(SENDER_LAUNCHER.LAUNCHER, '/opt/posta/libexec/posta-owner-ses-v11-supervised-openat.py')
        self.assertEqual(SENDER_LAUNCHER.HANDOFF_FD, 35)
        self.assertEqual(SENDER_LAUNCHER.HANDOFF_PAIR, '/opt/posta/libexec/posta_owner_ses_handoff_pair.py')

    def test_sender_launcher_node_permissions_and_closed_set(self):
        self.assertEqual(SENDER_LAUNCHER.PERMISSION_READS, (
            '/proc/self/fdinfo/34', '/proc/self/fdinfo/35', '/proc/net/unix', '/proc/self/net', '/sys/class/net'))
        text = (ROOT / 'scripts/posta-owner-ses-v11-supervised-openat.py').read_text()
        self.assertIn("allowed = frozenset((0, 1, 2, 19, 20, 21, 22, CHANNEL_FD, HANDOFF_FD))", text)
        self.assertIn("*('--allow-fs-read=' + path for path in PERMISSION_READS)", text)
        # Everything the S2 Node side reads must be covered by a granted path.
        node_reads = ('/proc/self/fdinfo/35', '/proc/net/unix', '/proc/self/net/dev', '/proc/self/net/route',
                      '/proc/self/net/ipv6_route', '/sys/class/net/lo/flags')
        for path in node_reads:
            self.assertTrue(any(path == grant or path.startswith(grant + '/') for grant in SENDER_LAUNCHER.PERMISSION_READS),
                            path)

    def test_sender_launcher_refuses_an_ip_socket_but_not_a_credential(self):
        import errno
        with mock.patch.object(SENDER_LAUNCHER.socket, 'SOCK_CLOEXEC', 0, create=True):
            with mock.patch.object(SENDER_LAUNCHER.socket, 'socket'):
                with self.assertRaises(RuntimeError):
                    SENDER_LAUNCHER._assert_no_ip_sockets()
            with mock.patch.object(SENDER_LAUNCHER.socket, 'socket', side_effect=OSError(errno.EAFNOSUPPORT, 'x')):
                SENDER_LAUNCHER._assert_no_ip_sockets()


class ContractTest(unittest.TestCase):
    def test_sender_and_receiver_speak_the_same_bytes(self):
        handoff, closed = PAIR.handoff_frames(1234, 5678)
        self.assertEqual((handoff, closed), (HANDOFF.handoff_frame(1234, 5678), HANDOFF.closed_frame()))
        self.assertEqual(HANDOFF.parse(handoff)['fd'], 35)
        self.assertEqual(PAIR.HANDOFF_PROTOCOL, HANDOFF.PROTOCOL)
        self.assertEqual(PAIR.HANDOFF_SOCKET, HANDOFF.SOCKET)
        self.assertEqual(PAIR.NODE_FD, HANDOFF.HANDOFF_FD)
        self.assertEqual(PAIR.HANDOFF_LIMIT, HANDOFF.LIMIT)

    def test_the_client_refuses_off_linux_and_always_closes_the_writer_end(self):
        node, writer = socket.socketpair()
        self.addCleanup(node.close)
        with mock.patch.object(PAIR.sys, 'platform', 'darwin'), self.assertRaises(RuntimeError):
            PAIR.send_writer_end(writer)
        self.assertEqual(writer.fileno(), -1)
        with self.assertRaises(RuntimeError):
            PAIR.send_writer_end(None)

    def test_broker_v2_sockets_and_the_fd_numbers_are_the_documented_ones(self):
        self.assertEqual(VETO.BROKER_SOCKET, '/run/posta-supervisor/owner-ses-writer.sock')
        self.assertEqual(HANDOFF.SOCKET, '/run/posta-supervisor/owner-ses-handoff.sock')
        self.assertEqual(VETO.BROKER_FDS, (35, 36, 38))
        self.assertEqual(VETO.BROKER_FDS, (VERIFIER.HANDOFF_FD, VERIFIER.CONTROL_FD, VERIFIER.ATTEMPT_FD))


class BytesUnchangedTest(unittest.TestCase):
    """S4b-3a adds files next to the inert policy 11 pieces and must not change them."""
    PINS = {
        'scripts/posta-owner-ses-supervised-openat.py': '037f1c75521b68d9eb308cb7fe05cd3b4c4f4928042b99b42e8f1aa735cd87ab',
        'scripts/posta_owner_ses_pair_peer.py': '8dc389ded00186b7dbba9f70514dcd67930a8050c270d812bd58b2433f3778fb',
        'scripts/posta_supervisor_owner_ses_pair.py': '7c8af0a0e09bd1969d6876ecc8aa1b2c2a1f2530c95481f4818710bc2247e412',
        'infra/aws/candidates/owner-ses-inert/posta-owner-ses.service':
            'e20093a2b5f3e10085d41a45149eb7ab0ab4879d6500dd20847959bb6f2afdb2',
    }

    def test_inert_launcher_peer_broker_and_unit_bytes_are_unchanged(self):
        for path, digest in self.PINS.items():
            with self.subTest(path=path):
                self.assertEqual(hashlib.sha256((ROOT / path).read_bytes()).hexdigest(), digest)

    # S4b-4a: the v11 pieces are wired, and only at these sites (exact counts per file): the entry pins and
    # loads them for policy 11, the profile checks the modules it is given, the bootstrap builds the session
    # and prepare names the two launchers of the allow-lists. Nothing else in these files may name them.
    WIRED = {
        'posta-supervisor-operational-v2.py': {'owner_ses_handoff': 3, 'posta-owner-ses-writer-openat': 1,
                                               'posta-owner-ses-v11-supervised': 1, 'SupervisedOwnerSesV11': 2,
                                               'posta_supervisor_owner_ses_veto': 2, 'owner_ses_session': 2},
        'posta_supervisor_role_profile_v2.py': {'owner_ses_handoff': 1, 'WriterBroker': 1, 'HandoffReceiver': 1,
                                                'owner_ses_session': 3},
        'posta-supervisor-bootstrap.py': {'owner_ses_session': 15},
        'prepare-supervisor-integrity.py': {'posta-owner-ses-writer-openat': 2, 'posta-owner-ses-v11-supervised': 2},
        'posta_supervisor_release_v2.py': {},
    }

    def test_the_v11_pieces_are_named_only_at_the_wired_sites(self):
        words = ('owner_ses_handoff', 'posta-owner-ses-writer-openat', 'posta-owner-ses-v11-supervised',
                 'WriterBroker', 'HandoffReceiver', 'send_writer_end', 'SupervisedOwnerSesV11',
                 'posta_supervisor_owner_ses_veto', 'owner_ses_session')
        for name, expected in self.WIRED.items():
            text = (ROOT / 'scripts' / name).read_text()
            if name == 'posta_supervisor_release_v2.py':
                # S4b-3b: only the unselected v11 verifier class may name the v11 pieces.
                tree = ast.parse(text)
                kept = [node for node in tree.body
                        if not (isinstance(node, ast.ClassDef) and node.name == 'SupervisedOwnerSesV11ReleaseVerifier')]
                self.assertEqual(len(kept), len(tree.body) - 1)
                text = ast.unparse(ast.Module(body=kept, type_ignores=[]))
            self.assertEqual({word: text.count(word) for word in words if word in text}, expected, name)


class GuardTest(unittest.TestCase):
    HANDOFF_PATH = ROOT / 'scripts/posta_supervisor_owner_ses_handoff.py'

    def calls(self, tree):
        found = []

        class Walker(ast.NodeVisitor):
            stack = []

            def visit_ClassDef(self, node):
                self.stack.append(node.name)
                self.generic_visit(node)
                self.stack.pop()

            def visit_FunctionDef(self, node):
                self.stack.append(node.name)
                self.generic_visit(node)
                self.stack.pop()

            def visit_Call(self, node):
                found.append(('.'.join(self.stack), node))
                self.generic_visit(node)
        Walker().visit(tree)
        return found

    VETO_PATH = ROOT / 'scripts/posta_supervisor_owner_ses_veto.py'
    GUARD = load('custody_test_read_guard', 'tests/owner_ses_read_guard.py')
    STAGE = "        self._held = [end, control, material]\n"
    TAKE = "        writer, self._writer = self._writer, None\n        self.state = 'taken'\n"

    def test_no_receive_on_the_writer_end_anywhere_in_the_supervisor_modules(self):
        # An allow-list of exact (function, receiver, attribute) read sites, not a name filter.
        self.assertEqual(self.GUARD.violations(self.VETO_PATH.read_text(), 'veto'), [])
        self.assertEqual(self.GUARD.violations(self.HANDOFF_PATH.read_text(), 'handoff'), [])

    def test_the_read_guard_catches_every_known_bypass(self):
        veto, handoff = self.VETO_PATH.read_text(), self.HANDOFF_PATH.read_text()
        stage, take = self.STAGE, self.TAKE
        mutants = (
            ('veto os.read on the end', 'veto', stage, stage + "        os.read(end.fileno(), 1)\n"),
            ('handoff os.read on the writer', 'handoff', take, "        os.read(self._writer.fileno(), 1)\n" + take),
            ('veto peer_channel alias', 'veto', stage, stage + "        peer_channel = end\n        peer_channel.recv(1)\n"),
            ('handoff peer_channel alias', 'handoff', take,
             "        peer_channel = self._writer\n        peer_channel.recv(1)\n" + take),
            ('veto socket(fileno=control)', 'veto', stage, stage + "        socket.socket(fileno=control).recv(1)\n"),
            ('handoff socket(fileno=writer)', 'handoff', take,
             "        socket.socket(fileno=self._writer.fileno()).recv(1)\n" + take),
            ('handoff self.channel alias', 'handoff', take,
             "        self.channel = self._writer\n        self.channel.recvmsg(1)\n" + take),
            ('veto recv_fds', 'veto', stage, stage + "        socket.recv_fds(end, 1, 1)\n"),
            ('veto fromfd', 'veto', stage, stage + "        socket.fromfd(control, 1, 1).recv(1)\n"),
            ('veto read through a bound method', 'veto', stage, stage + "        reader = end.recv\n"),
            ('veto getattr', 'veto', stage, stage + "        getattr(end, 'rec' + 'v')(1)\n"),
            ('handoff recv on a new name', 'handoff', take, "        other = self._writer\n        other.recv(1)\n" + take),
            ('veto walrus rebinding', 'veto', stage, stage + "        (peer_channel := end).recv(1)\n"),
            ('veto computed callee', 'veto', stage, stage + "        (lambda: None)()\n"),
            ('veto control attribute alias', 'veto', stage, stage + "        self.owner._active.control = end\n"),
            # QA2 P2-2: the 14 bypasses of the previous guard, then its controls.
            ('qa veto from os import read', 'veto', stage,
             stage + "        from os import read as r\n        r(end.fileno(), 1)\n"),
            ('qa veto from socket import recv_fds', 'veto', stage,
             stage + "        from socket import recv_fds as rf\n        rf(end, 1, 1)\n"),
            ('qa veto os.splice', 'veto', stage,
             stage + "        rd, wr = os.pipe()\n        os.splice(end.fileno(), wr, 1)\n"),
            ('qa veto stored __getattribute__', 'veto', stage,
             stage + "        r = end.__getattribute__('re' + 'cv')\n        r(1)\n"),
            ('qa veto class __dict__ lookup', 'veto', stage,
             stage + "        f = socket.socket.__dict__['re' + 'cv']\n        f(end, 1)\n"),
            ('qa veto operator.methodcaller', 'veto', stage,
             stage + "        import operator\n        m = operator.methodcaller('re' + 'cv', 1)\n        m(end)\n"),
            ('qa veto builtins.getattr', 'veto', stage,
             stage + "        import builtins\n        g = builtins.getattr(end, 're' + 'cv')\n        g(1)\n"),
            ('qa veto asyncio sock_recv', 'veto', stage,
             stage + "        import asyncio\n        loop = asyncio.new_event_loop()\n"
                     "        loop.run_until_complete(loop.sock_recv(end, 1))\n"),
            ('qa veto _serve with the end', 'veto', stage, stage + "        self._serve(end)\n"),
            ('qa veto fake attempt into pump', 'veto', stage,
             stage + "        import types\n"
                     "        self.owner._active = types.SimpleNamespace(control=end, eof=False)\n"
                     "        self.owner.pump(self.owner._active)\n"),
            ('qa handoff setattr self.channel', 'handoff', take,
             "        setattr(self, 'chan' + 'nel', self._writer)\n        self._recv()\n" + take),
            ('qa handoff self.__dict__ channel', 'handoff', take,
             "        self.__dict__['channel'] = self._writer\n        self._recv()\n" + take),
            ('qa handoff __dict__.update channel', 'handoff', take,
             "        self.__dict__.update(channel=self._writer)\n        self._recv()\n" + take),
            ('qa handoff from os import read', 'handoff', take,
             "        from os import read as r\n        r(self._writer.fileno(), 1)\n" + take),
            ('qa control functools.partial', 'veto', stage,
             stage + "        import functools\n        p = functools.partial(socket.socket.recv, end)\n        p(1)\n"),
            ('qa control unbound socket.socket.recv', 'veto', stage, stage + "        socket.socket.recv(end, 1)\n"),
            ('qa control makefile', 'veto', stage, stage + "        end.makefile('rb').read(1)\n"),
            ('qa control os.pread', 'veto', stage, stage + "        os.pread(end.fileno(), 1, 0)\n"),
            ('qa control type(end).recv', 'veto', stage, stage + "        type(end).recv(end, 1)\n"),
            ('qa control recvfrom alias', 'veto', stage, stage + "        r = end.recvfrom\n        r(1)\n"),
            ('pump called from a new site', 'veto', stage, stage + "        self.owner.pump(attempt)\n"),
            ('VetoOwner built from a new site', 'veto', stage, stage + "        VetoOwner(channel=end)\n"),
            ('_active stored at a new site', 'veto', stage, stage + "        self.owner._active = None\n"))
        for name, kind, old, new in mutants:
            with self.subTest(mutant=name):
                source = {'veto': veto, 'handoff': handoff}[kind]
                self.assertEqual(source.count(old), 1)
                self.assertNotEqual(self.GUARD.violations(source.replace(old, new), kind), [])

    def test_every_guard_rule_rejects_its_own_snippet(self):
        # Each rule on its own (several mutants above are also caught by the import rule).
        snippets = {
            'from-import': 'from os import read\n',
            'import alias': 'import os as o\n',
            'unlisted import': 'import ctypes\n',
            'nested import': 'import os\ndef f():\n    import os\n',
            'class-body import': 'import os\nclass C:\n    import os\n',
            'recv substring': 'def f(x):\n    return x.sock_recv_into\n',
            'splice': 'import os\ndef f(x):\n    return os.splice\n',
            'copy_file_range': 'def f(x):\n    return x.copy_file_range\n',
            'setattr': 'def f(x):\n    setattr(x, "a", 1)\n',
            'delattr': 'def f(x):\n    delattr(x, "a")\n',
            'getattr non-literal': 'def f(x, n):\n    return getattr(x, n)\n',
            'getattr recv literal': 'def f(x):\n    return getattr(x, "recv")\n',
            'getattr dunder literal': 'def f(x):\n    return getattr(x, "__dict__")\n',
            'getattr stored': 'g = getattr\n',
            '__dict__': 'def f(x):\n    return x.__dict__\n',
            '__getattribute__': 'def f(x):\n    return x.__getattribute__\n',
            '__class__': 'def f(x):\n    return x.__class__\n',
            'methodcaller': 'def f(x):\n    return x.methodcaller\n',
            'attrgetter': 'def f(x):\n    return x.attrgetter\n',
            'builtins attribute': 'def f(x):\n    return x.builtins\n',
            '__builtins__': 'def f():\n    return __builtins__\n',
            'globals': 'def f():\n    return globals()\n',
            'vars': 'def f(x):\n    return vars(x)\n',
            'eval': 'def f():\n    return eval("1")\n',
            'exec': 'def f():\n    exec("1")\n',
            'compile': 'def f():\n    return compile("1", "", "eval")\n',
            'sys.modules': 'import sys\ndef f():\n    return sys.modules\n',
            '_serve elsewhere': 'def f(self, x):\n    self._serve(x)\n',
            '_serve as a value': 'def f(self):\n    return self._serve\n',
            'pump elsewhere': 'def f(self, x):\n    self.pump(x)\n',
            'VetoOwner elsewhere': 'def f():\n    return VetoOwner(channel=None)\n',
            '_active store': 'def f(self, x):\n    self.owner._active = x\n',
            '_active delete': 'def f(self):\n    del self._active\n',
            # QA3: reads that never name a read method, and a `match` capture that rebinds a name
            'SocketIO wrapper': 'import socket\ndef f(x):\n    return socket.SocketIO(x, "rb")\n',
            'dup2 onto stdin': 'import os\ndef f(x):\n    os.dup2(x, 0)\n',
            'set_inheritable': 'import os\ndef f(x):\n    os.set_inheritable(x, True)\n',
            'os.system': 'import os\ndef f():\n    os.system("true")\n',
            'os.popen': 'import os\ndef f():\n    return os.popen("true")\n',
            'posix_spawn': 'import os\ndef f():\n    return os.posix_spawn\n',
            'fork': 'import os\ndef f():\n    return os.fork()\n',
            'execv': 'import os\ndef f():\n    os.execv("/bin/true", [])\n',
            'spawnv': 'import os\ndef f():\n    return os.spawnv\n',
            'input': 'def f():\n    return input()\n',
            'match capture': 'def f(self):\n    match self._held[0]:\n        case peer_channel:\n            return peer_channel\n'}
        for name, source in snippets.items():
            for kind in ('veto', 'handoff'):
                with self.subTest(rule=name, kind=kind):
                    self.assertNotEqual(self.GUARD.violations(source, kind), [])

    def test_the_real_modules_pass_and_the_names_in_the_policy_exist(self):
        # The allow-list is derived from the code: a stale entry (renamed function) must fail loudly.
        for kind, path in (('veto', self.VETO_PATH), ('handoff', self.HANDOFF_PATH)):
            text = path.read_text()
            self.assertEqual(self.GUARD.violations(text, kind), [])
            names = {node.name for node in ast.walk(ast.parse(text))
                     if isinstance(node, (ast.FunctionDef, ast.ClassDef))}
            policy = self.GUARD.POLICY[kind]
            for entry in policy['sites'] | policy['reads'] | policy['binds'] | policy['attribute_binds']:
                owner = entry[1] if entry[0] in ('call', 'ref') else entry[0]
                for part in filter(None, owner.split('.')):
                    self.assertIn(part, names, (kind, entry))

    def test_the_writer_broker_never_opens_a_path_and_the_receiver_never_uses_subprocess(self):
        veto = ast.parse((ROOT / 'scripts/posta_supervisor_owner_ses_veto.py').read_text())
        for owner, call in self.calls(veto):
            if owner.startswith('WriterBroker'):
                name = ast.unparse(call.func)
                self.assertNotIn(name, ('os.open', 'open', 'io.open', 'os.fdopen', 'os.popen', 'os.system'), owner)
        source = self.HANDOFF_PATH.read_text()
        tree = ast.parse(source)
        imports = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imports |= {alias.name.split('.')[0] for alias in node.names}
            elif isinstance(node, ast.ImportFrom):
                imports.add((node.module or '').split('.')[0])
        self.assertEqual(imports - {'array', 'json', 'os', 'secrets', 'socket', 'stat', 'struct', 'time'}, set())
        self.assertNotIn('systemctl', ast.unparse(ast.Module(body=tree.body[1:], type_ignores=[])))

    def test_only_the_documented_sockets_are_named(self):
        for path in ('scripts/posta_supervisor_owner_ses_handoff.py', 'scripts/posta-owner-ses-writer-openat.py',
                     'scripts/posta_owner_ses_handoff_pair.py'):
            text = (ROOT / path).read_text()
            for family in ('AF_INET', 'AF_INET6', 'SOCK_DGRAM', 'SOCK_RAW'):
                self.assertNotIn(family, text, (path, family))
            self.assertNotIn('AF_UNIX', text.replace('socket.AF_UNIX', ''), path)


@unittest.skipUnless(LINUX and HARNESS.exists(), 'Linux real-process custody harness')
class LinuxCustodyTest(unittest.TestCase):
    """tests/linux/owner_ses_custody.py. Needs `unshare -n` (root) or `unshare -Urn`, and pidfd_getfd."""

    @classmethod
    def setUpClass(cls):
        probe = subprocess.run([sys.executable, '-I', '-B', str(HARNESS), 'probe'], capture_output=True)
        if probe.returncode != 0:
            raise unittest.SkipTest('needs a new network namespace (Docker: --cap-add SYS_ADMIN)')
        child = subprocess.Popen([sys.executable, '-c', 'import sys; sys.stdin.read()'], stdin=subprocess.PIPE)
        try:
            VERIFIER.OwnerSesWriterReleaseVerifier._duplicate(child.pid, 0)
        except (RuntimeError, OSError):
            raise unittest.SkipTest('needs pidfd_getfd (Docker: --cap-add SYS_PTRACE)')
        finally:
            child.stdin.close()
            child.wait(5)
        cls.expected = json.loads(subprocess.run([sys.executable, '-I', '-B', str(HARNESS), 'expected'],
                                                 capture_output=True, text=True, check=True).stdout)

    def run_scenario(self, name):
        with tempfile.TemporaryDirectory() as directory:
            run = subprocess.run([sys.executable, '-I', '-B', str(HARNESS), 'run', name], cwd=directory,
                                 capture_output=True, text=True, timeout=180,
                                 env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/bin'})
            self.assertEqual(run.returncode, 0, run.stderr[-4000:] + run.stdout[-2000:])
            return json.loads(run.stdout.strip().splitlines()[-1])

    def test_every_scenario(self):
        for name, want in self.expected.items():
            with self.subTest(name=name):
                self.assertEqual(self.run_scenario(name), {'scenario': name, **want})


if __name__ == '__main__':
    unittest.main()
