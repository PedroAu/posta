import hashlib
import importlib.util
import io
import json
import copy
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    return module

template = load('dlq_template', 'scripts/prepare-dlq-iam-transaction-drill.py')
runner = load('dlq_drill', 'scripts/aws-dlq-iam-transaction-drill.py')
package = load('dlq_package', 'scripts/package-dlq-iam-transaction-drill.py')
ASSUMER = 'arn:aws:iam::620444453976:user/fixture-user'

class FakeError(Exception):
    def __init__(self, code, reasons=None):
        self.response = {'Error': {'Code': code}}
        if reasons is not None: self.response['CancellationReasons'] = reasons

class FixtureDb:
    def __init__(self): self.calls = []; self.allow_foreign_read = False; self.allow_direct_delete = False
    def describe_table(self, TableName):
        return {'Table': {'TableName': TableName, 'TableArn': f'arn:aws:dynamodb:{runner.REGION}:{runner.ACCOUNT}:table/{TableName}'}}
    def transact_write_items(self, TransactItems):
        self.calls.append(('write', TransactItems)); first = TransactItems[0]
        if 'Update' in first and first['Update']['Key']['pk']['S'] == runner.DATA: return {}
        if 'Delete' in first and first['Delete']['Key']['pk']['S'] == runner.DATA: return {}
        if 'ConditionCheck' in first and first['ConditionCheck']['Key']['pk']['S'] == runner.ADMIN:
            raise FakeError('TransactionCanceledException', [{'Code': 'ConditionalCheckFailed'}])
        raise FakeError('AccessDeniedException')
    def transact_get_items(self, TransactItems):
        self.calls.append(('read', TransactItems)); first = TransactItems[0]['Get']['Key']
        if first['pk']['S'] in (runner.FOREIGN, runner.FOREIGN_DATA):
            if self.allow_foreign_read: return {'Responses': [{}]}
            raise FakeError('AccessDeniedException')
        if len(TransactItems) == 1: return {'Responses': [{}]}
        rows = [{'Item': {'v': {'N': '1'}}}, {'Item': {'v': {'N': '0'}}}, {'Item': {'v': {'N': '2'}}}]
        if len(TransactItems) == 5: rows.extend([{}, {}])
        return {'Responses': rows}
    def get_item(self, **kwargs): raise FakeError('AccessDeniedException')
    def put_item(self, **kwargs): raise FakeError('AccessDeniedException')
    def update_item(self, **kwargs): raise FakeError('AccessDeniedException')
    def delete_item(self, **kwargs):
        if self.allow_direct_delete: return {}
        raise FakeError('AccessDeniedException')

