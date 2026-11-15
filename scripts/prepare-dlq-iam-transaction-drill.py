#!/usr/bin/env python3
"""Build an isolated IAM/DynamoDB drill template; does not call AWS.

The generated role is assumable only by the specifically selected IAM principal and can address only
the generated synthetic table. It has no SES, SQS, or Posta production access.
An actual run and removal require separate execution and operational review.
"""
import importlib.util
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_SPEC = importlib.util.spec_from_file_location('iam_drill_assumer', ROOT / 'scripts/iam-drill-assumer.py')
ASSUMER = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(ASSUMER)
ACCOUNT = '620444453976'
REGION = 'us-east-2'
TABLE_ARN = {'Fn::GetAtt': ['FixtureTable', 'Arn']}
EXPECTED = {
    'DescribeAuthorityTable': 'dynamodb:DescribeTable',
    'TransactionalDlqOnly': ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'],
    'ReadAdministrativeRootOnly': 'dynamodb:GetItem',
    'CheckAdministrativeRootOnly': 'dynamodb:ConditionCheckItem',
    'CheckDlqOnly': 'dynamodb:ConditionCheckItem',
}


def expected_condition(name):
    if name == 'DescribeAuthorityTable':
        return None
    prefix = 'DLQ' if name in ('TransactionalDlqOnly', 'CheckDlqOnly') else 'DLQROOT'
    condition = {'Null': {'dynamodb:LeadingKeys': 'false'},
                 'ForAllValues:StringEquals': {'dynamodb:LeadingKeys': [
                     {'Fn::Sub': prefix + '#${InstallationId}'}]}}
    if name not in ('CheckAdministrativeRootOnly', 'CheckDlqOnly'):
        operations = ['TransactWriteItems', 'TransactGetItems'] if name == 'TransactionalDlqOnly' else ['TransactGetItems']
        condition['ForAnyValue:StringEquals'] = {'dynamodb:EnclosingOperation': operations}
    return condition


