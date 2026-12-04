"""Pure V5 framing/identity contract, without supervisor or grant."""
import importlib.util
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('closed_v5', ROOT / 'scripts/posta_supervisor_spool_closed_v5.py')
v5 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(v5)


def launcher():
    return {'localGeneration': '11111111-1111-4111-8111-111111111111',
            'bootId': '22222222-2222-4222-8222-222222222222',
            'supervisorInvocationId': 'a' * 32, 'coordinatorInvocationId': 'b' * 32,
            'releaseSha256': 'c' * 64}


def runtime():
    return dict(launcher(), installationId='installation', generationId='generation', epochId='epoch',
                storeId='main', mainDev='1', mainIno='2', spoolDev='1', spoolIno='3')


def response(phase='launcher', mode='normal'):
    return {'protocol': v5.V5, 'op': 'mode', 'phase': phase, 'requestId': 'd' * 32,
            'mode': mode, 'recoveryRequestSha256': 'e' * 64 if mode == 'recovery' else None,
            'providerDiagnosticsConfigured': mode == 'normal', 'ingressConfigured': mode == 'normal',
            'certificateConfigured': mode == 'normal', 'scopeProfile': v5.PROFILE,
            'spoolRequestProtocol': v5.SPOOL, 'spoolAdmission': 'closed',
            'identity': launcher() if phase == 'launcher' else runtime()}


