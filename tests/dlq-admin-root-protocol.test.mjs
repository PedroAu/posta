import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';
import { dlqMediatorBindingBytes } from '../server/intake/dlq-mediator-composition.mjs';
import { buildDlqRootActivate, buildDlqRootAdvance, buildDlqRootAdvanceObservation, buildDlqRootInitialProvision, buildDlqRootObservation, buildDlqRootRecoveryBarrier, buildDlqRootRecoveryBarrierObservation, buildDlqRootRetire, parseDlqRootAdvanceObservation, parseDlqRootObservation, parseDlqRootRecoveryBarrierObservation, verifyDlqAdminBinding } from '../server/intake/dlq-admin-root-protocol.mjs';
import { createExperimentalDlqRootAdministrator } from '../server/intake/dlq-admin-root-client.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';
import { DescribeTableCommand, TransactGetItemsCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';

const keys = generateKeyPairSync('ed25519');
const table = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
function make(version, generationId, sessionId, signing = keys) {
  const payload = { format: 1, installationId: 'install', storeId: 'dlq', rootVersion: version, table };
  const anchor = authorityAnchorSigningBytes(payload);
  const anchorDigest = createHash('sha256').update(anchor).digest('hex');
  const binding = { installationId: 'install', generationId, epochId: `epoch${version}`, sessionId, apiId: 'abcde', certificateSha256: 'f'.repeat(64), anchorDigest, rootVersion: version };
  const bytes = dlqMediatorBindingBytes(binding);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const publicKeyPem = signing.publicKey.export({ type: 'spki', format: 'pem' });
  const bundle = { envelope: { payload, signature: sign(null, anchor, signing.privateKey).toString('base64url') }, binding, bindingSignature: sign(null, bytes, signing.privateKey).toString('base64url'), expectedAnchorDigest: anchorDigest, expectedBindingDigest: digest, expectedRootVersion: version, publicKeyPem };
  const pins = { publicKeyPem, rootVersion: version, anchorDigest, bindingDigest: digest, installationId: 'install', generationId, epochId: binding.epochId, sessionId };
  return verifyDlqAdminBinding(Buffer.from(JSON.stringify(bundle)), pins);
}
const aSession = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const bSession = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

test('administrative root requires verified bindings and preserves generation, session and version history', () => {
  const previous = make('1', 'generation1', aSession);
  const next = make('2', 'generation2', bSession);
  const initial = buildDlqRootInitialProvision(previous).TransactItems;
  assert.deepEqual(initial.map(item => item.Put.Item.sk.S), ['BINDING', 'GEN#generation1', `SESSION#${aSession}`, 'VERSION#1']);
  assert.ok(initial.every(item => item.Put.ConditionExpression.includes('attribute_not_exists')));
  assert.equal(initial[0].Put.Item.phase.S, 'CLOSED');
  const advance = buildDlqRootAdvance(previous, next).TransactItems;
  assert.deepEqual(advance.map(item => item.Put ? item.Put.Item.sk.S : item.ConditionCheck.Key.sk.S), ['BINDING', 'GEN#generation1', `SESSION#${aSession}`, 'VERSION#1', 'GEN#generation2', `SESSION#${bSession}`, 'VERSION#2']);
  assert.equal(advance[0].Put.ExpressionAttributeValues[':digest'].S, previous.digest);
  assert.equal(advance[0].Put.ExpressionAttributeValues[':retired'].S, 'RETIRED');
  assert.equal(advance[0].Put.Item.binding_digest.S, next.digest);
  assert.equal(advance[0].Put.Item.phase.S, 'CLOSED');
  const activation = buildDlqRootActivate(next).TransactItems;
  assert.equal(activation[0].Update.ExpressionAttributeValues[':closed'].S, 'CLOSED');
  assert.equal(activation[0].Update.ExpressionAttributeValues[':active'].S, 'ACTIVE');
  assert.equal(activation[4].ConditionCheck.Key.sk.S, 'LATEST_OPERATION');
  assert.equal(activation[4].ConditionCheck.ExpressionAttributeValues[':ready'].S, 'READY');
  assert.deepEqual(activation.slice(-2).map(item => item.ConditionCheck.Key.sk.S), ['SESSION_OWNER', 'READ_RESERVATION']);
  const retirement = buildDlqRootRetire(previous).TransactItems;
  assert.equal(retirement[0].Update.ExpressionAttributeValues[':retired'].S, 'RETIRED');
  assert.equal(retirement[0].Update.ExpressionAttributeValues[':closed'].S, 'CLOSED');
  assert.equal(retirement.length, 4);
  assert.throws(() => buildDlqRootAdvance({ ...previous }, next), /unavailable/);
  assert.throws(() => buildDlqRootInitialProvision(next), /unavailable/);
  assert.throws(() => buildDlqRootAdvance(previous, make('3', 'generation3', bSession)), /unavailable/);
  assert.throws(() => buildDlqRootAdvance(previous, make('2', 'generation1', bSession)), /unavailable/);
  assert.throws(() => buildDlqRootAdvance(previous, make('2', 'generation2', aSession)), /unavailable/);
  assert.throws(() => buildDlqRootAdvance(previous, make('2', 'generation2', bSession, generateKeyPairSync('ed25519'))), /unavailable/);
});

test('administrative root observation accepts only the exact four-record identity', () => {
  const current = make('1', 'generation1', aSession);
  const items = buildDlqRootInitialProvision(current).TransactItems.map(item => item.Put.Item);
  const request = buildDlqRootObservation(current);
  assert.deepEqual(request.TransactItems.map(item => item.Get.Key.sk.S), ['BINDING', 'GEN#generation1', `SESSION#${aSession}`, 'VERSION#1']);
  const response = values => ({ $metadata: { httpStatusCode: 200 }, Responses: values.map(Item => Item ? { Item } : {}) });
  assert.deepEqual(parseDlqRootObservation(current, response(items)), { status: 'BINDING_VISIBLE', phase: 'CLOSED', clean: false, admission: false, ack: false });
  assert.equal(parseDlqRootObservation(current, response([undefined, undefined, undefined, undefined])).status, 'ABSENT');
  assert.equal(parseDlqRootObservation(current, response([{ ...items[0], phase: { S: 'ACTIVE' } }, ...items.slice(1)])).phase, 'ACTIVE');
  assert.equal(parseDlqRootObservation(current, response([...items.slice(0, 3), undefined])).status, 'DIVERGED');
});

test('recovery barrier consumes the pending version and records distinct pending identities', () => {
  const previous = make('1', 'generation1', aSession);
  const pending = make('2', 'generation2', bSession);
  const barrier = make('2', 'generation3', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
  const transaction = buildDlqRootRecoveryBarrier(previous, pending, barrier).TransactItems;
  assert.equal(transaction.length, 9);
  assert.equal(transaction[0].Put.Item.phase.S, 'CLOSED');
  assert.equal(transaction[0].Put.Item.binding_digest.S, barrier.digest);
  assert.equal(transaction[7].Put.Item.sk.S, 'GEN#generation2');
  assert.equal(transaction[8].Put.Item.sk.S, `SESSION#${bSession}`);
  assert.equal(transaction[7].Put.Item.state.S, 'REJECTED');
  assert.equal(transaction[8].Put.Item.state.S, 'REJECTED');
  assert.throws(() => buildDlqRootRecoveryBarrier(previous, pending, pending), /unavailable/);
  assert.throws(() => buildDlqRootRecoveryBarrier(previous, pending, make('3', 'generation3', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc')), /unavailable/);
});

test('barrier observation requires both rejection records and distinguishes the competing winner', () => {
  const old = make('1', 'generation1', aSession), pending = make('2', 'generation2', bSession), barrier = make('2', 'generation3', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
  const first = buildDlqRootInitialProvision(old).TransactItems.map(item => item.Put.Item);
  const recovery = buildDlqRootRecoveryBarrier(old, pending, barrier).TransactItems;
  const advance = buildDlqRootAdvance(old, pending).TransactItems;
  const response = items => ({ $metadata: { httpStatusCode: 200 }, Responses: items.map(Item => Item ? { Item } : {}) });
  assert.equal(buildDlqRootRecoveryBarrierObservation(old, pending, barrier).TransactItems.length, 9);
  const barrierState = [recovery[0].Put.Item, first[1], first[2], first[3], recovery[7].Put.Item, recovery[8].Put.Item, recovery[4].Put.Item, recovery[5].Put.Item, recovery[6].Put.Item];
  const result = parseDlqRootRecoveryBarrierObservation(old, pending, barrier, response(barrierState));
  assert.deepEqual(result, { status: 'BARRIER_VISIBLE', phase: 'CLOSED', clean: false, admission: false, ack: false });
  const pendingState = [advance[0].Put.Item, first[1], first[2], first[3], advance[4].Put.Item, advance[5].Put.Item, undefined, undefined, advance[6].Put.Item];
  assert.equal(parseDlqRootRecoveryBarrierObservation(old, pending, barrier, response(pendingState)).status, 'PENDING_VISIBLE');
  const oldState = [first[0], first[1], first[2], first[3], undefined, undefined, undefined, undefined, undefined];
  assert.equal(parseDlqRootRecoveryBarrierObservation(old, pending, barrier, response(oldState)).status, 'PREVIOUS_VISIBLE');
  const missing = [...barrierState]; missing[5] = undefined;
  assert.equal(parseDlqRootRecoveryBarrierObservation(old, pending, barrier, response(missing)).status, 'DIVERGED');
  const altered = [...barrierState]; altered[4] = { ...barrierState[4], state: { S: 'OTHER' } };
  assert.equal(parseDlqRootRecoveryBarrierObservation(old, pending, barrier, response(altered)).status, 'DIVERGED');
});

test('atomic observation distinguishes visible generations without authorizing recovery', () => {
  const previous = make('1', 'generation1', aSession), next = make('2', 'generation2', bSession);
  const initial = buildDlqRootInitialProvision(previous).TransactItems.map(item => item.Put.Item);
  const transition = buildDlqRootAdvance(previous, next).TransactItems;
  const observations = buildDlqRootAdvanceObservation(previous, next);
  assert.equal(observations.TransactItems.length, 7);
  const response = values => ({ $metadata: { httpStatusCode: 200 }, Responses: values.map(item => item ? { Item: item } : {}) });
  const prior = [initial[0], initial[1], initial[2], initial[3], undefined, undefined, undefined];
  assert.deepEqual(parseDlqRootAdvanceObservation(previous, next, response(prior)), { status: 'PREVIOUS_VISIBLE', phase: 'CLOSED', clean: false, admission: false, ack: false });
  const updated = [transition[0].Put.Item, initial[1], initial[2], initial[3], transition[4].Put.Item, transition[5].Put.Item, transition[6].Put.Item];
  assert.equal(parseDlqRootAdvanceObservation(previous, next, response(updated)).status, 'NEXT_VISIBLE');
  assert.equal(parseDlqRootAdvanceObservation(previous, next, response([...updated.slice(0, 6), undefined])).status, 'DIVERGED');
  assert.equal(parseDlqRootAdvanceObservation(previous, next, response([{ ...updated[0], protocol: { N: '1', S: '1' } }, ...updated.slice(1)])).status, 'DIVERGED');
  assert.throws(() => parseDlqRootAdvanceObservation(previous, next, { $metadata: { httpStatusCode: 200 }, Responses: [] }), /unavailable/);
});

test('administrative timeout retains uncertainty and waits for the underlying request', async () => {
  const previous = make('1', 'generation1', aSession), next = make('2', 'generation2', bSession);
  let release, writes = 0;
  const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
    if (command instanceof DescribeTableCommand) return { $metadata: { httpStatusCode: 200 }, Table: { TableName: table.tableName, TableId: table.tableId, TableArn: `arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
    assert.ok(command instanceof TransactWriteItemsCommand);
    writes++;
    return new Promise(resolve => { release = resolve; });
  } };
  const admin = createExperimentalDlqRootAdministrator({ client, anchor: table, timeoutMs: 20 });
  const attempted = admin.advance(previous, next);
  while (!release) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await attempted, { transport: 'UNKNOWN', clean: false, admission: false, ack: false });
  assert.equal(admin.status().uncertain, true);
  assert.equal(admin.status().pending, 1);
  await assert.rejects(admin.advance(previous, next), /unavailable/);
  let finished = false;
  const closing = admin.closeAndWait().then(result => { finished = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  release({ $metadata: { httpStatusCode: 200 } });
  assert.equal((await closing).uncertain, true);
  assert.equal(writes, 1);
});

test('observation after a lost response does not clear administrative uncertainty', async () => {
  const previous = make('1', 'generation1', aSession), next = make('2', 'generation2', bSession);
  const initial = buildDlqRootInitialProvision(previous).TransactItems.map(item => item.Put.Item);
  const transition = buildDlqRootAdvance(previous, next).TransactItems;
  const items = [transition[0].Put.Item, initial[1], initial[2], initial[3], transition[4].Put.Item, transition[5].Put.Item, transition[6].Put.Item];
  const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
    if (command instanceof DescribeTableCommand) return { $metadata: { httpStatusCode: 200 }, Table: { TableName: table.tableName, TableId: table.tableId, TableArn: `arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
    if (command instanceof TransactWriteItemsCommand) throw new Error('lost response');
    assert.ok(command instanceof TransactGetItemsCommand);
    return { $metadata: { httpStatusCode: 200 }, Responses: items.map(Item => ({ Item })) };
  } };
  const admin = createExperimentalDlqRootAdministrator({ client, anchor: table, timeoutMs: 500 });
  assert.equal((await admin.advance(previous, next)).transport, 'UNKNOWN');
  assert.deepEqual(await admin.observeAdvance(previous, next), { transport: 'RESPONSE_RECEIVED', status: 'NEXT_VISIBLE', phase: 'CLOSED', clean: false, admission: false, ack: false });
  assert.equal(admin.status().uncertain, true);
  await assert.rejects(admin.retire(next), /unavailable/);
  assert.equal((await admin.closeAndWait()).uncertain, true);
});
