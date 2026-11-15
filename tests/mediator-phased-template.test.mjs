import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const path = new URL('../infra/aws/candidates/mediator-phased.json', import.meta.url);
const bytes = readFileSync(path);
const template = JSON.parse(bytes);

test('phased stack exposes a closed-first API id and only invokes a versioned alias', () => {
  assert.ok(bytes.length < 51200);
  assert.equal(template.Metadata.AWSToolsMetrics.AWSAgentToolkit, 'aws-cloudformation@2');
  assert.deepEqual(template.Parameters.Phase.AllowedValues, ['Closed', 'Operational']);
  assert.equal(template.Outputs.ApiId.Value.Ref, 'MediatorApi');
  assert.equal(template.Resources.MediatorApi.Properties.DisableExecuteApiEndpoint, true);
  assert.deepEqual(template.Resources.MediatorIntegration.Properties.IntegrationUri,
    { Ref: 'ActiveAlias' });
  assert.deepEqual(template.Resources.InvocationPermission.Properties.FunctionName,
    { Ref: 'ActiveAlias' });
  assert.equal(template.Resources.ActiveAlias.Properties.Name, 'active');
  assert.equal(template.Resources.MediatorFunction.Properties.ReservedConcurrentExecutions, 1);
  assert.equal(template.Resources.MediatorFunction.Properties.Environment.Variables.NODE_ENV,
    'production');
  assert.equal(JSON.stringify(template).includes('$LATEST'), true);
  assert.equal(JSON.stringify(template.Resources.MediatorIntegration.Properties).includes('$LATEST'), false);
});

test('operational phase requires two distinct witnesses and Secrets Manager references', () => {
  const rule = template.Rules.OperationalInputs;
  assert.deepEqual(rule.RuleCondition, { 'Fn::Equals': [{ Ref: 'Phase' }, 'Operational'] });
  assert.equal(rule.Assertions.length, 11);
  const serializedAssertions = JSON.stringify(rule.Assertions);
  for (const parameter of ['AuthorityTableArn', 'InstallationId', 'MainWitnessEndpoint',
    'DlqWitnessEndpoint', 'MainWitnessId', 'DlqWitnessId', 'MainWitnessSecretArn',
    'DlqWitnessSecretArn']) assert.match(serializedAssertions, new RegExp(parameter));
  const environment = template.Resources.MediatorFunction.Properties.Environment.Variables;
  const dynamicValues = Object.values(environment).filter(value =>
    typeof value === 'object' && JSON.stringify(value).includes('resolve:secretsmanager'));
  assert.equal(dynamicValues.length, 4);
  assert.equal(JSON.stringify(environment).includes('SecretString:clientId'), true);
  assert.equal(JSON.stringify(environment).includes('SecretString:clientSecret'), true);
  assert.equal(JSON.stringify(template.Parameters).includes('NoEcho'), false);
});

test('operational role is conditional, transaction-scoped and has no provider permissions', () => {
  const role = template.Resources.MediatorRole;
  const policies = role.Properties.Policies;
  assert.equal(policies.length, 2);
  assert.equal(policies[1]['Fn::If'][0], 'IsOperational');
  assert.deepEqual(policies[1]['Fn::If'][2], { Ref: 'AWS::NoValue' });
  const operational = policies[1]['Fn::If'][1].PolicyDocument.Statement;
  assert.deepEqual(operational.map(statement => statement.Sid), [
    'DescribePhysicalAuthorityTable', 'MainAuthorityTransactions',
    'DlqAuthorityTransactions']);
  for (const statement of operational.slice(1)) {
    assert.deepEqual(statement.Action, ['dynamodb:GetItem', 'dynamodb:PutItem',
      'dynamodb:UpdateItem', 'dynamodb:ConditionCheckItem']);
    assert.equal(statement.Condition.Null['dynamodb:LeadingKeys'], 'false');
    assert.deepEqual(statement.Condition['ForAnyValue:StringEquals']['dynamodb:EnclosingOperation'],
      ['TransactWriteItems', 'TransactGetItems']);
  }
  const permissions = JSON.stringify(role.Properties.Policies);
  assert.doesNotMatch(permissions, /ses:|sqs:|sts:AssumeRole|secretsmanager:|"Action":"\*"/);
});

test('mTLS, logs and Lambda invocation are constrained in the template', () => {
  const domain = template.Resources.MediatorDomain.Properties;
  assert.deepEqual(domain.MutualTlsAuthentication, {
    TruststoreUri: { Ref: 'TruststoreUri' },
    TruststoreVersion: { Ref: 'TruststoreVersion' },
  });
  assert.equal(domain.DomainNameConfigurations[0].SecurityPolicy, 'TLS_1_2');
  for (const name of ['MediatorLogGroup', 'ApiAccessLogGroup']) {
    const log = template.Resources[name];
    assert.equal(log.DeletionPolicy, 'Retain');
    assert.equal(log.UpdateReplacePolicy, 'Retain');
    assert.equal(log.Properties.RetentionInDays, 30);
  }
  const permission = template.Resources.InvocationPermission.Properties;
  assert.equal(permission.Principal, 'apigateway.amazonaws.com');
  assert.deepEqual(permission.SourceAccount, { Ref: 'AWS::AccountId' });
  assert.match(permission.SourceArn['Fn::Sub'], /\/\$default\/POST\/v1\/authority\/\*$/);
  assert.doesNotMatch(template.Resources.MediatorStage.Properties.AccessLogSettings.Format,
    /header|body|certificate|principal|identity/i);
});
