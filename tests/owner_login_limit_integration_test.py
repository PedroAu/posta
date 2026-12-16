"""Linux HTTP login budget across fresh application processes and socketpairs."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import select
import shutil
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Barrier
import time
import unittest

from scripts.posta_owner_login_limiter import provision, serve_once


ROOT = Path(__file__).resolve().parents[1]
# Duplicate both sources first. Either end can already occupy FD7 or FD9.
LAUNCH = """
import fcntl, os, sys
domain, limit = (fcntl.fcntl(int(n), fcntl.F_DUPFD_CLOEXEC, 10) for n in sys.argv[2:])
for original in sys.argv[2:]:
    os.close(int(original))
for source, target in ((domain, 7), (limit, 9)):
    os.dup2(source, target, inheritable=True)
os.environ['SYSTEMD_EXEC_PID'] = str(os.getpid())
os.execv(sys.argv[1], [sys.argv[1], '--input-type=module', '--eval',
         "await import('./tests/helpers/owner-login-limit-client.mjs')"])
"""
ADDRESS = hashlib.sha256(b'posta/login-limit/ip/v1\x00127.0.0.1').hexdigest().encode()
FRAME_SIZE = len(b'POSTA_LOGIN_LIMIT_V1 ') + 32 + 1 + len(ADDRESS) + 1
FRAME = re.compile(rb'POSTA_LOGIN_LIMIT_V1 ([0-9a-f]{32}) ' + ADDRESS + rb'\n')


@unittest.skipUnless(sys.platform == 'linux' and os.getuid() > 0 and os.getgid() > 0,
                     'requires unprivileged Linux application sockets')
class OwnerLoginLimitIntegrationTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'attempts.sqlite'
        self.assertEqual(self.path.parent.stat().st_mode & 0o777, 0o700)
        provision(self.path)
        self.node = shutil.which('node')
        self.assertIsNotNone(self.node)

    def attempt(self, index, expected, *, barrier=None, fault=None):
        with ExitStack() as stack:
            def pair():
                parent, worker = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
                worker.setblocking(False)
                return stack.enter_context(parent), stack.enter_context(worker)

            domain, fd7 = pair()
            limiter, fd9 = pair()
            process = stack.enter_context(subprocess.Popen(
                [sys.executable, '-I', '-B', '-c', LAUNCH, self.node, str(fd7.fileno()), str(fd9.fileno())],
                cwd=ROOT, pass_fds=(fd7.fileno(), fd9.fileno()), stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={
                    'NODE_ENV': 'production', 'POSTA_INTAKE_ROLE': 'application',
                    'INVOCATION_ID': secrets.token_hex(16),
                }))
            fd7.close()
            fd9.close()
            try:
                process.stdin.write(json.dumps({'expected': expected,
                                                'forwarded': f'192.0.2.{index}'}).encode())
                process.stdin.close()
                # Wait for Node startup outside the supervisor's request deadline.
                self.assertTrue(select.select([limiter], [], [], 12)[0])
                frame = limiter.recv(FRAME_SIZE, socket.MSG_PEEK | socket.MSG_WAITALL)
                match = FRAME.fullmatch(frame)
                self.assertIsNotNone(match, 'expected only nonce and direct socket address digest')
                if barrier:
                    barrier.wait(timeout=4)
                if fault:
                    self.assertEqual(limiter.recv(len(frame), socket.MSG_WAITALL), frame)
                    if fault == 'nonce':
                        nonce = match[1]
                        wrong = (b'0' if nonce[:1] != b'0' else b'1') + nonce[1:]
                        reset = str(time.time_ns() // 1_000_000 + 60000).encode()
                        limiter.sendall(b'POSTA_LOGIN_LIMIT_V1 ' + wrong + b' 1 ' + reset + b'\n')
                else:
                    serve_once(limiter, self.path)
                limiter.close()  # EOF terminates exactly one reply.
                self.assertEqual(process.wait(timeout=12), 0, 'HTTP assertion failed in worker')
                self.assertEqual(process.stdout.read(), b'')
                self.assertEqual(process.stderr.read(), b'')
                self.assertEqual(domain.recv(1), b'', 'unexpected domain request on FD7')
                return match[1]
            finally:
                if process.poll() is None:
                    process.kill()

    def test_restarts_share_one_direct_peer_budget_despite_forwarded_headers(self):
        # Concurrent first charges must both survive the subsequent restarts.
        barrier = Barrier(2)
        with ThreadPoolExecutor(max_workers=2) as workers:
            first = [workers.submit(self.attempt, n, 403, barrier=barrier) for n in (1, 2)]
            nonces = {future.result() for future in first}
        for index in range(3, 32):
            with self.subTest(attempt=index):
                nonces.add(self.attempt(index, 403 if index <= 30 else 429))
        self.assertEqual(len(nonces), 31)

    def test_missing_or_mismatched_reply_fails_closed_before_origin_and_domain(self):
        for index, fault in enumerate(('disconnect', 'nonce'), 1):
            with self.subTest(fault=fault):
                self.attempt(index, 503, fault=fault)
