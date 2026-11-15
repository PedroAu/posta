import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('DLQ mediator role grants only required transactions in one installation partition', () => {
  const template = JSON.parse(readFileSync('infra/aws/candidates/dlq-mediator-execution-role.json', 'utf8'));
  const role = template.Resources.MediatorRole.Properties;
  assert.deepEqual(role.AssumeRolePolicyDocument.Statement[0].Principal, { Service: 'lambda.amazonaws.com' });
  const statements = role.Policies[0].PolicyDocument.Statement;
  const transaction = statements.find(item => item.Sid === 'TransactionalDlqOnly');
  assert.deepEqual(transaction.Action, ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem']);
  assert.deepEqual(transaction.Resource, { Ref: 'TableArn' });
  assert.equal(transaction.Condition.Null['dynamodb:LeadingKeys'], 'false');
  // biome-ignore lint/suspicious/noTemplateCurlyInString: CloudFormation resolves the placeholder.
  assert.deepEqual(transaction.Condition['ForAllValues:StringEquals']['dynamodb:LeadingKeys'], [{ 'Fn::Sub': 'DLQ#${InstallationId}' }]);
  assert.deepEqual(transaction.Condition['ForAnyValue:StringEquals']['dynamodb:EnclosingOperation'], ['TransactWriteItems', 'TransactGetItems']);
  const root = statements.find(item => item.Sid === 'CheckAdministrativeRootOnly');
  const rootRead = statements.find(item => item.Sid === 'ReadAdministrativeRootOnly');
  assert.equal(rootRead.Action, 'dynamodb:GetItem');
  assert.deepEqual(rootRead.Condition['ForAnyValue:StringEquals']['dynamodb:EnclosingOperation'], ['TransactGetItems']);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: CloudFormation resolves the placeholder.
  assert.deepEqual(rootRead.Condition['ForAllValues:StringEquals']['dynamodb:LeadingKeys'], [{ 'Fn::Sub': 'DLQROOT#${InstallationId}' }]);
  assert.equal(root.Action, 'dynamodb:ConditionCheckItem');
  assert.equal(root.Condition.Null['dynamodb:LeadingKeys'], 'false');
  // biome-ignore lint/suspicious/noTemplateCurlyInString: CloudFormation resolves the placeholder.
  assert.deepEqual(root.Condition['ForAllValues:StringEquals']['dynamodb:LeadingKeys'], [{ 'Fn::Sub': 'DLQROOT#${InstallationId}' }]);
  assert.equal(Object.hasOwn(root.Condition, 'ForAnyValue:StringEquals'), false);
  const dlqCheck = statements.find(item => item.Sid === 'CheckDlqOnly');
  assert.equal(dlqCheck.Action, 'dynamodb:ConditionCheckItem');
  assert.deepEqual(dlqCheck.Condition, { Null: transaction.Condition.Null, 'ForAllValues:StringEquals': transaction.Condition['ForAllValues:StringEquals'] });
  assert.deepEqual(statements.find(item => item.Sid === 'DescribeAuthorityTable').Resource, { Ref: 'TableArn' });
  assert.equal(JSON.stringify(statements).includes('sqs:'), false);
  assert.equal(JSON.stringify(statements).includes('ses:'), false);
  assert.equal(template.Resources.LogGroup.Properties.RetentionInDays, 30);
  assert.equal(template.Rules.AccountAndRegion.Assertions.length, 2);
});