class ClosedV5WireTest(unittest.TestCase):
    def test_phase_identity_and_mode_are_exact_and_bound(self):
        for mode in ('normal', 'recovery'):
            first = v5.parse_mode_response(v5.canonical(response(mode=mode)), 'launcher', 'd' * 32)
            second = v5.parse_mode_response(v5.canonical(response('runtime', mode)), 'runtime', 'd' * 32, first['identity'], mode)
            self.assertEqual(second['identity']['storeId'], 'main')
            self.assertEqual(second['spoolAdmission'], 'closed')

    def test_downgrade_cross_phase_and_common_identity_drift_fail(self):
        for item in (dict(response(), protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_V4'),
                     dict(response(), extra=True), dict(response(), spoolAdmission='open'),
                     dict(response(), ingressConfigured=False)):
            with self.subTest(item=item):
                with self.assertRaises(RuntimeError):
                    v5.parse_mode_response(v5.canonical(item), 'launcher', 'd' * 32)
        item = response('runtime')
        item['identity']['coordinatorInvocationId'] = 'f' * 32
        with self.assertRaises(RuntimeError):
            v5.parse_mode_response(v5.canonical(item), 'runtime', 'd' * 32, launcher(), 'normal')
        with self.assertRaises(RuntimeError):
            v5.parse_mode_response(v5.canonical(response('runtime')), 'runtime', 'd' * 32)
        with self.assertRaises(RuntimeError):
            v5.parse_mode_response(v5.canonical(response('runtime', 'recovery')), 'runtime', 'd' * 32, launcher(), 'normal')

    def test_physical_alias_noncanonical_numbers_and_store_are_rejected(self):
        for updates in ({'spoolIno': '2'}, {'spoolIno': '03'}, {'mainDev': '-1'},
                        {'spoolDev': str(1 << 64)}, {'storeId': 'spool'}):
            with self.subTest(updates=updates):
                with self.assertRaises(RuntimeError):
                    v5.capture_identity(dict(runtime(), **updates), 'runtime', launcher())
        with self.assertRaises(RuntimeError):
            v5.capture_identity(dict(launcher(), spoolDev='1'), 'launcher')

    def test_only_exact_refusal_is_accepted_no_scope_or_grant(self):
        value = {'protocol': v5.SPOOL, 'op': 'refuse', 'requestId': 'a' * 32,
                 'operationId': 'b' * 64, 'reason': 'spool-unavailable'}
        self.assertEqual(v5.parse_refusal(v5.canonical(value), 'a' * 32, 'b' * 64), value)
        for item in (dict(value, scopeId='c' * 64), dict(value, op='grant'),
                     dict(value, reason='other'), dict(value, operationId='c' * 64)):
            with self.assertRaises(RuntimeError):
                v5.parse_refusal(v5.canonical(item), 'a' * 32, 'b' * 64)

    def test_bad_json_duplicate_trailing_and_non_ascii_fail(self):
        for raw in (b'{"x":1,"x":2}\n', b'{"x":1}\n\n', b'{ "x": 1 }\n',
                    b'{"x":NaN}\n', b'{}\nextra', b'\xff\n', b'{}'):
            with self.subTest(raw=raw):
                with self.assertRaises(RuntimeError):
                    v5.parse_frame(raw)




def load_module(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


base = load_module('scope_main_fixture', 'scripts/posta_supervisor_operation_scope.py')
spool = load_module('scope_spool_fixture', 'scripts/posta_spool_scope_protocol.py')
adapter = load_module('scope_closed_fixture', 'scripts/posta_supervisor_spool_closed_scope.py')
ClosedScope = adapter.closed_scope_server(base, spool, v5)


def closed_server(recovery=False):
    server = ClosedScope.__new__(ClosedScope)
    server.closed = False
    server.scope = None
    server.seen = set()
    server.kinds = base.RECOVERY_KINDS if recovery else base.KINDS
    server.mode_required = True
    server.mode_phase = None
    server.closed_launcher_identity = None
    server.closed_launcher_mode = None
    server.closed_spool_operations = set()
    server.channel = Mock()
    server.channel.send.side_effect = lambda raw: len(raw)
    server.listener = Mock()
    server.profile = SimpleNamespace(recovery_request_sha256='e'*64 if recovery else None,
        diagnostics_verifier=object(), receiver_verifier=object(), certificate_verifier=object())
    server._launcher_identity = Mock(return_value=launcher())
    # Deliberately synthetic. It does not exercise live FD/peer verification.
    server._check = Mock(return_value=runtime())
    return server


def mode_request(phase, number):
    return {'protocol': base.PROTOCOL, 'op': 'mode', 'phase': phase, 'requestId': number * 32}


def begin_request(kind='spool-persist'):
    return {'protocol': spool.PROTOCOL, 'op': 'begin', 'requestId': '3'*32,
            'operationId': '4'*64, 'operationKind': kind}


class ClosedScopeAdapterTest(unittest.TestCase):
    def ready(self, recovery=False):
        value = closed_server(recovery)
        value._request(v5.canonical(mode_request('launcher', '1')), converged=False)
        first = v5.parse_mode_response(value.channel.send.call_args.args[0], 'launcher', '1'*32)
        value._request(v5.canonical(mode_request('runtime', '2')))
        v5.parse_mode_response(value.channel.send.call_args.args[0], 'runtime', '2'*32, first['identity'], first['mode'])
        return value

    def test_normal_spool_kinds_refuse_only_without_scope(self):
        for kind in spool.KINDS:
            value = self.ready()
            request = begin_request(kind)
            value._request(v5.canonical(request))
            v5.parse_refusal(value.channel.send.call_args.args[0], request['requestId'], request['operationId'])
            self.assertIsNone(value.scope)
            with self.assertRaises(RuntimeError): value._request(v5.canonical(request))
            self.assertTrue(value.closed)

    def test_recovery_persist_and_spool_end_close(self):
        for request in (begin_request(), dict(protocol=spool.PROTOCOL, op='end', requestId='3'*32,
                                               operationId='4'*64, scopeId='5'*64)):
            value = self.ready(recovery=True)
            with self.assertRaises(RuntimeError): value._request(v5.canonical(request))
            self.assertTrue(value.closed)
            self.assertIsNone(value.scope)

    def test_scope_conflict_failed_live_check_and_lost_response_close(self):
        for failure in ('scope', 'check', 'send'):
            value = self.ready()
            if failure == 'scope': value.scope = {'scopeId':'5'*64,'operationId':'6'*64}
            elif failure == 'check': value._check.side_effect = RuntimeError('not live')
            else: value.channel.send.side_effect = OSError('lost')
            with self.assertRaises((RuntimeError, OSError)): value._request(v5.canonical(begin_request()))
            self.assertTrue(value.closed)

    def test_operation_id_cannot_be_reused_with_new_request_id(self):
        value = self.ready()
        request = begin_request()
        value._request(v5.canonical(request))
        request['requestId'] = '7' * 32
        with self.assertRaises(RuntimeError): value._request(v5.canonical(request))
        self.assertTrue(value.closed)

    def test_mode_change_between_phases_closes_session(self):
        value = closed_server()
        value._request(v5.canonical(mode_request('launcher', '1')), converged=False)
        value.kinds = base.RECOVERY_KINDS
        value.profile.recovery_request_sha256 = 'e' * 64
        with self.assertRaises(RuntimeError): value._request(v5.canonical(mode_request('runtime', '2')))
        self.assertTrue(value.closed)

    def test_late_peer_failure_at_response_boundary_closes_without_refusal(self):
        value = self.ready()
        before = value.channel.send.call_count
        value._check.side_effect = [runtime(), runtime(), RuntimeError('late peer data')]
        with self.assertRaises(RuntimeError): value._request(v5.canonical(begin_request()))
        self.assertTrue(value.closed)
        self.assertEqual(value.channel.send.call_count, before)

    def test_closed_material_requires_live_verifier_and_distinct_fd_identity(self):
        value = closed_server()
        del value._check
        value.peer = (123, 1000, 1000)
        value.closed_launcher_identity = launcher()
        main = {key: val for key, val in runtime().items() if key not in ('spoolDev', 'spoolIno')}
        with patch.object(base.OperationScopeServer, '_check', return_value=main):
            with self.assertRaises(RuntimeError): value._check()
            verifier = Mock()
            value.profile.spool_closed_verifier = verifier
            verifier.operation_scope_spool_material.return_value = {'spoolDev':'1', 'spoolIno':'3'}
            self.assertEqual(value._check()['spoolIno'], '3')
            verifier.operation_scope_spool_material.return_value = {'spoolDev':'1', 'spoolIno':'2'}
            with self.assertRaises(RuntimeError): value._check()


if __name__ == '__main__':
    unittest.main()
