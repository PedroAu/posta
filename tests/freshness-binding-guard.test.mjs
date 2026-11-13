import assert from 'node:assert/strict';
import test from 'node:test';
import { CreateTableCommand, DynamoDBClient, PutItemCommand, TransactGetItemsCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { createExperimentalFreshnessBindingGuard } from '../server/intake/freshness-binding-guard.mjs';
import { buildFreshnessHeadObservation, buildFreshnessReservation } from '../server/intake/freshness-dynamo-protocol.mjs';
import { dynamoFixture } from './helpers/dynamo-fixture.mjs';

const identity = { table: 'posta-fixture', installationId: 'i', storeId: 's', generationId: 'g', epochId: 'e' };
const root = { rootVersion: '1', bindingDigest: 'a'.repeat(64) };
const genesis = { position: '0', version: '0', commitment: 'b'.repeat(64) };
const request = { ...identity, operationId: 'op', operationType: 'nonce', expectedVersion: '0', previousPosition: '0', previousCommitment: genesis.commitment };

test('binding change blocks delayed mutation and stale transactional reads', async () => {
  const client = dynamoFixture(genesis);
  const guard = createExperimentalFreshnessBindingGuard({ identity, ...root });
  client.setBinding(root);
  const stale = guard.wrap(new TransactWriteItemsCommand(buildFreshnessReservation(request)));
  const read = guard.wrap(new TransactGetItemsCommand(buildFreshnessHeadObservation(request)));
  assert.equal(read.unwrap(await client.send(read.command)).Responses.length, 1);
  client.setBinding({ ...root, rootVersion: '2', bindingDigest: 'c'.repeat(64) });
  await assert.rejects(client.send(stale.command));
  assert.throws(() => read.unwrap({ $metadata: { httpStatusCode: 200 }, Responses: [{ Item: client.read('STATE') }, { Item: client.read('MEDIATOR_BINDING') }] }), /unavailable/);
  assert.equal(client.read('STATE').state.S, 'CONFIRMED');
  assert.equal(client.read('OP#op'), undefined);
});

test('committed reservation remains for recovery and old binding cannot observe it', async () => {
  const client = dynamoFixture(genesis);
  const guard = createExperimentalFreshnessBindingGuard({ identity, ...root });
  client.setBinding(root);
  const begin = guard.wrap(new TransactWriteItemsCommand(buildFreshnessReservation(request)));
  assert.notEqual(begin.command.input.ClientRequestToken, undefined);
  await client.send(begin.command);
  client.setBinding({ ...root, phase: 'RETIRED' });
  const read = guard.wrap(new TransactGetItemsCommand(buildFreshnessHeadObservation(request)));
  assert.throws(() => read.unwrap({ $metadata: { httpStatusCode: 200 }, Responses: [{ Item: client.read('STATE') }, { Item: client.read('MEDIATOR_BINDING') }] }), /unavailable/);
  assert.equal(client.read('STATE').state.S, 'PREPARED');
  assert.equal(client.read('OP#op').state.S, 'PREPARED');
});

test('binding changes transaction token and response is rejected after production transition', () => {
  const one = createExperimentalFreshnessBindingGuard({ identity, ...root });
  const two = createExperimentalFreshnessBindingGuard({ identity, rootVersion: '2', bindingDigest: 'c'.repeat(64) });
  const input = new TransactWriteItemsCommand({ ...buildFreshnessReservation(request), ClientRequestToken: 'original' });
  const wrapped = one.wrap(input);
  assert.throws(() => one.wrap(new PutItemCommand({ TableName: identity.table, Item: {} })), /unavailable/);
  assert.notEqual(wrapped.command.input.ClientRequestToken, 'original');
  assert.notEqual(wrapped.command.input.ClientRequestToken, two.wrap(input).command.input.ClientRequestToken);
  const prior = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    assert.throws(() => wrapped.unwrap({ $metadata: { httpStatusCode: 200 } }), /unavailable/);
    assert.throws(() => one.wrap(input), /unavailable/);
  } finally { if (prior === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prior; }
});

test('DynamoDB Local applies binding condition in both transaction orders', { skip: process.env.POSTA_DYNAMO_LOCAL_BINDING_TEST !== '1' }, async () => {
  const client = new DynamoDBClient({ endpoint: 'http://127.0.0.1:18000', region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1 });
  const fixture = dynamoFixture(genesis);
  const guard = createExperimentalFreshnessBindingGuard({ identity, ...root });
  try {
    await client.send(new CreateTableCommand({ TableName: identity.table, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }] }));
    await client.send(new PutItemCommand({ TableName: identity.table, Item: fixture.read('STATE') }));
    fixture.setBinding(root);
    await client.send(new PutItemCommand({ TableName: identity.table, Item: fixture.read('MEDIATOR_BINDING') }));
    const prepared = guard.wrap(new TransactWriteItemsCommand(buildFreshnessReservation(request)));
    fixture.setBinding({ ...root, rootVersion: '2', bindingDigest: 'c'.repeat(64) });
    await client.send(new PutItemCommand({ TableName: identity.table, Item: fixture.read('MEDIATOR_BINDING') }));
    await assert.rejects(client.send(prepared.command), error => error.name === 'TransactionCanceledException');
    fixture.setBinding(root);
    await client.send(new PutItemCommand({ TableName: identity.table, Item: fixture.read('MEDIATOR_BINDING') }));
    await client.send(prepared.command);
    fixture.setBinding({ ...root, phase: 'RETIRED' });
    await client.send(new PutItemCommand({ TableName: identity.table, Item: fixture.read('MEDIATOR_BINDING') }));
    const read = guard.wrap(new TransactGetItemsCommand(buildFreshnessHeadObservation(request)));
    const response = await client.send(read.command);
    assert.throws(() => read.unwrap(response), /unavailable/);
  } finally { client.destroy(); }
});
