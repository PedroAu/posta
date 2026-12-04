"""Local prototype peers: supervisor credential is not authority or grant."""
import importlib.util
import json
import os
from pathlib import Path
import select
import socket
import struct
import subprocess
import sys
import threading
import time
import unittest
from unittest import mock
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
UCRED = struct.Struct('3i')


def load(path):
    spec = importlib.util.spec_from_file_location('closed_peer_test_module', ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ClosedPeerCodecTest(unittest.TestCase):
    def test_exact_framing_vectors_and_no_grants(self):
        for path, role in [('scripts/posta-spool-authority-unix-peer.py', 'spoolAuthority'),
                           ('scripts/posta-spool-witness-observe-peer.py', 'spoolWitness')]:
            module = load(path)
            request = {'protocol': 'POSTA_SPOOL_CLOSED_PEER_V1', 'op': 'probe',
                       'role': role, 'nonce': '0123456789abcdef0123456789abcdef'}
            raw = module.encode(request)
            self.assertEqual(struct.unpack('!H', raw[:2])[0], len(raw) - 2)
            self.assertEqual(json.loads(raw[2:]), request)
            self.assertNotIn(b'grant', raw)
            self.assertNotIn(b'scopeId', raw)
            if role == 'spoolAuthority':
                self.assertEqual(raw[:2], bytes.fromhex('007a'))


@unittest.skipUnless(sys.platform == 'linux' and os.geteuid() == 0, 'requires isolated Linux root supervisor fixture')
class ClosedPeerProcessTest(unittest.TestCase):
    def launch_peer(self, path, role, env_role, fd, retain_for_fault=False):
        # Root test process creates socketpair as synthetic supervisor. A
        # separate unprivileged launcher starts the helper and remains its PPID.
        parent, child = socket.socketpair()
        parent.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        child.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        parent.settimeout(5)
        retained = child.dup() if retain_for_fault else None
        os.dup2(child.fileno(), fd, inheritable=True)
        code = ('import subprocess,sys; '
                'p=subprocess.Popen([sys.executable,"-I","-B",sys.argv[1]],pass_fds=(int(sys.argv[2]),),'
                'env={"NODE_ENV":"production","POSTA_PROCESS_ROLE":sys.argv[3]}); '
                'print(p.pid,flush=True); sys.exit(p.wait())')
        def drop():
            os.setgroups([])
            os.setgid(1000)
            os.setuid(1000)
        launcher = subprocess.Popen([sys.executable, '-c', code, str(ROOT / path), str(fd), env_role],
                                    pass_fds=(fd,), stdout=subprocess.PIPE, text=True, preexec_fn=drop)
        os.close(fd)
        child.close()
        helper_pid = int(launcher.stdout.readline().strip())
        self.assertNotEqual(helper_pid, launcher.pid)
        result = (parent, launcher, helper_pid, load(path))
        return (*result, retained) if retain_for_fault else result

    def finish_peer(self, parent, launcher):
        parent.close()
        if launcher.poll() is None:
            launcher.kill()
            launcher.wait(timeout=5)
        launcher.stdout.close()

    def test_rejected_ancillary_rights_are_closed_by_supervisor(self):
        for path in ('scripts/posta_supervisor_spool_closed_pair.py',
                     'scripts/posta_supervisor_spool_closed_monitor.py'):
            with self.subTest(path=path):
                module = load(path)
                receiver, sender = socket.socketpair()
                receiver.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
                read_fd, write_fd = os.pipe()
                try:
                    before = set(os.listdir('/proc/self/fd'))
                    sender.sendmsg([b'x'], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, struct.pack('i', read_fd))])
                    _, ancillary, _, _ = receiver.recvmsg(8, socket.CMSG_SPACE(UCRED.size) + socket.CMSG_SPACE(64 * 4), socket.MSG_CMSG_CLOEXEC)
                    self.assertTrue(any(item[1] == socket.SCM_RIGHTS for item in ancillary))
                    module._close_received_rights(ancillary)
                    self.assertEqual(set(os.listdir('/proc/self/fd')), before)
                finally:
                    os.close(read_fd)
                    os.close(write_fd)
                    receiver.close()
                    sender.close()

    @unittest.skipUnless(os.environ.get('POSTA_V5_ISOLATED_FIXTURE') == '1', 'requires disposable isolated /run')
    def test_bootstrap_acquire_ack_with_synthetic_process_verifier(self):
        broker_module = load('scripts/posta_supervisor_spool_closed_pair.py')
        decoder = load('scripts/posta_spool_closed_pair_peer.py')
        os.mkdir('/run/posta-supervisor', 0o755)
        stop = threading.Event()
        bootstrap = SimpleNamespace(identity=lambda: ('boot', 'invocation'))
        pin = SimpleNamespace(check=lambda: True)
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
                return (os.getpid(), 'invocation')
            @staticmethod
            def _identity(info):
                return (info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode)
        with mock.patch('grp.getgrnam', return_value=SimpleNamespace(gr_gid=0)):
            try:
                broker = broker_module.SupervisorSpoolClosedPair(bootstrap=bootstrap, profile=profile,
                    generation='synthetic', before=bootstrap.identity(), pin=pin, stop=stop)
                # This deliberately tests transport only, without a real unit,
                # cgroup, five-process verifier, or production release.
                broker._owner = lambda peer: peer
                def run():
                    try:
                        end = time.monotonic() + 5
                        while not broker.acked and time.monotonic() < end:
                            broker.poll()
                            time.sleep(0.001)
                    except BaseException as error:
                        errors.append(error)
                thread = threading.Thread(target=run)
                thread.start()
                descriptors = list(decoder.acquire_spool_closed_pair(Base()))
                thread.join(5)
                self.assertFalse(thread.is_alive())
                self.assertEqual(errors, [])
                self.assertTrue(broker.acked)
                self.assertEqual(len(descriptors), 4)
                self.assertTrue(all(fd >= 64 for fd in descriptors))
                self.assertEqual([os.fstat(fd).st_ino for fd in descriptors], [identity[1] for identity in broker.identities])
                b29, b30 = broker.endpoints[1], broker.endpoints[3]
                profile.spool_closed_pair = broker
                profile.spool_closed_verifier = SimpleNamespace(closed_pair=broker, verify_bootstrap_topology=lambda pair:
                    pair is broker and broker._resolve_receipt(profile.spool_closed_verifier).phase in ('created', 'b_closed'))
                channels = broker.take_supervisor_channels()
                try:
                    self.assertEqual(set(channels), {'spoolAuthority', 'spoolWitness'})
                    self.assertEqual((b29.fileno(), b30.fileno()), (-1, -1))
                    verifier = profile.spool_closed_verifier
                    monitor = object()
                    with self.assertRaises(RuntimeError):
                        broker._consume_monitor_receipt(verifier, channels, 'other-generation', monitor)
                    with self.assertRaises(RuntimeError):
                        broker._consume_monitor_receipt(verifier, dict(channels) | {'spoolAuthority': channels['spoolWitness']}, 'synthetic', monitor)
                    broker._consume_monitor_receipt(verifier, channels, 'synthetic', monitor)
                    broker._check_monitor_receipt(verifier, 'synthetic', monitor)
                    with self.assertRaises(RuntimeError):
                        broker._check_monitor_receipt(verifier, 'synthetic', object())
                    with self.assertRaises(RuntimeError):
                        broker._consume_monitor_receipt(verifier, channels, 'synthetic', monitor)
                    broker.close()
                    with self.assertRaises(RuntimeError):
                        broker._check_monitor_receipt(verifier, 'synthetic', monitor)
                finally:
                    for channel in channels.values(): channel.close()
            finally:
                stop.set()
                for fd in descriptors: os.close(fd)
                if broker is not None: broker.close()
                try: os.unlink('/run/posta-supervisor/spool-closed-pair.sock')
                except FileNotFoundError: pass
                os.rmdir('/run/posta-supervisor')

    def test_accepted_waits_for_terminal_close_and_rejects_extra_rights(self):
        module = load('scripts/posta_spool_closed_pair_peer.py')
        frame = json.dumps({'protocol': module.PROTOCOL, 'op': 'accepted', 'requestId': 'a' * 32}, sort_keys=True, separators=(',', ':')).encode() + b'\n'
        for variant in ('delayed-close', 'duplicate', 'rights'):
            with self.subTest(variant=variant):
                receiver, sender = socket.socketpair()
                receiver.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
                receiver.settimeout(2)
                errors = []
                def receive():
                    try:
                        module.receive_accepted(receiver, request_id='a' * 32, supervisor=(os.getpid(), 0, 0))
                    except BaseException as error:
                        errors.append(error)
                worker = threading.Thread(target=receive)
                worker.start()
                read_fd = write_fd = None
                try:
                    anc = []
                    if variant == 'rights':
                        read_fd, write_fd = os.pipe()
                        anc = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, struct.pack('i', read_fd))]
                    sender.sendmsg([frame + (frame if variant == 'duplicate' else b'')], anc)
                    if variant == 'delayed-close':
                        time.sleep(0.05)
                        self.assertTrue(worker.is_alive())
                    sender.close()
                    worker.join(2)
                    self.assertFalse(worker.is_alive())
                    self.assertEqual(bool(errors), variant != 'delayed-close')
                finally:
                    if read_fd is not None: os.close(read_fd)
                    if write_fd is not None: os.close(write_fd)
                    receiver.close()
                    sender.close()

    def test_broker_never_hands_off_when_topology_verification_fails(self):
        module = load('scripts/posta_supervisor_spool_closed_pair.py')
        broker = module.SupervisorSpoolClosedPair.__new__(module.SupervisorSpoolClosedPair)
        broker.endpoints = [item for _ in range(2) for item in socket.socketpair()]
        originals = list(broker.endpoints)
        broker.closed = False
        broker.acked = True
        broker.control = broker.listener = None
        broker.pidfd = os.pidfd_open(os.getpid(), 0)
        broker.owner = ('synthetic',)
        broker.identities = tuple((os.fstat(s.fileno()).st_dev, os.fstat(s.fileno()).st_ino) for s in originals)
        broker.generation = 'synthetic'
        broker._fresh = lambda: None
        broker._receipt = module._OriginalPairReceipt(broker.owner, broker.generation, broker.endpoints, broker.identities)
        for endpoint in broker.endpoints:
            endpoint.setblocking(False)
            endpoint.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        broker.profile = SimpleNamespace(spool_closed_pair=broker, spool_closed_verifier=SimpleNamespace(
            closed_pair=broker, verify_bootstrap_topology=lambda *_args: False))
        with self.assertRaises(RuntimeError):
            broker.take_supervisor_channels()
        self.assertTrue(broker.closed)
        self.assertTrue(all(item.fileno() == -1 for item in originals))

    def test_broker_offer_decoder_uses_four_ordered_endpoints(self):
        broker_module = load('scripts/posta_supervisor_spool_closed_pair.py')
        decoder = load('scripts/posta_spool_closed_pair_peer.py')
        server, client = socket.socketpair()
        server.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        client.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        broker = broker_module.SupervisorSpoolClosedPair.__new__(broker_module.SupervisorSpoolClosedPair)
        broker.control = server
        broker.request_id = 'a' * 32
        broker.owner, broker.generation = ('synthetic',), 'synthetic'
        broker._check_owner = lambda: None  # Synthetic owner, not a process verifier.
        broker.endpoints = []
        broker.offered = False
        received = []
        try:
            broker._offer()
            received = decoder.receive_offer(client, request_id=broker.request_id, supervisor=(os.getpid(), 0, 0))
            self.assertTrue(broker.offered)
            self.assertEqual([os.fstat(fd).st_ino for fd in received], [item.fileno() >= 0 and os.fstat(item.fileno()).st_ino for item in broker.endpoints])
            self.assertEqual(len(set(broker.identities)), 4)
        finally:
            for fd in received: os.close(fd)
            for endpoint in broker.endpoints: endpoint.close()
            client.close()
            server.close()

    def test_offer_decoder_requires_exact_rights_and_closes_rejected_fds(self):
        module = load('scripts/posta_spool_closed_pair_peer.py')
        for count in (3, 4, 5):
            with self.subTest(count=count):
                receiver, sender = socket.socketpair()
                receiver.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
                endpoints = [item for _ in range(3) for item in socket.socketpair(type=socket.SOCK_STREAM | socket.SOCK_NONBLOCK)]
                try:
                    before = set(os.listdir('/proc/self/fd'))
                    raw = json.dumps({'protocol': module.PROTOCOL, 'op': 'offer', 'requestId': 'a' * 32}, sort_keys=True, separators=(',', ':')).encode() + b'\n'
                    sender.sendmsg([raw], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, struct.pack(f'{count}i', *(item.fileno() for item in endpoints[:count])))])
                    if count == 4:
                        received = module.receive_offer(receiver, request_id='a' * 32, supervisor=(os.getpid(), 0, 0))
                        self.assertEqual(len(received), 4)
                        for fd in received: os.close(fd)
                    else:
                        with self.assertRaises(RuntimeError):
                            module.receive_offer(receiver, request_id='a' * 32, supervisor=(os.getpid(), 0, 0))
                    self.assertEqual(set(os.listdir('/proc/self/fd')), before)
                finally:
                    for endpoint in endpoints: endpoint.close()
                    sender.close()
                    receiver.close()

    def test_peer_emits_nothing_without_a_supervisor_probe(self):
        parent, launcher, _, _ = self.launch_peer(
            'scripts/posta-spool-authority-unix-peer.py', 'spoolAuthority',
            'intake-coordinator-spool-authority-channel', 29)
        try:
            self.assertEqual(select.select([parent], [], [], 0.1)[0], [])
        finally:
            self.finish_peer(parent, launcher)

    def test_monitor_rejects_cross_generation_and_revokes_when_pair_closes(self):
        pair_module = load('scripts/posta_supervisor_spool_closed_pair.py')
        monitor_module = load('scripts/posta_supervisor_spool_closed_monitor.py')
        for variant in ('generation', 'pair-closed'):
            with self.subTest(variant=variant):
                pair = pair_module.SupervisorSpoolClosedPair.__new__(pair_module.SupervisorSpoolClosedPair)
                endpoints = [item for _ in range(2) for item in socket.socketpair()]
                for endpoint in endpoints:
                    endpoint.setblocking(False)
                    endpoint.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
                pair.closed, pair.owner, pair.generation = False, ('synthetic',), 'generation'
                pair.control = pair.listener = pair.pidfd = None
                identities = tuple((os.fstat(s.fileno()).st_dev, os.fstat(s.fileno()).st_ino) for s in endpoints)
                pair._receipt = pair_module._OriginalPairReceipt(pair.owner, pair.generation, endpoints, identities)
                endpoints[1].close(); endpoints[3].close()
                pair._receipt.phase = 'handoff'
                pair.endpoints = []
                def fresh():
                    if pair.closed: raise RuntimeError('pair closed')
                pair._fresh = fresh
                verifier = SimpleNamespace(closed_pair=pair, closed_generation='generation',
                    verified_spool_peers=lambda: {'spoolAuthority': (42, 1000, 1000), 'spoolWitness': (43, 1000, 1000)})
                profile = SimpleNamespace(spool_closed_pair=pair, spool_closed_verifier=verifier)
                pair.profile = profile
                channels = {'spoolAuthority': endpoints[0], 'spoolWitness': endpoints[2]}
                try:
                    if variant == 'generation':
                        with self.assertRaises(RuntimeError):
                            monitor_module.SpoolClosedPeerMonitor(profile=profile, pair=pair, channels=channels,
                                generation='other', stop=threading.Event())
                        self.assertTrue(all(channel.fileno() == -1 for channel in channels.values()))
                    else:
                        monitor = monitor_module.SpoolClosedPeerMonitor(profile=profile, pair=pair, channels=channels,
                            generation='generation', stop=threading.Event())
                        pair.close()
                        with self.assertRaises(RuntimeError): monitor.poll()
                        self.assertTrue(monitor.closed)
                finally:
                    pair.close()
                    for endpoint in endpoints: endpoint.close()

    def test_monitor_rejects_duplicated_endpoint_before_probe(self):
        module = load('scripts/posta_supervisor_spool_closed_monitor.py')
        parent, child = socket.socketpair()
        duplicate = parent.dup()
        try:
            pair = SimpleNamespace(_consume_monitor_receipt=lambda *_args: None, _check_monitor_receipt=lambda *_args: None)
            with self.assertRaises(RuntimeError):
                module.SpoolClosedPeerMonitor(profile=SimpleNamespace(spool_closed_verifier=object(), spool_closed_pair=pair), pair=pair,
                    channels={'spoolAuthority': parent, 'spoolWitness': duplicate},
                    generation='synthetic', stop=threading.Event())
        finally:
            parent.close()
            child.close()
            duplicate.close()

    def test_monitor_probes_both_then_revokes_on_late_idle_data(self):
        monitor_module = load('scripts/posta_supervisor_spool_closed_monitor.py')
        authority, a_launcher, a_pid, _, injected = self.launch_peer(
            'scripts/posta-spool-authority-unix-peer.py', 'spoolAuthority',
            'intake-coordinator-spool-authority-channel', 29, retain_for_fault=True)
        witness, w_launcher, w_pid, _ = self.launch_peer(
            'scripts/posta-spool-witness-observe-peer.py', 'spoolWitness',
            'intake-coordinator-spool-witness-channel', 30)
        # Synthetic verifier: exercises socket state and credentials only; it
        # is not the selected release/process verifier or a grant capability.
        verifier = SimpleNamespace(closed_generation='generation',
            verified_spool_peers=lambda: {'spoolAuthority': (a_pid, 1000, 1000), 'spoolWitness': (w_pid, 1000, 1000)})
        pair = SimpleNamespace(_consume_monitor_receipt=lambda *_args: None,
                               _check_monitor_receipt=lambda *_args: None, close=lambda: None)
        monitor = monitor_module.SpoolClosedPeerMonitor(profile=SimpleNamespace(spool_closed_verifier=verifier, spool_closed_pair=pair), pair=pair,
            channels={'spoolAuthority': authority, 'spoolWitness': witness}, generation='generation', stop=threading.Event())
        try:
            for role in ('spoolAuthority', 'spoolWitness'):
                monitor.start_probe(role)
                deadline = time.monotonic() + 5
                while monitor.pending is not None and time.monotonic() < deadline:
                    monitor.poll()
                    time.sleep(0.005)
                self.assertIsNone(monitor.pending)
                self.assertEqual(monitor.state[role], 'idle')
            self.assertTrue(monitor.assert_idle())
            # Retaining the child endpoint is deliberately forbidden in the
            # eventual release; it is held here solely to inject a late byte.
            injected.send(b'x')
            with self.assertRaises(RuntimeError): monitor.assert_idle()
            self.assertTrue(monitor.closed)
            self.assertEqual(set(monitor.state.values()), {'revoked'})
        finally:
            injected.close()
            monitor.close()
            self.finish_peer(authority, a_launcher)
            self.finish_peer(witness, w_launcher)

    def test_supervisor_credentials_split_frames_and_replay_for_both_roles(self):
        for path, role, env_role, fd in [
            ('scripts/posta-spool-authority-unix-peer.py', 'spoolAuthority', 'intake-coordinator-spool-authority-channel', 29),
            ('scripts/posta-spool-witness-observe-peer.py', 'spoolWitness', 'intake-coordinator-spool-witness-channel', 30)]:
            with self.subTest(role=role):
                parent, launcher, helper_pid, module = self.launch_peer(path, role, env_role, fd)
                try:
                    data = {'protocol': 'POSTA_SPOOL_CLOSED_PEER_V1', 'op': 'probe', 'role': role, 'nonce': 'a' * 32}
                    raw = module.encode(data)
                    credential = (socket.SOL_SOCKET, socket.SCM_CREDENTIALS, UCRED.pack(os.getpid(), 0, 0))
                    chunks = (raw[:3], raw[3:]) if role == 'spoolWitness' else (raw,)
                    for chunk in chunks: parent.sendmsg([chunk], [credential])
                    message, ancillary, flags, _ = parent.recvmsg(256, socket.CMSG_SPACE(UCRED.size))
                    self.assertFalse(flags & socket.MSG_CTRUNC)
                    self.assertEqual(len(ancillary), 1)
                    self.assertEqual(UCRED.unpack(ancillary[0][2]), (helper_pid, 1000, 1000))
                    self.assertEqual(json.loads(message[2:]), dict(data, op='observed'))
                    parent.sendmsg([raw], [credential])
                    self.assertNotEqual(launcher.wait(timeout=5), 0)
                finally:
                    self.finish_peer(parent, launcher)

    def test_wrong_sender_pid_and_extra_ancillary_or_frames_fail(self):
        path = 'scripts/posta-spool-authority-unix-peer.py'
        for malformed in ('other-pid', 'node-credentials', 'duplicate', 'rights', 'wrong-role', 'oversize'):
            with self.subTest(malformed=malformed):
                parent, launcher, _, module = self.launch_peer(path, 'spoolAuthority', 'intake-coordinator-spool-authority-channel', 29)
                read_fd = write_fd = None
                try:
                    request = {'protocol': 'POSTA_SPOOL_CLOSED_PEER_V1', 'op': 'probe', 'role': 'spoolAuthority', 'nonce': 'b' * 32}
                    frame = module.encode(request)
                    payload = (frame + frame if malformed == 'duplicate' else
                               module.encode(dict(request, role='spoolWitness')) if malformed == 'wrong-role' else
                               b'\x00\xff' if malformed == 'oversize' else frame)
                    if malformed in ('other-pid', 'node-credentials'):
                        sender = os.fork()
                        if sender == 0:
                            try:
                                if malformed == 'node-credentials':
                                    os.setgroups([])
                                    os.setgid(1000)
                                    os.setuid(1000)
                                cred = UCRED.pack(os.getpid(), os.getuid(), os.getgid())
                                parent.sendmsg([payload], [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, cred)])
                                os._exit(0)
                            except BaseException:
                                os._exit(1)
                        _, status = os.waitpid(sender, 0)
                        self.assertEqual(os.WEXITSTATUS(status), 0)
                    else:
                        ancillary = [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, UCRED.pack(os.getpid(), 0, 0))]
                        if malformed == 'rights':
                            read_fd, write_fd = os.pipe()
                            ancillary.append((socket.SOL_SOCKET, socket.SCM_RIGHTS, struct.pack('i', read_fd)))
                        parent.sendmsg([payload], ancillary)
                    self.assertNotEqual(launcher.wait(timeout=5), 0)
                    try: response = parent.recv(256)
                    except ConnectionResetError: response = b''
                    self.assertEqual(response, b'')
                finally:
                    if read_fd is not None: os.close(read_fd)
                    if write_fd is not None: os.close(write_fd)
                    self.finish_peer(parent, launcher)


if __name__ == '__main__':
    unittest.main()
