import importlib.util
import json
from pathlib import Path
import stat
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


SOURCE = Path(__file__).resolve().parents[1] / "scripts/posta_supervisor_operation_scope.py"
SPEC = importlib.util.spec_from_file_location("supervisor_scope_qa", SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def server():
    value = MODULE.OperationScopeServer.__new__(MODULE.OperationScopeServer)
    value.closed = False
    value.scope = None
    value.seen = set()
    value.kinds = MODULE.KINDS
    value.channel = Mock()
    value.channel.send.side_effect = lambda raw: len(raw)
    value.listener = Mock()
    value.listener.accept.side_effect = BlockingIOError()
    value._check = Mock(return_value={"localGeneration": "generation"})
    return value


def begin(request_id="a" * 32):
    return dict(protocol=MODULE.PROTOCOL, op="begin", requestId=request_id,
                operationId="b" * 64, operationKind="consent-grant")


class SupervisorOperationScopeTest(unittest.TestCase):
    def test_pending_launcher_probe_neither_consumes_nor_acknowledges(self):
        value = server()
        value.channel = None
        self.assertFalse(value.launcher_request_pending())
        sender, receiver = MODULE.socket.socketpair()
        with sender, receiver:
            receiver.setblocking(False)
            sender.setblocking(False)
            value.channel = receiver
            self.assertFalse(value.launcher_request_pending())
            sender.sendall(b'bad frame\n')
            self.assertTrue(value.launcher_request_pending())
            self.assertTrue(value.launcher_request_pending())
            with self.assertRaises(BlockingIOError):
                sender.recv(1)
            with self.assertRaises(RuntimeError):
                value.poll(converged=True)
            value._check.assert_not_called()
            sender.close()
            with self.assertRaises(RuntimeError):
                value.launcher_request_pending()

    def test_auth_session_granted_only_by_normal_session(self):
        request = begin()
        request['operationKind'] = 'auth-session'
        normal = server()
        normal._request(MODULE._canonical(request))
        self.assertEqual(normal.active_kind, 'auth-session')
        recovery = server()
        recovery.kinds = MODULE.RECOVERY_KINDS
        with self.assertRaises(RuntimeError):
            recovery._request(MODULE._canonical(request))
        recovery.channel.send.assert_not_called()

    def test_owner_test_binds_only_normal_runtime_with_no_campaign_clock(self):
        for kind in ('owner-test-prepare', 'owner-test-finish'):
            with self.subTest(kind=kind):
                request = dict(begin(), operationKind=kind)
                normal = self.mode_server()
                normal._request(MODULE._canonical(self.mode('launcher', '1' * 32)), converged=False)
                normal._request(MODULE._canonical(self.mode('runtime', '2' * 32)))
                normal._request(MODULE._canonical(request))
                self.assertEqual(normal.active_kind, kind)
                self.assertNotIn('clock', json.loads(normal.channel.send.call_args.args[0]))
                recovery = self.mode_server(recovery=True)
                recovery.mode_phase = 'runtime'
                for denied in (server(), recovery):
                    with self.assertRaises(RuntimeError):
                        denied._request(MODULE._canonical(request))
                    denied.channel.send.assert_not_called()
                    self.assertIsNone(denied.scope)

    def mode_server(self, recovery=False):
        value = server()
        value.mode_required = True
        value.mode_phase = None
        value.profile = SimpleNamespace(recovery_request_sha256='e' * 64 if recovery else None)
        value.kinds = MODULE.RECOVERY_KINDS if recovery else MODULE.KINDS
        value._launcher_identity = Mock(return_value={'localGeneration': 'generation'})
        return value

    def mode(self, phase, request_id):
        return dict(protocol=MODULE.PROTOCOL, op='mode', phase=phase, requestId=request_id)

    def test_launcher_inspection_never_waits_for_a_second_frame_or_grants_on_failure(self):
        value = self.mode_server()
        value.profile.launcher_request_pending = Mock()
        def reject():
            self.assertIsNone(value.profile.launcher_request_pending)
            self.assertFalse(getattr(value.profile, 'launcher_mode_sent', False))
            raise RuntimeError('unverified')
        value._launcher_identity.side_effect = reject
        with self.assertRaisesRegex(RuntimeError, 'unverified'):
            value._request(MODULE._canonical(self.mode('launcher', '1' * 32)), converged=False)
        self.assertIsNone(value.mode_phase)
        self.assertIsNone(value.scope)
        value.channel.send.assert_not_called()

    def test_mode_phases_are_ordered_unique_and_never_grant(self):
        value = self.mode_server(recovery=True)
        with self.assertRaises(RuntimeError):
            value._request(MODULE._canonical(self.mode('runtime', '1' * 32)))
        value._request(MODULE._canonical(self.mode('launcher', '2' * 32)), converged=False)
        self.assertIs(value.profile.launcher_mode_sent, True)
        reply = json.loads(value.channel.send.call_args.args[0])
        self.assertEqual((reply['mode'], reply['recoveryRequestSha256']), ('recovery', 'e' * 64))
        self.assertIsNone(value.scope)
        value._check.assert_not_called()
        for request in (self.mode('launcher', '3' * 32), begin('4' * 32)):
            with self.assertRaises(RuntimeError):
                value._request(MODULE._canonical(request))
        with self.assertRaises(RuntimeError):
            value._request(MODULE._canonical(self.mode('runtime', '5' * 32)), converged=False)
        value._request(MODULE._canonical(self.mode('runtime', '6' * 32)))
        self.assertEqual(value.mode_phase, 'runtime')
        self.assertIsNone(value.scope)
        for request in (self.mode('runtime', '7' * 32), self.mode('launcher', '2' * 32), begin('8' * 32)):
            with self.assertRaises(RuntimeError):
                value._request(MODULE._canonical(request))
        request = begin('9' * 32)
        request['operationKind'] = 'reconcile-committed'
        value._request(MODULE._canonical(request))
        self.assertIsNotNone(value.scope)

    def test_mode_normal_does_not_gain_recovery_from_request_digest(self):
        value = self.mode_server()
        request = self.mode('launcher', '1' * 32)
        request['mode'] = 'recovery'
        with self.assertRaises(RuntimeError):
            value._request(MODULE._canonical(request), converged=False)
        value.profile.recovery_request_sha256 = 'e' * 64
        with self.assertRaises(RuntimeError):
            value._request(MODULE._canonical(self.mode('launcher', '2' * 32)), converged=False)
        value.channel.send.assert_not_called()

    def test_clock_request_is_bound_readonly_and_unavailable_never_grants(self):
        value = self.mode_server()
        value.mode_phase = 'runtime'
        snapshot = {'source': 'linux-adjtimex'}
        value._sample_clock = Mock(return_value=snapshot)
        request = dict(protocol=MODULE.PROTOCOL, op='clock', requestId='1' * 32)
        value._request(MODULE._canonical(request))
        self.assertTrue(json.loads(value.channel.send.call_args.args[0])['available'])
        self.assertIsNone(value.scope)
        value._sample_clock.side_effect = RuntimeError('unsynchronized')
        request['requestId'] = '2' * 32
        value._request(MODULE._canonical(request))
        result = json.loads(value.channel.send.call_args.args[0])
        self.assertFalse(result['available'])
        self.assertIsNone(result['clock'])
        value.kinds = MODULE.RECOVERY_KINDS
        request['requestId'] = '3' * 32
        with self.assertRaises(RuntimeError): value._request(MODULE._canonical(request))

    def test_recovery_session_never_grants_normal_mutation(self):
        value = server()
        value.kinds = MODULE.RECOVERY_KINDS
        with self.assertRaises(RuntimeError):
            value._request(MODULE._canonical(begin()))
        value.channel.send.assert_not_called()
        request = begin('c' * 32)
        request['operationKind'] = 'reconcile-committed'
        value._request(MODULE._canonical(request))
        value.channel.send.assert_called_once()
    def test_poll_validates_once_before_reply_and_rechecks_when_idle(self):
        value = server()
        value.channel.recv.return_value = MODULE._canonical(begin())
        value.poll(converged=True)
        value._check.assert_called_once()
        value.channel.send.assert_called_once()
        value.channel.recv.side_effect = BlockingIOError()
        value.poll(converged=True)
        self.assertEqual(value._check.call_count, 2)

    def test_begin_end_bind_exact_scope_and_replay_is_refused(self):
        value = server()
        request = begin()
        value._request(MODULE._canonical(request))
        grant = json.loads(value.channel.send.call_args.args[0])
        self.assertEqual(grant["operationId"], request["operationId"])
        self.assertEqual(len(grant["scopeId"]), 64)
        end = dict(protocol=MODULE.PROTOCOL, op="end", requestId="c" * 32,
                   operationId=request["operationId"], scopeId=grant["scopeId"])
        value._request(MODULE._canonical(end))
        self.assertIsNone(value.scope)
        self.assertTrue(json.loads(value.channel.send.call_args.args[0])["ended"])
        with self.assertRaises(RuntimeError):
            value._request(MODULE._canonical(request))
        self.assertEqual(value.channel.send.call_count, 2)

    def test_parallel_begin_wrong_end_and_unknown_kind_never_receive_grants(self):
        for mutation in ("parallel", "wrong-end", "unknown-kind"):
            with self.subTest(mutation=mutation):
                value = server()
                value._request(MODULE._canonical(begin()))
                if mutation == "wrong-end":
                    request = dict(protocol=MODULE.PROTOCOL, op="end", requestId="c" * 32,
                                   operationId="d" * 64, scopeId=value.scope["scopeId"])
                else:
                    request = begin("c" * 32)
                    if mutation == "unknown-kind":
                        value.scope = None
                        request["operationKind"] = "arbitrary-sql"
                with self.assertRaises(RuntimeError):
                    value._request(MODULE._canonical(request))
                self.assertEqual(value.channel.send.call_count, 1)

    def test_noncanonical_duplicate_and_partial_frames_fail_without_response(self):
        canonical = MODULE._canonical(begin())
        variants = [canonical[:-1], canonical + canonical, b"", b"x" * (MODULE.LIMIT + 1),
                    b'{"protocol":"a","protocol":"b"}\n',
                    json.dumps(begin(), indent=2).encode() + b"\n"]
        for raw in variants:
            with self.subTest(raw=raw[:30]):
                value = server()
                value.channel.recv.return_value = raw
                with self.assertRaises(RuntimeError):
                    value.poll(converged=True)
                value.channel.send.assert_not_called()

    def test_no_grant_before_convergence_or_after_generation_check_failure(self):
        value = server()
        value.poll(converged=False)
        value.channel.recv.assert_not_called()
        value.channel.recv.return_value = MODULE._canonical(begin())
        value._check.side_effect = RuntimeError("generation changed")
        value.channel.recv.side_effect = BlockingIOError()
        with self.assertRaises(RuntimeError):
            value.poll(converged=True)
        value.channel.send.assert_not_called()

    def test_partial_send_preserves_uncertainty_and_cleanup_closes_listener(self):
        value = server()
        value.channel.send.side_effect = lambda raw: len(raw) - 1
        with self.assertRaises(RuntimeError):
            value._request(MODULE._canonical(begin()))
        self.assertIsNotNone(value.scope)
        value.channel.close.side_effect = OSError("close failed")
        with self.assertRaises(OSError):
            value.close()
        self.assertTrue(value.closed)
        value.listener.close.assert_called_once()

    def test_peer_pid_ids_starttime_and_invocation_are_rechecked(self):
        value = server()
        del value._check
        info = SimpleNamespace(st_dev=1, st_ino=2, st_uid=0, st_gid=0,
                               st_mode=stat.S_IFDIR | 0o755)
        value.directory_identity = tuple(getattr(info, k) for k in
                                         ("st_dev", "st_ino", "st_uid", "st_gid", "st_mode"))
        value.socket_identity = info
        value.stop = Mock(is_set=Mock(return_value=False))
        value.pin = Mock(check=Mock(return_value=True))
        value.before = ("boot", "supervisor-invocation")
        value.generation = "generation"
        value.peer = (42, 1001, 1001)
        value.owner = value.material = None
        role = ("posta-intake-coordinator.service", 42, "coordinator-invocation", "cgroup")
        value.bootstrap = Mock(identity=Mock(return_value=value.before),
                               inspect_allowlisted_generation=Mock(return_value=(role,)))
        verifier = Mock()
        verifier._proc_status_ids.return_value = (1001, 1001)
        verifier._proc_stat.return_value = (1, 123)
        verifier.operation_scope_material.return_value = {"mainIno": "2"}
        value.profile = SimpleNamespace(release_verifier=verifier, recovery_material_request=None)
        with patch.object(MODULE.os, "lstat", return_value=info):
            self.assertEqual(value._check()["coordinatorInvocationId"], role[2])
            for field in ("pid", "ids", "starttime", "invocation", "material"):
                with self.subTest(field=field):
                    value.bootstrap.inspect_allowlisted_generation.return_value = (role,)
                    verifier._proc_status_ids.return_value = (1001, 1001)
                    verifier._proc_stat.return_value = (1, 123)
                    verifier.operation_scope_material.return_value = {"mainIno": "2"}
                    if field == "pid":
                        value.bootstrap.inspect_allowlisted_generation.return_value = ((role[0], 43, *role[2:]),)
                    elif field == "ids":
                        verifier._proc_status_ids.return_value = (1002, 1001)
                    elif field == "starttime":
                        verifier._proc_stat.return_value = (1, 124)
                    elif field == "invocation":
                        value.bootstrap.inspect_allowlisted_generation.return_value = ((role[0], role[1], "changed", role[3]),)
                    else:
                        verifier.operation_scope_material.return_value = {"mainIno": "3"}
                    with self.assertRaises(RuntimeError):
                        value._check()

            value.bootstrap.inspect_allowlisted_generation.return_value = (role,)
            verifier._proc_status_ids.return_value = (1001, 1001)
            verifier._proc_stat.return_value = (1, 123)
            verifier.operation_scope_material.return_value = {"mainIno": "2"}
            def stop_during_inspection(*args, **kwargs):
                value.stop.is_set.return_value = True
                return (role,)
            value.bootstrap.inspect_allowlisted_generation.side_effect = stop_during_inspection
            with self.assertRaises(RuntimeError):
                value._request(MODULE._canonical(begin()))
            value.channel.send.assert_not_called()
            value.stop.is_set.return_value = False
            def identity_changed_during_inspection(*args, **kwargs):
                value.bootstrap.identity.return_value = ("boot", "replacement")
                return (role,)
            value.bootstrap.inspect_allowlisted_generation.side_effect = identity_changed_during_inspection
            with self.assertRaises(RuntimeError):
                value._request(MODULE._canonical(begin("c" * 32)))
            value.channel.send.assert_not_called()


if __name__ == "__main__":
    unittest.main()
