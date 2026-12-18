import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import stat
import types
import unittest
from contextlib import ExitStack
from unittest.mock import MagicMock, patch


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "scripts/posta-witness-egress-dialer.py"
SPEC = importlib.util.spec_from_file_location("posta_witness_egress_dialer", SOURCE)
DIALER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(DIALER)


def state(kind="main", **overrides):
    value = {
        "version": 1,
        "kind": kind,
        "bootId": "11111111-1111-4111-8111-111111111111",
        "configDigest": "a" * 64,
        "fqdn": f"{kind}-witness.example.com",
        "port": 443,
        "dialerUid": 123,
        "addresses": ["8.8.8.8", "2606:4700:4700::1111"],
        "refreshedAt": "2023-11-14T22:13:20Z",
        "refreshedMonotonicNs": 10_000_000_000,
        "expiresMonotonicNs": 40_000_000_000,
        "elementTtlSeconds": 30,
    }
    value.update(overrides)
    value["rulesetDigest"] = hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":")).encode("ascii")
    ).hexdigest()
    return value


class WitnessEgressDialerTest(unittest.TestCase):
    def test_kind_is_fixed_by_unit_environment_and_has_disjoint_resources(self):
        main = DIALER.selected_config({DIALER.KIND_ENV: "main"})
        dlq = DIALER.selected_config({DIALER.KIND_ENV: "dlq"})
        self.assertEqual(main["socket"], Path("/run/posta-authority-egress-v2/main.sock"))
        self.assertEqual(dlq["socket"], Path("/run/posta-authority-egress-v2/dlq.sock"))
        self.assertEqual(main["state"], Path("/run/posta-authority-egress-v2/main-allowlist.json"))
        self.assertEqual(dlq["state"], Path("/run/posta-authority-egress-v2/dlq-allowlist.json"))
        self.assertNotEqual(main["fdname"], dlq["fdname"])
        self.assertNotEqual(main["dialerUser"], dlq["dialerUser"])
        self.assertEqual(main["tag"], b"posta-witness-egress/main/v1\0")
        self.assertEqual(dlq["tag"], b"posta-witness-egress/dlq/v1\0")
        for invalid in ({}, {DIALER.KIND_ENV: "MAIN"}, {DIALER.KIND_ENV: "other"}):
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                DIALER.selected_config(invalid)

    def test_state_binds_kind_uid_boot_expiry_digest_and_global_addresses(self):
        config = DIALER.CONFIGS["main"]
        value = state()
        self.assertEqual(
            DIALER.capture_state(
                value, config, 123, 20_000_000_000, value["bootId"]
            ),
            value,
        )
        mutations = (
            state("dlq"),
            state(dialerUid=124),
            state(addresses=["127.0.0.1"]),
            state(addresses=["10.0.0.1"]),
            state(addresses=["not-an-address"]),
            state(addresses=["2606:4700:4700::1111", "8.8.8.8"]),
            state(port=8443),
            state(fqdn="https://main.example.com"),
            state(
                elementTtlSeconds=121,
                expiresMonotonicNs=131_000_000_000,
            ),
        )
        for invalid in mutations:
            with self.subTest(invalid=invalid), self.assertRaisesRegex(
                RuntimeError, "unavailable"
            ):
                DIALER.capture_state(
                    invalid, config, 123, 20_000_000_000, value["bootId"]
                )
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            DIALER.capture_state(value, config, 123, 40_000_000_000, value["bootId"])

    def test_state_kind_is_covered_by_ruleset_digest(self):
        value = state()
        value["kind"] = "dlq"
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            DIALER.capture_state(
                value,
                DIALER.CONFIGS["dlq"],
                123,
                20_000_000_000,
                value["bootId"],
            )

    def test_connector_uses_only_snapshot_addresses_and_tcp_443(self):
        sockets = []

        def create(family, kind):
            current = MagicMock()
            if not sockets:
                current.connect.side_effect = OSError("first unavailable")
            sockets.append(current)
            return current

        with patch.object(DIALER.socket, "socket", side_effect=create), patch.object(
            DIALER.time, "monotonic", return_value=20
        ):
            connected = DIALER.connect_allowed(state(), lambda: False, 55)
        self.assertIs(connected, sockets[1])
        sockets[0].connect.assert_called_once_with(("8.8.8.8", 443))
        sockets[1].connect.assert_called_once_with(
            ("2606:4700:4700::1111", 443, 0, 0)
        )
        sockets[0].close.assert_called_once_with()

    def test_listener_requires_selected_fdname_socket_owner_group_and_mode(self):
        config = DIALER.CONFIGS["main"]
        listener = MagicMock()
        listener.getsockopt.side_effect = (socket.AF_UNIX, socket.SOCK_STREAM, 1)
        listener.getsockname.return_value = str(config["socket"])
        info = types.SimpleNamespace(
            st_mode=stat.S_IFSOCK | 0o600, st_uid=222, st_gid=333
        )
        environment = {
            "LISTEN_PID": str(os.getpid()),
            "LISTEN_FDS": "1",
            "LISTEN_FDNAMES": "witness-egress-main",
        }
        with patch.dict(DIALER.os.environ, environment, clear=True), patch.object(
            DIALER.socket, "SO_DOMAIN", 39, create=True
        ), patch.object(
            DIALER.socket, "socket", return_value=listener
        ), patch.object(DIALER.Path, "lstat", return_value=info), patch.object(
            DIALER.Path, "resolve", return_value=config["socket"]
        ):
            self.assertIs(DIALER.listener_from_systemd(config, 222, 333), listener)
        with patch.dict(
            DIALER.os.environ,
            {**environment, "LISTEN_FDNAMES": "witness-egress-dlq"},
            clear=True,
        ), self.assertRaisesRegex(RuntimeError, "unavailable"):
            DIALER.listener_from_systemd(config, 222, 333)

    def identity_tree(self, root, procs="321\n", link="a" * 32, uid=222, cgroup=None, xattr="a" * 32):
        unit = "posta-witness-observe.service"
        group = cgroup or f"/system.slice/system-posta.slice/{unit}"
        proc = root / "proc/321"
        proc.mkdir(parents=True)
        (proc / "cgroup").write_text(f"0::{group}\n")
        (proc / "status").write_text(
            f"State:\tS (sleeping)\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\nGid:\t333\t333\t333\t333\n"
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
                self.assertEqual(DIALER.service_identity(321, 222, 333), ("a" * 32, group))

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
            {"cgroup": "/delegated/system.slice/system-posta.slice/posta-witness-observe.service"},
            {"cgroup": "/system.slice/system-posta.slice/sub/posta-witness-observe.service"},
            {"cgroup": "/system.slice/system-posta.slice/xposta-witness-observe.service"},
            {"xattr": "b" * 32},
            {"xattr": None},
        )
        for case in cases:
            with self.subTest(case=case), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                self.identity_tree(root, **case)
                with self.patched_roots(root), self.assertRaises((RuntimeError, OSError)):
                    DIALER.service_identity(321, 222, 333)

    def test_identity_rejects_invocation_link_changed_during_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.identity_tree(root)
            link = root / "run/invocation:posta-witness-observe.service"
            original = DIALER.process_cgroup

            def replace_link(pid):
                result = original(pid)
                link.unlink()
                os.symlink("b" * 32, link)
                return result

            with self.patched_roots(root), patch.object(
                DIALER, "process_cgroup", side_effect=replace_link
            ), self.assertRaisesRegex(RuntimeError, "unavailable"):
                DIALER.service_identity(321, 222, 333)

    def test_peer_pin_rejects_wrong_uid_or_gid_before_pidfd(self):
        for peer in ((321, 223, 333), (321, 222, 334), (1, 222, 333)):
            with self.subTest(peer=peer), patch.object(
                DIALER.os, "pidfd_open", side_effect=AssertionError("must not open"),
                create=True,
            ), self.assertRaisesRegex(RuntimeError, "unavailable"):
                DIALER.pin_observer(peer, 222, 333)

    def test_peer_pin_is_rechecked_during_relay(self):
        peer = (321, 222, 333)
        with patch.object(DIALER.os, "pidfd_open", return_value=9, create=True), patch.object(
            DIALER, "service_identity", return_value=("a" * 32, "/fixed")
        ) as identity, patch.object(DIALER.select, "poll") as poll:
            poll.return_value.poll.return_value = []
            pin = DIALER.pin_observer(peer, 222, 333)
            self.assertEqual(pin, (9, 321, "a" * 32, "/fixed"))
            DIALER.check_observer_pin(pin, 222, 333)
        self.assertEqual(identity.call_count, 2)

    def test_deadlines_are_absolute_and_idle_bounded(self):
        DIALER.assert_deadlines(0, 20, 34.999)
        DIALER.assert_deadlines(0, 20, 29.999, 30)
        for values in ((0, 20, 35, None), (0, 10, 25, None), (0, 20, 30, 30)):
            with self.subTest(values=values), self.assertRaisesRegex(
                RuntimeError, "unavailable"
            ):
                DIALER.assert_deadlines(*values)

    def test_connect_uses_one_total_window_and_rejects_expiry_or_stop(self):
        value = state(addresses=["8.8.8.8", "9.9.9.9"])
        sockets = []

        def create(*_args):
            current = MagicMock()
            current.connect.side_effect = OSError("unavailable")
            sockets.append(current)
            return current

        with patch.object(DIALER.socket, "socket", side_effect=create), patch.object(
            DIALER.time, "monotonic", side_effect=(39.0, 39.0, 40.0)
        ), self.assertRaisesRegex(RuntimeError, "unavailable"):
            DIALER.connect_allowed(value, lambda: False, 50)
        self.assertEqual(len(sockets), 1)
        sockets[0].settimeout.assert_called_once_with(1.0)

        with patch.object(
            DIALER.socket, "socket", side_effect=AssertionError("must not connect")
        ), patch.object(DIALER.time, "monotonic", return_value=20), self.assertRaisesRegex(
            RuntimeError, "unavailable"
        ):
            DIALER.connect_allowed(value, lambda: True, 50)

    def test_connect_closes_when_expiry_or_stop_wins_after_connect(self):
        for stopped, clock in (
            (lambda: False, (39.0, 39.0, 40.0)),
            (MagicMock(side_effect=(False, True)), (20.0, 20.0, 20.0)),
        ):
            outbound = MagicMock()
            with self.subTest(clock=clock), patch.object(
                DIALER.socket, "socket", return_value=outbound
            ), patch.object(
                DIALER.time, "monotonic", side_effect=clock
            ), self.assertRaisesRegex(RuntimeError, "unavailable"):
                DIALER.connect_allowed(
                    state(addresses=["8.8.8.8"]), stopped, 50
                )
            outbound.close.assert_called_once_with()

    def test_relay_rechecks_deadline_after_slow_peer_check_before_io(self):
        left = MagicMock()
        right = MagicMock()
        selector = MagicMock()
        selector.select.return_value = [
            (types.SimpleNamespace(fileobj=left), DIALER.selectors.EVENT_READ)
        ]
        clock = iter((0.0, 0.0, 31.0))

        def slow_peer():
            return None

        with patch.object(
            DIALER.selectors, "DefaultSelector", return_value=selector
        ), patch.object(
            DIALER.time, "monotonic", side_effect=lambda: next(clock)
        ), self.assertRaisesRegex(RuntimeError, "unavailable"):
            DIALER.relay(
                left,
                right,
                assert_peer=slow_peer,
                absolute_deadline=30.0,
            )
        selector.select.assert_not_called()
        left.recv.assert_not_called()
        left.send.assert_not_called()
        right.recv.assert_not_called()
        right.send.assert_not_called()

    def test_serve_uses_only_selected_state_and_closes_all_resources(self):
        listener = MagicMock()
        client = MagicMock()
        outbound = MagicMock()
        listener.accept.return_value = (client, None)
        client.getsockopt.return_value = DIALER.CRED.pack(321, 222, 333)
        selected = DIALER.CONFIGS["main"]
        events = []
        client.sendall.side_effect = lambda _value: events.append("tag")
        with patch.object(DIALER, "pin_observer", return_value=(9, 321, "a" * 32, "/fixed")), patch.object(
            DIALER, "load_state", return_value=state(expiresMonotonicNs=10**30)
        ) as load, patch.object(
            DIALER, "connect_allowed",
            side_effect=lambda _state, _stopped, _deadline: events.append("connect") or outbound,
        ), patch.object(DIALER, "relay") as relay, patch.object(
            DIALER.os, "close"
        ) as close, patch.object(DIALER.socket, "SO_PEERCRED", 17, create=True):
            relay.side_effect = lambda *_args, **_kwargs: events.append("relay")
            self.assertTrue(
                DIALER.serve_one(listener, selected, 222, 333, 123, lambda: False)
            )
        load.assert_called_once_with(selected, expected_uid=123)
        relay.assert_called_once()
        client.sendall.assert_called_once_with(b"posta-witness-egress/main/v1\0")
        client.settimeout.assert_called_once()
        self.assertEqual(events, ["connect", "tag", "relay"])
        outbound.close.assert_called_once_with()
        client.close.assert_called_once_with()
        close.assert_called_once_with(9)
        client.recv.assert_not_called()

    def test_principals_reject_any_uid_or_gid_alias(self):
        def account(name, uid, gid):
            return types.SimpleNamespace(pw_name=name, pw_uid=uid, pw_gid=gid)

        valid = {
            "posta-witness-observer": account("observer", 101, 201),
            "posta-witness-egress-main": account("main", 102, 202),
            "posta-witness-egress-dlq": account("dlq", 103, 203),
        }
        with patch.object(DIALER.pwd, "getpwnam", side_effect=valid.get):
            observer, dialers = DIALER.resolve_principals()
        self.assertEqual(observer.pw_uid, 101)
        self.assertEqual({item.pw_uid for item in dialers.values()}, {102, 103})

        for mutation in (
            {"posta-witness-egress-dlq": account("dlq", 102, 203)},
            {"posta-witness-egress-dlq": account("dlq", 103, 202)},
            {"posta-witness-egress-main": account("main", 101, 202)},
        ):
            values = {**valid, **mutation}
            with self.subTest(mutation=mutation), patch.object(
                DIALER.pwd, "getpwnam", side_effect=values.get
            ), self.assertRaisesRegex(RuntimeError, "unavailable"):
                DIALER.resolve_principals()

    def test_accept_only_ignores_timeout_interrupted_and_aborted(self):
        listener = MagicMock()
        listener.accept.side_effect = socket.timeout()
        self.assertFalse(
            DIALER.serve_one(listener, DIALER.CONFIGS["main"], 222, 333, 123, lambda: False)
        )
        for number in (errno.EINTR, errno.ECONNABORTED):
            listener.accept.side_effect = OSError(number, "sensitive")
            self.assertFalse(
                DIALER.serve_one(listener, DIALER.CONFIGS["main"], 222, 333, 123, lambda: False)
            )

    def test_public_surface_has_zero_argv_no_client_destination_and_no_provider_api(self):
        source = SOURCE.read_text(encoding="utf-8")
        self.assertIn("len(sys.argv) == 1", source)
        self.assertIn("POSTA_WITNESS_EGRESS_KIND", source)
        self.assertNotRegex(source, r"SendEmail|ReceiveMessage|DeleteMessage|TransactWrite")
        self.assertNotIn("sys.argv[1]", source)
        self.assertNotIn("client.recv(", source)

    def test_failure_stage_is_fixed_without_cause_detail(self):
        with self.assertRaises(DIALER.DialerStageError) as raised:
            DIALER.fail_stage(
                "pin", lambda: (_ for _ in ()).throw(RuntimeError("secret detail"))
            )
        self.assertEqual(raised.exception.stage, "pin")
        self.assertEqual(str(raised.exception), "witness egress dialer unavailable")


if __name__ == "__main__":
    unittest.main()
