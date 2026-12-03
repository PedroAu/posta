"""Real FD6 framing/peer credentials; systemd identity observation is mocked."""
import importlib.util
import json
import os
from pathlib import Path
import socket
import sys
import threading
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('qa_mode_launcher', Path(__file__).resolve().parents[1]/'scripts/posta_intake_coordinator_openat.py')
LAUNCHER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(LAUNCHER)


@unittest.skipUnless(sys.platform == 'linux' and os.geteuid() == 0 and os.environ.get('POSTA_QA_MODE_LAUNCHER') == '1',
                     'isolated Linux root socketpair opt-in')
class SupervisorModeLauncherQA(unittest.TestCase):
    def exchange(self, mutate=lambda value: value, identities=None, include_contract=False):
        client, server = socket.socketpair()
        boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
        expected = (os.getpid(), 'a'*32)
        failures = []
        def responder():
            try:
                raw = server.recv(4096)
                request = json.loads(raw)
                self.assertEqual(set(request), {'protocol','op','phase','requestId'})
                self.assertEqual(request['phase'], 'launcher')
                value = dict(request, mode='normal', recoveryRequestSha256=None,
                    identity=dict(localGeneration='local-session', bootId=boot,
                                  supervisorInvocationId='a'*32,
                                  coordinatorInvocationId='c'*32, releaseSha256='b'*64))
                server.sendall(LAUNCHER._canonical(mutate(value)))
            except BaseException as error:
                failures.append(error)
            finally:
                server.close()
        thread = threading.Thread(target=responder, daemon=True)
        thread.start()
        try:
            with patch.dict(os.environ, {'INVOCATION_ID':'c'*32}), patch.object(
                LAUNCHER, '_scope_supervisor_identity', side_effect=identities or [expected, expected]
            ):
                contract = {'release_name':'sha256-'+'b'*64}
                mode = LAUNCHER._startup_supervisor_mode(client.fileno(), contract)
                return (mode, contract) if include_contract else mode
        finally:
            client.close(); thread.join(timeout=2)
            self.assertFalse(thread.is_alive())
            if failures:
                raise failures[0]

    def test_modes_are_derived_from_valid_response_on_real_socket(self):
        self.assertEqual(self.exchange(), 'normal')
        def recovery(value):
            return dict(value, mode='recovery', recoveryRequestSha256='d'*64)
        self.assertEqual(self.exchange(recovery), 'recovery')

    def test_v6_envelope_configures_channel_without_asserting_readiness(self):
        for mode in ('normal', 'recovery'):
            result, contract = self.exchange(lambda v: dict(v,
                protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_V2', mode=mode,
                recoveryRequestSha256='d'*64 if mode == 'recovery' else None,
                providerDiagnosticsConfigured=mode == 'normal'), include_contract=True)
            self.assertEqual(result, mode)
            self.assertEqual(contract['provider_diagnostics_configured'], mode == 'normal')
            self.assertNotIn('ready', contract)
        _, legacy = self.exchange(include_contract=True)
        self.assertIs(legacy['provider_diagnostics_configured'], False)

    def test_v6_wrong_schema_or_boolean_cannot_open_diagnostics(self):
        cases = [
            lambda v: dict(v, providerDiagnosticsConfigured=True),
            lambda v: dict(v, protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_V2'),
            lambda v: dict(v, protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_V2', providerDiagnosticsConfigured=1),
            lambda v: dict(v, protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_V2', providerDiagnosticsConfigured=False),
            lambda v: dict(v, protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_V2', mode='recovery', recoveryRequestSha256='d'*64, providerDiagnosticsConfigured=True),
            lambda v: dict(v, protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_V3', providerDiagnosticsConfigured=True),
        ]
        for index, mutation in enumerate(cases):
            with self.subTest(index=index), self.assertRaises(RuntimeError):
                self.exchange(mutation)

    def test_replies_with_mismatched_binding_never_select_recovery(self):
        mutations = {
            'phase': lambda v: dict(v, phase='runtime'),
            'request': lambda v: dict(v, requestId='0'*32),
            'unknown-mode': lambda v: dict(v, mode='admin'),
            'normal-with-digest': lambda v: dict(v, recoveryRequestSha256='d'*64),
            'recovery-without-digest': lambda v: dict(v, mode='recovery'),
            'release': lambda v: dict(v, identity={**v['identity'], 'releaseSha256':'f'*64}),
            'invocation': lambda v: dict(v, identity={**v['identity'], 'supervisorInvocationId':'f'*32}),
        }
        for name, mutation in mutations.items():
            with self.subTest(name=name), self.assertRaises(RuntimeError):
                self.exchange(mutation)

    def test_supervisor_replacement_during_reply_is_refused(self):
        with self.assertRaises(RuntimeError):
            self.exchange(identities=[(os.getpid(), 'a'*32), (os.getpid(), 'f'*32)])


if __name__ == '__main__':
    unittest.main()
