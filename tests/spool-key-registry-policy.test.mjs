import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
const template = JSON.parse(readFileSync(new URL('../infra/aws/candidates/spool-key-registry-policy.json', import.meta.url)));
const statements = template.Resources.RegistryIssuerPolicy.Properties.PolicyDocument.Statement;

test('registry candidate attaches policy to explicit existing role and creates no compute/table/key', () => {
  assert.deepEqual(Object.values(template.Resources).map(value => value.Type), ['AWS::IAM::ManagedPolicy']);
  assert.deepEqual(template.Resources.RegistryIssuerPolicy.Properties.Roles, [{ Ref: 'ExistingIssuerRoleName' }]);
  for (const name of ['AuthorityDomainId','InstallationId']) {
    const pattern = new RegExp(`^(?:${template.Parameters[name].AllowedPattern})$`);
    assert.equal(pattern.test('posta-example'), true);
    for (const value of ['other#scope', '*', 'a?b', '']) assert.equal(pattern.test(value), false);
  }
});

test('only fixed registry partitions are writable and transaction condition is explicit', () => {
  const write = statements.find(value => value.Sid === 'ReserveForPinnedInstallationOnly');
  assert.deepEqual(write.Action, ['dynamodb:PutItem','dynamodb:UpdateItem']);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal CloudFormation Fn::Sub placeholders, not JavaScript interpolation.
  assert.deepEqual(write.Condition['ForAllValues:StringEquals']['dynamodb:LeadingKeys'], [{ 'Fn::Sub': 'SPOOLKEYGLOBAL#${AuthorityDomainId}' }, { 'Fn::Sub': 'SPOOLKEYREGISTRY#${AuthorityDomainId}#INSTALL#${InstallationId}' }]);
  assert.deepEqual(write.Condition['ForAnyValue:StringEquals']['dynamodb:EnclosingOperation'], ['TransactWriteItems']);
  assert.equal(write.Condition.Null['dynamodb:LeadingKeys'], 'false');
  for (const statement of statements) assert.deepEqual(statement.Resource, { Ref: 'TableArn' });
  const allow = statements.filter(value => value.Effect === 'Allow').flatMap(value => [value.Action].flat());
  for (const action of allow) assert.equal(action.startsWith('dynamodb:'), true);
  assert.equal(allow.includes('dynamodb:DeleteItem'), false);
  assert.equal(allow.includes('dynamodb:Scan'), false);
  assert.deepEqual(statements.find(value => value.Sid === 'NeverDeleteOrAlterTable').Effect, 'Deny');
});
