import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DescribeTableCommand, TransactGetItemsCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { createExperimentalDlqMediatorAuthority } from '../server/intake/dlq-mediator-authority.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';

const anchor = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
const input = { reservationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'read' };
const config = { anchor, installationId: 'site-a', sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', rootVersion: '1', bindingDigest: 'a'.repeat(64), timeoutMs: 100 };
function fixture() {
  const commands = [];
  let mismatch = false, lose = false;
  const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
    commands.push(command);
    if (command instanceof DescribeTableCommand) return { $metadata: { httpStatusCode: 200 }, Table: { TableName: anchor.tableName, TableId: mismatch ? '11111111-1111-1111-1111-111111111111' : anchor.tableId, TableArn: `arn:aws:dynamodb:${anchor.region}:${anchor.account}:table/${anchor.tableName}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
    assert.ok(command instanceof TransactWriteItemsCommand);
    if (lose) throw new Error('response lost');
    return { $metadata: { httpStatusCode: 200 } };
  } };
  return { client, commands, mismatch() { mismatch = true; }, lose() { lose = true; } };
}

test('mediator builds only fixed transactions bound to its own session', async () => {
  const f = fixture();
  const authority = createExperimentalDlqMediatorAuthority({ ...config, client: f.client });
  await assert.rejects(authority.begin({ ...input, installationId: 'site-b' }));
  assert.equal(f.commands.length, 0);
  for (const name of ['begin', 'complete', 'acknowledge']) {
    assert.deepEqual(await authority[name](input), { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false });
  }
  const writes = f.commands.filter(command => command instanceof TransactWriteItemsCommand);
  assert.equal(writes.length, 3);
  for (const command of writes) {
    const guard = command.input.TransactItems.at(-2).ConditionCheck;
    assert.equal(guard.Key.pk.S, 'DLQ#site-a');
    assert.equal(guard.ExpressionAttributeValues[':session'].S, config.sessionId);
    const root = command.input.TransactItems.at(-1).ConditionCheck;
    assert.equal(root.Key.pk.S, 'DLQROOT#site-a');
    assert.equal(root.ExpressionAttributeValues[':digest'].S, config.bindingDigest);
    assert.equal(root.ExpressionAttributeValues[':active'].S, 'ACTIVE');
    assert.ok(command.input.TransactItems.every(item => (item.Put ?? item.Update ?? item.Delete ?? item.ConditionCheck).TableName === anchor.tableName));
  }
});

test('session claim is conditional on an absent owner, provisioned ready head and absent reservation', async () => {
  const f = fixture();
  const authority = createExperimentalDlqMediatorAuthority({ ...config, client: f.client });
  assert.deepEqual(await authority.claimSession(), { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false });
  const transaction = f.commands.find(command => command instanceof TransactWriteItemsCommand).input.TransactItems;
  assert.equal(transaction.length, 4);
  assert.equal(transaction[0].Put.Item.sk.S, 'SESSION_OWNER');
  assert.equal(transaction[0].Put.Item.session_id.S, config.sessionId);
  assert.match(transaction[0].Put.ConditionExpression, /attribute_not_exists/);
  assert.equal(transaction[1].ConditionCheck.Key.sk.S, 'LATEST_OPERATION');
  assert.equal(transaction[1].ConditionCheck.ExpressionAttributeValues[':ready'].S, 'READY');
  assert.equal(transaction[2].ConditionCheck.Key.sk.S, 'READ_RESERVATION');
  assert.match(transaction[2].ConditionCheck.ConditionExpression, /attribute_not_exists/);
  assert.equal(transaction[3].ConditionCheck.Key.pk.S, 'DLQROOT#site-a');
});

test('table mismatch and lost response stay uncertain and prevent further operations', async () => {
  for (const failure of ['mismatch', 'lose']) {
    const f = fixture();
    const authority = createExperimentalDlqMediatorAuthority({ ...config, client: f.client });
    f[failure]();
    assert.deepEqual(await authority.begin(input), { transport: 'UNKNOWN', clean: false, admission: false, ack: false });
    await assert.rejects(authority.complete(input), /unavailable/);
    assert.equal(f.commands.filter(command => command instanceof TransactWriteItemsCommand).length, failure === 'mismatch' ? 0 : 1);
  }
});

test('timeout aborts a dispatched mutation and never turns a late success into admission', async () => {
  const f = fixture();
  let finish, signal;
  const send = f.client.send;
  f.client.send = async (command, options) => {
    if (command instanceof TransactWriteItemsCommand) {
      signal = options.abortSignal;
      return new Promise(resolve => { finish = resolve; });
    }
    return send(command, options);
  };
  const authority = createExperimentalDlqMediatorAuthority({ ...config, timeoutMs: 20, client: f.client });
  const pending = authority.begin(input);
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(authority.begin(input), /unavailable/);
  assert.deepEqual(await pending, { transport: 'UNKNOWN', clean: false, admission: false, ack: false });
  assert.equal(signal.aborted, true);
  finish({ $metadata: { httpStatusCode: 200 } });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(authority.complete(input), /unavailable/);
});

test('session observation is atomic and cannot grant admission', async () => {
  const f = fixture();
  const send = f.client.send;
  const root = { pk: { S: 'DLQROOT#site-a' }, sk: { S: 'BINDING' }, installation_id: { S: 'site-a' }, protocol: { N: '1' }, root_version: { N: '1' }, binding_digest: { S: config.bindingDigest }, phase: { S: 'ACTIVE' } };
  f.client.send = async (command, options) => command instanceof TransactGetItemsCommand ? { $metadata: { httpStatusCode: 200 }, Responses: [{}, {}, {}, { Item: root }] } : send(command, options);
  const authority = createExperimentalDlqMediatorAuthority({ ...config, client: f.client });
  assert.deepEqual(await authority.observeSession(), { transport: 'RESPONSE_RECEIVED', owner: 'ABSENT', head: 'ABSENT', reservation: 'ABSENT', clean: false, admission: false, ack: false });
});

test('revoked administrative root poisons session observation', async () => {
  const f = fixture(), send = f.client.send;
  f.client.send = async (command, options) => command instanceof TransactGetItemsCommand ? { $metadata: { httpStatusCode: 200 }, Responses: [{}, {}, {}, {}] } : send(command, options);
  const authority = createExperimentalDlqMediatorAuthority({ ...config, client: f.client });
  assert.deepEqual(await authority.observeSession(), { transport: 'UNKNOWN', clean: false, admission: false, ack: false });
  await assert.rejects(authority.claimSession(), /unavailable/);
});
