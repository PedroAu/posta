import importlib.util
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    'prepare_supervisor_integrity',
    Path(__file__).resolve().parents[1] / 'scripts/prepare-supervisor-integrity.py')
integrity = importlib.util.module_from_spec(spec)
spec.loader.exec_module(integrity)


class PrepareSupervisorIntegrityTest(unittest.TestCase):
    def test_v2_policy_measures_fixed_commands_and_distinct_local_identities(self):
        identities = {role[0]: 22000 + index for index, role in enumerate(integrity.V2_ROLES.values())}
        with patch.object(integrity.pwd, 'getpwnam', side_effect=lambda name: SimpleNamespace(pw_uid=identities[name])), \
                patch.object(integrity.grp, 'getgrnam', side_effect=lambda name: SimpleNamespace(gr_gid=identities[name])), \
                patch.object(integrity, '_digest', return_value='a' * 64):
            payload = integrity.build_v2_policy()
        self.assertEqual(set(payload['units']), set(integrity.V2_ROLES))
        self.assertEqual(payload['version'], 4)
        self.assertEqual(payload['helpers']['authority']['fdSet'], [0, 1, 2, 23, 24, 25])
        self.assertEqual(payload['helpers']['witness']['fdSet'], [0, 1, 2, 24, 26, 27])
        self.assertTrue(all(helper['uid'] == 22000 and helper['gid'] == 22000 for helper in payload['helpers'].values()))
        for unit in payload['units'].values():
            self.assertTrue(all(not value for key, value in unit.items() if key != 'ExecStart'))

    def test_v2_policy_rejects_root_or_shared_role_identity(self):
        for uid, gid in ((0, 22000), (22000, 0), (22000, 22000)):
            with patch.object(integrity.pwd, 'getpwnam', return_value=SimpleNamespace(pw_uid=uid)), \
                    patch.object(integrity.grp, 'getgrnam', return_value=SimpleNamespace(gr_gid=gid)), \
                    patch.object(integrity, '_digest', return_value='a' * 64), self.assertRaises(RuntimeError):
                integrity.build_v2_policy()

    def test_v2_manifest_matches_the_fixed_runtime_contract(self):
        v2spec = importlib.util.spec_from_file_location('v2',
            Path(__file__).resolve().parents[1] / 'scripts/posta-supervisor-operational-v2.py')
        contract = importlib.util.module_from_spec(v2spec)
        v2spec.loader.exec_module(contract)
        with patch.object(integrity, '_load_v2_contract', return_value=(contract, 'a' * 64)), \
                patch.object(integrity, '_digest', return_value='a' * 64), \
                patch.object(integrity.os.path, 'realpath', return_value='/usr/bin/python3.11'):
            value = integrity.build_v2_manifest()
        self.assertEqual(value['profile'], 'RoleProfileV2')
        self.assertEqual(value['policyVersion'], 4)
        self.assertEqual(set(value['sources']), set(contract.SOURCES))
        self.assertEqual(set(value['fragments']), set(contract.FRAGMENTS))
        self.assertEqual(value['rolePolicy']['path'], contract.POLICY)
        with patch.object(integrity, '_load_v2_contract', return_value=(contract, 'b' * 64)), \
                patch.object(integrity, '_digest', return_value='a' * 64):
            with self.assertRaises(RuntimeError): integrity.build_v2_manifest()

    def test_manifest_binds_real_interpreter_path_and_all_fixed_sources(self):
        values = {path: str(index + 1) * 64 for index, path in enumerate((*integrity.SOURCES, *integrity.FRAGMENTS))}
        values['/usr/bin/python3.11'] = 'f' * 64
        with patch.object(integrity.os.path, 'realpath', return_value='/usr/bin/python3.11'), \
                patch.object(integrity, '_digest', side_effect=lambda path, owner=0: values[path]):
            payload = integrity.build_manifest(owner=123)
        self.assertEqual(payload, {
            'version': 1,
            'interpreter': {'path': '/usr/bin/python3.11', 'sha256': 'f' * 64},
            'sources': {path: values[path] for path in integrity.SOURCES},
            'fragments': {path: values[path] for path in integrity.FRAGMENTS},
        })

    def test_manifest_refuses_source_set_or_unprivileged_cli(self):
        with self.assertRaisesRegex(RuntimeError, 'integrity manifest unavailable'):
            integrity.build_manifest(sources=integrity.SOURCES[:-1], owner=os.getuid())
        with patch.object(integrity.sys, 'platform', 'linux'), patch.object(integrity.os, 'geteuid', return_value=1000):
            with self.assertRaisesRegex(RuntimeError, 'integrity manifest unavailable'):
                integrity.main()

    def test_written_shape_is_canonical_ascii(self):
        payload = {'version': 1, 'interpreter': {'path': '/x', 'sha256': 'a' * 64}, 'sources': {}, 'fragments': {}}
        with tempfile.TemporaryDirectory() as directory:
            sources = tuple(str(Path(directory) / name) for name in ('entry.py', 'bootstrap.py', 'ledger.py'))
            for source in sources:
                Path(source).write_text('source', encoding='ascii')
            output = str(Path(directory) / 'integrity.json')
            with patch.object(integrity, 'SOURCES', sources), \
                    patch.object(integrity, '_open_protected',
                                 side_effect=lambda path, owner=0: os.open(path, os.O_RDONLY)):
                self.assertIs(integrity.write_manifest(payload, output, owner=os.getuid()), payload)
            self.assertEqual(json.loads(Path(output).read_text(encoding='ascii')), payload)
            self.assertEqual(stat.S_IMODE(Path(output).stat().st_mode), 0o600)

    def _contract(self):
        v2spec = importlib.util.spec_from_file_location('v2c',
            Path(__file__).resolve().parents[1] / 'scripts/posta-supervisor-operational-v2.py')
        contract = importlib.util.module_from_spec(v2spec)
        v2spec.loader.exec_module(contract)
        return contract

    def _manifest(self, contract, **options):
        with patch.object(integrity, '_load_v2_contract', return_value=(contract, 'a' * 64)), \
                patch.object(integrity, '_digest', return_value='a' * 64), \
                patch.object(integrity.os.path, 'realpath', return_value='/usr/bin/python3.11'):
            return integrity.build_v2_manifest(**options)

    def test_policy_9_manifest_adds_only_ingress_proof_and_witness_key(self):
        contract = self._contract()
        key = 'A' * 42 + 'A'
        base = dict(diagnostics=True, succession=True, ingress=True, certificate=True)
        eight = self._manifest(contract, **base)
        nine = self._manifest(contract, ingress_witness=key, **base)
        self.assertEqual(eight['policyVersion'], 8)
        self.assertNotIn('ingressWitness', eight)
        self.assertEqual(nine['policyVersion'], 9)
        self.assertEqual(nine['ingressWitness'], {'publicKeyEd25519': key})
        self.assertEqual(set(nine['sources']), set(eight['sources']) | {contract.INGRESS_PROOF})
        self.assertEqual(nine['fragments'], eight['fragments'])
        # Policy 7/8 output is unchanged by the new parameter.
        seven = self._manifest(contract, diagnostics=True, ingress=True)
        self.assertEqual((seven['policyVersion'], 'ingressWitness' in seven), (7, False))
        for options in (dict(diagnostics=True, ingress=True, certificate=True),
                        dict(diagnostics=True, succession=True, ingress=True),
                        dict(diagnostics=True, succession=True)):
            with self.assertRaises(RuntimeError):
                self._manifest(contract, ingress_witness=key, **options)
        with self.assertRaises(RuntimeError):
            self._manifest(contract, ingress_witness='x', **base)

    def test_policy_9_role_policy_matches_policy_8_except_version(self):
        identities = {role[0]: 22000 + index for index, role in enumerate({**integrity.V2_ROLES,
            'a': ('posta-application', 0), 'd': ('posta-provider-diagnostics', 0),
            'r': ('posta-receiver', 0), 'c': ('posta-sns-certificate', 0)}.values())}
        with patch.object(integrity.pwd, 'getpwnam', side_effect=lambda name: SimpleNamespace(pw_uid=identities[name])), \
                patch.object(integrity.grp, 'getgrnam', side_effect=lambda name: SimpleNamespace(gr_gid=identities[name])), \
                patch.object(integrity, '_digest', return_value='a' * 64):
            eight = integrity.build_v2_policy(diagnostics=True, ingress=True, certificate=True)
            nine = integrity.build_v2_policy(diagnostics=True, ingress=True, certificate=True, ingress_proof=True)
            with self.assertRaises(RuntimeError):
                integrity.build_v2_policy(diagnostics=True, ingress=True, ingress_proof=True)
        self.assertEqual((eight['version'], nine['version']), (8, 9))
        self.assertEqual({**nine, 'version': 8}, eight)

    def test_policy_10_manifest_adds_only_owner_sources_and_fixed_v5_constants(self):
        contract = self._contract()
        key = 'A' * 42 + 'A'
        base = dict(diagnostics=True, succession=True, ingress=True, certificate=True, ingress_witness=key)
        nine = self._manifest(contract, **base)
        ten = self._manifest(contract, owner_launcher=True, **base)
        self.assertEqual((nine['policyVersion'], ten['policyVersion']), (9, 10))
        self.assertEqual(set(ten['sources']), set(nine['sources']) | set(contract.OWNER_SOURCES))
        self.assertEqual(ten['fragments'], nine['fragments'])
        self.assertEqual((ten['ownerSessionProfile'], ten['ownerLoginLimitPath']),
                         ('owner-session-v5', contract.OWNER_LOGIN_LIMIT_PATH))
        extra = {'ownerSessionProfile', 'ownerLoginLimitPath'}
        self.assertEqual({k: v for k, v in ten.items() if k not in extra | {'sources', 'policyVersion'}},
                         {k: v for k, v in nine.items() if k not in {'sources', 'policyVersion'}})
        self.assertFalse(extra & set(nine))
        # Policy 10 needs the full policy 9 composition (ingress proof included).
        for options in (dict(diagnostics=True, succession=True, ingress=True, certificate=True),
                        dict(diagnostics=True, ingress=True, certificate=True)):
            with self.assertRaises(RuntimeError):
                self._manifest(contract, owner_launcher=True, **options)

    def test_policy_10_role_policy_matches_policy_9_except_version(self):
        identities = {role[0]: 22000 + index for index, role in enumerate({**integrity.V2_ROLES,
            'a': ('posta-application', 0), 'd': ('posta-provider-diagnostics', 0),
            'r': ('posta-receiver', 0), 'c': ('posta-sns-certificate', 0)}.values())}
        with patch.object(integrity.pwd, 'getpwnam', side_effect=lambda name: SimpleNamespace(pw_uid=identities[name])), \
                patch.object(integrity.grp, 'getgrnam', side_effect=lambda name: SimpleNamespace(gr_gid=identities[name])), \
                patch.object(integrity, '_digest', return_value='a' * 64):
            base = dict(diagnostics=True, ingress=True, certificate=True, ingress_proof=True)
            nine = integrity.build_v2_policy(**base)
            ten = integrity.build_v2_policy(owner_launcher=True, **base)
            with self.assertRaises(RuntimeError):
                integrity.build_v2_policy(diagnostics=True, ingress=True, certificate=True, owner_launcher=True)
        self.assertEqual((nine['version'], ten['version']), (9, 10))
        self.assertEqual({**ten, 'version': 9}, nine)


if __name__ == '__main__':
    unittest.main()