class DlqIamDrillTest(unittest.TestCase):
    def test_template_extracts_exact_candidate_and_scopes_to_created_table(self):
        source = json.loads((ROOT / 'infra/aws/candidates/dlq-mediator-execution-role.json').read_text())
        result = template.build_template(source, ASSUMER)
        role = result['Resources']['FixtureRole']['Properties']
        statements = role['Policies'][0]['PolicyDocument']['Statement']
        self.assertEqual({x['Sid'] for x in statements}, set(template.EXPECTED))
        self.assertTrue(all(x['Resource'] == template.TABLE_ARN for x in statements))
        self.assertEqual(role['AssumeRolePolicyDocument']['Statement'][0]['Principal']['AWS'], ASSUMER)
        self.assertIn('DLQ#fixture', json.dumps(statements)); self.assertIn('DLQROOT#fixture', json.dumps(statements))
        self.assertEqual(result['Resources']['FixtureTable']['DeletionPolicy'], 'Delete')
        statements_source = source['Resources']['MediatorRole']['Properties']['Policies'][0]['PolicyDocument']['Statement']
        next(x for x in statements_source if x['Sid'] == 'ReadAdministrativeRootOnly')['Action'] = 'dynamodb:UpdateItem'
        with self.assertRaises(ValueError): template.build_template(source, ASSUMER)

    def test_transaction_and_negative_evidence_are_required(self):
        db = FixtureDb(); self.assertTrue(all(runner.exercise(db, 'fixture-only', FakeError).values()))
        self.assertTrue(any('Delete' in items[0] and items[0]['Delete']['Key']['pk']['S'] == runner.DATA for kind, items in db.calls if kind == 'write'))
        self.assertTrue(any(len(items) == 3 and {item['Get']['Key']['pk']['S'] for item in items} == {runner.DATA, runner.ADMIN} for kind, items in db.calls if kind == 'read'))
        for flag in ('allow_foreign_read', 'allow_direct_delete'):
            bad = FixtureDb(); setattr(bad, flag, True)
            with self.assertRaises(RuntimeError): runner.exercise(bad, 'fixture-only', FakeError)

    def test_extra_policies_permissions_and_modified_logging_are_rejected(self):
        original = json.loads((ROOT / 'infra/aws/candidates/dlq-mediator-execution-role.json').read_text())
        def properties(value): return value['Resources']['MediatorRole']['Properties']
        cases = []
        extra_statement = copy.deepcopy(original)
        properties(extra_statement)['Policies'][0]['PolicyDocument']['Statement'].append({'Sid': 'HiddenExtra', 'Effect': 'Allow', 'Action': '*', 'Resource': '*'})
        cases.append(extra_statement)
        extra_policy = copy.deepcopy(original)
        properties(extra_policy)['Policies'].append({'PolicyName': 'extra', 'PolicyDocument': {'Version': '2012-10-17', 'Statement': []}})
        cases.append(extra_policy)
        managed = copy.deepcopy(original); properties(managed)['ManagedPolicyArns'] = ['arn:aws:iam::aws:policy/AdministratorAccess']; cases.append(managed)
        extra_resource = copy.deepcopy(original); extra_resource['Resources']['ExtraPolicy'] = {'Type': 'AWS::IAM::Policy'}; cases.append(extra_resource)
        extra_transform = copy.deepcopy(original); extra_transform['Transform'] = 'unexpected-macro'; cases.append(extra_transform)
        changed_group = copy.deepcopy(original); changed_group['Resources']['LogGroup']['Properties']['RetentionInDays'] = 1; cases.append(changed_group)
        changed_log = copy.deepcopy(original)
        next(item for item in properties(changed_log)['Policies'][0]['PolicyDocument']['Statement'] if item['Sid'] == 'WriteMediatorLogs')['Resource'] = '*'
        cases.append(changed_log)
        changed_trust = copy.deepcopy(original)
        properties(changed_trust)['AssumeRolePolicyDocument']['Statement'][0]['Principal'] = {'AWS': '*'}
        cases.append(changed_trust)
        for candidate in cases:
            with self.subTest(candidate=candidate), self.assertRaises(ValueError): template.build_template(candidate, ASSUMER)

    def test_archive_is_reproducible_and_binds_exact_sources(self):
        first, manifest = package.build_package(); second, _ = package.build_package()
        self.assertEqual(first, second)
        with zipfile.ZipFile(io.BytesIO(first)) as archive:
            self.assertEqual(set(archive.namelist()), set(package.FILES) | {'manifest.json', 'SHA256SUMS'})
            for name in package.FILES: self.assertEqual(hashlib.sha256(archive.read(name)).hexdigest(), manifest['files'][name])

    def test_identity_is_tied_to_the_created_stack_and_table(self):
        class Cfn:
            def describe_stack_resource(self, StackName, LogicalResourceId):
                return {'StackResourceDetail': {'PhysicalResourceId': {'FixtureTable': 'fixture-table', 'FixtureRole': 'fixture-role'}[LogicalResourceId]}}
        class Db:
            def describe_table(self, TableName):
                return {'Table': {'TableArn': f'arn:aws:dynamodb:{runner.REGION}:{runner.ACCOUNT}:table/{TableName}'}}
        outputs = {'TableName': 'fixture-table', 'RoleArn': f'arn:aws:iam::{runner.ACCOUNT}:role/fixture-role'}
        self.assertEqual(runner.fixture_identity(Cfn(), Db(), 'stack', outputs)[0], 'fixture-table')
        outputs['TableName'] = 'unrelated-table'
        with self.assertRaises(RuntimeError): runner.fixture_identity(Cfn(), Db(), 'stack', outputs)

    def test_cleanup_proof_requires_both_resources_absent(self):
        class Db:
            def describe_table(self, **kwargs): raise FakeError('ResourceNotFoundException')
        class Iam:
            def get_role(self, **kwargs): raise FakeError('NoSuchEntity')
        self.assertTrue(runner.verify_removed(Db(), Iam(), 'fixture-table', 'fixture-role', FakeError))
        class FailedIam:
            def get_role(self, **kwargs): raise FakeError('AccessDenied')
        with self.assertRaises(FakeError): runner.verify_removed(Db(), FailedIam(), 'fixture-table', 'fixture-role', FakeError)

if __name__ == '__main__': unittest.main()
