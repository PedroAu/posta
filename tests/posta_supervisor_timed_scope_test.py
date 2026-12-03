import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

SPEC = importlib.util.spec_from_file_location('timed_scope', Path(__file__).resolve().parents[1] / 'scripts/posta_supervisor_operation_scope.py')
SCOPE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SCOPE)
BOOT = '11111111-1111-4111-8111-111111111111'


def clock(elapsed=0, error=1000):
    real = 1_000_000_000_000 + elapsed
    return dict(source='linux-adjtimex', bootId=BOOT, kernelState=0, kernelStatus=0,
                realtimeNs=str(real), monotonicNs=str(10000 + elapsed), maxErrorNs=str(error),
                lowerNs=str(real - error), upperNs=str(real + error))


def server(*, diagnostics=True, recovery=False):
    value = SCOPE.OperationScopeServer.__new__(SCOPE.OperationScopeServer)
    value.closed = False
    value.scope = None
    value.seen = set()
    value.kinds = SCOPE.RECOVERY_KINDS if recovery else SCOPE.KINDS
    value.mode_required = True
    value.mode_phase = 'runtime'
    value.profile = SimpleNamespace(diagnostics_verifier=object() if diagnostics else None)
    value.channel = Mock()
    value.channel.send.side_effect = lambda raw: len(raw)
    value.listener = Mock()
    value.listener.accept.side_effect = BlockingIOError()
    value._check = Mock(return_value={'localGeneration': 'generation', 'bootId': BOOT})
    value._sample_clock = Mock(return_value=clock())
    value.timed_grant_clock = value.timed_last_clock = None
    return value


def begin(kind, request='a'):
    return dict(protocol=SCOPE.PROTOCOL, op='begin', requestId=request * 32,
                operationId='b' * 64, operationKind=kind)


def end(value):
    return dict(protocol=SCOPE.PROTOCOL, op='end', requestId='c' * 32, **value.scope)


class TimedScopeTests(unittest.TestCase):
    def test_all_timed_grants_carry_exact_clock_and_end_revalidates(self):
        for kind in SCOPE.TIMED_KINDS:
            with self.subTest(kind=kind):
                value = server()
                value._sample_clock.side_effect = [clock(), clock(100, 900)]
                value._request(SCOPE._canonical(begin(kind)))
                grant = json.loads(value.channel.send.call_args.args[0])
                self.assertEqual(grant['clock'], clock())
                self.assertEqual(grant['operationKind'], kind)
                value._request(SCOPE._canonical(end(value)))
                self.assertEqual(value._sample_clock.call_count, 2)
                self.assertIsNone(value.scope)
                self.assertIsNone(value.timed_grant_clock)
                self.assertNotIn('clock', json.loads(value.channel.send.call_args.args[0]))

    def test_queue_operation_needs_no_clock_or_diagnostics_and_is_normal_only(self):
        value = server(diagnostics=False)
        value._sample_clock.side_effect = RuntimeError('unsynchronized')
        value._request(SCOPE._canonical(begin('queue-operation')))
        value._request(SCOPE._canonical(end(value)))
        value._sample_clock.assert_not_called()
        for kind in ('queue-operation', *SCOPE.TIMED_KINDS):
            recovery = server(recovery=True)
            with self.assertRaises(RuntimeError):
                recovery._request(SCOPE._canonical(begin(kind)))
            recovery.channel.send.assert_not_called()

    def test_timed_grants_require_runtime_hello_and_v6_diagnostics(self):
        for kind in SCOPE.TIMED_KINDS:
            for phase, diagnostics in (('launcher', True), ('runtime', False)):
                with self.subTest(kind=kind, phase=phase, diagnostics=diagnostics):
                    value = server(diagnostics=diagnostics)
                    value.mode_phase = phase
                    with self.assertRaises(RuntimeError):
                        value._request(SCOPE._canonical(begin(kind)))
                    value.channel.send.assert_not_called()
                    value._sample_clock.assert_not_called()

    def test_invalid_or_unsynchronized_kernel_sample_never_grants(self):
        for bad in (dict(clock(), kernelState=5), dict(clock(), kernelStatus=0x40),
                    dict(clock(), kernelStatus=0x1000), dict(clock(), kernelState=True),
                    dict(clock(), lowerNs='0'), dict(clock(), realtimeNs='01'),
                    dict(clock(), bootId='22222222-2222-4222-8222-222222222222'),
                    dict(clock(), extra=True), None):
            value = server()
            value._sample_clock.return_value = bad
            with self.assertRaises(RuntimeError):
                value._request(SCOPE._canonical(begin('queue-resume')))
            value.channel.send.assert_not_called()
            self.assertIsNone(value.scope)

    def test_idle_poll_monitors_and_widened_uncertainty_revokes_before_new_work(self):
        value = server()
        value._request(SCOPE._canonical(begin('queue-resume')))
        value.channel.recv.side_effect = BlockingIOError()
        value._sample_clock.return_value = clock(100, 900)
        value.poll(converged=True)
        self.assertFalse(value.closed)
        value._sample_clock.return_value = clock(200, 1001)
        with self.assertRaises(RuntimeError):
            value.poll(converged=True)
        self.assertTrue(value.closed)
        self.assertEqual(json.loads(value.channel.send.call_args.args[0])['op'], 'revoke')
        value.channel.close.assert_called_once()

    def test_clock_failure_end_expiry_jump_or_reboot_never_acknowledges_end(self):
        cases = [RuntimeError('kernel unavailable'), clock(60_000_000_000), clock(-1),
                 dict(clock(100), bootId='22222222-2222-4222-8222-222222222222'),
                 dict(clock(100), kernelStatus=0x40), clock(100, 1001)]
        for bad in cases:
            value = server()
            value._request(SCOPE._canonical(begin('queue-resume')))
            request = end(value)
            if isinstance(bad, Exception):
                value._sample_clock.side_effect = bad
            else:
                value._sample_clock.return_value = bad
            with self.assertRaises(RuntimeError):
                value._request(SCOPE._canonical(request))
            self.assertTrue(value.closed)
            frames = [json.loads(call.args[0]) for call in value.channel.send.call_args_list]
            self.assertEqual([frame['op'] for frame in frames], ['begin', 'revoke'])

    def test_one_scope_serializes_queue_resume_and_other_mutations(self):
        value = server()
        value._request(SCOPE._canonical(begin('queue-resume')))
        for kind in ('queue-operation', 'consent-grant', 'schedule-publish'):
            with self.assertRaises(RuntimeError):
                value._request(SCOPE._canonical(begin(kind, {'queue-operation':'d','consent-grant':'e','schedule-publish':'f'}[kind])))
        self.assertEqual(value.channel.send.call_count, 1)


if __name__ == '__main__':
    unittest.main()
