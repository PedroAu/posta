import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('ensaio SNS direto usa somente tópicos sintéticos e rejeita fonte alterada', () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-direct-drill-'));
  try {
    const source = 'infra/aws/candidates/sns-event-direct-queue.json';
    const output = join(dir, 'drill.json');
    execFileSync(process.execPath, ['scripts/prepare-sns-direct-drill.mjs', source, output]);
    const generated = JSON.parse(readFileSync(output, 'utf8'));
    const res = generated.Resources;
    assert.equal(JSON.stringify(generated).includes('posta-ses-events'), false);
    assert.equal(JSON.stringify(generated).includes('posta-operational-alerts'), false);
    assert.deepEqual(res.EventSubscription.Properties.TopicArn, { Ref: 'DrillTopic' });
    for (const [name, queue] of [['EventQueuePolicy', 'EventQueue'], ['FailureQueuePolicy', 'SubscriptionFailureQueue']]) {
      const policy = res[name].Properties;
      assert.deepEqual(policy.Queues, [{ Ref: queue }]);
      const statements = policy.PolicyDocument.Statement;
      assert.equal(statements.length, 2);
      const allow = statements.find(s => s.Sid === 'AllowPostaEventsTopic');
      assert.equal(allow.Effect, 'Allow');
      assert.deepEqual(allow.Principal, { Service: 'sns.amazonaws.com' });
      assert.equal(allow.Action, 'sqs:SendMessage');
      assert.deepEqual(allow.Condition, { ArnEquals: { 'aws:SourceArn': { Ref: 'DrillTopic' } } });
      const deny = statements.find(s => s.Sid === 'DenyInsecureTransport');
      assert.equal(deny.Effect, 'Deny');
      assert.equal(deny.Principal, '*');
      assert.equal(deny.Action, 'sqs:*');
      assert.deepEqual(deny.Condition, { Bool: { 'aws:SecureTransport': 'false' } });
      for (const statement of policy.PolicyDocument.Statement) assert.deepEqual(statement.Resource, { 'Fn::GetAtt': [queue, 'Arn'] });
    }
    assert.deepEqual(res.EventSubscription.DependsOn, ['EventQueuePolicy', 'FailureQueuePolicy']);
    assert.equal(res.EventSubscription.Properties.RawMessageDelivery, false);
    assert.deepEqual(res.EventSubscription.Properties.RedrivePolicy.deadLetterTargetArn, { 'Fn::GetAtt': ['SubscriptionFailureQueue', 'Arn'] });
    for (const name of ['EventQueue', 'SubscriptionFailureQueue']) {
      assert.deepEqual(res[name].Properties.KmsMasterKeyId, { 'Fn::GetAtt': ['EventKey', 'Arn'] });
      assert.equal(res[name].DeletionPolicy, 'Delete');
    }
    for (const name of ['EventAgeAlarm', 'SubscriptionFailureAlarm']) assert.deepEqual(res[name].Properties.AlarmActions, [{ Ref: 'DrillAlarmTopic' }]);
    assert.equal(Object.values(res).some(value => value.Type === 'AWS::Lambda::Url'), false);
    const changed = join(dir, 'changed.json');
    writeFileSync(changed, `${readFileSync(source, 'utf8')} `);
    assert.notEqual(spawnSync(process.execPath, ['scripts/prepare-sns-direct-drill.mjs', changed, join(dir, 'bad.json')]).status, 0);
    assert.notEqual(spawnSync(process.execPath, ['scripts/prepare-sns-direct-drill.mjs', source, output]).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
