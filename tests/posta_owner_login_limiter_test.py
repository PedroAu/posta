"""Exercise the login limiter with private Unix socketpairs and temporary SQLite."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
import socket
import sqlite3
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from scripts import posta_owner_login_limiter as limiter


PROTOCOL = b'POSTA_LOGIN_LIMIT_V1'
NONCE = b'c' * 32
DIGEST = b'a' * 64
NOW = 1_800_000_000_000
WINDOW_MS = 900_000


def request(digest=DIGEST):
    return b' '.join((PROTOCOL, NONCE, digest)) + b'\n'


def response(client):
    with client.makefile('rb') as stream:
        protocol, nonce, hits, reset = stream.readline(128).rstrip(b'\n').split(b' ')
    if protocol != PROTOCOL or nonce != NONCE:
        raise AssertionError('response frame mismatch')
    return int(hits), int(reset)


class OwnerLoginLimiterTests(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / 'login-attempts.sqlite'

    def hit(self, digest=DIGEST):
        client, server = socket.socketpair()
        with client, server:
            client.settimeout(2)
            client.sendall(request(digest))
            limiter.serve_once(server, self.path)
            self.assertIsNone(server.gettimeout())
            return response(client)

    def hit_in_new_process(self):
        client, server = socket.socketpair()
        with client, server:
            client.settimeout(4)
            with subprocess.Popen((sys.executable, '-B', '-c',
                'import socket,sys\n'
                'from scripts.posta_owner_login_limiter import serve_once\n'
                'with socket.socket(fileno=int(sys.argv[1])) as channel:\n'
                '    serve_once(channel, sys.argv[2])\n', str(server.fileno()), str(self.path)),
                pass_fds=(server.fileno(),)) as worker:
                try:
                    server.close()
                    client.sendall(request())
                    result = response(client)
                    self.assertEqual(worker.wait(timeout=4), 0)
                    return result
                finally:
                    if worker.poll() is None:
                        worker.kill()

    def assertRefused(self, frame):
        client, server = socket.socketpair()
        with client, server:
            if frame is not None:
                client.sendall(frame)
            with self.assertRaisesRegex(RuntimeError, '^owner login limiter unavailable$'):
                limiter.serve_once(server, self.path)
            client.setblocking(False)
            with self.assertRaises(BlockingIOError):
                client.recv(128)

    def test_limit_and_reset_time_survive_two_distinct_worker_restarts(self):
        limiter.provision(self.path)
        observed = [self.hit() for _ in range(29)]
        reset = observed[0][1]
        self.assertEqual(observed, [(i, reset) for i in range(1, 30)])
        self.assertEqual(self.hit_in_new_process(), (30, reset))
        self.assertEqual(self.hit_in_new_process(), (31, reset))
        self.assertEqual(self.hit(), (31, reset))

    def test_concurrent_attempts_are_serialized_without_exceeding_the_budget(self):
        with patch.object(limiter, '_clock_ms', return_value=NOW):
            limiter.provision(self.path)
            with ThreadPoolExecutor(max_workers=12) as workers:
                observed = list(workers.map(lambda _index: self.hit(), range(40)))
        self.assertEqual(sorted(hits for hits, _reset in observed), list(range(1, 31)) + [31] * 10)
        self.assertEqual({reset for _hits, reset in observed}, {NOW + WINDOW_MS})

    def test_windows_are_independent_expire_at_the_boundary_and_refuse_clock_regression(self):
        first_reset = NOW + WINDOW_MS
        other_ip = b'b' * 64
        with patch.object(limiter, '_clock_ms', return_value=NOW) as clock:
            limiter.provision(self.path)
            self.assertEqual(self.hit(), (1, first_reset))
            clock.return_value = NOW + 60_000
            self.assertEqual(self.hit(other_ip), (1, first_reset + 60_000))
            self.assertEqual(self.hit(), (2, first_reset))
            clock.return_value = NOW + 59_999
            self.assertRefused(request())
            clock.return_value = first_reset
            self.assertEqual(self.hit(), (1, first_reset + WINDOW_MS))
            self.assertEqual(self.hit(other_ip), (2, first_reset + 60_000))
            clock.return_value += 60_000
            self.assertEqual(self.hit(), (2, first_reset + WINDOW_MS))
        with closing(sqlite3.connect(self.path)) as database:
            rows = database.execute('SELECT digest FROM attempts').fetchall()
        self.assertEqual(rows, [(bytes.fromhex(DIGEST.decode('ascii')), )])

    def test_malformed_incomplete_and_overlapping_frames_do_not_count(self):
        limiter.provision(self.path)
        for frame in (request(b'B' * 64), request() + b'extra', request() * 2, b'wake\n'):
            with self.subTest(frame=frame):
                self.assertRefused(frame)
        with patch.object(limiter, '_IO_SECONDS', 0.02):
            self.assertRefused(request()[:-1])
        self.assertEqual(self.hit()[0], 1)

    def test_failed_reply_keeps_the_committed_attempt(self):
        limiter.provision(self.path)
        client, server = socket.socketpair()
        with client, server:
            client.sendall(request())
            client.close()
            with self.assertRaisesRegex(RuntimeError, '^owner login limiter unavailable$'):
                limiter.serve_once(server, self.path)
        self.assertEqual(self.hit()[0], 2)

    def test_explicit_provisioning_never_replaces_or_recreates_a_database(self):
        self.assertRefused(request())
        self.assertFalse(self.path.exists())
        limiter.provision(self.path)
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
        self.hit()
        with self.assertRaises(RuntimeError):
            limiter.provision(self.path)
        self.assertEqual(self.hit()[0], 2)
        self.path.chmod(0o644)
        self.assertRefused(request())
        self.path.unlink()
        self.assertRefused(request())
        self.assertFalse(self.path.exists())

    def test_empty_and_unrelated_sqlite_files_are_refused(self):
        self.path.touch(mode=0o600)
        self.assertRefused(request())
        with closing(sqlite3.connect(self.path)) as database:
            database.execute('CREATE TABLE other (id INTEGER)')
        self.assertRefused(request())

class LoginScopeTests(TestCase):
    def setUp(self):
        from tests.posta_supervisor_owner_revision_write_test import BEGIN, IDENTITY, LIVE, LOGIN
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / 'attempts.sqlite'
        limiter.provision(self.path)
        self.identity = IDENTITY
        self.live = LIVE
        self.login = dict(BEGIN, operationId=LOGIN, action='auth.login', operationKind='auth-session')
        # V5 keeps the auth.login authority ID but declares its in-scope password check.
        self.v5 = dict(self.login, action='auth.login.v5')

    def pair(self):
        from unittest.mock import Mock
        from scripts.posta_supervisor_owner_revision import OwnerRevisionWriteNegotiation
        from tests.posta_supervisor_owner_revision_write_test import LAUNCH, RUNTIME, sample
        client, server = socket.socketpair()
        self.addCleanup(client.close)
        self.addCleanup(server.close)
        client.settimeout(2)
        clock = Mock()
        clock.sample.return_value = sample()
        owner = OwnerRevisionWriteNegotiation.for_http_login(
            self.live, clock_sampler=clock, channel=server, limit_path=self.path)
        owner.respond(LAUNCH, self.identity, self.live)
        owner.respond(RUNTIME, self.identity, self.live)
        return owner, client

    def charged(self, expected=True):
        owner, client = self.pair()
        client.sendall(request())
        self.assertIs(owner.charge_http_login(self.identity, self.live), expected)
        self.assertEqual(response(client)[0] <= 30, expected)
        return owner

    def denied(self, owner, begin):
        with self.assertRaises(RuntimeError):
            owner.respond(begin, self.identity, self.live)
        with self.assertRaises(RuntimeError):
            owner.check(self.identity, self.live)

    def test_only_one_grant_and_only_for_charged_login_on_this_pair(self):
        from tests.posta_supervisor_owner_revision_write_test import BEGIN, LOGOUT, end
        owner = self.charged()
        other, _ = self.pair()
        self.denied(other, self.login)
        self.denied(self.charged(), BEGIN)
        self.denied(self.charged(), dict(self.login, action='auth.logout', operationId=LOGOUT))
        grant = owner.respond(self.login, self.identity, self.live)
        self.assertTrue(grant['grant'])
        self.assertFalse(grant['send'])
        owner.respond(end(grant), self.identity, self.live)
        self.assertTrue(owner.check(self.identity, self.live))
        self.denied(owner, dict(self.login, requestId='c'*32))

    def test_aborted_v5_login_scope_keeps_its_charge_and_cannot_grant_again(self):
        # V5 opens the scope for its clock before a wrong password fails.
        # The abort ends this pair. The committed charge is never refunded.
        owner = self.charged()
        self.assertTrue(owner.respond(self.v5, self.identity, self.live)['grant'])
        owner.close()
        self.denied(owner, dict(self.v5, requestId='d' * 32))
        with self.assertRaises(RuntimeError):
            owner.charge_http_login(self.identity, self.live)
        with closing(sqlite3.connect(self.path)) as database:
            self.assertEqual(database.execute('SELECT hits FROM attempts').fetchall(), [(1,)])
        retry = self.charged()
        with closing(sqlite3.connect(self.path)) as database:
            self.assertEqual(database.execute('SELECT hits FROM attempts').fetchall(), [(2,)])
        self.assertTrue(retry.respond(self.v5, self.identity, self.live)['grant'])

    def test_v5_login_is_granted_only_after_a_charge_on_the_login_pair(self):
        from tests.posta_supervisor_owner_dispatch_test import session
        from tests.posta_supervisor_owner_recovery_test import BINDING, RECONCILE
        from tests.posta_supervisor_owner_revision_write_test import end
        # An ordinary normal pair never grants V5, but still grants the V4
        # login, whose password is verified before its scope opens.
        self.denied(session(), self.v5)
        self.assertTrue(session().respond(self.login, self.identity, self.live)['grant'])
        # A recovery pair accepts only its pinned reconcile action.
        self.denied(session(recovery=True), dict(RECONCILE, **dict(BINDING, action='auth.login.v5')))
        # The login pair refuses V5 before its charge and grants exactly one after it.
        self.denied(self.pair()[0], self.v5)
        owner = self.charged()
        grant = owner.respond(self.v5, self.identity, self.live)
        self.assertTrue(grant['grant'])
        self.assertEqual(grant['action'], 'auth.login.v5')
        owner.respond(end(grant), self.identity, self.live)
        self.denied(owner, dict(self.v5, requestId='c' * 32))

    def test_charged_v5_seal_recovers_like_an_earlier_auth_login_seal(self):
        from scripts.posta_supervisor_owner_binding import BoundOwnerLedgerDispatch as Bound
        from scripts.posta_supervisor_owner_dispatch import claim_owner_dispatch
        from tests.posta_supervisor_owner_dispatch_test import AUTH, AUTHORITY, HEAD, attempt
        from tests.posta_supervisor_owner_recovery_test import STEPS, V2, anchor, before, rpc, wire
        from tests.posta_supervisor_owner_revision_write_test import end
        # Seals written before lote AG record 'auth.login' for both V4 and V5.
        # The recovery grant is the same reconcile pin for either action.
        for action in ('auth.login', 'auth.login.v5'):
            with self.subTest(action=action):
                directory = TemporaryDirectory()
                self.addCleanup(directory.cleanup)
                params = (V2, Path(directory.name).resolve() / 'ledger', dict(anchor(), **AUTHORITY),
                          b'k' * 32, self.live)
                ledger = Bound.provision(*params)
                owner = self.charged()
                binding = dict(AUTH, action=action)
                grant = owner.respond(dict(self.login, action=action), self.identity, self.live)
                cap = claim_owner_dispatch(owner, self.identity, self.live, scope_id=grant['scopeId'],
                                           binding=binding, authority=AUTHORITY, predecessor=HEAD)
                gate = Bound(cap, V2, ledger)
                for step in (0, 1):
                    method, _, body, reply = attempt(step, binding)
                    self.assertTrue(gate.authorize(method, body, self.identity, self.live))
                    self.assertEqual(gate.finish(wire(reply), self.identity, self.live), wire(reply))
                seal, = ledger.path.parent.glob('.owner-*')
                self.assertIn(b'"action":"%s"' % action.encode('ascii'), seal.read_bytes())
                owner.close()
                ledger.close()
                ledger = Bound.reopen(*params)
                self.addCleanup(ledger.close)
                owner, grant, cap = before(0)
                gate = Bound(cap, V2, ledger)
                for step in range(len(STEPS)):
                    method, _, body, reply = rpc(step)
                    self.assertTrue(gate.authorize(method, body, self.identity, self.live))
                    self.assertEqual(gate.finish(wire(reply), self.identity, self.live), wire(reply))
                self.assertTrue(cap.complete)
                self.assertTrue(owner.respond(end(grant), self.identity, self.live)['ended'])
                self.assertEqual([e['method'] for e in ledger.entries if e['method'] in V2.MUTATIONS],
                                 ['reserve', 'confirm'])

    def test_failed_duplicate_or_over_limit_charge_cannot_grant(self):
        owner = self.charged()
        with self.assertRaises(RuntimeError):
            owner.charge_http_login(self.identity, self.live)
        self.denied(owner, self.login)
        for _ in range(29):
            self.charged().close()
        self.denied(self.charged(False), self.login)
        self.path.unlink()
        owner, client = self.pair()
        client.sendall(request())
        with self.assertRaises(RuntimeError):
            owner.charge_http_login(self.identity, self.live)
        self.denied(owner, self.login)
        self.assertFalse(self.path.exists())

    def test_launcher_selects_v5_only_on_the_charged_pair_and_grants_only_v5(self):
        from unittest.mock import Mock
        from scripts.posta_supervisor_owner_launcher import V4, V5, select_owner_negotiation
        from tests.posta_supervisor_owner_revision_write_test import LAUNCH, RUNTIME, end, sample
        clock = Mock()
        clock.sample.return_value = sample()
        other, server = socket.socketpair()
        self.addCleanup(other.close)
        self.addCleanup(server.close)
        # V5 on any other negotiation, or without the pinned pair, is refused.
        for args in (dict(profile=V5), dict(profile=V5, channel=server), dict(profile=V5, limit_path=self.path),
                     dict(profile=V4, channel=server, limit_path=self.path), dict(profile='owner-session-v6'),
                     dict(profile=V5, channel=object(), limit_path=self.path),
                     dict(profile=V5, channel=server, limit_path='')):
            with self.assertRaises(RuntimeError):
                select_owner_negotiation(selection=self.live, clock_sampler=clock, **args)
        owner = select_owner_negotiation(V4, self.live, clock_sampler=clock)
        owner.respond(LAUNCH, self.identity, self.live)
        owner.respond(RUNTIME, self.identity, self.live)
        self.denied(owner, self.v5)
        # The V5 pair grants V5 after a charge, never the V4 login, and no send.
        client, peer = socket.socketpair()
        self.addCleanup(client.close)
        self.addCleanup(peer.close)
        for action, ok in (('auth.login', False), ('auth.login.v5', True)):
            owner = select_owner_negotiation(V5, self.live, clock_sampler=clock, channel=peer, limit_path=self.path)
            owner.respond(LAUNCH, self.identity, self.live)
            owner.respond(RUNTIME, self.identity, self.live)
            client.sendall(request())
            self.assertTrue(owner.charge_http_login(self.identity, self.live))
            response(client)
            begin = dict(self.login, action=action)
            if not ok:
                self.denied(owner, begin)
                continue
            grant = owner.respond(begin, self.identity, self.live)
            self.assertTrue(grant['grant'])
            self.assertFalse(grant['send'])
            owner.respond(end(grant), self.identity, self.live)
