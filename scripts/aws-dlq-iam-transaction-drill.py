#!/usr/bin/env python3
"""Disposable IAM/DynamoDB drill. Never targets a Posta production table.

Requires separate authorization to create and delete a stack and IAM role.
Uses synthetic records, no email, and reports only aggregate outcomes. A lost
control-plane response or cleanup failure needs manual investigation.
"""
import importlib.util
import json
import re
import sys
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('iam_drill_template', ROOT / 'scripts/prepare-dlq-iam-transaction-drill.py')
TEMPLATE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TEMPLATE)
ACCOUNT, REGION = TEMPLATE.ACCOUNT, TEMPLATE.REGION
DATA = 'DLQ#fixture'
ADMIN = 'DLQROOT#fixture'
FOREIGN = 'DLQROOT#other'
FOREIGN_DATA = 'DLQ#other'


def key(partition, sort='ROW'):
    return {'pk': {'S': partition}, 'sk': {'S': sort}}


def fixture_identity(cfn, root_db, stack_id, outputs):
    table, role = outputs['TableName'], outputs['RoleArn']
    table_id = cfn.describe_stack_resource(StackName=stack_id, LogicalResourceId='FixtureTable')['StackResourceDetail']['PhysicalResourceId']
    role_id = cfn.describe_stack_resource(StackName=stack_id, LogicalResourceId='FixtureRole')['StackResourceDetail']['PhysicalResourceId']
    if table != table_id or role != f'arn:aws:iam::{ACCOUNT}:role/{role_id}':
        raise RuntimeError('fixture identity mismatch')
    expected_arn = f'arn:aws:dynamodb:{REGION}:{ACCOUNT}:table/{table_id}'
    if root_db.describe_table(TableName=table_id)['Table']['TableArn'] != expected_arn:
        raise RuntimeError('fixture table identity mismatch')
    return table_id, role_id, role


def verify_removed(root_db, iam, table, role, client_error):
    def absent(operation, code):
        try:
            operation()
        except client_error as error:
            if error.response.get('Error', {}).get('Code') == code:
                return True
            raise
        return False
    deadline = time.monotonic() + 60
    while True:
        table_gone = absent(lambda: root_db.describe_table(TableName=table), 'ResourceNotFoundException')
        role_gone = absent(lambda: iam.get_role(RoleName=role), 'NoSuchEntity')
        if table_gone and role_gone:
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(3)


def denied(operation, client_error):
    try:
        operation()
    except client_error as error:
        if error.response.get('Error', {}).get('Code') in ('AccessDenied', 'AccessDeniedException'):
            return True
        raise
    raise RuntimeError('unexpected authorization')


