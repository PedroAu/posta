"""Wire regressions using a real Unix socketpair and the Node transport."""
import json
import fcntl
import os
import select
import sqlite3
from contextlib import closing
import shutil
import signal
import socket
import struct
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class PeerChannel(unittest.TestCase):
    def run_remote_worker(self, uncertain=False, pending_intake=False, integrated_intake=False, owned=False, supervised=False, disconnect_intake=False, disconnect_inflight=False, block_worker_admission=False, watchdog=False):
        with tempfile.TemporaryDirectory(prefix="posta-remote-worker-") as directory:
            app_socket, coordinator_socket = socket.socketpair()
            receiver_socket, intake_socket = socket.socketpair() if pending_intake or integrated_intake else (None, None)
            base_env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test", "FIXTURE_DB": str(Path(directory).resolve() / "main.sqlite")}
            if uncertain:
                base_env["FIXTURE_PROVIDER_UNCERTAIN"] = "1"
            if pending_intake:
                base_env["FIXTURE_UNSUB_PENDING"] = "1"
            if supervised:
                base_env["FIXTURE_SUPERVISED"] = "1"
            if block_worker_admission:
                base_env["FIXTURE_BLOCK_WORKER_ADMISSION"] = "1"
            if watchdog:
                base_env["FIXTURE_WATCHDOG"] = "1"
            if disconnect_intake:
                base_env["FIXTURE_DISCONNECT_INTAKE"] = "1"
            if disconnect_inflight:
                base_env["FIXTURE_RELEASE_PATH"] = str(Path(directory) / 'release-provider')
            app_env = {**base_env, "FIXTURE_PEER_FD": str(app_socket.fileno())}
            app = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/remote-worker-app-child.mjs")],
                                   cwd=ROOT, env=app_env, pass_fds=(app_socket.fileno(),), stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
            app_socket.close()
            coordinator = None
            try:
                self.assertTrue(select.select([app.stdout], [], [], 25)[0])
                self.assertEqual(app.stdout.readline(), b'app-ready\n')
                if owned:
                    os.chmod(base_env['FIXTURE_DB'], 0o600)
                coordinator_env = {**base_env, "FIXTURE_PEER_FD": str(coordinator_socket.fileno())}
                descriptors = (coordinator_socket.fileno(),)
                if intake_socket:
                    coordinator_env["FIXTURE_INTAKE_FD"] = str(intake_socket.fileno())
                    descriptors += (intake_socket.fileno(),)
                helper = "owned-worker-coordinator-child.mjs" if owned else "remote-worker-coordinator-child.mjs"
                coordinator = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers" / helper)],
                                               cwd=ROOT, env=coordinator_env, pass_fds=descriptors, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
                coordinator_socket.close()
                if intake_socket:
                    intake_socket.close()
                self.assertTrue(select.select([coordinator.stdout], [], [], 25)[0])
                ready = coordinator.stdout.readline()
                if not ready and coordinator.poll() is not None:
                    self.fail(coordinator.stderr.read().decode())
                self.assertEqual(ready, b'coordinator-ready\n')
                if disconnect_intake:
                    receiver_socket.close()
                    coord_out, coord_err = coordinator.communicate(timeout=20)
                    self.assertEqual(coordinator.returncode, 0, coord_err.decode())
                    self.assertEqual(coord_out, b'coordinator-blocked\n')
                    return
                if watchdog:
                    receiver_socket.settimeout(10)
                    self.write_frame(receiver_socket, {"v": 1, "id": 1, "op": "ready", "data": {}})
                    self.assertEqual(self.read_frame(receiver_socket), {"v": 1, "id": 1, "status": "ready"})
                    app.send_signal(signal.SIGUSR2)
                    self.assertTrue(select.select([app.stdout], [], [], 10)[0])
                    self.assertEqual(app.stdout.readline(), b'worker-healthy\n')
                    self.assertTrue(select.select([coordinator.stdout], [], [], 10)[0])
                    self.assertEqual(coordinator.stdout.readline(), b'coordinator-watchdog\n')
                    coord_out, coord_err = coordinator.communicate(timeout=20)
                    self.assertEqual(coordinator.returncode, 0, coord_err.decode())
                    remaining = coord_out.decode().splitlines()
                    self.assertEqual(remaining[-1], 'coordinator-blocked')
                    self.assertTrue(all(line == 'coordinator-watchdog' for line in remaining[:-1]))
                    app_out, app_err = app.communicate(timeout=20)
                    self.assertEqual(app.returncode, 0, app_err.decode())
                    self.assertEqual(app_out, b'remote-worker-closed\n')
                    return
                if disconnect_inflight:
                    app.send_signal(signal.SIGUSR1)
                    self.assertTrue(select.select([coordinator.stdout], [], [], 15)[0])
                    self.assertEqual(coordinator.stdout.readline(), b'fixture-send-entered\n')
                    receiver_socket.close()
                    time.sleep(.25)
                    self.assertIsNone(coordinator.poll(), 'coordinator closed before the in-flight send settled')
                    Path(base_env["FIXTURE_RELEASE_PATH"]).touch()
                    coord_out, coord_err = coordinator.communicate(timeout=20)
                    self.assertEqual(coordinator.returncode, 0, coord_err.decode())
                    self.assertEqual(coord_out, b'coordinator-once\n')
                    with closing(sqlite3.connect('file:' + base_env['FIXTURE_DB'] + '?mode=ro', uri=True)) as db:
                        self.assertIn(db.execute('SELECT state FROM maintenance_send_attempts').fetchone()[0], ('prepared', 'uncertain'))
                        self.assertEqual(db.execute('SELECT COUNT(*) FROM maintenance_send_attempts').fetchone()[0], 1)
                    return
                if pending_intake:
                    receiver_socket.settimeout(10)
                    self.write_frame(receiver_socket, {"v": 1, "id": 1, "op": "unsubscribe", "data": "fixture-secret-token"})
                    self.assertEqual(self.read_frame(receiver_socket), {"v": 1, "id": 1, "status": "persisted"})
                app.send_signal(signal.SIGUSR1)
                app_out, app_err = app.communicate(timeout=20)
                if app.returncode != 0:
                    _, coord_err = coordinator.communicate(timeout=20)
                    self.fail(app_err.decode() + coord_err.decode())
                self.assertEqual(app_out, b'remote-worker-blocked\n' if pending_intake or block_worker_admission else b'remote-worker-uncertain\n' if uncertain else b'remote-worker-complete\n')
                coord_out, coord_err = coordinator.communicate(timeout=20)
                self.assertEqual(coordinator.returncode, 0, coord_err.decode())
                self.assertEqual(coord_out, b'coordinator-blocked\n' if pending_intake or block_worker_admission else b'coordinator-once\n')
            finally:
                coordinator_socket.close()
                if intake_socket:
                    intake_socket.close()
                if receiver_socket:
                    receiver_socket.close()
                for process in (app, coordinator):
                    if process:
                        if process.poll() is None:
                            process.kill()
                        process.communicate(timeout=5)

    def test_application_worker_dispatches_to_separate_coordinator(self):
        self.run_remote_worker()

    def test_application_worker_preserves_remote_uncertain_result(self):
        self.run_remote_worker(uncertain=True)

    def test_pending_unsubscribe_blocks_separate_worker_and_coordinator(self):
        self.run_remote_worker(pending_intake=True)

    def test_integrated_coordinator_dispatches_with_no_pending_intake(self):
        self.run_remote_worker(integrated_intake=True)

    def test_owned_coordinator_dispatches_over_separate_worker_channel(self):
        self.run_remote_worker(integrated_intake=True, owned=True)

    def test_owned_coordinator_blocks_worker_when_admission_guard_refuses(self):
        self.run_remote_worker(integrated_intake=True, owned=True, block_worker_admission=True)

    def test_owned_coordinator_blocks_worker_for_pending_unsubscribe(self):
        self.run_remote_worker(pending_intake=True, owned=True)

    def test_owned_coordinator_preserves_uncertain_provider_result(self):
        self.run_remote_worker(uncertain=True, integrated_intake=True, owned=True)

    def test_supervised_owned_coordinator_dispatches_separate_worker(self):
        self.run_remote_worker(integrated_intake=True, owned=True, supervised=True)

    def test_supervised_owned_coordinator_blocks_pending_unsubscribe(self):
        self.run_remote_worker(pending_intake=True, owned=True, supervised=True)

    def test_supervised_owned_coordinator_keeps_uncertain_result(self):
        self.run_remote_worker(uncertain=True, integrated_intake=True, owned=True, supervised=True)

    def test_supervised_owned_coordinator_closes_after_intake_disconnect(self):
        self.run_remote_worker(integrated_intake=True, owned=True, supervised=True, disconnect_intake=True)

    def test_supervised_coordinator_drains_inflight_send_after_intake_disconnect(self):
        self.run_remote_worker(uncertain=True, integrated_intake=True, owned=True, supervised=True, disconnect_inflight=True)

    def test_supervised_watchdog_stops_when_one_peer_proof_expires(self):
        self.run_remote_worker(integrated_intake=True, owned=True, supervised=True, watchdog=True)

    def test_worker_channel_invokes_real_v2_flow_once_for_duplicate_job(self):
        parent, child_socket = socket.socketpair()
        parent.settimeout(20)
        env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test", "FIXTURE_PEER_FD": str(child_socket.fileno())}
        with child_socket:
            child = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/worker-peer-runtime-child.mjs")],
                                     cwd=ROOT, env=env, pass_fds=(child_socket.fileno(),),
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        try:
            self.assertTrue(select.select([child.stdout], [], [], 25)[0])
            ids = json.loads(child.stdout.readline())
            self.write_frame(parent, {"v": 1, "id": 1, "op": "dispatch", **ids})
            self.assertEqual(self.read_frame(parent), {"v": 1, "id": 1, "status": "accepted"})
            self.write_frame(parent, {"v": 1, "id": 2, "op": "dispatch", **ids})
            self.assertEqual(self.read_frame(parent), {"v": 1, "id": 2, "status": "unknown"})
            self.assertEqual(parent.recv(1), b'')
            stdout, stderr = child.communicate(timeout=15)
            self.assertEqual(child.returncode, 0, stderr.decode())
            self.assertEqual(stdout, b'one-attempt\n')
        finally:
            parent.close()
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)

    def test_worker_client_reports_provider_acceptance_not_delivery(self):
        sock, child = self.launch('''
          process.env.NODE_ENV="test";
          const client=createExperimentalWorkerSendClient(fd,2000);
          const result=await client.dispatch("11111111-1111-4111-8111-111111111111","22222222-2222-4222-8222-222222222222");
          console.log(JSON.stringify(result));client.close();
        ''')
        self.assertEqual(self.read_frame(sock)['op'], 'dispatch')
        self.write_frame(sock, {"v": 1, "id": 1, "status": "accepted"})
        self.finished(child, '{"status":"accepted","deliveryConfirmed":false}')

    def test_worker_health_is_exact_and_never_dispatches_work(self):
        sock, child = self.launch('''
          process.env.NODE_ENV="test";
          const runtime={async runWorker(){console.log("unexpected");throw new Error("unexpected");}};
          const session=serveExperimentalWorkerSendPeer(fd,runtime,2000);
          const guards=bindExperimentalWorkerPeerGuards(session);
          try{guards.assertFresh(Date.now(),1000);console.log("unexpected-fresh");}catch{console.log("stale");}
          await new Promise(r=>setTimeout(r,150));
          guards.assertFresh(Date.now(),1000);console.log("fresh");
          try{guards.assertFresh(Date.now()+2000,1000);console.log("unexpected-current");}catch{console.log("expired");}
          await session.drained;console.log("drained");
        ''')
        self.assertEqual(child.stdout.readline(), b'stale\n')
        self.write_frame(sock, {"v": 1, "id": 1, "op": "health"})
        self.assertEqual(self.read_frame(sock), {"v": 1, "id": 1, "status": "healthy"})
        self.assertEqual(child.stdout.readline(), b'fresh\n')
        self.assertEqual(child.stdout.readline(), b'expired\n')
        sock.close()
        self.finished(child, "drained")

    def test_worker_client_health_reports_no_work_permission(self):
        sock, child = self.launch('''
          process.env.NODE_ENV="test";
          const client=createExperimentalWorkerSendClient(fd,2000);
          console.log(JSON.stringify(await client.health()));client.close();
        ''')
        self.assertEqual(self.read_frame(sock), {"v": 1, "id": 1, "op": "health"})
        self.write_frame(sock, {"v": 1, "id": 1, "status": "healthy"})
        self.finished(child, '{"status":"healthy","workPermitted":false}')

    def test_worker_heartbeat_renews_until_abort_without_dispatching(self):
        sock, child = self.launch('''
          process.env.NODE_ENV="test";
          const client=createExperimentalWorkerSendClient(fd,2000);
          const controller=new AbortController();
          setTimeout(()=>controller.abort(),150);
          const result=await runExperimentalWorkerHeartbeat(client,{signal:controller.signal,intervalMs:50,onHealthy(){console.log("healthy");}});
          console.log(JSON.stringify(result));
        ''')
        first = self.read_frame(sock)
        self.assertEqual(first, {"v": 1, "id": 1, "op": "health"})
        self.write_frame(sock, {"v": 1, "id": 1, "status": "healthy"})
        self.assertEqual(child.stdout.readline(), b'healthy\n')
        second = self.read_frame(sock)
        self.assertEqual(second, {"v": 1, "id": 2, "op": "health"})
        self.write_frame(sock, {"v": 1, "id": 2, "status": "healthy"})
        self.finished(child, '{"stopped":true,"workPermitted":false}')

    def test_worker_channel_dispatches_only_job_identity(self):
        sock, child = self.launch('''
          process.env.NODE_ENV="test";
          const runtime={async runWorker(value){console.log(JSON.stringify(value));return {status:"accepted"};}};
          const session=serveExperimentalWorkerSendPeer(fd,runtime,2000);
          await session.drained;console.log("drained");
        ''')
        tenant = '11111111-1111-4111-8111-111111111111'
        job = '22222222-2222-4222-8222-222222222222'
        self.write_frame(sock, {"v": 1, "id": 1, "op": "dispatch", "tenant": tenant, "jobId": job})
        self.assertEqual(self.read_frame(sock), {"v": 1, "id": 1, "status": "accepted"})
        self.assertEqual(json.loads(child.stdout.readline()), {"tenant": tenant, "jobId": job})
        sock.close()
        self.finished(child, "drained")

    def test_worker_channel_rejects_extra_fields_before_dispatch(self):
        sock, child = self.launch('''
          process.env.NODE_ENV="test";
          const runtime={async runWorker(){console.log("unexpected");}};
          const session=serveExperimentalWorkerSendPeer(fd,runtime,2000);
          await session.drained;console.log("drained");
        ''')
        self.write_frame(sock, {"v": 1, "id": 1, "op": "dispatch",
                                "tenant": '11111111-1111-4111-8111-111111111111',
                                "jobId": '22222222-2222-4222-8222-222222222222', "payload": "x"})
        self.assertEqual(sock.recv(1), b'')
        self.finished(child, "drained")

    def test_worker_disconnect_drains_already_started_send(self):
        sock, child = self.launch('''
          process.env.NODE_ENV="test";
          const runtime={async runWorker(){console.log("started");await new Promise(r=>setTimeout(r,250));console.log("settled");return {status:"accepted"};}};
          const session=serveExperimentalWorkerSendPeer(fd,runtime,2000);
          await session.drained;console.log("drained");
        ''')
        self.write_frame(sock, {"v": 1, "id": 1, "op": "dispatch",
                                "tenant": '11111111-1111-4111-8111-111111111111',
                                "jobId": '22222222-2222-4222-8222-222222222222'})
        self.assertEqual(child.stdout.readline(), b'started\n')
        sock.close()
        self.finished(child, "settled\ndrained")

    def test_worker_client_does_not_retry_after_lost_response(self):
        sock, child = self.launch('''
          process.env.NODE_ENV="test";
          const client=createExperimentalWorkerSendClient(fd,2000);
          for(let i=0;i<2;i++)try{await client.dispatch("11111111-1111-4111-8111-111111111111","22222222-2222-4222-8222-222222222222");}
          catch{console.log("unknown");}
        ''')
        self.assertEqual(self.read_frame(sock)['op'], 'dispatch')
        sock.close()
        self.finished(child, "unknown\nunknown")

    def test_unified_runtime_sigterm_keeps_inflight_attempt_uncertain(self):
        parent, child_socket = socket.socketpair()
        env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test", "FIXTURE_INFLIGHT": "1",
               "FIXTURE_PEER_FD": str(child_socket.fileno())}
        with child_socket:
            child = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/composed-worker-child.mjs")],
                                     cwd=ROOT, env=env, pass_fds=(child_socket.fileno(),),
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        try:
            def line():
                self.assertTrue(select.select([child.stdout], [], [], 25)[0])
                return child.stdout.readline()
            self.assertEqual(line(), b'queued\n')
            child.send_signal(signal.SIGUSR1)
            self.assertEqual(line(), b'send-started\n')
            child.send_signal(signal.SIGTERM)
            child.send_signal(signal.SIGUSR2)
            self.assertEqual(line(), b'draining-open\n')
            self.assertEqual(line(), b'uncertain-preserved\n')
            _, stderr = child.communicate(timeout=15)
            self.assertEqual(child.returncode, 0, stderr.decode())
        finally:
            parent.close()
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)

    def test_unified_runtime_stops_on_sigterm_after_ready(self):
        parent, child_socket = socket.socketpair()
        env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test", "FIXTURE_STOP_READY": "1",
               "FIXTURE_PEER_FD": str(child_socket.fileno())}
        with child_socket:
            child = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/composed-worker-child.mjs")],
                                     cwd=ROOT, env=env, pass_fds=(child_socket.fileno(),),
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        try:
            self.assertTrue(select.select([child.stdout], [], [], 25)[0])
            self.assertEqual(child.stdout.readline(), b'queued\n')
            child.send_signal(signal.SIGTERM)
            stdout, stderr = child.communicate(timeout=15)
            self.assertEqual(child.returncode, 0, stderr.decode())
            self.assertEqual(stdout, b'stopped-clean\n')
            parent.settimeout(3)
            self.assertEqual(parent.recv(1), b'')
        finally:
            parent.close()
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)

    def test_unified_runtime_sigterm_starts_reader_close_during_startup(self):
        parent, child_socket = socket.socketpair()
        env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test", "FIXTURE_STOP_STARTUP": "1",
               "FIXTURE_PEER_FD": str(child_socket.fileno())}
        with child_socket:
            child = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/composed-worker-child.mjs")],
                                     cwd=ROOT, env=env, pass_fds=(child_socket.fileno(),),
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        try:
            self.assertTrue(select.select([child.stdout], [], [], 25)[0])
            self.assertEqual(child.stdout.readline(), b'startup-waiting\n')
            child.send_signal(signal.SIGTERM)
            stdout, stderr = child.communicate(timeout=15)
            self.assertNotEqual(child.returncode, 0)
            self.assertEqual(stdout, b'reader-closing\n')
            self.assertIn(b'unified runtime unavailable', stderr)
        finally:
            parent.close()
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)

    def test_early_ready_timeout_does_not_report_success(self):
        sock, child = self.launch('''
          let release; const gate=new Promise(resolve=>{release=resolve;});
          const submit=async()=>{console.log("unexpected-dispatch");};
          const session=serveIntakePeer(fd,{submitUnsubscribe:submit,submitSns:submit},150,()=>{},()=>gate);
          await session.closed; release(); await session.drained; console.log("closed");
        ''')
        self.write_frame(sock, {"v": 1, "id": 1, "op": "ready", "data": {}})
        self.assertEqual(sock.recv(1), b'')
        self.finished(child, "closed")

    def test_early_ready_waits_for_composition_without_dispatch(self):
        sock, child = self.launch('''
          let ready=false, release;
          const gate=new Promise(resolve=>{release=resolve;});
          process.on("SIGUSR1",()=>{ready=true;release();});
          const submit=async()=>{console.log("unexpected-dispatch");};
          const session=serveIntakePeer(fd,{submitUnsubscribe:submit,submitSns:submit},2000,
            ()=>{if(!ready)throw new Error("not ready");},()=>{console.log("waiting");return gate;});
          await session.drained; console.log("closed");
        ''')
        self.write_frame(sock, {"v": 1, "id": 1, "op": "ready", "data": {}})
        self.assertEqual(child.stdout.readline(), b'waiting\n')
        sock.settimeout(0.2)
        with self.assertRaises(socket.timeout):
            sock.recv(1)
        child.send_signal(signal.SIGUSR1)
        sock.settimeout(5)
        self.assertEqual(self.read_frame(sock), {"v": 1, "id": 1, "status": "ready"})
        sock.close()
        self.finished(child, "closed")

    def test_unified_runtime_preserves_inflight_uncertainty_on_peer_loss(self):
        parent, child_socket = socket.socketpair()
        env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test", "FIXTURE_INFLIGHT": "1",
               "FIXTURE_PEER_FD": str(child_socket.fileno())}
        with child_socket:
            child = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/composed-worker-child.mjs")],
                                     cwd=ROOT, env=env, pass_fds=(child_socket.fileno(),),
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        try:
            def line():
                self.assertTrue(select.select([child.stdout], [], [], 25)[0], "fixture did not report")
                return child.stdout.readline()
            self.assertEqual(line(), b'queued\n')
            child.send_signal(signal.SIGUSR1)
            self.assertEqual(line(), b'send-started\n')
            parent.close()
            child.send_signal(signal.SIGUSR2)
            self.assertEqual(line(), b'draining-open\n')
            self.assertEqual(line(), b'uncertain-preserved\n')
            _, stderr = child.communicate(timeout=15)
            self.assertEqual(child.returncode, 0, stderr.decode())
        finally:
            parent.close()
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)

    def test_real_v2_worker_blocks_after_composed_peer_disconnect(self):
        parent, child_socket = socket.socketpair()
        env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test", "FIXTURE_VERIFY_DISCONNECT": "1",
               "FIXTURE_PEER_FD": str(child_socket.fileno())}
        with child_socket:
            child = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/composed-worker-child.mjs")],
                                     cwd=ROOT, env=env, pass_fds=(child_socket.fileno(),),
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        try:
            self.assertTrue(select.select([child.stdout], [], [], 25)[0])
            self.assertEqual(child.stdout.readline(), b'queued\n')
            parent.close()
            stdout, stderr = child.communicate(timeout=15)
            self.assertEqual(child.returncode, 0, stderr.decode())
            self.assertEqual(stdout, b'worker-disconnected-blocked\n')
        finally:
            parent.close()
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)

    def test_real_v2_worker_control_with_empty_composed_spool(self):
        parent, child_socket = socket.socketpair()
        env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test", "FIXTURE_EXPECT_SENDS": "2",
               "FIXTURE_PEER_FD": str(child_socket.fileno())}
        with child_socket:
            child = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/composed-worker-child.mjs")],
                                     cwd=ROOT, env=env, pass_fds=(child_socket.fileno(),),
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        try:
            self.assertTrue(select.select([child.stdout], [], [], 25)[0])
            self.assertEqual(child.stdout.readline(), b'queued\n')
            child.send_signal(signal.SIGUSR1)
            self.assertTrue(select.select([child.stdout], [], [], 25)[0])
            self.assertEqual(child.stdout.readline(), b'worker-simulated\n')
            parent.close()
            _, stderr = child.communicate(timeout=15)
            self.assertEqual(child.returncode, 0, stderr.decode())
        finally:
            parent.close()
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)

    def test_real_v2_worker_blocks_after_composed_peer_unsubscribe(self):
        parent, child_socket = socket.socketpair()
        parent.settimeout(25)
        env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test", "FIXTURE_PEER_FD": str(child_socket.fileno())}
        with child_socket:
            child = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/composed-worker-child.mjs")],
                                     cwd=ROOT, env=env, pass_fds=(child_socket.fileno(),),
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        try:
            self.assertTrue(select.select([child.stdout], [], [], 25)[0], "fixture did not start")
            self.assertEqual(child.stdout.readline(), b'queued\n')
            self.write_frame(parent, {"v": 1, "id": 1, "op": "unsubscribe", "data": "synthetic-token"})
            self.assertEqual(self.read_frame(parent), {"v": 1, "id": 1, "status": "persisted"})
            child.send_signal(signal.SIGUSR1)
            self.assertTrue(select.select([child.stdout], [], [], 25)[0], "worker did not report")
            self.assertEqual(child.stdout.readline(), b'worker-blocked\n')
            parent.close()
            _, stderr = child.communicate(timeout=15)
            self.assertEqual(child.returncode, 0, stderr.decode())
        finally:
            parent.close()
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)

    def test_composed_send_fence_blocks_pending_unsubscribe_and_disconnected_peer(self):
        parent, child_socket = socket.socketpair()
        parent.settimeout(15)
        env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test", "FIXTURE_ALLOW_INGRESS": "1",
               "FIXTURE_FENCE_TEST": "1", "FIXTURE_BOOTSTRAP_FENCE": "1", "FIXTURE_PEER_FD": str(child_socket.fileno())}
        with child_socket:
            child = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/supervised-coordinator-child.mjs")],
                                     cwd=ROOT, env=env, pass_fds=(child_socket.fileno(),),
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        try:
            def line():
                self.assertTrue(select.select([child.stdout], [], [], 15)[0], "fixture did not report")
                return child.stdout.readline()
            self.assertEqual(line(), b'bootstrap-bound-fence-verified\n')
            self.assertEqual(line(), b'attached\n')
            child.send_signal(signal.SIGUSR1)
            self.assertEqual(line(), b'send:allowed:1\n')
            self.write_frame(parent, {"v": 1, "id": 1, "op": "unsubscribe", "data": "fixture-secret-token"})
            self.assertEqual(self.read_frame(parent), {"v": 1, "id": 1, "status": "persisted"})
            child.send_signal(signal.SIGUSR1)
            self.assertEqual(line(), b'send:blocked:0\n')
            parent.close()
            self.assertEqual(line(), b'disconnected:blocked:0\n')
            _, stderr = child.communicate(timeout=15)
            self.assertEqual(child.returncode, 0, stderr.decode())
        finally:
            parent.close()
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)

    def test_supervised_peer_closes_without_success_when_intent_confirmation_is_unknown(self):
        parent, child_socket = socket.socketpair()
        parent.settimeout(15)
        env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test", "FIXTURE_ALLOW_INGRESS": "1",
               "FIXTURE_UNCERTAIN_INTENT": "1", "FIXTURE_PEER_FD": str(child_socket.fileno())}
        with child_socket:
            child = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/supervised-coordinator-child.mjs")],
                                     cwd=ROOT, env=env, pass_fds=(child_socket.fileno(),),
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            self.write_frame(parent, {"v": 1, "id": 1, "op": "unsubscribe", "data": "fixture-secret-token"})
            # Automatic containment can close the peer before its unavailable
            # reply is flushed; either outcome forbids an acknowledgement.
            if parent.recv(1, socket.MSG_PEEK):
                self.assertEqual(self.read_frame(parent), {"v": 1, "id": 1, "status": "unavailable"})
                self.assertEqual(parent.recv(1), b'')
            stdout, stderr = child.communicate(timeout=15)
            self.assertEqual(stdout, b'fixture-intent-committed\n')
            self.assertNotEqual(child.returncode, 0, stderr.decode())
        finally:
            parent.close()
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)

    def test_supervised_peer_persists_idempotent_synthetic_unsubscribe(self):
        parent, child_socket = socket.socketpair()
        parent.settimeout(15)
        env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test", "FIXTURE_ALLOW_INGRESS": "1",
               "FIXTURE_PEER_FD": str(child_socket.fileno())}
        with child_socket:
            child = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/supervised-coordinator-child.mjs")],
                                     cwd=ROOT, env=env, pass_fds=(child_socket.fileno(),),
                                     stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        try:
            for request_id, expected in ((1, "persisted"), (2, "duplicate")):
                self.write_frame(parent, {"v": 1, "id": request_id, "op": "unsubscribe", "data": "fixture-secret-token"})
                self.assertEqual(self.read_frame(parent), {"v": 1, "id": request_id, "status": expected})
            parent.close()
            _, stderr = child.communicate(timeout=15)
            self.assertNotEqual(child.returncode, 0, stderr.decode())
        finally:
            parent.close()
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)

    def test_supervised_peer_keeps_channel_after_confirmed_missing_token(self):
        parent, child_socket = socket.socketpair()
        parent.settimeout(15)
        env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test", "FIXTURE_ALLOW_INGRESS": "1",
               "FIXTURE_PEER_FD": str(child_socket.fileno())}
        with child_socket:
            child = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/supervised-coordinator-child.mjs")],
                                     cwd=ROOT, env=env, pass_fds=(child_socket.fileno(),),
                                     stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        try:
            self.write_frame(parent, {"v": 1, "id": 1, "op": "unsubscribe", "data": "fixture-missing-token"})
            self.assertEqual(self.read_frame(parent), {"v": 1, "id": 1, "status": "rejected"})
            self.write_frame(parent, {"v": 1, "id": 2, "op": "unsubscribe", "data": "fixture-secret-token"})
            self.assertEqual(self.read_frame(parent), {"v": 1, "id": 2, "status": "persisted"})
            parent.close()
            _, stderr = child.communicate(timeout=15)
            self.assertNotEqual(child.returncode, 0, stderr.decode())
        finally:
            parent.close()
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)

    def test_supervised_peer_waits_for_startup_before_readiness(self):
        parent, child_socket = socket.socketpair()
        env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test",
               "FIXTURE_BLOCK_START": "1", "FIXTURE_PEER_FD": str(child_socket.fileno())}
        with child_socket:
            child = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/supervised-coordinator-child.mjs")],
                                     cwd=ROOT, env=env, pass_fds=(child_socket.fileno(),),
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            self.assertTrue(select.select([child.stdout], [], [], 15)[0])
            self.assertEqual(child.stdout.readline(), b"fixture-start-waiting\n")
            self.write_frame(parent, {"v": 1, "id": 1, "op": "ready", "data": {}})
            parent.settimeout(1)
            with self.assertRaises(socket.timeout):
                parent.recv(1)
            child.send_signal(signal.SIGTERM)
            _, stderr = child.communicate(timeout=15)
            self.assertNotEqual(child.returncode, 0, stderr.decode())
        finally:
            parent.close()
            if child.poll() is None:
                child.kill()
                child.communicate(timeout=5)
            else:
                child.communicate(timeout=5)

    def test_supervised_peer_never_reports_ready_if_notification_fails_or_aborts(self):
        for flag in ('FIXTURE_REJECT_READY', 'FIXTURE_ABORT_READY'):
            with self.subTest(flag=flag):
                parent, child_socket = socket.socketpair()
                parent.settimeout(15)
                env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test",
                       "FIXTURE_PEER_FD": str(child_socket.fileno()), flag: "1"}
                with child_socket:
                    child = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/supervised-coordinator-child.mjs")],
                                             cwd=ROOT, env=env, pass_fds=(child_socket.fileno(),),
                                             stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                try:
                    self.write_frame(parent, {"v": 1, "id": 1, "op": "ready", "data": {}})
                    try:
                        header = parent.recv(4, socket.MSG_WAITALL)
                        if not header:
                            response = None
                        else:
                            self.assertEqual(len(header), 4)
                            size, = struct.unpack('!I', header)
                            self.assertLess(size, 4096)
                            response = json.loads(parent.recv(size, socket.MSG_WAITALL))
                    except (ConnectionResetError, BrokenPipeError):
                        response = None
                    self.assertIn(response, (None, {"v": 1, "id": 1, "status": "unavailable"}))
                    _, stderr = child.communicate(timeout=15)
                    self.assertNotEqual(child.returncode, 0, stderr.decode())
                    self.assertNotIn(b'synthetic ready rejection', stderr)
                finally:
                    parent.close()
                    if child.poll() is None:
                        child.kill()
                    child.communicate(timeout=5)

    def test_supervised_coordinator_closes_after_peer_disconnect(self):
        # The socketpair models an already-authenticated channel. It does not
        # exercise the Linux launcher, systemd identity or host fencing.
        parent, child_socket = socket.socketpair()
        parent.settimeout(15)
        env = {"PATH": os.environ.get("PATH", ""), "NODE_ENV": "test",
               "FIXTURE_PEER_FD": str(child_socket.fileno())}
        with child_socket:
            child = subprocess.Popen([shutil.which("node"), str(ROOT / "tests/helpers/supervised-coordinator-child.mjs")],
                                     cwd=ROOT, env=env, pass_fds=(child_socket.fileno(),),
                                     stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        try:
            self.write_frame(parent, {"v": 1, "id": 1, "op": "ready", "data": {}})
            self.assertEqual(self.read_frame(parent), {"v": 1, "id": 1, "status": "ready"})
            parent.close()
            _, stderr = child.communicate(timeout=15)
            self.assertNotEqual(child.returncode, 0, stderr.decode())
            self.assertIn(b'supervised coordinator unavailable', stderr)
        finally:
            parent.close()
            if child.poll() is None:
                child.kill()
                child.communicate(timeout=5)

    def launch(self, code):
        left, right = socket.socketpair()
        self.addCleanup(left.close)
        left.settimeout(5)
        module = (ROOT / "server/intake/peer-channel.mjs").as_uri()
        with right:
            js = f'import {{createIntakePeerClient,serveIntakePeer,bindIntakePeerGuards,createExperimentalWorkerSendClient,runExperimentalWorkerHeartbeat,serveExperimentalWorkerSendPeer,bindExperimentalWorkerPeerGuards}} from {json.dumps(module)}; const fd={right.fileno()};\n' + code
            child = subprocess.Popen([shutil.which("node"), "--input-type=module", "-e", js], cwd=ROOT,
                                     pass_fds=(right.fileno(),), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        def cleanup():
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=3)
        self.addCleanup(cleanup)
        return left, child

    def read_frame(self, sock):
        def exact(n):
            buf = bytearray()
            while len(buf) < n:
                chunk = sock.recv(n - len(buf))
                self.assertTrue(chunk)
                buf.extend(chunk)
            return bytes(buf)
        n, = struct.unpack("!I", exact(4))
        self.assertLess(n, 4096)
        return json.loads(exact(n))

    def write_frame(self, sock, obj):
        data = json.dumps(obj).encode()
        sock.sendall(struct.pack("!I", len(data)) + data)

    def finished(self, child, expected):
        stdout, stderr = child.communicate(timeout=6)
        self.assertEqual(child.returncode, 0, stderr.decode())
        self.assertEqual(stdout.decode().strip(), expected)

    def test_client_lost_reply_has_no_retry_or_second_dispatch(self):
        sock, child = self.launch('''
          const client=createIntakePeerClient(fd,2000);
          for(let i=0;i<2;i++) {
            try { await client.submitUnsubscribe("fixture"); process.exitCode=1; }
            catch { console.log("unknown"); }
          }
        ''')
        self.assertEqual(self.read_frame(sock), {"v": 1, "id": 1, "op": "unsubscribe", "data": "fixture"})
        sock.close()
        self.finished(child, "unknown\nunknown")

    def test_rejected_token_is_generic_to_client_and_channel_remains_usable(self):
        sock, child = self.launch('''
          const client=createIntakePeerClient(fd,2000);
          try { await client.submitUnsubscribe("first"); process.exitCode=1; }
          catch(e) { console.log(e.message); }
          console.log((await client.submitUnsubscribe("second")).status);
          client.close();
        ''')
        self.assertEqual(self.read_frame(sock)["id"], 1)
        self.write_frame(sock, {"v": 1, "id": 1, "status": "rejected"})
        self.assertEqual(self.read_frame(sock)["id"], 2)
        self.write_frame(sock, {"v": 1, "id": 2, "status": "persisted"})
        self.finished(child, "intake channel unavailable\npersisted")

    def test_invalid_reply_identity_cannot_complete_another_request(self):
        sock, child = self.launch('''
          const client=createIntakePeerClient(fd,2000);
          try { await client.submitSns({}); process.exitCode=1; } catch { console.log("unknown"); }
        ''')
        self.read_frame(sock)
        self.write_frame(sock, {"v": 1, "id": 2, "status": "persisted"})
        self.finished(child, "unknown")

    def test_unavailable_reply_closes_client_before_next_request(self):
        sock, child = self.launch('''
          const client=createIntakePeerClient(fd,2000);
          for(let i=0;i<2;i++) {
            try { await client.submitUnsubscribe("fixture"); process.exitCode=1; }
            catch { console.log("unknown"); }
          }
        ''')
        self.read_frame(sock)
        self.write_frame(sock, {"v": 1, "id": 1, "status": "unavailable"})
        self.assertEqual(sock.recv(1), b'')
        self.finished(child, "unknown\nunknown")

    def test_idle_peer_disconnect_is_observable_without_a_request(self):
        sock, child = self.launch('''
          const client=createIntakePeerClient(fd,2000);
          console.log("ready");
          await client.closed; console.log("closed");
          try { await client.submitUnsubscribe("fixture"); process.exitCode=1; }
          catch { console.log("unavailable"); }
        ''')
        self.assertEqual(child.stdout.readline(), b'ready\n')
        sock.close()
        self.finished(child, "closed\nunavailable")

    def test_coordinator_failure_closes_server_after_reply(self):
        sock, child = self.launch('''
          const failed=async()=>{throw new Error("temporary failure");};
          const session=serveIntakePeer(fd,{submitUnsubscribe:failed,submitSns:failed},2000);
          await session.drained; console.log("closed");
        ''')
        self.write_frame(sock, {"v": 1, "id": 1, "op": "unsubscribe", "data": "fixture"})
        self.assertEqual(self.read_frame(sock), {"v": 1, "id": 1, "status": "unavailable"})
        self.assertEqual(sock.recv(1), b'')
        self.finished(child, "closed")

    def test_readiness_probe_does_not_call_coordinator(self):
        sock, child = self.launch('''
          const submit=async()=>{console.log("dispatch");return {status:"persisted",clean:false,httpAcknowledgementPermitted:false};};
          const session=serveIntakePeer(fd,{submitUnsubscribe:submit,submitSns:submit},2000);
          await session.drained; console.log("closed");
        ''')
        self.write_frame(sock, {"v": 1, "id": 1, "op": "ready", "data": {}})
        self.assertEqual(self.read_frame(sock), {"v": 1, "id": 1, "status": "ready"})
        self.write_frame(sock, {"v": 1, "id": 2, "op": "unsubscribe", "data": "fixture"})
        self.assertEqual(self.read_frame(sock), {"v": 1, "id": 2, "status": "persisted"})
        sock.close()
        self.finished(child, "dispatch\nclosed")

    def test_receiver_readiness_becomes_a_bounded_freshness_proof(self):
        sock, child = self.launch('''
          const coordinator={
            async submitUnsubscribe(){throw new Error("unexpected");},
            async submitSns(){throw new Error("unexpected");}
          };
          const session=serveIntakePeer(fd,coordinator,2000);
          const guards=bindIntakePeerGuards(session,new WeakSet([coordinator]));
          try{guards.assertFresh(Date.now(),1000);console.log("unexpected-fresh");}catch{console.log("stale");}
          await new Promise(r=>setTimeout(r,150));
          guards.assertFresh(Date.now(),1000);console.log("fresh");
          try{guards.assertFresh(Date.now()+2000,1000);console.log("unexpected-current");}catch{console.log("expired");}
          await session.drained;console.log("drained");
        ''')
        self.assertEqual(child.stdout.readline(), b'stale\n')
        self.write_frame(sock, {"v": 1, "id": 1, "op": "ready", "data": {}})
        self.assertEqual(self.read_frame(sock), {"v": 1, "id": 1, "status": "ready"})
        self.assertEqual(child.stdout.readline(), b'fresh\n')
        self.assertEqual(child.stdout.readline(), b'expired\n')
        sock.close()
        self.finished(child, "drained")

    def test_receiver_process_exits_when_coordinator_disconnects(self):
        # Exercise the real service entry point with inherited Unix sockets.
        # Platform and systemd activation metadata are simulated on macOS;
        # this does not demonstrate systemd or Linux peer authentication.
        with tempfile.TemporaryDirectory(prefix="posta-receiver-test-") as directory:
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            listener.bind(str(Path(directory) / "public.sock"))
            listener.listen(4)
            supervisor, coordinator = socket.socketpair()
            notification, notify_sender = socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)
            listener_fd = fcntl.fcntl(listener.fileno(), fcntl.F_DUPFD, 10)
            coordinator_fd = fcntl.fcntl(coordinator.fileno(), fcntl.F_DUPFD, 10)
            notify_fd = fcntl.fcntl(notify_sender.fileno(), fcntl.F_DUPFD, 10)
            read_fd, write_fd = os.pipe()
            module = (ROOT / "server/intake/receiver-service.mjs").as_uri()
            js = f'''
              Object.defineProperty(process,"platform",{{value:"linux"}});
              process.env.LISTEN_PID=String(process.pid); process.env.LISTEN_FDS="1";
              process.env.LISTEN_FDNAMES="public-intake"; process.env.POSTA_INTAKE_CHANNEL_FD="4";
              process.env.POSTA_NOTIFY_FD="5";
              process.env.WATCHDOG_USEC="1000000"; process.env.WATCHDOG_PID=String(process.pid);
              await import({json.dumps(module)}); console.log("ready");
            '''
            pid = os.fork()
            if pid == 0:
                try:
                    os.dup2(listener_fd, 3, inheritable=True)
                    os.dup2(coordinator_fd, 4, inheritable=True)
                    os.dup2(notify_fd, 5, inheritable=True)
                    os.dup2(write_fd, 1, inheritable=True)
                    os.execv(shutil.which("node"), ["node", "--input-type=module", "-e", js])
                finally:
                    os._exit(127)
            os.close(write_fd)
            os.close(listener_fd)
            os.close(coordinator_fd)
            os.close(notify_fd)
            notify_sender.close()
            coordinator.close()
            listener.close()
            reaped = False
            try:
                with os.fdopen(read_fd, "rb") as output:
                    self.assertTrue(select.select([output], [], [], 5)[0], "receiver startup timed out")
                    self.assertEqual(output.readline(), b"ready\n")
                supervisor.settimeout(5)
                self.assertEqual(self.read_frame(supervisor), {"v": 1, "id": 1, "op": "ready", "data": {}})
                self.write_frame(supervisor, {"v": 1, "id": 1, "status": "ready"})
                notification.settimeout(5)
                self.assertTrue(notification.recv(1024).startswith(b"READY=1\n"))
                self.assertEqual(self.read_frame(supervisor), {"v": 1, "id": 2, "op": "ready", "data": {}})
                self.write_frame(supervisor, {"v": 1, "id": 2, "status": "ready"})
                self.assertEqual(notification.recv(1024), b"WATCHDOG=1")
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as http:
                    http.settimeout(3)
                    http.connect(str(Path(directory) / "public.sock"))
                    http.sendall(b"GET /u/fixture HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                    self.assertIn(b" 503 ", http.recv(1024).split(b"\r\n", 1)[0])
                supervisor.close()
                notification.close()
                deadline = time.monotonic() + 5
                while True:
                    finished, status = os.waitpid(pid, os.WNOHANG)
                    if finished:
                        reaped = True
                        break
                    self.assertLess(time.monotonic(), deadline, "receiver did not stop")
                    time.sleep(0.02)
                self.assertEqual(os.waitstatus_to_exitcode(status), 1)
            finally:
                supervisor.close()
                if not reaped:
                    os.kill(pid, signal.SIGKILL)
                    os.waitpid(pid, 0)

    def test_partial_body_times_out_before_coordinator_call(self):
        sock, child = self.launch('''
          const sideEffect=async()=>{process.exitCode=1;};
          const session=serveIntakePeer(fd,{submitUnsubscribe:sideEffect,submitSns:sideEffect},100);
          await session.drained; console.log("closed");
        ''')
        sock.sendall(struct.pack("!I", 20) + b'{')
        self.assertEqual(sock.recv(1), b'')
        self.finished(child, "closed")

    def test_peer_scheduler_cannot_forge_persistence_without_calling_coordinator(self):
        sock, child = self.launch('''
          const submit=async()=>{process.exitCode=1;};
          const fake=async()=>({status:"persisted",clean:false,httpAcknowledgementPermitted:false});
          const session=serveIntakePeer(fd,{submitUnsubscribe:submit,submitSns:submit},2000,()=>{},()=>{},fake);
          await session.drained; console.log("closed");
        ''')
        self.write_frame(sock, {"v": 1, "id": 1, "op": "unsubscribe", "data": "fixture"})
        self.assertEqual(self.read_frame(sock)["status"], "unavailable")
        self.finished(child, "closed")

    def test_peer_scheduler_repeated_callback_drains_work_without_acknowledging(self):
        sock, child = self.launch('''
          const submit=async()=>{console.log("started"); await new Promise(r=>setTimeout(r,100));
            console.log("settled");return {status:"persisted",clean:false,httpAcknowledgementPermitted:false};};
          const repeated=async(action)=>{action(); action();};
          const session=serveIntakePeer(fd,{submitUnsubscribe:submit,submitSns:submit},2000,()=>{},()=>{},repeated);
          await session.drained; console.log("closed");
        ''')
        self.write_frame(sock, {"v": 1, "id": 1, "op": "unsubscribe", "data": "fixture"})
        self.assertEqual(self.read_frame(sock)["status"], "unavailable")
        self.finished(child, "started\nsettled\nclosed")

    def test_peer_scheduler_late_callback_cannot_start_coordinator(self):
        sock, child = self.launch('''
          const submit=async()=>{process.exitCode=1;};
          const late=async(action)=>{setTimeout(()=>{try {action();} catch {console.log("rejected");}},100);
            return {status:"persisted",clean:false,httpAcknowledgementPermitted:false};};
          const session=serveIntakePeer(fd,{submitUnsubscribe:submit,submitSns:submit},2000,()=>{},()=>{},late);
          await session.drained; await new Promise(r=>setTimeout(r,150)); console.log("closed");
        ''')
        self.write_frame(sock, {"v": 1, "id": 1, "op": "unsubscribe", "data": "fixture"})
        self.assertEqual(self.read_frame(sock)["status"], "unavailable")
        self.finished(child, "rejected\nclosed")

    def test_peer_rechecks_admission_when_scheduled_action_starts(self):
        sock, child = self.launch('''
          let admitted=true;
          const submit=async()=>{process.exitCode=1;};
          const guard=()=>{if(!admitted) throw Error("revoked");};
          const delayed=async(action)=>{admitted=false; await new Promise(r=>setTimeout(r,20)); return action();};
          const session=serveIntakePeer(fd,{submitUnsubscribe:submit,submitSns:submit},2000,guard,()=>{},delayed);
          await session.drained; console.log("closed");
        ''')
        self.write_frame(sock, {"v": 1, "id": 1, "op": "unsubscribe", "data": "fixture"})
        self.assertEqual(self.read_frame(sock)["status"], "unavailable")
        self.finished(child, "closed")

    def test_version_and_operation_are_checked_before_dispatch(self):
        for value in ({"v": 2, "id": 1, "op": "unsubscribe", "data": "x"},
                      {"v": 1, "id": 1, "op": "send", "data": {}},
                      {"v": 1, "id": 1, "op": "unsubscribe", "data": "x", "tenant": "other"}):
            with self.subTest(value=value):
                sock, child = self.launch('''
                  const sideEffect=async()=>{process.exitCode=1;};
                  const session=serveIntakePeer(fd,{submitUnsubscribe:sideEffect,submitSns:sideEffect},1000);
                  await session.drained; console.log("closed");
                ''')
                self.write_frame(sock, value)
                self.finished(child, "closed")

    def test_coordinator_drains_work_after_disconnect(self):
        sock, child = self.launch('''
          const submit=async()=>{console.log("started"); await new Promise(r=>setTimeout(r,250));
            console.log("persisted");return {status:"persisted",clean:false,httpAcknowledgementPermitted:false};};
          const session=serveIntakePeer(fd,{submitUnsubscribe:submit,submitSns:submit},2000);
          await session.closed; console.log("closed");
          await session.drained; console.log("drained");
        ''')
        self.write_frame(sock, {"v": 1, "id": 1, "op": "unsubscribe", "data": "fixture"})
        self.assertEqual(child.stdout.readline(), b'started\n')
        sock.close()
        self.finished(child, "closed\npersisted\ndrained")
