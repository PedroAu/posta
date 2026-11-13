import importlib.util
import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('iam_drill', ROOT / 'scripts/prepare-iam-transaction-drill.py')
module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(module)
RUN_SPEC = importlib.util.spec_from_file_location('iam_drill_run', ROOT / 'scripts/aws-iam-transaction-drill.py')
runner = importlib.util.module_from_spec(RUN_SPEC)
RUN_SPEC.loader.exec_module(runner)


class FakeClientError(Exception):
    def __init__(self, code, reasons=None):
        self.response = {'Error': {'Code': code}}
        if reasons is not None:
            self.response['CancellationReasons'] = reasons


class FixtureDb:
    def __init__(self):
        self.calls = []
        self.allow_direct = False
        self.false_reason = 'ConditionalCheckFailed'

    def transact_write_items(self, TransactItems):
        self.calls.append(('transaction', TransactItems))
        first = TransactItems[0]
        if 'Update' in first and first['Update']['Key']['pk']['S'] == runner.DATA:
            return {}
        if 'ConditionCheck' in first and first['ConditionCheck']['Key']['pk']['S'] == runner.ADMIN:
            raise FakeClientError('TransactionCanceledException', [{'Code': self.false_reason}])
        raise FakeClientError('AccessDeniedException')

    def transact_get_items(self, TransactItems):
        self.calls.append(('read', TransactItems))
        return {'Responses': [{'Item': {'v': {'N': '1'}}}, {'Item': {'v': {'N': '0'}}}]}

    def get_item(self, **_kwargs):
        if self.allow_direct:
            return {}
        raise FakeClientError('AccessDeniedException')

    def update_item(self, **_kwargs):
        raise FakeClientError('AccessDeniedException')


class IamDrillTemplateTest(unittest.TestCase):
    def setUp(self):
        self.candidate = json.loads((ROOT / 'infra/aws/candidates/mediator-execution-role.json').read_text())

    def test_fixture_uses_only_created_table_and_root_trust(self):
        template = module.build_template(self.candidate)
        role = template['Resources']['FixtureRole']['Properties']
        trust = role['AssumeRolePolicyDocument']['Statement'][0]
        self.assertEqual(trust['Principal'], {'AWS': 'arn:aws:iam::620444453976:root'})
        self.assertEqual(trust['Condition'], {'ArnEquals': {'aws:PrincipalArn': 'arn:aws:iam::620444453976:root'}})
        statements = role['Policies'][0]['PolicyDocument']['Statement']
        self.assertEqual({item['Sid'] for item in statements}, set(module.EXPECTED))
        self.assertTrue(all(item['Resource'] == {'Fn::GetAtt': ['FixtureTable', 'Arn']} for item in statements))
        text = json.dumps(statements)
        self.assertNotIn('ses:', text)
        self.assertNotIn('sqs:', text)
        self.assertNotIn('dynamodb:DeleteItem', text)
        self.assertIn('INSTALL#fixture#STORE#fixture', text)
        self.assertIn('FRESHROOT#fixture#STORE#fixture', text)
        self.assertEqual(template['Resources']['FixtureTable']['DeletionPolicy'], 'Delete')

    def test_changed_candidate_actions_or_duplicate_statements_are_rejected(self):
        statements = self.candidate['Resources']['MediatorRole']['Properties']['Policies'][0]['PolicyDocument']['Statement']
        target = next(item for item in statements if item['Sid'] == 'CheckAdministrativeRootOnly')
        target['Action'] = 'dynamodb:UpdateItem'
        with self.assertRaises(ValueError):
            module.build_template(self.candidate)
        target['Action'] = 'dynamodb:ConditionCheckItem'
        statements.append(dict(target))
        with self.assertRaises(ValueError):
            module.build_template(self.candidate)

    def test_changed_condition_is_rejected(self):
        statements = self.candidate['Resources']['MediatorRole']['Properties']['Policies'][0]['PolicyDocument']['Statement']
        target = next(item for item in statements if item['Sid'] == 'CheckAdministrativeRootOnly')
        target['Condition']['Null']['dynamodb:LeadingKeys'] = 'true'
        with self.assertRaises(ValueError):
            module.build_template(self.candidate)

    def test_resource_identity_must_match_stack_and_table_arn(self):
        class Cfn:
            def describe_stack_resource(self, StackName, LogicalResourceId):
                return {'StackResourceDetail': {'PhysicalResourceId': {'FixtureTable': 'fixture-table', 'FixtureRole': 'fixture-role'}[LogicalResourceId]}}
        class Db:
            def describe_table(self, TableName):
                return {'Table': {'TableArn': f'arn:aws:dynamodb:us-east-2:620444453976:table/{TableName}'}}
        outputs = {'TableName': 'fixture-table', 'RoleArn': 'arn:aws:iam::620444453976:role/fixture-role'}
        self.assertEqual(runner.fixture_identity(Cfn(), Db(), 'stack', outputs), ('fixture-table', 'fixture-role', outputs['RoleArn']))
        outputs['TableName'] = 'operational-table'
        with self.assertRaises(RuntimeError):
            runner.fixture_identity(Cfn(), Db(), 'stack', outputs)

    def test_cleanup_requires_both_resources_absent(self):
        class Db:
            def describe_table(self, **kwargs):
                raise FakeClientError('ResourceNotFoundException')
        class Iam:
            def get_role(self, **kwargs):
                raise FakeClientError('NoSuchEntity')
        self.assertTrue(runner.verify_removed(Db(), Iam(), 'fixture-table', 'fixture-role', FakeClientError))
        class BrokenIam:
            def get_role(self, **kwargs):
                raise FakeClientError('AccessDenied')
        with self.assertRaises(FakeClientError):
            runner.verify_removed(Db(), BrokenIam(), 'fixture-table', 'fixture-role', FakeClientError)

    def test_execution_accepts_only_definitive_expected_outcomes(self):
        db = FixtureDb()
        result = runner.exercise(db, 'fixture-only', FakeClientError)
        self.assertTrue(all(result.values()))
        transaction = db.calls[0][1]
        self.assertEqual(transaction[0]['Update']['Key']['pk']['S'], runner.DATA)
        self.assertEqual(transaction[1]['ConditionCheck']['Key']['pk']['S'], runner.ADMIN)
        db = FixtureDb()
        db.allow_direct = True
        with self.assertRaises(RuntimeError):
            runner.exercise(db, 'fixture-only', FakeClientError)
        db = FixtureDb()
        db.false_reason = 'TransactionConflict'
        with self.assertRaises(FakeClientError):
            runner.exercise(db, 'fixture-only', FakeClientError)


if __name__ == '__main__':
    unittest.main()