def exercise(db, table, client_error):
    """The caller seeds synthetic rows; no retry after an uncertain write."""
    begin = time.monotonic()
    while True:
        try:
            db.transact_write_items(TransactItems=[
                {'Update': {'TableName': table, 'Key': key(DATA), 'UpdateExpression': 'SET v = :next', 'ExpressionAttributeValues': {':next': {'N': '1'}}}},
                {'ConditionCheck': {'TableName': table, 'Key': key(ADMIN), 'ConditionExpression': 'v = :expected', 'ExpressionAttributeValues': {':expected': {'N': '0'}}}},
                {'Put': {'TableName': table, 'Item': {**key(DATA, 'PUT_ROW'), 'v': {'N': '2'}}, 'ConditionExpression': 'attribute_not_exists(pk)'}},
                {'Put': {'TableName': table, 'Item': {**key(DATA, 'DELETE_ROW'), 'v': {'N': '3'}}, 'ConditionExpression': 'attribute_not_exists(pk)'}},
            ])
            break
        except client_error as error:
            # AccessDenied is a definitive denial, so no write occurred. It can
            # also mean the candidate policy is wrong: report after 60 seconds.
            if error.response.get('Error', {}).get('Code') not in ('AccessDenied', 'AccessDeniedException') or time.monotonic() - begin >= 60:
                raise
            time.sleep(3)
    description = db.describe_table(TableName=table).get('Table', {})
    if description.get('TableName') != table or description.get('TableArn') != f'arn:aws:dynamodb:{REGION}:{ACCOUNT}:table/{table}':
        raise RuntimeError('assumed role table identity mismatch')
    response = db.transact_get_items(TransactItems=[{'Get': {'TableName': table, 'Key': key(DATA)}}, {'Get': {'TableName': table, 'Key': key(ADMIN)}}, {'Get': {'TableName': table, 'Key': key(DATA, 'PUT_ROW')}}])
    rows = response.get('Responses', [])
    if len(rows) != 3 or rows[0].get('Item', {}).get('v') != {'N': '1'} or rows[1].get('Item', {}).get('v') != {'N': '0'} or rows[2].get('Item', {}).get('v') != {'N': '2'}:
        raise RuntimeError('transactional read mismatch')
    db.transact_write_items(TransactItems=[
        {'Delete': {'TableName': table, 'Key': key(DATA, 'DELETE_ROW')}},
        {'ConditionCheck': {'TableName': table, 'Key': key(ADMIN), 'ConditionExpression': 'v = :expected', 'ExpressionAttributeValues': {':expected': {'N': '0'}}}},
    ])
    if db.transact_get_items(TransactItems=[{'Get': {'TableName': table, 'Key': key(DATA, 'DELETE_ROW')}}]).get('Responses') != [{}]:
        raise RuntimeError('transactional delete mismatch')
    denied(lambda: db.get_item(TableName=table, Key=key(DATA)), client_error)
    denied(lambda: db.get_item(TableName=table, Key=key(ADMIN)), client_error)
    denied(lambda: db.put_item(TableName=table, Item={**key(DATA, 'DIRECT_PUT'), 'v': {'N': '9'}}), client_error)
    denied(lambda: db.update_item(TableName=table, Key=key(DATA), UpdateExpression='SET v = :x', ExpressionAttributeValues={':x': {'N': '9'}}), client_error)
    denied(lambda: db.update_item(TableName=table, Key=key(ADMIN), UpdateExpression='SET v = :x', ExpressionAttributeValues={':x': {'N': '9'}}), client_error)
    denied(lambda: db.delete_item(TableName=table, Key=key(DATA)), client_error)
    denied(lambda: db.delete_item(TableName=table, Key=key(ADMIN)), client_error)
    denied(lambda: db.transact_get_items(TransactItems=[{'Get': {'TableName': table, 'Key': key(FOREIGN)}}]), client_error)
    denied(lambda: db.transact_get_items(TransactItems=[{'Get': {'TableName': table, 'Key': key(FOREIGN_DATA)}}]), client_error)
    denied(lambda: db.transact_write_items(TransactItems=[{'Delete': {'TableName': table, 'Key': key(ADMIN)}}]), client_error)
    denied(lambda: db.transact_write_items(TransactItems=[{'Update': {'TableName': table, 'Key': key(ADMIN), 'UpdateExpression': 'SET v = :x', 'ExpressionAttributeValues': {':x': {'N': '9'}}}}]), client_error)
    denied(lambda: db.transact_write_items(TransactItems=[{'ConditionCheck': {'TableName': table, 'Key': key(FOREIGN), 'ConditionExpression': 'attribute_exists(pk)'}}]), client_error)
    denied(lambda: db.transact_write_items(TransactItems=[{'ConditionCheck': {'TableName': table, 'Key': key(FOREIGN_DATA), 'ConditionExpression': 'attribute_exists(pk)'}}]), client_error)
    # Both conditions are true on the seeded table. Only an explicit IAM
    # denial counts; a failed condition or uncertain response is not proof.
    denied(lambda: db.transact_write_items(TransactItems=[
        {'Put': {'TableName': table, 'Item': {**key(DATA, 'MIXED_ROW'), 'v': {'N': '7'}}, 'ConditionExpression': 'attribute_not_exists(pk)'}},
        {'ConditionCheck': {'TableName': table, 'Key': key(FOREIGN), 'ConditionExpression': 'attribute_exists(pk)'}},
    ]), client_error)
    try:
        db.transact_write_items(TransactItems=[{'ConditionCheck': {'TableName': table, 'Key': key(ADMIN), 'ConditionExpression': 'v = :wrong', 'ExpressionAttributeValues': {':wrong': {'N': '99'}}}}])
    except client_error as error:
        reasons = error.response.get('CancellationReasons', [])
        if error.response.get('Error', {}).get('Code') != 'TransactionCanceledException' or len(reasons) != 1 or reasons[0].get('Code') != 'ConditionalCheckFailed':
            raise
    else:
        raise RuntimeError('false condition unexpectedly succeeded')
    observed = db.transact_get_items(TransactItems=[{'Get': {'TableName': table, 'Key': item}} for item in
        (key(DATA), key(ADMIN), key(DATA, 'PUT_ROW'), key(DATA, 'MIXED_ROW'), key(DATA, 'DIRECT_PUT'))]).get('Responses', [])
    if (len(observed) != 5 or observed[0].get('Item', {}).get('v') != {'N': '1'} or
            observed[1].get('Item', {}).get('v') != {'N': '0'} or observed[2].get('Item', {}).get('v') != {'N': '2'} or
            observed[3] != {} or observed[4] != {}):
        raise RuntimeError('state changed after refused operations')
    return {'cross_partition_transaction': True, 'transactional_put': True, 'describe_table': True,
            'transactional_read': True, 'transactional_delete': True, 'direct_reads_denied': True, 'direct_data_writes_denied': True,
            'root_write_denied': True, 'direct_deletes_denied': True, 'foreign_read_denied': True, 'root_transactional_delete_denied': True, 'root_transactional_write_denied': True, 'foreign_root_denied': True,
            'mixed_partition_denied': True, 'negative_state_verified': True, 'false_condition_rejected': True}


