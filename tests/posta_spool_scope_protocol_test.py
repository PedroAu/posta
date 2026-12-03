import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('spool_scope', Path(__file__).resolve().parents[1] / 'scripts/posta_spool_scope_protocol.py')
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)


class SpoolScopeProtocolTests(unittest.TestCase):
    def request(self, kind='spool-persist'):
        return dict(protocol=p.PROTOCOL, op='begin', requestId='a' * 32,
                    operationId='b' * 64, operationKind=kind)

    def test_exact_spool_kinds_recovery_refuses_persistence(self):
        for kind in p.KINDS:
            value = self.request(kind)
            self.assertEqual(p.parse_request(p.canonical(value)), value)
            if kind in p.RECOVERY_KINDS:
                self.assertEqual(p.parse_request(p.canonical(value), recovery_only=True), value)
            else:
                with self.assertRaises(RuntimeError):
                    p.parse_request(p.canonical(value), recovery_only=True)

    def test_main_protocol_types_and_noncanonical_frames_refused(self):
        variants = [dict(self.request(), protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_V1'),
                    dict(self.request(), operationKind='consent-grant'),
                    dict(self.request(), operationKind='reconcile-committed'),
                    dict(self.request(), storeId='main'),
                    dict(self.request(), operationKind=[]),
                    dict(self.request(), requestId='a' * 31)]
        for value in variants:
            with self.subTest(value=value), self.assertRaises(RuntimeError):
                p.parse_request(p.canonical(value))
        raw = p.canonical(self.request())
        for value in [raw[:-1], raw + raw, b' ' + raw, b'[]\n', b'{' + b' ' * p.LIMIT,
                      raw.replace(b'"op":', b'"op":"end","op":')]:
            with self.assertRaises(RuntimeError):
                p.parse_request(value)

    def test_end_is_exact_but_does_not_claim_valid_active_scope(self):
        value = dict(protocol=p.PROTOCOL, op='end', requestId='a' * 32,
                     operationId='b' * 64, scopeId='c' * 64)
        self.assertEqual(p.parse_request(p.canonical(value), recovery_only=True), value)
        with self.assertRaises(RuntimeError):
            p.parse_request(p.canonical(dict(value, operationKind='spool-persist')))

    def test_spool_identity_never_accepts_main_physical_or_generation_material(self):
        value = dict(localGeneration='00000000-0000-4000-8000-000000000001',
                     bootId='00000000-0000-4000-8000-000000000002',
                     supervisorInvocationId='a' * 32, coordinatorInvocationId='b' * 32,
                     releaseSha256='c' * 64, installationId='installation',
                     generationId='spool-generation', epochId='spool-epoch',
                     storeId='spool', spoolDev='1', spoolIno='2')
        self.assertEqual(p.capture_identity(value), value)
        for other in [dict(value, storeId='main'), dict(value, mainDev='1'),
                      dict(value, spoolIno='01'), dict(value, spoolIno='18446744073709551616'),
                      dict(value, spoolDev=1), dict(value, coordinatorInvocationId='bad')]:
            with self.assertRaises(RuntimeError):
                p.capture_identity(other)


if __name__ == '__main__':
    unittest.main()
