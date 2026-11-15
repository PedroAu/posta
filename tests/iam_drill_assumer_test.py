import importlib.util
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('iam_drill_assumer', ROOT / 'scripts/iam-drill-assumer.py')
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
USER = 'arn:aws:iam::620444453976:user/team/operator'
ROLE = 'arn:aws:iam::620444453976:role/team/deployer'

class Iam:
    def get_user(self, UserName): return {'User': {'Arn': USER, 'UserId': 'AIDAEXAMPLE'}}
    def get_role(self, RoleName): return {'Role': {'Arn': ROLE, 'RoleId': 'AROAEXAMPLE'}}

class AssumerTest(unittest.TestCase):
    def test_exact_user_and_assumed_role_match_stable_identity(self):
        iam = Iam()
        self.assertEqual(module.verify_identity(USER, {'Account': module.ACCOUNT, 'Arn': USER, 'UserId': 'AIDAEXAMPLE'}, iam), USER)
        self.assertEqual(module.verify_identity(ROLE, {'Account': module.ACCOUNT, 'Arn': 'arn:aws:sts::620444453976:assumed-role/deployer/session', 'UserId': 'AROAEXAMPLE:session'}, iam), ROLE)

    def test_root_foreign_account_and_spoofed_stable_ids_are_refused(self):
        iam = Iam()
        for arn in ('arn:aws:iam::620444453976:root', 'arn:aws:iam::000000000000:user/operator', 'arn:aws:iam::620444453976:user/*'):
            with self.subTest(arn=arn), self.assertRaises(ValueError): module.validate_principal(arn)
        for arn, identity in [
            (USER, {'Account': module.ACCOUNT, 'Arn': USER, 'UserId': 'AIDAOTHER'}),
            (ROLE, {'Account': module.ACCOUNT, 'Arn': 'arn:aws:sts::620444453976:assumed-role/deployer/session', 'UserId': 'AROAOTHER:session'}),
            (ROLE, {'Account': module.ACCOUNT, 'Arn': 'arn:aws:sts::620444453976:assumed-role/deployer/session', 'UserId': 'AROAEXAMPLE:other'}),
            (ROLE, {'Account': '000000000000', 'Arn': 'arn:aws:sts::620444453976:assumed-role/deployer/session', 'UserId': 'AROAEXAMPLE:session'}),
            (ROLE, {'Account': module.ACCOUNT, 'Arn': 'arn:aws:sts::620444453976:assumed-role/other/session', 'UserId': 'AROAEXAMPLE:session'}),
        ]:
            with self.subTest(identity=identity), self.assertRaises(ValueError): module.verify_identity(arn, identity, iam)

    def test_both_drills_reject_unmatched_assumer_before_creating_stack(self):
        calls = []
        class Sts:
            def __init__(self, admin): self.admin = admin
            def get_caller_identity(self):
                if self.admin: return {'Account': module.ACCOUNT, 'Arn': f'arn:aws:iam::{module.ACCOUNT}:root'}
                return {'Account': module.ACCOUNT, 'Arn': USER, 'UserId': 'WRONG-ID'}
        class CloudFormation:
            def create_stack(self, **kwargs): calls.append('create'); raise AssertionError('must not create')
        class Session:
            def __init__(self, profile_name=None, **kwargs): self.admin = profile_name is None
            def client(self, name, **kwargs):
                if name == 'sts': return Sts(self.admin)
                if name == 'iam': return Iam()
                if name == 'cloudformation': return CloudFormation()
                return object()
        boto = types.ModuleType('boto3'); boto.Session = Session
        config = types.ModuleType('botocore.config'); config.Config = lambda **kwargs: object()
        errors = types.ModuleType('botocore.exceptions'); errors.ClientError = type('ClientError', (Exception,), {})
        modules = {'boto3': boto, 'botocore': types.ModuleType('botocore'), 'botocore.config': config, 'botocore.exceptions': errors}
        for name in ('aws-iam-transaction-drill.py', 'aws-dlq-iam-transaction-drill.py'):
            spec = importlib.util.spec_from_file_location('drill_test_' + name.replace('-', '_'), ROOT / 'scripts' / name)
            runner = importlib.util.module_from_spec(spec); spec.loader.exec_module(runner)
            args = [name, '--execute-synthetic-and-clean', '--assumer-profile', 'fixture', '--assumer-arn', USER]
            with self.subTest(name=name), patch.dict(sys.modules, modules), patch.object(sys, 'argv', args), self.assertRaises(ValueError): runner.main()
        self.assertEqual(calls, [])

if __name__ == '__main__': unittest.main()
