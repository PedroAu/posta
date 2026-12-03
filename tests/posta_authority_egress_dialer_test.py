import hashlib
import errno
import importlib.util
import json
from pathlib import Path
import socket
import types
import unittest
from unittest.mock import MagicMock, patch


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "posta_authority_egress_dialer",
    ROOT / "scripts/posta-authority-egress-dialer.py",
)
DIALER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(DIALER)


def state(**overrides):
    value = {
        "version": 1,
        "bootId": "11111111-1111-4111-8111-111111111111",
        "configDigest": "a" * 64,
        "fqdn": "autoridade-posta.rhcursos.com.br",
        "port": 443,
        "dialerUid": 123,
        "addresses": ["8.8.8.8", "2606:4700:4700::1111"],
        "refreshedAt": "2023-11-14T22:13:20Z",
        "refreshedMonotonicNs": 10_000_000_000,
        "expiresMonotonicNs": 40_000_000_000,
        "elementTtlSeconds": 30,
    }
    value.update(overrides)
    unsigned = dict(value)
    value["rulesetDigest"] = hashlib.sha256(
        json.dumps(unsigned, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    return value


class AuthorityEgressDialerTest(unittest.TestCase):
    def test_accept_ignores_only_interrupted_and_aborted_connections(self):
        listener = MagicMock()
        for number in (errno.EINTR, errno.ECONNABORTED):
            with self.subTest(number=number):
                listener.accept.side_effect = OSError(number, "sensitive detail")
                self.assertFalse(DIALER.serve_one(listener, 222, 123, lambda: False))

    def test_accept_other_error_is_fatal_without_detail(self):
        listener = MagicMock()
        listener.accept.side_effect = OSError(errno.EBADF, "sensitive detail")
        with self.assertRaises(DIALER.DialerStageError) as raised:
            DIALER.serve_one(listener, 222, 123, lambda: False)
        self.assertEqual(raised.exception.stage, "accept")
        self.assertNotIn("sensitive detail", str(raised.exception))

    def test_peer_error_is_fatal_without_detail_and_close_failure_is_ignored(self):
        listener = MagicMock()
        client = MagicMock()
        listener.accept.return_value = (client, None)
        client.getsockopt.side_effect = OSError(errno.EIO, "sensitive detail")
        client.close.side_effect = OSError(errno.EIO, "close detail")
        with patch.object(DIALER.socket, "SO_PEERCRED", 17, create=True), self.assertRaises(
            DIALER.DialerStageError
        ) as raised:
            DIALER.serve_one(listener, 222, 123, lambda: False)
        self.assertEqual(raised.exception.stage, "peer")
        self.assertNotIn("sensitive detail", str(raised.exception))
        client.close.assert_called_once_with()

    def test_listener_timeout_is_configured_once_during_initialization(self):
        listener = MagicMock()
        with patch.object(DIALER, "listener_from_systemd", return_value=listener):
            self.assertIs(DIALER.initialize_listener(222), listener)
        listener.settimeout.assert_called_once_with(1)

    def test_relay_treats_one_way_broken_pipe_as_tunnel_close(self):
        left, left_peer = socket.socketpair()
        right, right_peer = socket.socketpair()
        self.addCleanup(left.close)
        self.addCleanup(left_peer.close)
        self.addCleanup(right.close)
        self.addCleanup(right_peer.close)
        right_peer.close()
        left_peer.sendall(b"request")
        left_peer.shutdown(socket.SHUT_WR)
        DIALER.relay(left, right)

    def test_state_requires_current_boot_uid_expiry_and_global_sorted_addresses(self):
        value = state()
        self.assertEqual(
            DIALER.capture_state(
                value,
                expected_uid=123,
                now_ns=20_000_000_000,
                boot_id=value["bootId"],
            ),
            value,
        )
        mutations = (
            ({"dialerUid": 124}, 20_000_000_000, value["bootId"]),
            ({"bootId": "22222222-2222-4222-8222-222222222222"}, 20_000_000_000, value["bootId"]),
            ({}, 40_000_000_000, value["bootId"]),
            ({"addresses": ["127.0.0.1"]}, 20_000_000_000, value["bootId"]),
            ({"addresses": ["10.0.0.1"]}, 20_000_000_000, value["bootId"]),
            ({"addresses": ["2606:4700:4700::1111", "8.8.8.8"]}, 20_000_000_000, value["bootId"]),
            ({"port": 8443}, 20_000_000_000, value["bootId"]),
        )
        for overrides, now, boot in mutations:
            with self.subTest(overrides=overrides), self.assertRaisesRegex(
                RuntimeError, "unavailable"
            ):
                DIALER.capture_state(
                    state(**overrides), expected_uid=123, now_ns=now, boot_id=boot
                )

    def test_state_rejects_semantically_valid_but_wrong_digest(self):
        value = state()
        value["rulesetDigest"] = "f" * 64
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            DIALER.capture_state(
                value,
                expected_uid=123,
                now_ns=20_000_000_000,
                boot_id=value["bootId"],
            )

    def test_connector_uses_only_snapshot_addresses_and_tcp_443(self):
        sockets = []

        def create(family, kind):
            current = MagicMock()
            current.family = family
            if not sockets:
                current.connect.side_effect = OSError("first unavailable")
            sockets.append(current)
            return current

        with patch.object(DIALER.socket, "socket", side_effect=create):
            connected = DIALER.connect_allowed(state())
        self.assertIs(connected, sockets[1])
        sockets[0].connect.assert_called_once_with(("8.8.8.8", 443))
        sockets[1].connect.assert_called_once_with(
            ("2606:4700:4700::1111", 443, 0, 0)
        )
        sockets[0].close.assert_called_once()

    def test_public_constants_expose_no_destination_argument_or_credentials(self):
        source = (ROOT / "scripts/posta-authority-egress-dialer.py").read_text()
        self.assertIn("len(sys.argv) == 1", source)
        self.assertNotIn("CREDENTIALS_DIRECTORY =", source)
        self.assertNotRegex(source, r"SendEmail|ReceiveMessage|DeleteMessage|TransactWrite")
        self.assertEqual(DIALER.SOCKET_PATH, Path("/run/posta-authority-egress/dial.sock"))

    def test_observer_pin_requires_exact_systemd_main_pid_and_live_pidfd(self):
        peer = (321, 222, 333)
        with patch.object(DIALER.os, "pidfd_open", return_value=9, create=True), patch.object(
            DIALER, "service_identity", return_value=("a" * 32, "/fixed")
        ) as identity, patch.object(DIALER.select, "poll") as poll:
            poll.return_value.poll.return_value = []
            self.assertEqual(
                DIALER.pin_observer(peer, 222),
                (9, 321, "a" * 32, "/fixed"),
            )
            identity.assert_called_once_with(321, 222, initial=True)
        with patch.object(DIALER.os, "pidfd_open", return_value=9, create=True), patch.object(
            DIALER, "service_identity", side_effect=RuntimeError("mismatch")
        ), patch.object(DIALER.os, "close") as close, patch.object(
            DIALER.select, "poll"
        ) as poll, self.assertRaisesRegex(RuntimeError, "mismatch"):
            poll.return_value.poll.return_value = []
            DIALER.pin_observer(peer, 222)
        close.assert_called_once_with(9)

    def test_systemd_identity_does_not_require_cross_uid_proc_exe_access(self):
        cgroup = "/system.slice/system-posta.slice/posta-authority-observer.service"
        result = types.SimpleNamespace(
            stdout=(
                "ActiveState=active\n"
                "MainPID=321\n"
                f"InvocationID={'a' * 32}\n"
                f"ControlGroup={cgroup}\n"
                "Restart=no\n"
                "User=posta-authority-observer\n"
            )
        )
        status = "State:\tS (sleeping)\nUid:\t222\t222\t222\t222\n"
        with patch.object(DIALER.subprocess, "run", return_value=result), patch.object(
            DIALER, "process_cgroup", return_value=cgroup
        ), patch.object(DIALER.Path, "read_text", return_value=status), patch.object(
            DIALER.Path,
            "resolve",
            side_effect=AssertionError("dialer must not read a cross-UID proc exe link"),
        ):
            self.assertEqual(DIALER.service_identity(321, 222), ("a" * 32, cgroup))

    def test_initial_identity_accepts_activating_but_recheck_requires_active(self):
        cgroup = "/system.slice/system-posta.slice/posta-authority-observer.service"
        result = types.SimpleNamespace(
            stdout=(
                "ActiveState=activating\n"
                "MainPID=321\n"
                f"InvocationID={'a' * 32}\n"
                f"ControlGroup={cgroup}\n"
                "Restart=no\n"
                "User=posta-authority-observer\n"
            )
        )
        status = "State:\tS (sleeping)\nUid:\t222\t222\t222\t222\n"
        with patch.object(DIALER.subprocess, "run", return_value=result), patch.object(
            DIALER, "process_cgroup", return_value=cgroup
        ), patch.object(DIALER.Path, "read_text", return_value=status):
            self.assertEqual(
                DIALER.service_identity(321, 222, initial=True),
                ("a" * 32, cgroup),
            )
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                DIALER.service_identity(321, 222)

    def test_initial_identity_rejects_wrong_main_pid_uid_and_cgroup(self):
        cgroup = "/system.slice/system-posta.slice/posta-authority-observer.service"
        base = {
            "ActiveState": "activating",
            "MainPID": "321",
            "InvocationID": "a" * 32,
            "ControlGroup": cgroup,
            "Restart": "no",
            "User": "posta-authority-observer",
        }
        cases = (
            ({"MainPID": "322"}, cgroup, "State:\tS (sleeping)\nUid:\t222\t222\t222\t222\n"),
            ({"ControlGroup": "/wrong"}, "/wrong", "State:\tS (sleeping)\nUid:\t222\t222\t222\t222\n"),
            ({}, cgroup, "State:\tS (sleeping)\nUid:\t223\t223\t223\t223\n"),
        )
        for fields, observed_cgroup, status in cases:
            values = {**base, **fields}
            result = types.SimpleNamespace(
                stdout="".join(f"{name}={value}\n" for name, value in values.items())
            )
            with self.subTest(fields=fields, status=status), patch.object(
                DIALER.subprocess, "run", return_value=result
            ), patch.object(
                DIALER, "process_cgroup", return_value=observed_cgroup
            ), patch.object(
                DIALER.Path, "read_text", return_value=status
            ), self.assertRaisesRegex(RuntimeError, "unavailable"):
                DIALER.service_identity(321, 222, initial=True)

    def test_failure_stage_is_fixed_and_does_not_expose_cause(self):
        with self.assertRaises(DIALER.DialerStageError) as raised:
            DIALER.fail_stage(
                "pin", lambda: (_ for _ in ()).throw(RuntimeError("secret detail"))
            )
        self.assertEqual(raised.exception.stage, "pin")
        self.assertEqual(str(raised.exception), "authority egress dialer unavailable")


if __name__ == "__main__":
    unittest.main()
