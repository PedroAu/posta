import base64
import hashlib
import importlib.util
import json
from pathlib import Path
import unittest
import tempfile
from types import SimpleNamespace
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "scripts" / "posta_supervisor_role_profile_v2.py"
SPEC = importlib.util.spec_from_file_location("posta_supervisor_role_profile_v2_tested", SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MODULE)


def policy_fixture():
    hooks = {
        "ExecStart": [{
            "path": "/usr/bin/python3",
            "argv": ["/usr/bin/python3", "-I", "-B", "/opt/posta/libexec/role.py"],
            "ignoreFailure": False,
        }],
        "ExecCondition": [], "ExecStartPre": [], "ExecStartPost": [],
        "ExecReload": [], "ExecStop": [], "ExecStopPost": [],
    }
    units = {name: hooks for name in MODULE.UNITS}
    artifacts = {
        "/opt/posta/libexec/role.py": hashlib.sha256(b"role").hexdigest(),
    }
    fragments = {
        name: hashlib.sha256(name.encode()).hexdigest() for name in (
            *MODULE.UNITS,
            "posta-coordinator-supervisor.service",
            "posta-authority-v2-dispatch.service",
            "posta-witness-observe.socket",
            "posta-witness-egress-main.socket",
            "posta-witness-egress-dlq.socket",
        )
    }
    helpers = {
        kind: {
            "parentUnit": "posta-intake-coordinator.service",
            "uid": 21001,
            "gid": 21001,
            "argv": (["/proc/self/fd/24", "-I", "-B", "/proc/self/fd/25"]
                     if kind == "authority" else
                     ["/proc/self/fd/26", "-I", "-B", "/proc/self/fd/27"]),
            "fdSet": ([0, 1, 2, 23, 24, 25]
                       if kind == "authority" else [0, 1, 2, 24, 26, 27]),
            "sourceFd": 25 if kind == "authority" else 27,
            "source": ("/opt/posta/libexec/posta-authority-v2-dispatch-unix-peer.py"
                        if kind == "authority" else
                        "/opt/posta/libexec/posta-witness-observe-peer.py"),
            "sha256": hashlib.sha256(kind.encode()).hexdigest(),
        }
        for kind in ("authority", "witness")
    }
    return {
        "version": 4,
        "profile": "RoleProfileV2",
        "units": units,
        "helpers": helpers,
        "artifacts": artifacts,
        "fragments": fragments,
    }


