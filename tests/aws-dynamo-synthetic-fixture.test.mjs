import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSyntheticAuthorityFixture } from '../scripts/aws-dynamo-synthetic-fixture.mjs';
import { exerciseSyntheticGeneration } from '../scripts/aws-generation-synthetic-scenario.mjs';

const suffix = 'a'.repeat(24);
const account = '620444453976';

test('generation scenario rejects names outside its synthetic fixture before any request', async () => {
  let calls = 0;
  const client = { async send() { calls++; } };
  for (const tableName of ['posta-production', `posta-synthetic-authority-${'b'.repeat(24)}`]) {
    await assert.rejects(exerciseSyntheticGeneration({ client, tableName, tableId: '11111111-1111-1111-1111-111111111111', suffix }), /identity unavailable/);
  }
  assert.equal(calls, 0);
});

test('synthetic AWS fixture refuses a different account before creating anything', async () => {
  let calls = 0;
  const dynamo = { async send() { calls++; } };
  const sts = { async send() { return { Account: '000000000000' }; } };
  await assert.rejects(runSyntheticAuthorityFixture({ dynamo, sts, suffix }), /unexpected AWS account/);
  assert.equal(calls, 0);
});

test('synthetic AWS fixture reports unknown creation without deleting by name', async () => {
  const calls = [];
  const dynamo = { async send(command) { calls.push(command.constructor.name); throw new Error('lost create response'); } };
  const sts = { async send() { return { Account: account }; } };
  await assert.rejects(runSyntheticAuthorityFixture({ dynamo, sts, suffix }), /cleanup requires inspection/);
  assert.deepEqual(calls, ['CreateTableCommand']);
});

test('synthetic AWS fixture never deletes a table with a different identity', async () => {
  const calls = [];
  const tableName = `posta-synthetic-authority-${suffix}`;
  const tableId = '11111111-1111-1111-1111-111111111111';
  const arn = `arn:aws:dynamodb:us-east-2:${account}:table/${tableName}`;
  const dynamo = { async send(command) {
    calls.push(command.constructor.name);
    if (command.constructor.name === 'CreateTableCommand') return { TableDescription: { TableName: tableName, TableArn: arn, TableId: tableId } };
    if (command.constructor.name === 'DescribeTableCommand') return { Table: { TableArn: arn, TableId: '22222222-2222-2222-2222-222222222222', TableStatus: 'ACTIVE' } };
    throw new Error('unexpected operation');
  } };
  const sts = { async send() { return { Account: account }; } };
  await assert.rejects(runSyntheticAuthorityFixture({ dynamo, sts, suffix }), /cleanup requires inspection/);
  assert.equal(calls.includes('DeleteTableCommand'), false);
});