def build_template(source, assumer_arn):
    ASSUMER.validate_principal(assumer_arn)
    try:
        if set(source) != {'AWSTemplateFormatVersion', 'Description', 'Parameters', 'Rules', 'Resources', 'Outputs'} or source['AWSTemplateFormatVersion'] != '2010-09-09' or set(source['Resources']) != {'LogGroup', 'MediatorRole'}:
            raise ValueError('candidate policy unavailable')
        expected_log_group = {'Type': 'AWS::Logs::LogGroup', 'DeletionPolicy': 'Retain', 'UpdateReplacePolicy': 'Retain',
                              'Properties': {'LogGroupName': {'Fn::Sub': '/aws/lambda/${FunctionName}'}, 'RetentionInDays': 30}}
        if source['Resources']['LogGroup'] != expected_log_group:
            raise ValueError('candidate policy unavailable')
        role = source['Resources']['MediatorRole']
        if role.get('Type') != 'AWS::IAM::Role' or set(role) != {'Type', 'Properties'}:
            raise ValueError('candidate policy unavailable')
        props = role['Properties']
        trust = {'Version': '2012-10-17', 'Statement': [{'Effect': 'Allow', 'Principal': {'Service': 'lambda.amazonaws.com'}, 'Action': 'sts:AssumeRole'}]}
        if set(props) != {'AssumeRolePolicyDocument', 'Policies'} or props['AssumeRolePolicyDocument'] != trust or len(props['Policies']) != 1:
            raise ValueError('candidate policy unavailable')
        policy = props['Policies'][0]
        if set(policy) != {'PolicyName', 'PolicyDocument'} or policy['PolicyName'] != 'posta-dlq-mediator-scoped':
            raise ValueError('candidate policy unavailable')
        document = policy['PolicyDocument']
        if set(document) != {'Version', 'Statement'} or document['Version'] != '2012-10-17' or not isinstance(document['Statement'], list):
            raise ValueError('candidate policy unavailable')
        items = document['Statement']
        expected_logs = {'Sid': 'WriteMediatorLogs', 'Effect': 'Allow', 'Action': ['logs:CreateLogStream', 'logs:PutLogEvents'],
                         'Resource': {'Fn::Sub': 'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:/aws/lambda/${FunctionName}:log-stream:*'}}
        if len(items) != len(EXPECTED) + 1 or any(not isinstance(item, dict) for item in items):
            raise ValueError('candidate policy unavailable')
        if {item.get('Sid') for item in items} != set(EXPECTED) | {'WriteMediatorLogs'} or [item for item in items if item.get('Sid') == 'WriteMediatorLogs'] != [expected_logs]:
            raise ValueError('candidate policy unavailable')
    except (KeyError, TypeError, AttributeError) as exc:
        raise ValueError('candidate policy unavailable') from exc
    selected = []
    for name, action in EXPECTED.items():
        matches = [item for item in items if item.get('Sid') == name]
        if (len(matches) != 1 or matches[0].get('Effect') != 'Allow' or matches[0].get('Action') != action
                or matches[0].get('Resource') != {'Ref': 'TableArn'}
                or matches[0].get('Condition') != expected_condition(name)
                or set(matches[0]) != ({'Sid', 'Effect', 'Action', 'Resource'} | ({'Condition'} if expected_condition(name) else set()))):
            raise ValueError('candidate policy unavailable')
        item = json.loads(json.dumps(matches[0]))
        item['Resource'] = TABLE_ARN
        for condition in item.get('Condition', {}).values():
            for key, value in condition.items():
                if isinstance(value, list):
                    condition[key] = [entry['Fn::Sub'].replace('${InstallationId}', 'fixture').replace('${StoreId}', 'fixture') if isinstance(entry, dict) and set(entry) == {'Fn::Sub'} else entry for entry in value]
        selected.append(item)
    principal_arn = assumer_arn
    return {
        'AWSTemplateFormatVersion': '2010-09-09',
        'Description': 'Disposable synthetic IAM and DynamoDB transaction drill; no Posta production data.',
        'Rules': {'AccountAndRegion': {'Assertions': [
            {'Assert': {'Fn::Equals': [{'Ref': 'AWS::AccountId'}, ACCOUNT]}, 'AssertDescription': 'Wrong account'},
            {'Assert': {'Fn::Equals': [{'Ref': 'AWS::Region'}, REGION]}, 'AssertDescription': 'Wrong region'},
        ]}},
        'Resources': {
            'FixtureTable': {'Type': 'AWS::DynamoDB::Table', 'DeletionPolicy': 'Delete', 'UpdateReplacePolicy': 'Delete', 'Properties': {
                'BillingMode': 'PAY_PER_REQUEST',
                'AttributeDefinitions': [{'AttributeName': 'pk', 'AttributeType': 'S'}, {'AttributeName': 'sk', 'AttributeType': 'S'}],
                'KeySchema': [{'AttributeName': 'pk', 'KeyType': 'HASH'}, {'AttributeName': 'sk', 'KeyType': 'RANGE'}],
            }},
            'FixtureRole': {'Type': 'AWS::IAM::Role', 'Properties': {
                'AssumeRolePolicyDocument': {'Version': '2012-10-17', 'Statement': [{'Effect': 'Allow', 'Principal': {'AWS': principal_arn}, 'Action': 'sts:AssumeRole', 'Condition': {'ArnEquals': {'aws:PrincipalArn': principal_arn}}}]},
                'MaxSessionDuration': 3600,
                'Policies': [{'PolicyName': 'synthetic-transaction-only', 'PolicyDocument': {'Version': '2012-10-17', 'Statement': selected}}],
            }},
        },
        'Outputs': {'TableName': {'Value': {'Ref': 'FixtureTable'}}, 'RoleArn': {'Value': {'Fn::GetAtt': ['FixtureRole', 'Arn']}}},
    }


def main():
    if len(sys.argv) != 3 or sys.argv[1] != '--assumer-arn':
        raise SystemExit('requires --assumer-arn <IAM-user-or-role-ARN>')
    source = json.loads((ROOT / 'infra/aws/candidates/dlq-mediator-execution-role.json').read_text())
    print(json.dumps(build_template(source, sys.argv[2]), sort_keys=True, separators=(',', ':')))


if __name__ == '__main__':
    main()