class RoleProfileV2Test(unittest.TestCase):
    def test_process_that_exited_can_still_have_the_original_start_time(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / '123' / 'stat'
            path.parent.mkdir()
            for state in ('S', 'Z', 'X', 'x', '?'):
                path.write_text(f'123 (coordinator) {state} 42 ' + '0 ' * 17 + '77\n')
                if state == 'S':
                    self.assertEqual(MODULE._proc_starttime(123, proc_root=root), 77)
                else:
                    with self.subTest(state=state), self.assertRaises(RuntimeError):
                        MODULE._proc_starttime(123, proc_root=root)

    def test_address_family_allowlist_is_order_independent_but_exact(self):
        expected = "AF_UNIX AF_INET AF_INET6"
        self.assertTrue(MODULE.sandbox_property_matches("RestrictAddressFamilies", "AF_INET AF_INET6 AF_UNIX", expected))
        for observed in ("", "AF_UNIX AF_INET", "AF_UNIX AF_INET AF_INET6 AF_PACKET",
                         "AF_UNIX AF_INET AF_INET6 AF_UNIX", "~AF_UNIX AF_INET AF_INET6", None):
            with self.subTest(observed=observed):
                self.assertFalse(MODULE.sandbox_property_matches("RestrictAddressFamilies", observed, expected))
        self.assertFalse(MODULE.sandbox_property_matches("PrivateNetwork", "no", "yes"))
        self.assertFalse(MODULE.sandbox_property_matches("ReadWritePaths", "/second /first", "/first /second"))

    def test_rejects_unpinned_helper_source_hash_and_arbitrary_descriptors(self):
        mutations = (
            lambda p: p['helpers']['authority'].update(sha256='e' * 64),
            lambda p: p['artifacts'].update({'/opt/posta/libexec/role.py': 'e' * 64}),
            lambda p: p['fragments'].update({MODULE.UNITS[0]: 'e' * 64}),
            lambda p: p['helpers']['authority'].update(source='/tmp/other.py'),
            lambda p: p['helpers']['witness'].update(sourceFd=26),
            lambda p: p['helpers']['witness']['fdSet'].append(40),
            lambda p: p['helpers']['authority']['argv'].append('--destination=elsewhere'),
        )
        for mutate in mutations:
            raw = policy_fixture()
            mutate(raw)
            profile, _ = self.make_profile(raw)
            with self.subTest(raw=raw['helpers']), self.assertRaises(RuntimeError): profile.load_policy()

    def test_helpers_require_real_gid_as_well_as_uid(self):
        profile, _ = self.make_profile(policy_fixture())
        policy = profile.load_policy()
        helpers = {101: policy['helpers']['authority'], 102: policy['helpers']['witness']}
        with patch.object(profile, '_validate_coordinator_main'), \
                patch.object(MODULE, '_proc_starttime', return_value=42), \
                patch.object(MODULE, '_proc_parent', return_value=100), \
                patch.object(MODULE, '_proc_uid', return_value=21001), \
                patch.object(MODULE, '_proc_exe', return_value='/usr/bin/python3.11'), \
                patch.object(MODULE, '_proc_fd_set', side_effect=lambda pid: set(helpers[pid]['fdSet'])), \
                patch.object(MODULE, '_proc_cmdline', side_effect=lambda pid: list(helpers[pid]['argv'])), \
                patch.object(MODULE, '_proc_fd_digest', side_effect=lambda pid, fd: helpers[pid]['sha256']):
            with patch.object(MODULE, '_proc_gid', return_value=21002):
                with self.assertRaises(RuntimeError):
                    profile._validate_coordinator_helpers(100, frozenset((100, 101, 102)), policy)
            with patch.object(MODULE, '_proc_gid', return_value=21001):
                profile._validate_coordinator_helpers(100, frozenset((100, 101, 102)), policy)

    def test_host_scan_detects_escaped_role_uid_and_mixed_uids(self):
        profile, _ = self.make_profile(policy_fixture())
        unit = MODULE.UNITS[0]
        identities = {user: 21001 + i for i, (user, _) in enumerate(MODULE.ROLE_IDENTITIES.values())}
        lookup = lambda user: SimpleNamespace(pw_uid=identities[user])
        groups = lambda group: SimpleNamespace(gr_gid=identities[group])
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            role = root / '100'; role.mkdir()
            (role / 'status').write_text('Uid:\t21001\t21001\t21001\t21001\nGid:\t21001\t21001\t21001\t21001\n')
            (role / 'cgroup').write_text('0::' + MODULE.GENERATION_PREFIX + unit + '\n')
            unrelated = root / '101'; unrelated.mkdir()
            (unrelated / 'status').write_text('Uid:\t42\t0\t0\t0\n')
            expected = {unit: {'pids': frozenset((100,)), 'cgroup': MODULE.GENERATION_PREFIX + unit}}
            self.assertTrue(profile.verify_host(expected, proc_root=root, user_lookup=lookup, group_lookup=groups))
            original = (role / 'status').read_text()
            (role / 'status').write_text(original.replace('Gid:\t21001\t21001\t21001\t21001', 'Gid:\t21001\t42\t21001\t21001'))
            with self.assertRaises(RuntimeError): profile.verify_host(expected, proc_root=root, user_lookup=lookup, group_lookup=groups)
            (role / 'status').write_text(original)

            (unrelated / 'status').write_text('Uid:\t21001\t21001\t21001\t21001\n')
            (unrelated / 'cgroup').write_text('0::/outside.service\n')
            with self.assertRaises(RuntimeError): profile.verify_host(expected, proc_root=root, user_lookup=lookup, group_lookup=groups)
            (unrelated / 'status').write_text('Uid:\t42\t21001\t0\t0\n')
            with self.assertRaises(RuntimeError): profile.verify_host(expected, proc_root=root, user_lookup=lookup, group_lookup=groups)
            (unrelated / 'status').write_text('Uid:\tmalformed\n')
            with self.assertRaises(RuntimeError): profile.verify_host(expected, proc_root=root, user_lookup=lookup, group_lookup=groups)

    def test_gid_parser_rejects_mixed_and_malformed_groups(self):
        for raw in ('Gid:\t1\t1\t2\t1\n', 'Gid:\t1\t1\t1\n', 'Gid:\t-1\t-1\t-1\t-1\n'):
            with patch.object(MODULE, '_proc_status', return_value=raw), self.assertRaises(RuntimeError):
                MODULE._proc_gid(100)

    def test_starting_coordinator_requires_pinned_launcher_and_partial_helpers(self):
        raw = policy_fixture()
        verifier = SimpleNamespace(calls=[])
        def verify_starting_process(pid, *, processes):
            verifier.calls.append((pid, processes))
            return True
        verifier.verify_starting_process = verify_starting_process
        profile, _encoded = self.make_profile(raw, release_verifier=verifier)
        policy = profile.load_policy()
        unit = "posta-intake-coordinator.service"
        expected_group = MODULE.GENERATION_PREFIX + unit
        props = {
            "ControlGroup": expected_group,
            "Restart": "no", "LoadState": "loaded",
            "FragmentPath": "/etc/systemd/system/" + unit,
            "DropInPaths": "", "NeedDaemonReload": "no",
            "User": MODULE.ROLE_IDENTITIES[unit][0],
            "Group": MODULE.ROLE_IDENTITIES[unit][1],
            "Slice": MODULE.GENERATION_SLICE,
            "ActiveState": "active", "InvocationID": "a" * 32,
            "MainPID": "123", "ControlPID": "0",
        }
        props.update(MODULE.SANDBOX[unit])
        observed = frozenset((123, 124, 125))
        with patch.object(MODULE, "sys_platform_linux_root", return_value=True), \
                patch.object(profile, "_properties", return_value=props), \
                patch.object(profile, "_effective_commands", return_value=policy["units"][unit]), \
                patch.object(MODULE, "_proc_cmdline", return_value=list(policy["units"][unit]["ExecStart"][0][1])), \
                patch.object(MODULE, "_proc_cgroup", return_value="0::" + expected_group + "\n"):
            self.assertIsNone(profile.role_identity(unit, cgroup_processes=observed,
                                                    allow_starting=True, policy=policy))
        self.assertEqual(verifier.calls, [(123, (123, 124, 125))])

    def test_starting_coordinator_rejects_unverified_or_non_starting_observation(self):
        raw = policy_fixture()
        profile, _encoded = self.make_profile(raw)
        policy = profile.load_policy()
        unit = "posta-intake-coordinator.service"
        expected_group = MODULE.GENERATION_PREFIX + unit
        props = {
            "ControlGroup": expected_group, "Restart": "no", "LoadState": "loaded",
            "FragmentPath": "/etc/systemd/system/" + unit, "DropInPaths": "",
            "NeedDaemonReload": "no", "User": MODULE.ROLE_IDENTITIES[unit][0],
            "Group": MODULE.ROLE_IDENTITIES[unit][1], "Slice": MODULE.GENERATION_SLICE,
            "ActiveState": "active", "InvocationID": "a" * 32,
            "MainPID": "123", "ControlPID": "0",
        }
        props.update(MODULE.SANDBOX[unit])
        kwargs = dict(cgroup_processes=frozenset((123,)), policy=policy)
        with patch.object(MODULE, "sys_platform_linux_root", return_value=True), \
                patch.object(profile, "_properties", return_value=props), \
                patch.object(profile, "_effective_commands", return_value=policy["units"][unit]), \
                patch.object(MODULE, "_proc_cmdline", return_value=list(policy["units"][unit]["ExecStart"][0][1])), \
                patch.object(MODULE, "_proc_cgroup", return_value="0::" + expected_group + "\n"):
            with self.assertRaises(RuntimeError):
                profile.role_identity(unit, allow_starting=True, **kwargs)
            with self.assertRaises(RuntimeError):
                profile.role_identity(unit, allow_starting=False, **kwargs)

        class RejectingVerifier:
            def verify_starting_process(self, pid, *, processes):
                return False
        profile, _encoded = self.make_profile(raw, release_verifier=RejectingVerifier())
        policy = profile.load_policy()
        with patch.object(MODULE, "sys_platform_linux_root", return_value=True), \
                patch.object(profile, "_properties", return_value=props), \
                patch.object(profile, "_effective_commands", return_value=policy["units"][unit]), \
                patch.object(MODULE, "_proc_cmdline", return_value=list(policy["units"][unit]["ExecStart"][0][1])), \
                patch.object(MODULE, "_proc_cgroup", return_value="0::" + expected_group + "\n"), \
                self.assertRaises(RuntimeError):
            profile.role_identity(unit, allow_starting=True,
                                  cgroup_processes=frozenset((123,)), policy=policy)

    def test_egress_role_rejects_child_process_in_cgroup_without_loosening(self):
        # Regression for the dialer spawning a child during inspection: a
        # {pid} snapshot is accepted, {pid, child} is refused.
        raw = policy_fixture()
        profile, _encoded = self.make_profile(raw)
        policy = profile.load_policy()
        unit = "posta-witness-egress-main.service"
        group = MODULE.GENERATION_PREFIX + unit
        props = {
            "ControlGroup": group, "Restart": "no", "LoadState": "loaded",
            "FragmentPath": "/etc/systemd/system/" + unit, "DropInPaths": "",
            "NeedDaemonReload": "no", "User": MODULE.ROLE_IDENTITIES[unit][0],
            "Group": MODULE.ROLE_IDENTITIES[unit][1], "Slice": MODULE.GENERATION_SLICE,
            "ActiveState": "active", "InvocationID": "a" * 32,
            "MainPID": "123", "ControlPID": "0",
            **MODULE.SANDBOX[unit],
        }
        with patch.object(MODULE, "sys_platform_linux_root", return_value=True), \
                patch.object(profile, "_properties", return_value=props), \
                patch.object(profile, "_effective_commands", return_value=policy["units"][unit]), \
                patch.object(MODULE, "_proc_cmdline", return_value=list(policy["units"][unit]["ExecStart"][0][1])), \
                patch.object(MODULE, "_proc_cgroup", return_value="0::" + group + "\n"):
            self.assertEqual(
                profile.role_identity(unit, cgroup_processes=frozenset((123,)), policy=policy)[1], 123)
            for allow_starting in (False, True):
                with self.subTest(allow_starting=allow_starting), self.assertRaises(RuntimeError):
                    profile.role_identity(unit, cgroup_processes=frozenset((123, 124)),
                                          allow_starting=allow_starting, policy=policy)

    def test_helper_uid_and_gid_are_independent_identities(self):
        raw = policy_fixture()
        for helper in raw["helpers"].values():
            helper["gid"] = 22001
        profile, _ = self.make_profile(raw)
        checked = profile.load_policy()
        for helper in checked["helpers"].values():
            self.assertEqual((helper["uid"], helper["gid"]), (21001, 22001))

    def test_node_after_exec_is_verified_during_bootstrap_instead_of_staying_starting(self):
        profile, _ = self.make_profile(policy_fixture(), release_verifier=object())
        policy = profile.load_policy()
        unit = "posta-intake-coordinator.service"
        group = MODULE.GENERATION_PREFIX + unit
        processes = frozenset((123, 124, 125))
        props = {
            "ControlGroup": group, "Restart": "no", "LoadState": "loaded",
            "FragmentPath": "/etc/systemd/system/" + unit, "DropInPaths": "",
            "NeedDaemonReload": "no", "User": MODULE.ROLE_IDENTITIES[unit][0],
            "Group": MODULE.ROLE_IDENTITIES[unit][1], "Slice": MODULE.GENERATION_SLICE,
            "ActiveState": "active", "InvocationID": "a" * 32,
            "MainPID": "123", "ControlPID": "0",
            **MODULE.SANDBOX[unit],
        }
        with patch.object(MODULE, "sys_platform_linux_root", return_value=True), \
                patch.object(profile, "_properties", return_value=props), \
                patch.object(profile, "_effective_commands", return_value=policy["units"][unit]), \
                patch.object(MODULE, "_proc_cgroup", return_value="0::" + group + "\n"), \
                patch.object(MODULE, "_proc_cmdline", return_value=["/proc/self/fd/19", "--permission"]), \
                patch.object(profile, "_verify_release_starting") as starting, \
                patch.object(profile, "_validate_coordinator_helpers") as node:
            # This observation routes a non-launcher argv to the complete Node
            # verifier. It does not claim the abbreviated argv is itself valid.
            self.assertEqual(profile.role_identity(unit, cgroup_processes=processes,
                                                  allow_starting=True, policy=policy),
                             (unit, 123, "a" * 32, group, processes))
            starting.assert_not_called()
            node.assert_called_once_with(123, processes, policy)
            node.side_effect = RuntimeError("invalid Node release")
            with self.assertRaisesRegex(RuntimeError, "invalid Node release"):
                profile.role_identity(unit, cgroup_processes=processes,
                                      allow_starting=True, policy=policy)
            starting.assert_not_called()

    def test_node_path_uses_complete_release_verifier_without_starting_fallback(self):
        raw = policy_fixture()
        unit = "posta-intake-coordinator.service"
        group = MODULE.GENERATION_PREFIX + unit
        processes = frozenset((123, 124, 125))
        profile, _ = self.make_profile(raw)
        policy = profile.load_policy()

        class CompleteVerifier:
            def __init__(self, *, fail_main=False, fail_helper=None, on_witness=None):
                self.fail_main = fail_main
                self.fail_helper = fail_helper
                self.main_calls = []
                self.helper_deadlines = []
                self.helper_calls = []
                self.starting_calls = []
                self.on_witness = on_witness

            def verify_starting_process(self, pid, *, processes):
                self.starting_calls.append((pid, processes))
                raise AssertionError("Node observation entered starting verifier")

            def verify_main_process(self, pid, *, required_fds):
                self.main_calls.append((pid, required_fds))
                return not self.fail_main

            def helper_fd_set(self, kind, pid, *, deadline):
                self.helper_deadlines.append(deadline)
                return MODULE._proc_fd_set(pid)

            def verify_helper_process(self, kind, pid, *, source_fd, deadline):
                self.helper_deadlines.append(deadline)
                self.helper_calls.append((kind, pid, source_fd))
                if kind == "witness" and self.on_witness is not None:
                    self.on_witness()
                if kind == self.fail_helper:
                    return False
                return True

        props = {
            "ControlGroup": group, "Restart": "no", "LoadState": "loaded",
            "FragmentPath": "/etc/systemd/system/" + unit, "DropInPaths": "",
            "NeedDaemonReload": "no", "User": MODULE.ROLE_IDENTITIES[unit][0],
            "Group": MODULE.ROLE_IDENTITIES[unit][1], "Slice": MODULE.GENERATION_SLICE,
            "ActiveState": "active", "InvocationID": "a" * 32,
            "MainPID": "123", "ControlPID": "0", **MODULE.SANDBOX[unit],
        }
        loader = b"pinned-loader"
        main_fds = {0, 1, 2, 3, 4, 5, 6, 19, 20, 21, 22, 23, 24, 25}
        helper_by_pid = {
            124: ("authority", policy["helpers"]["authority"]),
            125: ("witness", policy["helpers"]["witness"]),
        }
        node_cmd = [
            "/proc/self/fd/19", "--no-addons", "--permission", "--allow-worker",
            "--allow-fs-read=/proc/self/fd/3",
            "--allow-fs-read=/proc/self/fd/4",
            "--allow-fs-read=/proc/self/fd/5",
            "--allow-fs-read=/proc/self/fdinfo/6",
            "--allow-fs-read=/etc/posta/intake/posta-intake-main-anchor.sha256",
            "--allow-fs-read=/proc/sys/kernel/random/boot_id",
            "--allow-fs-read=/var/lib/posta-intake-coordinator",
            "--allow-fs-read=/run/credentials/posta-intake-coordinator.service",
            "--allow-fs-read=/proc/self/fdinfo/23",
            "--allow-fs-read=/proc/self/fdinfo/24",
            "--allow-fs-read=/proc/self/fd/25",
            "--allow-fs-read=/proc/self/fd/20",
            "--allow-fs-read=/proc/self/fd/21",
            "--allow-fs-read=/proc/self/fd/22",
            "--allow-fs-write=/proc/self/fd/3",
            "--allow-fs-write=/proc/self/fd/4",
            "--allow-fs-write=/var/lib/posta-intake-coordinator/main.sqlite-wal",
            "--allow-fs-write=/var/lib/posta-intake-coordinator/main.sqlite-shm",
            "--allow-fs-write=/var/lib/posta-intake-coordinator/spool.sqlite-wal",
            "--allow-fs-write=/var/lib/posta-intake-coordinator/spool.sqlite-shm",
            "--experimental-loader=data:text/javascript;base64," + base64.b64encode(loader).decode("ascii"),
            "--import=posta:intake-bootstrap", "--input-type=module",
            "--eval=import 'posta:intake-entry';",
        ]

        def run(verifier, *, starttime=None, parent=None):
            profile, _ = self.make_profile(raw, release_verifier=verifier)
            policy = profile.load_policy()
            with patch.object(MODULE, "sys_platform_linux_root", return_value=True), \
                    patch.object(profile, "_properties", return_value=props), \
                    patch.object(profile, "_effective_commands", return_value=policy["units"][unit]), \
                    patch.object(MODULE, "_proc_cgroup", return_value="0::" + group + "\n"), \
                    patch.object(MODULE, "_proc_starttime", side_effect=starttime or (lambda _pid: 77)), \
                    patch.object(MODULE, "_proc_parent", side_effect=parent or (lambda _pid: 123)), \
                    patch.object(MODULE, "_proc_uid", return_value=21001), \
                    patch.object(MODULE, "_proc_gid", return_value=21001), \
                    patch.object(MODULE, "_proc_exe", side_effect=lambda pid: "/usr/bin/node" if pid == 123 else "/usr/bin/python3.11"), \
                    patch.object(MODULE, "_proc_fd_set", side_effect=lambda pid: main_fds if pid == 123 else set(helper_by_pid[pid][1]["fdSet"])), \
                    patch.object(MODULE, "_proc_cmdline", side_effect=lambda pid: node_cmd if pid == 123 else list(helper_by_pid[pid][1]["argv"])), \
                    patch.object(MODULE, "_proc_fd_digest", side_effect=lambda pid, fd: helper_by_pid[pid][1]["sha256"]), \
                    patch.object(MODULE, "_proc_fd_identity", return_value=(1, 19)), \
                    patch.object(MODULE, "_proc_exe_identity", return_value=(1, 19)), \
                    patch.object(MODULE, "_proc_fd_regular_owned", return_value=True), \
                    patch.object(MODULE, "_proc_fd_socket", return_value=True), \
                    patch.object(MODULE, "_proc_fd_data", return_value=loader):
                return profile.role_identity(unit, cgroup_processes=processes,
                                            allow_starting=True, policy=policy)

        verifier = CompleteVerifier()
        with patch.object(MODULE.time, "monotonic", return_value=41):
            self.assertEqual(run(verifier), (unit, 123, "a" * 32, group, processes))
        self.assertEqual(verifier.helper_deadlines, [42] * 4)
        self.assertEqual(verifier.main_calls, [(123, (19, 20, 21, 22, 25))])
        self.assertEqual(verifier.helper_calls,
                         [("authority", 124, 25), ("witness", 125, 27)])
        self.assertEqual(verifier.starting_calls, [])

        for failure in (CompleteVerifier(fail_main=True),
                        CompleteVerifier(fail_helper="authority"),
                        CompleteVerifier(fail_helper="witness")):
            with self.subTest(failure=(failure.fail_main, failure.fail_helper)), self.assertRaises(RuntimeError):
                run(failure)
            self.assertEqual(failure.starting_calls, [])

        # The first helper changes only while the second helper is verified.
        # Its initial checks pass; the final set-wide pin must catch both cases.
        for lost in (False, True):
            state = {"changed": False}
            def first_helper_start(pid):
                if pid == 124 and state["changed"]:
                    if lost:
                        raise RuntimeError("first helper disappeared")
                    return 78
                return 77
            verifier = CompleteVerifier(on_witness=lambda: state.update(changed=True))
            with self.subTest(first_helper_lost=lost), self.assertRaises(RuntimeError):
                run(verifier, starttime=first_helper_start)
            self.assertEqual(verifier.helper_calls,
                             [("authority", 124, 25), ("witness", 125, 27)])
        state = {"changed": False}
        verifier = CompleteVerifier(on_witness=lambda: state.update(changed=True))
        with self.assertRaises(RuntimeError):
            run(verifier, parent=lambda pid: 1 if pid == 124 and state["changed"] else 123)

    def make_profile(self, raw, release_verifier=None):
        encoded = json.dumps(raw, sort_keys=True, separators=(",", ":")).encode("ascii")
        manifest = {
            "rolePolicy": {"path": "/opt/posta-supervisor/lib/posta-role-policy-v2.json"},
            "sources": {
                "/opt/posta/libexec/posta-authority-v2-dispatch-unix-peer.py": "3" * 64,
                "/opt/posta/libexec/posta-witness-observe-peer.py": "4" * 64,
            },
        }
        captured = {
            manifest["rolePolicy"]["path"]: encoded,
            "/opt/posta/libexec/posta-authority-v2-dispatch-unix-peer.py": b"authority",
            "/opt/posta/libexec/posta-witness-observe-peer.py": b"witness",
        }
        for kind, path in (("authority", "/opt/posta/libexec/posta-authority-v2-dispatch-unix-peer.py"),
                           ("witness", "/opt/posta/libexec/posta-witness-observe-peer.py")):
            manifest["sources"][path] = hashlib.sha256(kind.encode()).hexdigest()
        role_path = "/opt/posta/libexec/role.py"
        captured[role_path] = b"role"
        manifest["sources"][role_path] = hashlib.sha256(b"role").hexdigest()
        manifest["fragments"] = {}
        for name in raw["fragments"]:
            path = "/etc/systemd/system/" + name
            captured[path] = name.encode()
            manifest["fragments"][path] = hashlib.sha256(name.encode()).hexdigest()
        profile = MODULE.RoleProfileV2(chain_verifier=lambda: (manifest, captured),
                                       ledger=object(), release_verifier=release_verifier)
        return profile, encoded

    def test_loads_only_captured_v4_policy(self):
        profile, encoded = self.make_profile(policy_fixture())
        value = profile.load_policy()
        self.assertEqual(set(value["units"]), set(MODULE.UNITS))
        self.assertEqual(set(value["helpers"]), {"authority", "witness"})
        self.assertEqual(profile.policy_digest, hashlib.sha256(encoded).hexdigest())

    def test_activation_waits_for_all_four_process_ids_to_match_the_service(self):
        profile, _ = self.make_profile(policy_fixture())
        population = {unit: frozenset((pid,)) for pid, unit in enumerate(MODULE.UNITS, 21)}
        with patch.object(MODULE.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=10)), \
                patch.object(MODULE.grp, "getgrnam", return_value=SimpleNamespace(gr_gid=11)), \
                patch.object(MODULE, "_proc_ids") as ids:
            ids.return_value = (0,) * 4
            self.assertFalse(profile.activation_ids_ready(population))
            ids.side_effect = [(10,) * 4, (11, 11, 0, 11)]
            self.assertFalse(profile.activation_ids_ready(population))
            ids.side_effect = FileNotFoundError()
            self.assertFalse(profile.activation_ids_ready(population))
            ids.side_effect = PermissionError()
            with self.assertRaises(PermissionError):
                profile.activation_ids_ready(population)
            ids.side_effect = [(10,) * 4, (11,) * 4] * len(population)
            self.assertTrue(profile.activation_ids_ready(population))
            with self.assertRaises(RuntimeError):
                profile.activation_ids_ready({})

    def test_activation_waits_for_node_exec_even_when_the_pid_set_is_stable(self):
        profile, _ = self.make_profile(policy_fixture(), release_verifier=SimpleNamespace())
        verifier = SimpleNamespace(verify_application_process=lambda *_: True,
                                   verify_diagnostics_process=lambda *_: True)
        profile.enable_application(verifier)
        profile.enable_diagnostics(verifier)
        population = {unit: frozenset((pid,)) for pid, unit in enumerate(profile.allowed_generation_units, 21)}
        coordinator = 'posta-intake-coordinator.service'
        node = set()
        with patch.object(MODULE.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=10)), \
                patch.object(MODULE.grp, "getgrnam", return_value=SimpleNamespace(gr_gid=11)), \
                patch.object(MODULE, "_proc_ids", side_effect=lambda _, label: (10 if label == "Uid:" else 11,) * 4), \
                patch.object(MODULE, "_proc_exe", side_effect=lambda pid: "/bin/node" if pid in node else "/bin/python3"):
            # A single coordinator launcher must still be inspected for mode.
            self.assertTrue(profile.activation_ids_ready(population))
            profile.launcher_request_pending = lambda: False
            self.assertFalse(profile.activation_ids_ready(population))
            profile.launcher_request_pending = lambda: True
            self.assertTrue(profile.activation_ids_ready(population))
            profile.launcher_request_pending = lambda: self.fail("unexpected probe after launcher mode")
            profile.launcher_mode_sent = True
            for unit in (MODULE.APPLICATION_UNIT, MODULE.DIAGNOSTICS_UNIT):
                self.assertFalse(profile.activation_ids_ready(population))
                node.update(population[unit])
            self.assertFalse(profile.activation_ids_ready(population))
            population[coordinator] = frozenset((51, 52))
            self.assertFalse(profile.activation_ids_ready(population))
            population[coordinator] = frozenset((51, 52, 53))
            self.assertFalse(profile.activation_ids_ready(population))
            node.add(51)
            self.assertTrue(profile.activation_ids_ready(population))
            node.add(52)
            self.assertFalse(profile.activation_ids_ready(population))

    def test_role_batch_binds_every_unit_id_and_rejects_malformed_or_missing_fields(self):
        profile, _ = self.make_profile(policy_fixture())
        first, second = MODULE.UNITS[:2]
        def block(unit):
            return "Id=" + unit + "\n" + "\n".join(name + "=" + unit for name in MODULE.SERVICE_PROPERTIES)
        output = block(second) + "\n\n" + block(first) + "\n"
        with patch.object(MODULE.subprocess, "run", return_value=SimpleNamespace(stdout=output)) as run, \
                patch.object(profile, "_inspect_role") as inspect:
            captured = profile.capture_role_batch((first, second))
            run.assert_called_once()
            self.assertEqual(run.call_args.args[0][-2:], [first, second])
            self.assertIn("--property=Id," + ",".join(MODULE.SERVICE_PROPERTIES), run.call_args.args[0])
            captured(first)
            inspect.assert_called_once_with(first, {key: first for key in MODULE.SERVICE_PROPERTIES})
            with self.assertRaises(RuntimeError):
                captured("untrusted.service")
        for bad in (block(first), output.replace("Id=" + first, "Id=" + second),
                    output.replace("Id=" + first, "Id=other.service"), output + "MainPID=99\n",
                    output.replace("MainPID=", "Unknown="), output + "not-a-property\n"):
            with self.subTest(bad=bad[:60]), patch.object(
                    MODULE.subprocess, "run", return_value=SimpleNamespace(stdout=bad)), self.assertRaises(RuntimeError):
                profile.capture_role_batch((first, second))
        with patch.object(MODULE.subprocess, "run") as run:
            for units in ((first, first), ("unknown.service", second), ()):
                with self.assertRaises(RuntimeError):
                    profile.capture_role_batch(units)
            run.assert_not_called()

    def test_each_policy_load_uses_one_fresh_capture_for_policy_and_artifacts(self):
        profile, _ = self.make_profile(policy_fixture())
        manifest, files = profile._verify_chain()
        changed = dict(files, **{"/opt/posta/libexec/role.py": b"changed"})
        with patch.object(profile, "_verify_chain", side_effect=[(manifest, files), (manifest, changed)]) as verify:
            profile.load_policy()
            self.assertEqual(verify.call_count, 1)
            with self.assertRaises(RuntimeError):
                profile.load_policy()
            self.assertEqual(verify.call_count, 2)

    def test_application_v5_requires_explicit_verifier_and_pins_process_invocation(self):
        raw = policy_fixture()
        unit = MODULE.APPLICATION_UNIT
        raw['version'] = 5
        raw['units'][unit] = raw['units'][MODULE.UNITS[0]]
        raw['fragments'][unit] = hashlib.sha256(unit.encode()).hexdigest()
        profile, _ = self.make_profile(raw, release_verifier=SimpleNamespace())
        with self.assertRaises(RuntimeError):
            profile.load_policy()
        calls = []
        verifier = SimpleNamespace(verify_application_process=lambda pid, starting=False:
                                  calls.append((pid, starting)) or True)
        profile.enable_application(verifier)
        policy = profile.load_policy()
        self.assertEqual(profile.allowed_generation_units, (*MODULE.UNITS, unit))
        props = dict(MODULE.SANDBOX[unit], MainPID='123', ControlPID='0',
            ControlGroup=MODULE.GENERATION_PREFIX + unit, InvocationID='a' * 32,
            ActiveState='active', Restart='no', LoadState='loaded',
            FragmentPath='/etc/systemd/system/' + unit, DropInPaths='', NeedDaemonReload='no',
            User='posta-application', Group='posta-application', Slice=MODULE.GENERATION_SLICE)
        with patch.object(MODULE, 'sys_platform_linux_root', return_value=True), \
                patch.object(profile, '_properties', return_value=props), \
                patch.object(profile, '_effective_commands', return_value=policy['units'][unit]), \
                patch.object(MODULE, '_proc_cgroup', return_value='0::' + props['ControlGroup'] + '\n'), \
                patch.object(MODULE, '_proc_starttime', return_value=77), \
                patch.object(MODULE, '_proc_cmdline', return_value=['/proc/self/fd/19']):
            role = profile.role_identity(unit, cgroup_processes=frozenset((123,)), policy=policy)
            self.assertEqual(role[1], 123)
            props['InvocationID'] = 'b' * 32
            with self.assertRaises(RuntimeError):
                profile.role_identity(unit, cgroup_processes=frozenset((123,)), policy=policy)
            with self.assertRaises(RuntimeError):
                profile.role_identity(unit, cgroup_processes=frozenset((123, 124)), policy=policy)
        self.assertEqual(calls, [(123, False), (123, False)])

    def test_recovery_v5_keeps_policy_pins_but_forbids_live_application(self):
        raw = policy_fixture()
        unit = MODULE.APPLICATION_UNIT
        raw['version'] = 5
        raw['units'][unit] = raw['units'][MODULE.UNITS[0]]
        raw['fragments'][unit] = hashlib.sha256(unit.encode()).hexdigest()
        profile, _ = self.make_profile(raw, release_verifier=SimpleNamespace())
        profile.enable_application(SimpleNamespace(verify_application_process=lambda *a, **k: True))
        with self.assertRaises(RuntimeError):
            profile.enable_recovery()
        profile.recovery_request_bytes = b'pinned request'
        profile.enable_recovery()
        self.assertEqual(profile.allowed_generation_units, MODULE.UNITS)
        self.assertEqual(profile.configured_generation_units, (*MODULE.UNITS, unit))
        self.assertIn(unit, profile.load_policy()['units'])
        self.assertTrue(profile.release_verifier.recovery_only)
        self.assertTrue(profile.release_verifier.domain_enabled)
        with patch.object(MODULE, 'sys_platform_linux_root', return_value=True):
            with self.assertRaises(RuntimeError):
                profile.role_identity(unit, cgroup_processes=frozenset((123,)), policy=profile.load_policy())

    def test_rejects_legacy_policy_version(self):
        raw = policy_fixture()
        raw["version"] = 3
        profile, _encoded = self.make_profile(raw)
        with self.assertRaises(RuntimeError):
            profile.load_policy()

    def test_policy_9_payload_requires_the_attached_ingress_proof_module(self):
        raw = policy_fixture()
        raw["version"] = 9
        profile, _encoded = self.make_profile(raw)
        with self.assertRaises(RuntimeError):
            profile.load_policy()
        profile.ingress_proof = object()
        with self.assertRaises(RuntimeError):
            profile.load_policy()
        profile.receiver_verifier = object()
        with self.assertRaises(RuntimeError):
            profile.load_policy()
        profile.receiver_verifier = None
        profile.certificate_verifier = object()
        with self.assertRaises(RuntimeError):
            profile.load_policy()
        legacy = policy_fixture()
        profile, _encoded = self.make_profile(legacy)
        profile.ingress_proof = object()
        with self.assertRaises(RuntimeError):
            profile.load_policy()

    def test_policy_10_payload_requires_the_owner_launcher_over_policy_9(self):
        raw = policy_fixture()
        raw["version"] = 10
        profile, _encoded = self.make_profile(raw)
        profile.receiver_verifier = object()
        profile.certificate_verifier = object()
        profile.ingress_proof = object()
        with self.assertRaises(RuntimeError):
            profile.load_policy()
        profile.owner_launcher = object()
        profile.ingress_proof = None
        with self.assertRaises(RuntimeError):
            profile.load_policy()
        nine = policy_fixture()
        nine["version"] = 9
        profile, _encoded = self.make_profile(nine)
        profile.receiver_verifier = object()
        profile.certificate_verifier = object()
        profile.ingress_proof = object()
        profile.owner_launcher = object()
        with self.assertRaises(RuntimeError):
            profile.load_policy()

    def test_rejects_unknown_role_or_helper(self):
        raw = policy_fixture()
        raw["units"]["posta-legacy.service"] = raw["units"].pop(MODULE.UNITS[0])
        profile, _encoded = self.make_profile(raw)
        with self.assertRaises(RuntimeError):
            profile.load_policy()

        raw = policy_fixture()
        raw["helpers"]["extra"] = raw["helpers"]["authority"]
        profile, _encoded = self.make_profile(raw)
        with self.assertRaises(RuntimeError):
            profile.load_policy()


if __name__ == "__main__":
    unittest.main()

