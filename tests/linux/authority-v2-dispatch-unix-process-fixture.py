#!/usr/bin/env python3
"""Real Linux process fixture for the V2 Unix dispatcher bridge.

This is deliberately a small process-level regression test.  It requires a
root test container so the service and coordinator can run as different UIDs;
it never uses the Posta production paths or any AWS resource.
"""

import importlib.util
import io
import os
from pathlib import Path
import socket
import tempfile
import time
import traceback
import unittest


ROOT = Path(__file__).resolve().parents[2]
SERVICE_SOURCE = ROOT / "scripts" / "posta-authority-v2-dispatch-unix-service.py"
PEER_SOURCE = ROOT / "scripts" / "posta-authority-v2-dispatch-unix-peer.py"


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SERVICE = _load("posta_authority_v2_dispatch_unix_service_process_fixture", SERVICE_SOURCE)
PEER = _load("posta_authority_v2_dispatch_unix_peer_process_fixture", PEER_SOURCE)


class AuthorityV2DispatchUnixProcessFixture(unittest.TestCase):
    @unittest.skipUnless(
        os.uname().sysname.lower() == "linux",
        "requires Linux AF_UNIX credentials",
    )
    @unittest.skipUnless(os.geteuid() == 0, "requires root to create two service UIDs")
    def test_two_authenticated_requests_use_fresh_connections_and_eof(self):
        coordinator_uid = 1000
        dispatcher_uid = 1001
        requests = [
            b'{"body":"{}","method":"observe","protocol":"'
            + SERVICE.FRAME_PROTOCOL.encode("ascii")
            + b'"}\n',
            b'{"body":"{}","method":"observeHead","protocol":"'
            + SERVICE.FRAME_PROTOCOL.encode("ascii")
            + b'"}\n',
        ]
        responses = [b'{"result":"closed-1"}\n', b'{"result":"closed-2"}\n']
        config = {
            "protocol": SERVICE.PROTOCOL,
            "installationId": "posta-rhcursos",
            "storeId": "main",
            "generationId": "generation-2",
            "epochId": "epoch-2",
            "coordinatorUid": coordinator_uid,
            "dispatcherUid": dispatcher_uid,
            "socketPath": "",
        }

        with tempfile.TemporaryDirectory(prefix="posta-v2-dispatch-unix-") as directory:
            os.chmod(directory, 0o755)
            socket_path = str(Path(directory) / "control.sock")
            config["socketPath"] = socket_path
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            listener.bind(socket_path)
            listener.listen(2)
            os.chown(socket_path, coordinator_uid, dispatcher_uid)
            os.chmod(socket_path, 0o660)

            service_pid = os.fork()
            if service_pid == 0:
                try:
                    os.setgid(dispatcher_uid)
                    os.setuid(dispatcher_uid)
                    listener.settimeout(8)
                    for expected, response in zip(requests, responses):
                        connection, _address = listener.accept()

                        def dispatch(frame, expected=expected, response=response):
                            if frame != expected:
                                raise AssertionError("dispatcher received an unexpected frame")
                            return response

                        SERVICE.serve_connection(connection, config, dispatch)
                        connection.close()
                    os._exit(0)
                except BaseException:
                    traceback.print_exc()
                    os._exit(2)

            peer_pid = os.fork()
            if peer_pid == 0:
                try:
                    os.setgid(coordinator_uid)
                    os.setuid(coordinator_uid)
                    os.environ.update(
                        NODE_ENV="production",
                        POSTA_PROCESS_ROLE="intake-coordinator-authority-v2-peer",
                    )
                    PEER.SOCKET_PATH = socket_path
                    PEER.sys.argv = ["posta-authority-v2-dispatch-unix-peer.py"]

                    for request, expected_response in zip(requests, responses):
                        def connect():
                            connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                            connection.settimeout(8)
                            connection.connect(socket_path)
                            return connection

                        output = io.BytesIO()
                        PEER.run(
                            config=config,
                            connection_factory=connect,
                            stdin=io.BytesIO(request),
                            stdout=output,
                        )
                        if output.getvalue() != expected_response:
                            raise AssertionError("peer received an unexpected response")
                    os._exit(0)
                except BaseException:
                    traceback.print_exc()
                    os._exit(3)

            deadline = time.monotonic() + 12
            statuses = {}
            while len(statuses) < 2 and time.monotonic() < deadline:
                for child in (service_pid, peer_pid):
                    if child in statuses:
                        continue
                    waited, status = os.waitpid(child, os.WNOHANG)
                    if waited:
                        statuses[child] = os.waitstatus_to_exitcode(status)
                time.sleep(0.02)

            for child in (service_pid, peer_pid):
                if child not in statuses:
                    try:
                        os.kill(child, 9)
                    except ProcessLookupError:
                        pass
                    _, status = os.waitpid(child, 0)
                    statuses[child] = os.waitstatus_to_exitcode(status)
            listener.close()

            self.assertEqual(
                statuses,
                {service_pid: 0, peer_pid: 0},
                "real Linux authenticated two-request bridge failed",
            )

    @unittest.skipUnless(
        os.uname().sysname.lower() == "linux",
        "requires Linux AF_UNIX credentials",
    )
    @unittest.skipUnless(os.geteuid() == 0, "requires root to create two service UIDs")
    def test_persistent_channel_processes_two_frames_through_two_service_connections(self):
        """The persistent FD23 channel is only a launcher channel.

        The peer process must retain the coordinator channel while creating a
        fresh authenticated service connection for each frame.  This models
        the Node/stdio launcher topology and catches accidental reuse of one
        half-closed service socket.
        """
        coordinator_uid = 1000
        dispatcher_uid = 1001
        requests = [
            b'{"body":"{}","method":"observe","protocol":"'
            + SERVICE.FRAME_PROTOCOL.encode("ascii")
            + b'"}\n',
            b'{"body":"{}","method":"observeHead","protocol":"'
            + SERVICE.FRAME_PROTOCOL.encode("ascii")
            + b'"}\n',
        ]
        responses = [b'{"result":"channel-1"}\n', b'{"result":"channel-2"}\n']
        config = {
            "protocol": SERVICE.PROTOCOL,
            "installationId": "posta-rhcursos",
            "storeId": "main",
            "generationId": "generation-2",
            "epochId": "epoch-2",
            "coordinatorUid": coordinator_uid,
            "dispatcherUid": dispatcher_uid,
            "socketPath": "",
        }

        with tempfile.TemporaryDirectory(prefix="posta-v2-dispatch-channel-") as directory:
            os.chmod(directory, 0o755)
            socket_path = str(Path(directory) / "control.sock")
            config["socketPath"] = socket_path
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            listener.bind(socket_path)
            listener.listen(2)
            os.chown(socket_path, coordinator_uid, dispatcher_uid)
            os.chmod(socket_path, 0o660)

            service_pid = os.fork()
            if service_pid == 0:
                try:
                    os.setgid(dispatcher_uid)
                    os.setuid(dispatcher_uid)
                    listener.settimeout(8)
                    for expected, response in zip(requests, responses):
                        connection, _address = listener.accept()

                        def dispatch(frame, expected=expected, response=response):
                            if frame != expected:
                                raise AssertionError("dispatcher received an unexpected frame")
                            return response

                        SERVICE.serve_connection(connection, config, dispatch)
                        connection.close()
                    os._exit(0)
                except BaseException:
                    traceback.print_exc()
                    os._exit(2)

            coordinator_pid = os.fork()
            if coordinator_pid == 0:
                try:
                    os.setgid(coordinator_uid)
                    os.setuid(coordinator_uid)
                    os.environ.update(
                        NODE_ENV="production",
                        POSTA_PROCESS_ROLE=PEER.CHANNEL_ROLE,
                    )
                    PEER.SOCKET_PATH = socket_path
                    PEER.sys.argv = ["posta-authority-v2-dispatch-unix-peer.py"]
                    coordinator, bridge = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
                    # The Node loader requires the inherited FD23 channel to
                    # be O_NONBLOCK.  Keep the coordinator side blocking so
                    # this fixture can model the stdio caller without a
                    # second polling loop.
                    bridge.setblocking(False)
                    bridge_pid = os.fork()
                    if bridge_pid == 0:
                        try:
                            coordinator.close()
                            PEER.run_channel(
                                config=config,
                                descriptor=bridge.detach(),
                                exchange=PEER.exchange_frame,
                            )
                            os._exit(0)
                        except BaseException:
                            traceback.print_exc()
                            os._exit(3)
                    bridge.close()

                    for request, expected_response in zip(requests, responses):
                        coordinator.sendall(request)
                        output = bytearray()
                        while not output.endswith(b"\n"):
                            chunk = coordinator.recv(4096)
                            if not chunk:
                                raise AssertionError("launcher channel closed before response")
                            output.extend(chunk)
                        if bytes(output) != expected_response:
                            raise AssertionError("launcher received an unexpected response")
                    coordinator.shutdown(socket.SHUT_WR)
                    _, status = os.waitpid(bridge_pid, 0)
                    coordinator.close()
                    if os.waitstatus_to_exitcode(status) != 0:
                        raise AssertionError("persistent peer bridge failed")
                    os._exit(0)
                except BaseException:
                    traceback.print_exc()
                    os._exit(4)

            deadline = time.monotonic() + 12
            statuses = {}
            while len(statuses) < 2 and time.monotonic() < deadline:
                for child in (service_pid, coordinator_pid):
                    if child in statuses:
                        continue
                    waited, status = os.waitpid(child, os.WNOHANG)
                    if waited:
                        statuses[child] = os.waitstatus_to_exitcode(status)
                time.sleep(0.02)

            for child in (service_pid, coordinator_pid):
                if child not in statuses:
                    try:
                        os.kill(child, 9)
                    except ProcessLookupError:
                        pass
                    _, status = os.waitpid(child, 0)
                    statuses[child] = os.waitstatus_to_exitcode(status)
            listener.close()

            self.assertEqual(
                statuses,
                {service_pid: 0, coordinator_pid: 0},
                "persistent FD23 launcher channel failed",
            )


if __name__ == "__main__":
    unittest.main()
