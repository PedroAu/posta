"""Synthetic two-process session slice over a preconnected Unix socketpair."""
import json
import concurrent.futures
import os
import select
import shutil
import signal
import socket
import struct
import subprocess
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class SessionOnlyIpcTest(unittest.TestCase):
    def launch_owner(self, sock):
        env = {'PATH': os.environ.get('PATH', ''), 'NODE_ENV': 'test', 'FIXTURE_SESSION_FD': str(sock.fileno())}
        return subprocess.Popen([shutil.which('node'), str(ROOT / 'tests/helpers/session-owned-coordinator-child.mjs')],
                                cwd=ROOT, env=env, pass_fds=(sock.fileno(),), stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def line(self, child):
        self.assertTrue(select.select([child.stdout], [], [], 15)[0], 'fixture did not start')
        value = child.stdout.readline()
        if not value and child.poll() is not None:
            self.fail(child.stderr.read().decode())
        return value

    def test_separate_http_process_reads_only_owned_sessions_and_fails_closed(self):
        owner_sock, app_sock = socket.socketpair()
        owner = self.launch_owner(owner_sock)
        env = {'PATH': os.environ.get('PATH', ''), 'NODE_ENV': 'test', 'FIXTURE_SESSION_FD': str(app_sock.fileno())}
        app = subprocess.Popen([shutil.which('node'), str(ROOT / 'tests/helpers/session-only-app-child.mjs')], cwd=ROOT,
                               env=env, pass_fds=(app_sock.fileno(),), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        owner_sock.close(); app_sock.close()
        try:
            self.assertEqual(self.line(owner), b'owner-ready\n')
            port = int(self.line(app).decode().strip().removeprefix('port:'))
            def request(path, token='', tenant='ignored', method='GET'):
                req = urllib.request.Request(f'http://127.0.0.1:{port}{path}', headers={'Cookie': 'posta_session=' + token, 'X-Tenant': tenant}, method=method)
                try:
                    with urllib.request.urlopen(req, timeout=5) as response:
                        return response.status, json.load(response), response.headers.get('Cache-Control')
                except urllib.error.HTTPError as error:
                    with error:
                        return error.code, json.load(error), error.headers.get('Cache-Control')
            status, data, cache = request('/api/session', 'a' * 64, 'tenant-b')
            self.assertEqual(status, 200); self.assertEqual(cache, 'no-store')
            self.assertEqual(data['user'], {'id': 'user-a', 'name': 'Owner A', 'email': 'a@example.invalid', 'tenant': 'tenant-a', 'demo': False, 'workspace': 'Workspace A'})
            self.assertNotIn('password', json.dumps(data)); self.assertNotIn('settings', json.dumps(data))
            time.sleep(1.2)
            self.assertEqual(request('/api/session', 'b' * 64)[1]['user']['tenant'], 'tenant-b')
            for invalid in ('c' * 64, 'd' * 64, 'not-a-token', ''):
                self.assertIsNone(request('/api/session', invalid)[1]['user'])
            self.assertEqual(request('/api/auth/login', method='POST')[0], 503)
            self.assertEqual(request('/api/contacts')[0], 503)
            owner.send_signal(signal.SIGUSR1)
            _, owner_err = owner.communicate(timeout=15)
            self.assertEqual(owner.returncode, 0, owner_err.decode())
            self.assertEqual(request('/api/session', 'a' * 64)[0], 503)
        finally:
            for child in (owner, app):
                if child.poll() is None:
                    child.terminate()
                    try: child.wait(timeout=10)
                    except subprocess.TimeoutExpired: child.kill()
                child.communicate(timeout=5)

    def test_owner_death_with_duplicated_peer_fd_times_out_without_fallback(self):
        # A duplicate retained by this test process prevents socket EOF. This
        # proves only timeout behavior for a silent holder, not revocation of a
        # holder that actively responds or continuous process authentication.
        owner_sock, app_sock = socket.socketpair()
        retained = owner_sock.dup()
        owner = self.launch_owner(owner_sock)
        env = {'PATH': os.environ.get('PATH', ''), 'NODE_ENV': 'test', 'FIXTURE_SESSION_FD': str(app_sock.fileno())}
        app = subprocess.Popen([shutil.which('node'), str(ROOT / 'tests/helpers/session-only-app-child.mjs')], cwd=ROOT,
                               env=env, pass_fds=(app_sock.fileno(),), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        owner_sock.close(); app_sock.close()
        try:
            self.assertEqual(self.line(owner), b'owner-ready\n')
            port = int(self.line(app).decode().strip().removeprefix('port:'))
            request = urllib.request.Request(f'http://127.0.0.1:{port}/api/session',
                headers={'Cookie': 'posta_session=' + 'a' * 64})
            with urllib.request.urlopen(request, timeout=4) as response:
                self.assertEqual(response.status, 200)
                self.assertEqual(json.load(response)['user']['tenant'], 'tenant-a')
            owner.kill(); owner.communicate(timeout=10)
            self.assertEqual(owner.returncode, -signal.SIGKILL)
            retained.settimeout(3)
            def request_after_death():
                started = time.monotonic()
                try:
                    with urllib.request.urlopen(request, timeout=4) as response:
                        return response.status, response.read(), time.monotonic() - started
                except urllib.error.HTTPError as error:
                    with error:
                        return error.code, error.read(), time.monotonic() - started
            with concurrent.futures.ThreadPoolExecutor() as pool:
                pending = pool.submit(request_after_death)
                header = retained.recv(4, socket.MSG_WAITALL)
                self.assertEqual(len(header), 4)
                size, = struct.unpack('!I', header)
                self.assertGreater(size, 0)
                self.assertLessEqual(size, 8192)
                frame = retained.recv(size, socket.MSG_WAITALL)
                self.assertEqual(len(frame), size)
                self.assertEqual(json.loads(frame), {'v': 1, 'id': 2, 'op': 'resolveSession', 'token': 'a' * 64})
                # Deliberately do not answer; the active socket and received
                # frame distinguish a deadline from immediate EOF or failure.
                status, body, elapsed = pending.result(timeout=4)
            self.assertEqual(status, 503)
            self.assertNotIn(b'Owner A', body)
            self.assertGreater(elapsed, 0.65)
            self.assertLess(elapsed, 2.5)
        finally:
            retained.close()
            for child in (owner, app):
                if child.poll() is None:
                    child.terminate()
                    try: child.wait(timeout=10)
                    except subprocess.TimeoutExpired: child.kill()
                child.communicate(timeout=5)

    def test_unknown_operation_and_claimed_tenant_close_peer_without_fallback(self):
        requests = [
            {'v': 1, 'id': 1, 'op': 'sql', 'token': '', 'sql': 'DROP TABLE users'},
            {'v': 1, 'id': 1, 'op': 'resolveSession', 'token': 'a' * 64, 'tenant': 'tenant-b'},
        ]
        for request in requests:
            with self.subTest(operation=request['op']):
                owner_sock, attacker = socket.socketpair()
                attacker.settimeout(15)
                owner = self.launch_owner(owner_sock)
                owner_sock.close()
                try:
                    self.assertEqual(self.line(owner), b'owner-ready\n')
                    data = json.dumps(request).encode()
                    attacker.sendall(struct.pack('!I', len(data)) + data)
                    self.assertEqual(attacker.recv(1), b'')
                    _, error = owner.communicate(timeout=15)
                    self.assertEqual(owner.returncode, 0, error.decode())
                finally:
                    attacker.close()
                    if owner.poll() is None:
                        owner.kill()
                    owner.communicate(timeout=5)

    def test_malformed_owner_response_is_rejected_without_leaking_secret(self):
        app_sock, fake_owner = socket.socketpair()
        fake_owner.settimeout(10)
        env = {'PATH': os.environ.get('PATH', ''), 'NODE_ENV': 'test', 'FIXTURE_SESSION_FD': str(app_sock.fileno())}
        app = subprocess.Popen([shutil.which('node'), str(ROOT / 'tests/helpers/session-only-app-child.mjs')], cwd=ROOT,
                               env=env, pass_fds=(app_sock.fileno(),), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        app_sock.close()
        try:
            port = int(self.line(app).decode().strip().removeprefix('port:'))
            def call():
                req = urllib.request.Request(f'http://127.0.0.1:{port}/api/session', headers={'Cookie': 'posta_session=' + 'a' * 64})
                try:
                    with urllib.request.urlopen(req, timeout=5) as response:
                        return response.status, response.read()
                except urllib.error.HTTPError as error:
                    with error:
                        return error.code, error.read()
            with concurrent.futures.ThreadPoolExecutor() as pool:
                pending = pool.submit(call)
                header = fake_owner.recv(4, socket.MSG_WAITALL)
                self.assertEqual(len(header), 4)
                size, = struct.unpack('!I', header)
                request = json.loads(fake_owner.recv(size, socket.MSG_WAITALL))
                self.assertEqual(request['op'], 'resolveSession')
                response = {'v': 1, 'id': 1, 'status': 'ok', 'user': {'id': 'id', 'name': 'name', 'email': 'a@example.invalid', 'tenant': 'tenant', 'demo': False, 'workspace': 'workspace', 'password': 'secret'}}
                encoded = json.dumps(response).encode()
                fake_owner.sendall(struct.pack('!I', len(encoded)) + encoded)
                status, body = pending.result(timeout=10)
                self.assertEqual(status, 503)
                self.assertNotIn(b'secret', body)
        finally:
            fake_owner.close()
            if app.poll() is None:
                app.terminate()
                try: app.wait(timeout=10)
                except subprocess.TimeoutExpired: app.kill()
            app.communicate(timeout=5)

    def test_fragmented_response_does_not_extend_deadline_or_retry(self):
        app_sock, fake_owner = socket.socketpair()
        fake_owner.settimeout(4)
        env = {'PATH': os.environ.get('PATH', ''), 'NODE_ENV': 'test', 'FIXTURE_SESSION_FD': str(app_sock.fileno())}
        app = subprocess.Popen([shutil.which('node'), str(ROOT / 'tests/helpers/session-only-app-child.mjs')], cwd=ROOT,
                               env=env, pass_fds=(app_sock.fileno(),), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        app_sock.close()
        try:
            port = int(self.line(app).decode().strip().removeprefix('port:'))
            def call():
                req = urllib.request.Request(f'http://127.0.0.1:{port}/api/session', headers={'Cookie': 'posta_session=' + 'a' * 64})
                try:
                    with urllib.request.urlopen(req, timeout=5) as response:
                        return response.status
                except urllib.error.HTTPError as error:
                    with error:
                        return error.code
            with concurrent.futures.ThreadPoolExecutor() as pool:
                start = time.monotonic()
                pending = pool.submit(call)
                header = fake_owner.recv(4, socket.MSG_WAITALL)
                size, = struct.unpack('!I', header)
                request = json.loads(fake_owner.recv(size, socket.MSG_WAITALL))
                self.assertEqual(request['id'], 1)
                time.sleep(0.75)
                fake_owner.sendall(b'\x00')
                self.assertEqual(pending.result(timeout=3), 503)
                self.assertLess(time.monotonic() - start, 1.5)
                self.assertEqual(fake_owner.recv(1), b'')
        finally:
            fake_owner.close()
            if app.poll() is None:
                app.terminate()
                try: app.wait(timeout=10)
                except subprocess.TimeoutExpired: app.kill()
            app.communicate(timeout=5)


if __name__ == '__main__':
    unittest.main()
