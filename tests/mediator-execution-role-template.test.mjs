import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('mediator role is scoped to a table, key and transactional operations', () => {
  const template = JSON.parse(readFileSync('infra/aws/candidates/mediator-execution-role.json', 'utf8'));
  const role = template.Resources.MediatorRole.Properties;
  assert.deepEqual(role.AssumeRolePolicyDocument.Statement[0].Principal, { Service: 'lambda.amazonaws.com' });
  const statements = role.Policies[0].PolicyDocument.Statement;
  const transactional = statements.find(item => item.Sid === 'TransactionalAuthorityOnly');
  assert.deepEqual(transactional.Action, ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']);
  assert.deepEqual(transactional.Resource, { Ref: 'TableArn' });
  assert.deepEqual(transactional.Condition['ForAnyValue:StringEquals']['dynamodb:EnclosingOperation'], ['TransactWriteItems', 'TransactGetItems']);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: CloudFormation resolves the placeholders.
  assert.deepEqual(transactional.Condition['ForAllValues:StringEquals']['dynamodb:LeadingKeys'], [{ 'Fn::Sub': 'INSTALL#${InstallationId}#STORE#${StoreId}' }]);
  assert.equal(transactional.Condition.Null['dynamodb:LeadingKeys'], 'false');
  const root = statements.find(item => item.Sid === 'ReadAdministrativeRootOnly');
  assert.equal(root.Action, 'dynamodb:GetItem');
  // biome-ignore lint/suspicious/noTemplateCurlyInString: CloudFormation resolves the placeholders.
  assert.deepEqual(root.Condition['ForAllValues:StringEquals']['dynamodb:LeadingKeys'], [{ 'Fn::Sub': 'FRESHROOT#${InstallationId}#STORE#${StoreId}' }]);
  assert.deepEqual(root.Condition['ForAnyValue:StringEquals']['dynamodb:EnclosingOperation'], ['TransactGetItems']);
  const rootCheck = statements.find(item => item.Sid === 'CheckAdministrativeRootOnly');
  assert.equal(rootCheck.Action, 'dynamodb:ConditionCheckItem');
  assert.deepEqual(rootCheck.Condition, { Null: root.Condition.Null, 'ForAllValues:StringEquals': root.Condition['ForAllValues:StringEquals'] });
  assert.deepEqual(statements.find(item => item.Sid === 'DescribeAuthorityTable').Resource, { Ref: 'TableArn' });
  assert.equal(JSON.stringify(statements).includes('ses:'), false);
  assert.equal(JSON.stringify(statements).includes('dynamodb:DeleteItem'), false);
  assert.equal(template.Resources.LogGroup.Properties.RetentionInDays, 30);
});
