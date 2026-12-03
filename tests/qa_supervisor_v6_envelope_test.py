"""Protocol compatibility probes; identity/convergence are unit doubles."""
import importlib.util
import json
from pathlib import Path
import unittest
from types import SimpleNamespace
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('qa_v6_scope_fixture', Path(__file__).with_name('posta_supervisor_operation_scope_test.py'))
FIXTURE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(FIXTURE)

class V6EnvelopeQA(unittest.TestCase):
    def test_v5_and_v6_emit_distinct_exact_envelopes_for_both_modes(self):
        base_fields = {'protocol', 'op', 'phase', 'requestId', 'mode', 'recoveryRequestSha256', 'identity'}
        fixture = FIXTURE.SupervisorOperationScopeTest()
        for modern in (False, True):
            for recovery in (False, True):
                with self.subTest(modern=modern, recovery=recovery):
                    server = fixture.mode_server(recovery=recovery)
                    if modern:
                        server.profile.diagnostics_verifier = object()
                    for phase, nonce in [('launcher', '1' * 32), ('runtime', '2' * 32)]:
                        server._request(FIXTURE.MODULE._canonical(fixture.mode(phase, nonce)), converged=phase == 'runtime')
                        value = json.loads(server.channel.send.call_args.args[0])
                        self.assertEqual(set(value), base_fields | ({'providerDiagnosticsConfigured'} if modern else set()))
                        self.assertEqual(value['protocol'], 'POSTA_SUPERVISOR_OPERATION_SCOPE_V2' if modern else 'POSTA_SUPERVISOR_OPERATION_SCOPE_V1')
                        if modern:
                            self.assertIs(value['providerDiagnosticsConfigured'], not recovery)
                        self.assertIsNone(server.scope)
                        self.assertNotIn('ready', value)

    def test_properties_accepts_diagnostics_but_never_arbitrary_units(self):
        spec = importlib.util.spec_from_file_location('qa_v6_profile', Path(__file__).resolve().parents[1] / 'scripts/posta_supervisor_role_profile_v2.py')
        profile = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(profile)
        output = '\n'.join(name + '=fixture' for name in profile.SERVICE_PROPERTIES)
        with patch.object(profile.subprocess, 'run', return_value=SimpleNamespace(stdout=output)) as run:
            value = profile.RoleProfileV2._properties(profile.DIAGNOSTICS_UNIT)
            self.assertEqual(set(value), set(profile.SERVICE_PROPERTIES))
            self.assertEqual(run.call_args.args[0][-1], profile.DIAGNOSTICS_UNIT)
            run.reset_mock()
            for unit in ['other.service', 'posta-provider-diagnostics.service;id', '../posta-provider-diagnostics.service']:
                with self.subTest(unit=unit), self.assertRaises(RuntimeError):
                    profile.RoleProfileV2._properties(unit)
            run.assert_not_called()

    def test_clock_failure_has_no_observation_and_no_scope(self):
        fixture = FIXTURE.SupervisorOperationScopeTest()
        server = fixture.mode_server()
        server.profile.diagnostics_verifier = object()
        server.mode_phase = 'runtime'
        server._sample_clock = lambda: (_ for _ in ()).throw(RuntimeError('private clock detail'))
        server._request(FIXTURE.MODULE._canonical(dict(protocol=FIXTURE.MODULE.PROTOCOL, op='clock', requestId='f'*32)))
        value = json.loads(server.channel.send.call_args.args[0])
        self.assertIs(value['available'], False)
        self.assertIsNone(value['clock'])
        self.assertIsNone(server.scope)
        self.assertNotIn('private clock detail', str(value))

if __name__ == '__main__':
    unittest.main()
