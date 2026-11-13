import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DescribeTableCommand, DynamoDBClient, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { createInspectedDynamoAuthority as createRawAuthority } from '../server/intake/inspected-dynamo-authority.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/freshness-dynamo-client.mjs';
const createInspectedDynamoAuthority = args => createRawAuthority({ ...args, client: { ...args.client, config: { retryStrategy: async () => singleAttemptRetryStrategy } } });

const anchor = Object.freeze({ account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' });
const identity = Object.freeze({ table: anchor.tableName, installationId: 'install', storeId: 'store', generationId: 'gen', epochId: 'epoch' });
const operation = Object.freeze({ operationId: 'op', operationType: 'nonce', expectedVersion: '4', previousCommitment: 'a'.repeat(64), previousPosition: '7' });
const description = () => ({ $metadata: { httpStatusCode: 200 }, Table: { TableName: anchor.tableName, TableId: anchor.tableId, TableArn: `arn:aws:dynamodb:${anchor.region}:${anchor.account}:table/${anchor.tableName}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } });

test('autoridade candidata examina identidade antes e depois de cada mutação', async () => {
  const calls = [];
  const authority = createInspectedDynamoAuthority({ identity, anchor, timeoutMs: 100, client: { async send(command) { calls.push(command); return command instanceof DescribeTableCommand ? description() : { $metadata: { httpStatusCode: 200 } }; } } });
  const result = await authority.reserve(operation);
  assert.deepEqual(result, { transport: 'RESPONSE_RECEIVED', remoteState: 'UNCERTAIN', clean: false, admission: false, ack: false });
  assert.deepEqual(calls.map(x => x.constructor), [DescribeTableCommand, TransactWriteItemsCommand, DescribeTableCommand]);
  authority.close();
});

test('divergência antes da escrita impede transação e mantém instância fechada', async () => {
  const calls = [];
  const authority = createInspectedDynamoAuthority({ identity, anchor, timeoutMs: 100, client: { async send(command) { calls.push(command); const value = description(); value.Table.TableId = '01234567-89ab-cdef-0123-456789abcdee'; return value; } } });
  assert.equal((await authority.reserve(operation)).transport, 'UNKNOWN');
  await assert.rejects(authority.reserve(operation), /unavailable/);
  assert.equal(calls.length, 1);
  assert.ok(calls[0] instanceof DescribeTableCommand);
  authority.close();
});

test('divergência após escrita preserva resultado incerto e bloqueia nova operação', async () => {
  let reads = 0, writes = 0;
  const authority = createInspectedDynamoAuthority({ identity, anchor, timeoutMs: 100, client: { async send(command) {
    if (command instanceof DescribeTableCommand) { const value = description(); if (++reads === 2) value.Table.TableStatus = 'UPDATING'; return value; }
    writes++; return { $metadata: { httpStatusCode: 200 } };
  } } });
  assert.equal((await authority.reserve(operation)).transport, 'UNKNOWN');
  await assert.rejects(authority.confirm({ ...operation, position: '8', nextCommitment: 'b'.repeat(64) }), /unavailable/);
  assert.equal(writes, 1);
  authority.close();
});

test('fechamento durante inspeção impede iniciar transação; concorrência é recusada', async () => {
  let finish, started;
  const entered = new Promise(resolve => { started = resolve; });
  let writes = 0;
  const authority = createInspectedDynamoAuthority({ identity, anchor, timeoutMs: 1000, client: { send(command) {
    if (command instanceof DescribeTableCommand) { started(); return new Promise(resolve => { finish = resolve; }); }
    writes++; return Promise.resolve({ $metadata: { httpStatusCode: 200 } });
  } } });
  const pending = authority.reserve(operation); await entered;
  await assert.rejects(authority.observe(operation), /unavailable/);
  authority.close(); finish(description());
  assert.equal((await pending).transport, 'UNKNOWN');
  assert.equal(writes, 0);
});

test('prazo total inclui inspeção e transação e mantém resposta tardia incerta', async () => {
  let finishWrite, writeSignal, reads = 0, writes = 0;
  const authority = createInspectedDynamoAuthority({ identity, anchor, timeoutMs: 80, client: { async send(command, options) {
    if (command instanceof DescribeTableCommand) {
      reads++;
      await new Promise(resolve => setTimeout(resolve, 45));
      return description();
    }
    writes++;
    writeSignal = options.abortSignal;
    return new Promise(resolve => { finishWrite = resolve; });
  } } });
  const pending = authority.reserve(operation);
  assert.equal((await pending).transport, 'UNKNOWN');
  assert.equal(reads, 1);
  assert.equal(writes, 1);
  assert.equal(writeSignal.aborted, true);
  await assert.rejects(authority.reserve(operation), /unavailable/);
  finishWrite({ $metadata: { httpStatusCode: 200 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  authority.close();
});

test('recusa tabela divergente e produção antes de qualquer chamada', () => {
  let calls = 0;
  const client = { send() { calls++; } };
  assert.throws(() => createInspectedDynamoAuthority({ client, identity: { ...identity, table: 'different' }, anchor, timeoutMs: 100 }), /unavailable/);
  const previous = process.env.NODE_ENV;
  try { process.env.NODE_ENV = 'production'; assert.throws(() => createInspectedDynamoAuthority({ client, identity, anchor, timeoutMs: 100 }), /unavailable/); }
  finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
  assert.equal(calls, 0);
});

test('estratégia de retry incompatível ou configuração tardia não inicia requisição', async () => {
  let calls = 0, finish;
  const bad = createRawAuthority({ identity, anchor, timeoutMs: 20, client: { config: { retryStrategy: async () => ({}) }, send() { calls++; } } });
  assert.equal((await bad.reserve(operation)).transport, 'UNKNOWN');
  assert.equal(calls, 0);
  await assert.rejects(bad.reserve(operation), /unavailable/);
  bad.close();
  const delayed = createRawAuthority({ identity, anchor, timeoutMs: 10, client: { config: { retryStrategy: () => new Promise(resolve => { finish = resolve; }) }, send() { calls++; } } });
  const pending = delayed.reserve(operation);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await pending).transport, 'UNKNOWN');
  finish(singleAttemptRetryStrategy);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0);
  delayed.close();
  let checks = 0;
  const changed = createRawAuthority({ identity, anchor, timeoutMs: 100, client: { config: { retryStrategy: async () => ++checks === 1 ? singleAttemptRetryStrategy : {} }, async send(command) { calls++; assert.ok(command instanceof DescribeTableCommand); return description(); } } });
  assert.equal((await changed.reserve(operation)).transport, 'UNKNOWN');
  assert.equal(calls, 1);
  changed.close();
});

test('SDK real fecha autoridade após falha da escrita sem repetir requisição', async () => {
  const calls = [];
  const server = createServer((request, response) => {
    const action = request.headers['x-amz-target']; calls.push(action);
    response.setHeader('content-type', 'application/x-amz-json-1.0');
    if (action === 'DynamoDB_20120810.DescribeTable') response.end(JSON.stringify({ Table: description().Table }));
    else { response.statusCode = 500; response.end(JSON.stringify({ __type: 'InternalServerError' })); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const sdk = new DynamoDBClient({ region: 'us-east-2', endpoint: `http://127.0.0.1:${server.address().port}`, credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' }, retryStrategy: singleAttemptRetryStrategy, maxAttempts: 1 });
  const authority = createRawAuthority({ client: sdk, identity, anchor, timeoutMs: 2000 });
  try {
    assert.equal((await authority.reserve(operation)).transport, 'UNKNOWN');
    assert.deepEqual(calls, ['DynamoDB_20120810.DescribeTable', 'DynamoDB_20120810.TransactWriteItems']);
    await assert.rejects(authority.reserve(operation), /unavailable/);
    assert.equal(calls.length, 2);
  } finally {
    authority.close(); sdk.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});

for (const phase of ['inspection', 'mutation']) {
  test(`closeAndWait retains ownership during pending ${phase} and prevents later dispatch`, async () => {
    const calls = [];
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const authority = createInspectedDynamoAuthority({ identity, anchor, timeoutMs: 1000, client: { send(command) {
      calls.push(command);
      if ((phase === 'inspection' && calls.length === 1) || command instanceof TransactWriteItemsCommand) {
        entered();
        return new Promise(resolve => { release = resolve; });
      }
      return Promise.resolve(description());
    } } });
    const operationResult = authority.reserve(operation);
    await started;
    let drained = false;
    const stopping = authority.closeAndWait().then(value => { drained = true; return value; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(drained, false);
    assert.equal(authority.status().pending, 1);
    assert.equal(authority.status().closed, true);
    await assert.rejects(authority.reserve(operation), /unavailable/);
    release(phase === 'inspection' ? description() : { $metadata: { httpStatusCode: 200 } });
    assert.equal((await operationResult).transport, 'UNKNOWN');
    assert.deepEqual(await stopping, { closed: true, uncertain: true, clean: false, admission: false, ack: false });
    assert.equal(authority.status().pending, 0);
    assert.deepEqual(calls.map(command => command.constructor), phase === 'inspection' ? [DescribeTableCommand] : [DescribeTableCommand, TransactWriteItemsCommand]);
  });
}

test('closeAndWait after timeout waits for late SDK mutation without clearing uncertainty', async () => {
  let release, entered, calls = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const authority = createInspectedDynamoAuthority({ identity, anchor, timeoutMs: 30, client: { send(command) {
    calls++;
    if (command instanceof DescribeTableCommand) return Promise.resolve(description());
    entered();
    return new Promise(resolve => { release = resolve; });
  } } });
  const pending = authority.reserve(operation);
  await started;
  assert.equal((await pending).transport, 'UNKNOWN');
  assert.equal(authority.status().busy, false);
  assert.equal(authority.status().pending, 1);
  let drained = false;
  const stopping = authority.closeAndWait().then(value => { drained = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  release({ $metadata: { httpStatusCode: 200 } });
  assert.equal((await stopping).uncertain, true);
  assert.equal(calls, 2);
  await assert.rejects(authority.reserve(operation), /unavailable/);
});

test('idle closeAndWait is repeatable and never dispatches work', async () => {
  let calls = 0;
  const authority = createInspectedDynamoAuthority({ identity, anchor, timeoutMs: 30, client: { send() { calls++; } } });
  const first = await authority.closeAndWait();
  assert.deepEqual(await authority.closeAndWait(), first);
  assert.deepEqual(first, { closed: true, uncertain: false, clean: false, admission: false, ack: false });
  await assert.rejects(authority.observe(operation), /unavailable/);
  assert.equal(calls, 0);
});
