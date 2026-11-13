// Disposable AWS integration fixture. It never opens Posta's tables, queue,
// databases or SES. Explicit execution is required; all records are synthetic.
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CreateTableCommand, DeleteTableCommand, DescribeTableCommand, DynamoDBClient, PutItemCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { createFreshnessDynamoClientCore } from '../server/intake/freshness-dynamo-client-core.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';
import { buildFreshnessReservation } from '../server/intake/freshness-dynamo-protocol.mjs';
import { exerciseSyntheticGeneration } from './aws-generation-synthetic-scenario.mjs';

const account = '620444453976';
const region = 'us-east-2';
const prefix = 'posta-synthetic-authority-';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const expect = (condition, message) => { if (!condition) throw new Error(message); };

// The caller must authenticate separately and authorize creating/deleting the
// temporary table. Unknown create/delete results require operator inspection.
export async function runSyntheticAuthorityFixture({ dynamo, sts, suffix, wait = pause }) {
  expect(/^[a-f0-9]{24}$/.test(suffix), 'invalid fixture identity');
  const tableName = `${prefix}${suffix}`;
  const baseArn = `arn:aws:dynamodb:${region}:${account}:table/${tableName}`;
  let tableId, authority, created = false, createDispatched = false, cleanup = 'NOT_CREATED', testError;
  const identity = { table: tableName, installationId: 'synthetic', storeId: suffix, generationId: 'generation', epochId: 'epoch' };
  const pk = `INSTALL#synthetic#STORE#${suffix}`;
  const output = { tableName, tableId: null, account, region, transitions: false, conflict: false, generation: null, cleanup };
  try {
    const caller = await sts.send(new GetCallerIdentityCommand({}));
    expect(caller?.Account === account, 'unexpected AWS account');
    createDispatched = true;
    const createdTable = await dynamo.send(new CreateTableCommand({ TableName: tableName, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], Tags: [{ Key: 'Purpose', Value: 'posta-synthetic-authority-fixture' }] }));
    created = true;
    const t = createdTable?.TableDescription;
    expect(t?.TableName === tableName && t?.TableArn === baseArn && /^[a-f0-9-]{36}$/.test(t?.TableId ?? ''), 'table identity unavailable');
    tableId = t.TableId; output.tableId = tableId;
    let active = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const observed = (await dynamo.send(new DescribeTableCommand({ TableName: tableName })))?.Table;
      expect(observed?.TableArn === baseArn && observed?.TableId === tableId, 'table identity changed');
      if (observed.TableStatus === 'ACTIVE') { active = true; break; }
      await wait(2000);
    }
    expect(active, 'fixture table did not become active');
    await dynamo.send(new PutItemCommand({ TableName: tableName, Item: { pk: { S: pk }, sk: { S: 'STATE' }, protocol: { N: '1' }, installation_id: { S: 'synthetic' }, store_id: { S: suffix }, generation_id: { S: 'generation' }, epoch_id: { S: 'epoch' }, version: { N: '0' }, position: { N: '0' }, commitment: { S: 'a'.repeat(64) }, state: { S: 'CONFIRMED' } }, ConditionExpression: 'attribute_not_exists(pk)' }));
    authority = createFreshnessDynamoClientCore({ client: dynamo, identity, timeoutMs: 10000 });
    const first = { operationId: 'one', operationType: 'nonce', expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) };
    expect((await authority.reserve(first)).transport === 'RESPONSE_RECEIVED', 'reservation failed');
    expect((await authority.observe(first)).remoteState === 'PREPARED', 'reservation not observed');
    const confirmed = { ...first, position: '1', nextCommitment: 'b'.repeat(64) };
    expect((await authority.confirm(confirmed)).transport === 'RESPONSE_RECEIVED', 'confirmation failed');
    expect((await authority.observe(confirmed)).remoteState === 'CONFIRMED', 'confirmation not observed');
    const second = { operationId: 'two', operationType: 'checkpoint', expectedVersion: '2', previousPosition: '1', previousCommitment: 'b'.repeat(64) };
    expect((await authority.installRecoveryBarrier(second)).transport === 'RESPONSE_RECEIVED', 'barrier failed');
    expect((await authority.observe(second)).remoteState === 'CANCELLING', 'barrier not observed');
    const final = { ...second, position: '2', nextCommitment: 'c'.repeat(64) };
    expect((await authority.finalizeCancellation(final)).transport === 'RESPONSE_RECEIVED', 'barrier finalization failed');
    expect((await authority.observe(final)).remoteState === 'CANCELLED', 'cancellation not observed');
    output.transitions = true;
    const stale = createFreshnessDynamoClientCore({ client: dynamo, identity, timeoutMs: 10000 });
    try {
      const rejected = await stale.reserve({ ...first, operationId: 'stale' });
      expect(rejected.transport === 'UNKNOWN' && rejected.ack === false, 'stale operation unexpectedly accepted');
      let conditionalFailure = false;
      try { await dynamo.send(new TransactWriteItemsCommand(buildFreshnessReservation({ ...identity, ...first, operationId: 'verify-conflict' }))); }
      catch (error) { conditionalFailure = error?.name === 'TransactionCanceledException' && error?.CancellationReasons?.some(reason => reason.Code === 'ConditionalCheckFailed') === true; }
      expect(conditionalFailure, 'conditional conflict not demonstrated');
      expect((await authority.observe(final)).remoteState === 'CANCELLED', 'conflict changed confirmed state');
      output.conflict = true;
    } finally { stale.close(); }
    output.generation = await exerciseSyntheticGeneration({ client: dynamo, tableName, tableId, suffix });
  } catch (error) { testError = error; }
  finally {
    authority?.close();
    if (created && tableId) {
      cleanup = 'UNCONFIRMED';
      try {
        const current = (await dynamo.send(new DescribeTableCommand({ TableName: tableName })))?.Table;
        expect(current?.TableArn === baseArn && current?.TableId === tableId && current?.DeletionProtectionEnabled !== true, 'cleanup identity mismatch');
        const deleted = await dynamo.send(new DeleteTableCommand({ TableName: tableName }));
        expect(deleted?.TableDescription?.TableId === tableId, 'cleanup result unknown');
        cleanup = 'DELETE_ACCEPTED';
        for (let attempt = 0; attempt < 60; attempt++) {
          try {
            const state = (await dynamo.send(new DescribeTableCommand({ TableName: tableName })))?.Table;
            expect(state?.TableId === tableId, 'cleanup identity changed');
          } catch (error) {
            if (error?.name === 'ResourceNotFoundException') { cleanup = 'DELETED'; break; }
            cleanup = 'UNCONFIRMED'; break;
          }
          await wait(2000);
        }
      } catch { cleanup = 'UNCONFIRMED'; }
    } else if (created || createDispatched) cleanup = 'UNCONFIRMED';
    output.cleanup = cleanup;
    // Always return a machine-readable cleanup result, even on test failure.
    console.log(JSON.stringify(output));
  }
  if (createDispatched && cleanup !== 'DELETED') throw new Error('fixture cleanup requires inspection', { cause: testError });
  if (testError) throw testError;
  return output;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  if (process.argv.length !== 3 || process.argv[2] !== '--execute-synthetic-fixture') throw new Error('explicit fixture execution required');
  const config = { region, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy, ignoreConfiguredEndpointUrls: true };
  const dynamo = new DynamoDBClient(config), sts = new STSClient(config);
  try { await runSyntheticAuthorityFixture({ dynamo, sts, suffix: randomBytes(12).toString('hex') }); }
  finally { dynamo.destroy(); sts.destroy(); }
}