def main():
    args = sys.argv[1:]
    if len(args) != 5 or args[0] != '--execute-synthetic-and-clean' or args[1] != '--assumer-profile' or args[3] != '--assumer-arn' or not re.fullmatch(r'[A-Za-z0-9_.@-]{1,128}', args[2]):
        raise SystemExit('requires --execute-synthetic-and-clean --assumer-profile <profile> --assumer-arn <IAM-principal-ARN>')
    assumer_profile, assumer_arn = args[2], TEMPLATE.ASSUMER.validate_principal(args[4])
    import boto3
    from botocore.config import Config
    from botocore.exceptions import ClientError

    session = boto3.Session(region_name=REGION)
    config = Config(retries={'total_max_attempts': 1}, connect_timeout=5, read_timeout=20)
    sts = session.client('sts', config=config)
    identity = sts.get_caller_identity()
    if identity.get('Account') != ACCOUNT or identity.get('Arn') != f'arn:aws:iam::{ACCOUNT}:root':
        raise SystemExit('expected account root session unavailable')
    cfn, root_db, iam = (session.client(name, config=config) for name in ('cloudformation', 'dynamodb', 'iam'))
    assumer_session = boto3.Session(profile_name=assumer_profile, region_name=REGION)
    assumer_sts = assumer_session.client('sts', config=config)
    TEMPLATE.ASSUMER.verify_identity(assumer_arn, assumer_sts.get_caller_identity(), iam)
    source = json.loads((ROOT / 'infra/aws/candidates/dlq-mediator-execution-role.json').read_text())
    body = json.dumps(TEMPLATE.build_template(source, assumer_arn), separators=(',', ':'))
    stack = 'posta-dlq-iam-drill-' + uuid.uuid4().hex[:20]
    attempted, stack_id, table_id, role_id = False, None, None, None
    result = {'stack': stack, 'assumer_arn': assumer_arn, 'created': False, 'exercise': None, 'cleanup': 'UNKNOWN'}
    try:
        attempted = True
        created = cfn.create_stack(StackName=stack, TemplateBody=body, Capabilities=['CAPABILITY_IAM'], OnFailure='DELETE')
        raw_id = created['StackId']
        if not isinstance(raw_id, str) or not raw_id.startswith(f'arn:aws:cloudformation:{REGION}:{ACCOUNT}:stack/{stack}/'):
            raise RuntimeError('stack identity unavailable')
        stack_id = raw_id
        cfn.get_waiter('stack_create_complete').wait(StackName=stack_id, WaiterConfig={'Delay': 5, 'MaxAttempts': 60})
        result['created'] = True
        outputs = {item['OutputKey']: item['OutputValue'] for item in cfn.describe_stacks(StackName=stack_id)['Stacks'][0]['Outputs']}
        table, role_id, role = fixture_identity(cfn, root_db, stack_id, outputs)
        table_id = table
        for partition in (DATA, ADMIN, FOREIGN, FOREIGN_DATA):
            root_db.put_item(TableName=table, Item={**key(partition), 'v': {'N': '0'}})
        credentials = assumer_sts.assume_role(RoleArn=role, RoleSessionName='posta-synthetic-dlq-iam', DurationSeconds=900)['Credentials']
        db = boto3.client('dynamodb', region_name=REGION, aws_access_key_id=credentials['AccessKeyId'], aws_secret_access_key=credentials['SecretAccessKey'], aws_session_token=credentials['SessionToken'], config=config)
        result['exercise'] = exercise(db, table, ClientError)
    except Exception as error:
        result['error_type'] = type(error).__name__
    finally:
        if attempted and stack_id:
            try:
                cfn.delete_stack(StackName=stack_id)
                cfn.get_waiter('stack_delete_complete').wait(StackName=stack_id, WaiterConfig={'Delay': 5, 'MaxAttempts': 60})
                result['cleanup'] = 'STACK_DELETED_RESOURCE_IDENTITY_UNVERIFIED'
                if table_id and role_id and verify_removed(root_db, iam, table_id, role_id, ClientError):
                    result['cleanup'] = 'VERIFIED_REMOVED'
            except Exception as error:
                result['cleanup_error_type'] = type(error).__name__
    print(json.dumps(result, sort_keys=True))
    return 0 if result['exercise'] and result['cleanup'] == 'VERIFIED_REMOVED' and 'error_type' not in result else 1


if __name__ == '__main__':
    sys.exit(main())
