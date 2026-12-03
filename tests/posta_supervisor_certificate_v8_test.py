import copy
import importlib.util
from pathlib import Path
import json
import unittest
from types import SimpleNamespace

ROOT=Path(__file__).resolve().parents[1]
def load(name,path):
 spec=importlib.util.spec_from_file_location(name,path);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module
ENTRY=load('certificate_v8_entry',ROOT/'scripts/posta-supervisor-operational-v2.py')
PROFILE=load('certificate_v8_profile',ROOT/'scripts/posta_supervisor_role_profile_v2.py')
FIXTURE=load('certificate_v8_scope_fixture',ROOT/'tests/posta_supervisor_operation_scope_test.py')

class CertificateV8Tests(unittest.TestCase):
 def test_manifest_v8_pins_exact_new_sources_and_preserves_legacy_sets(self):
  for version in (4,5,6,7,8):
   payload=dict(version=1,profile='RoleProfileV2',policyVersion=version,
    interpreter=dict(path='/usr/bin/python3.11',sha256='a'*64),rolePolicy=dict(path=ENTRY.POLICY,sha256='b'*64),
    sources={path:'c'*64 for path in ENTRY.sources_for_policy(version)},fragments={path:'d'*64 for path in ENTRY.fragments_for_policy(version)})
   self.assertIs(ENTRY.validate_manifest(payload),payload)
   self.assertEqual(ENTRY.CERTIFICATE_PAIR in payload['sources'],version==8)
   changed=copy.deepcopy(payload)
   if version==8:changed['sources'].pop(ENTRY.CERTIFICATE_PAIR)
   else:changed['sources'][ENTRY.CERTIFICATE_PAIR]='e'*64
   with self.assertRaises(RuntimeError):ENTRY.validate_manifest(changed)
  payload['policyVersion']=6
  with self.assertRaises(RuntimeError):ENTRY.validate_manifest(payload)
 def test_recovery_excludes_certificate_but_keeps_identity_for_host_scan(self):
  profile=PROFILE.RoleProfileV2(chain_verifier=lambda:True,ledger=object(),release_verifier=SimpleNamespace())
  with self.assertRaises(RuntimeError):profile.enable_ingress(SimpleNamespace(verify_receiver_process=lambda:True))
  profile.enable_application(SimpleNamespace(verify_application_process=lambda:True))
  profile.enable_diagnostics(SimpleNamespace(verify_diagnostics_process=lambda:True))
  profile.enable_ingress(SimpleNamespace(verify_receiver_process=lambda:True))
  profile.enable_certificate(SimpleNamespace(verify_certificate_process=lambda:True))
  self.assertIn(PROFILE.CERTIFICATE_UNIT,profile.allowed_generation_units)
  profile.recovery_request_bytes=b'fixed'
  profile.enable_recovery()
  self.assertNotIn(PROFILE.CERTIFICATE_UNIT,profile.allowed_generation_units)
  self.assertIn(PROFILE.CERTIFICATE_UNIT,profile.configured_generation_units)
 def test_mode_v7_exact_both_phases_and_modes_without_legacy_field_changes(self):
  fixture=FIXTURE.SupervisorOperationScopeTest()
  for recovery in (False,True):
   server=fixture.mode_server(recovery=recovery)
   server.profile.diagnostics_verifier=object();server.profile.receiver_verifier=object();server.profile.certificate_verifier=object()
   for phase,nonce in [('launcher','1'*32),('runtime','2'*32)]:
    server._request(FIXTURE.MODULE._canonical(fixture.mode(phase,nonce)),converged=phase=='runtime')
    value=json.loads(server.channel.send.call_args.args[0])
    self.assertEqual(value['protocol'],'POSTA_SUPERVISOR_OPERATION_SCOPE_V4')
    self.assertIs(value['certificateConfigured'],not recovery)
    self.assertEqual(set(value),{'protocol','op','phase','requestId','mode','recoveryRequestSha256','identity','providerDiagnosticsConfigured','ingressConfigured','certificateConfigured'})

if __name__=='__main__':unittest.main()
