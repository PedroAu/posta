import hashlib
import errno
import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import types
import unittest
from contextlib import ExitStack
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
            identity.assert_called_once_with(321, 222)
        with patch.object(DIALER.os, "pidfd_open", return_value=9, create=True), patch.object(
            DIALER, "service_identity", side_effect=RuntimeError("mismatch")
        ), patch.object(DIALER.os, "close") as close, patch.object(
            DIALER.select, "poll"
        ) as poll, self.assertRaisesRegex(RuntimeError, "mismatch"):
            poll.return_value.poll.return_value = []
            DIALER.pin_observer(peer, 222)
        close.assert_called_once_with(9)

    def identity_tree(self, root, procs="321\n", link="a" * 32, uid=222, cgroup=None, xattr="a" * 32):
        unit = "posta-authority-observer.service"
        group = cgroup or f"/system.slice/system-posta.slice/{unit}"
        proc = root / "proc/321"
        proc.mkdir(parents=True)
        (proc / "cgroup").write_text(f"0::{group}\n")
        (proc / "status").write_text(
            f"State:\tS (sleeping)\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\n"
        )
        procs_dir = root / "sys" / group.lstrip("/")
        procs_dir.mkdir(parents=True)
        self.xattrs = {} if xattr is None else {str(procs_dir): xattr.encode("ascii")}
        (procs_dir / "cgroup.procs").write_text(procs)
        links = root / "run"
        links.mkdir()
        if link is not None:
            os.symlink(link, links / f"invocation:{unit}")
        return group

    def patched_roots(self, root):
        def getxattr(path, name):
            self.assertEqual(name, "user.invocation_id")
            try:
                return self.xattrs[str(path)]
            except KeyError:
                raise OSError(61, "no data") from None

        stack = ExitStack()
        stack.enter_context(patch.multiple(
            DIALER,
            PROC_ROOT=root / "proc",
            CGROUP_ROOT=root / "sys",
            INVOCATION_LINK_DIR=root / "run",
        ))
        stack.enter_context(patch.object(DIALER.os, "getxattr", getxattr, create=True))
        return stack

    def no_spawn(self):
        error = AssertionError("identity must not spawn a process")
        return (
            patch.object(subprocess, "run", side_effect=error),
            patch.object(subprocess, "Popen", side_effect=error),
            patch.object(DIALER.os, "fork", side_effect=error),
            patch.object(DIALER.os, "posix_spawn", side_effect=error),
        )

    def test_identity_uses_only_link_proc_and_cgroup_without_spawning(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            group = self.identity_tree(root)
            spawn = self.no_spawn()
            with self.patched_roots(root), spawn[0], spawn[1], spawn[2], spawn[3]:
                self.assertEqual(DIALER.service_identity(321, 222), ("a" * 32, group))

    def test_identity_rejects_extra_pid_bad_link_uid_or_cgroup(self):
        cases = (
            {"procs": "321\n322\n"},
            {"procs": "322\n"},
            {"procs": ""},
            {"link": None},
            {"link": "A" * 32},
            {"link": "a" * 31},
            {"uid": 223},
            {"cgroup": "/system.slice/other.service"},
            {"cgroup": "/delegated/system.slice/system-posta.slice/posta-authority-observer.service"},
            {"cgroup": "/system.slice/system-posta.slice/sub/posta-authority-observer.service"},
            {"cgroup": "/system.slice/system-posta.slice/xposta-authority-observer.service"},
            {"xattr": "b" * 32},
            {"xattr": None},
        )
        for case in cases:
            with self.subTest(case=case), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                self.identity_tree(root, **case)
                with self.patched_roots(root), self.assertRaises((RuntimeError, OSError)):
                    DIALER.service_identity(321, 222)

    def test_identity_rejects_invocation_link_changed_during_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.identity_tree(root)
            link = root / "run/invocation:posta-authority-observer.service"
            original = DIALER.process_cgroup

            def replace_link(pid):
                result = original(pid)
                link.unlink()
                os.symlink("b" * 32, link)
                return result

            with self.patched_roots(root), patch.object(
                DIALER, "process_cgroup", side_effect=replace_link
            ), self.assertRaisesRegex(RuntimeError, "unavailable"):
                DIALER.service_identity(321, 222)

    def test_failure_stage_is_fixed_and_does_not_expose_cause(self):
        with self.assertRaises(DIALER.DialerStageError) as raised:
            DIALER.fail_stage(
                "pin", lambda: (_ for _ in ()).throw(RuntimeError("secret detail"))
            )
        self.assertEqual(raised.exception.stage, "pin")
        self.assertEqual(str(raised.exception), "authority egress dialer unavailable")


if __name__ == "__main__":
    unittest.main()
