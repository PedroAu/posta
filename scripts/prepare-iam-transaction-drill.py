#!/usr/bin/env python3
"""Build an isolated IAM/DynamoDB drill template; does not call AWS.

The generated role is assumable only by the account root and can address only
the generated synthetic table. It has no SES, SQS, or Posta production access.
An actual run and removal require separate execution and operational review.
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ACCOUNT = '620444453976'
REGION = 'us-east-2'
TABLE_ARN = {'Fn::GetAtt': ['FixtureTable', 'Arn']}
EXPECTED = {
    'DescribeAuthorityTable': 'dynamodb:DescribeTable',
    'TransactionalAuthorityOnly': ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
    'ReadAdministrativeRootOnly': 'dynamodb:GetItem',
    'CheckAdministrativeRootOnly': 'dynamodb:ConditionCheckItem',
}


def expected_condition(name):
    if name == 'DescribeAuthorityTable':
        return None
    prefix = 'INSTALL' if name == 'TransactionalAuthorityOnly' else 'FRESHROOT'
    condition = {'Null': {'dynamodb:LeadingKeys': 'false'},
                 'ForAllValues:StringEquals': {'dynamodb:LeadingKeys': [
                     {'Fn::Sub': prefix + '#${InstallationId}#STORE#${StoreId}'}]}}
    if name != 'CheckAdministrativeRootOnly':
        operations = ['TransactWriteItems', 'TransactGetItems'] if name == 'TransactionalAuthorityOnly' else ['TransactGetItems']
        condition['ForAnyValue:StringEquals'] = {'dynamodb:EnclosingOperation': operations}
    return condition


def build_template(source):
    items = source['Resources']['MediatorRole']['Properties']['Policies'][0]['PolicyDocument']['Statement']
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
    root_arn = f'arn:aws:iam::{ACCOUNT}:root'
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
                'AssumeRolePolicyDocument': {'Version': '2012-10-17', 'Statement': [{'Effect': 'Allow', 'Principal': {'AWS': root_arn}, 'Action': 'sts:AssumeRole', 'Condition': {'ArnEquals': {'aws:PrincipalArn': root_arn}}}]},
                'MaxSessionDuration': 3600,
                'Policies': [{'PolicyName': 'synthetic-transaction-only', 'PolicyDocument': {'Version': '2012-10-17', 'Statement': selected}}],
            }},
        },
        'Outputs': {'TableName': {'Value': {'Ref': 'FixtureTable'}}, 'RoleArn': {'Value': {'Fn::GetAtt': ['FixtureRole', 'Arn']}}},
    }


def main():
    if len(sys.argv) != 1:
        raise SystemExit('no arguments accepted')
    source = json.loads((ROOT / 'infra/aws/candidates/mediator-execution-role.json').read_text())
    print(json.dumps(build_template(source), sort_keys=True, separators=(',', ':')))


if __name__ == '__main__':
    main()
