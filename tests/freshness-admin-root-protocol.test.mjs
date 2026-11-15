import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { CreateTableCommand, DeleteTableCommand, DescribeTableCommand, DynamoDBClient, PutItemCommand, TransactGetItemsCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';
import { mediatorBindingBytes } from '../server/intake/mediator-composition-candidate.mjs';
import { verifyFreshnessAdminBinding, buildFreshnessRootInitialProvision, buildFreshnessRootInitialBarrier, buildFreshnessRootInitialBarrierObservation, parseFreshnessRootInitialBarrierObservation, buildFreshnessRootRetire, buildFreshnessRootAdvance, buildFreshnessRootAdvanceObservation, parseFreshnessRootAdvanceObservation, buildFreshnessRootRecoveryBarrier, buildFreshnessRootObservation, parseFreshnessRootObservation, buildFreshnessRootRecoveryObservation, parseFreshnessRootRecoveryObservation } from '../server/intake/freshness-admin-root-protocol.mjs';
import { createExperimentalFreshnessBindingGuard } from '../server/intake/freshness-binding-guard.mjs';
import { buildFreshnessReservation } from '../server/intake/freshness-dynamo-protocol.mjs';
import { dynamoFixture } from './helpers/dynamo-fixture.mjs';
import { createExperimentalFreshnessRootAdministrator } from '../server/intake/freshness-admin-root-client.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';
import { initializeExperimentalInitialJournal, createExperimentalInitialProvisionJournal } from '../server/intake/experimental-initial-provision-journal.mjs';

const signing = generateKeyPairSync('ed25519');
const table = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
function binding(version, generation, epoch, key = signing) {
  const payload = { format: 1, installationId: 'i', storeId: 's', rootVersion: version, table };
  const anchor = authorityAnchorSigningBytes(payload), anchorDigest = createHash('sha256').update(anchor).digest('hex');
  const b = { installationId: 'i', storeId: 's', generationId: generation, epochId: epoch, apiId: 'abcde', certificateSha256: 'f'.repeat(64), anchorDigest, rootVersion: version };
  const bytes = mediatorBindingBytes(b), digest = createHash('sha256').update(bytes).digest('hex');
  const publicKeyPem = key.publicKey.export({ type: 'spki', format: 'pem' });
  const bundle = { envelope: { payload, signature: sign(null, anchor, key.privateKey).toString('base64url') }, binding: b, bindingSignature: sign(null, bytes, key.privateKey).toString('base64url'), expectedAnchorDigest: anchorDigest, expectedBindingDigest: digest, expectedRootVersion: version, publicKeyPem };
  const pins = { publicKeyPem, rootVersion: version, anchorDigest, bindingDigest: digest, installationId: 'i', storeId: 's', generationId: generation, epochId: epoch };
  return verifyFreshnessAdminBinding(Buffer.from(JSON.stringify(bundle)), pins);
}

test('root transitions require verified bindings, forward version and unused identities', () => {
  const first = binding('1', 'g1', 'e1'), next = binding('2', 'g2', 'e2');
  const initial = buildFreshnessRootInitialProvision(first).TransactItems;
  assert.deepEqual(initial.map(x => x.Put.Item.sk.S), ['MEDIATOR_BINDING', 'GEN#g1', 'EPOCH#e1', 'VERSION#1']);
  assert.equal(initial[0].Put.Item.phase.S, 'CLOSED');
  const retired = buildFreshnessRootRetire(first).TransactItems;
  assert.equal(retired[0].Update.ExpressionAttributeValues[':retired'].S, 'RETIRED');
  const advanced = buildFreshnessRootAdvance(first, next).TransactItems;
  assert.equal(advanced[0].Put.Item.phase.S, 'CLOSED');
  assert.equal(advanced[0].Put.ExpressionAttributeValues[':retired'].S, 'RETIRED');
  assert.deepEqual(advanced.slice(4).map(x => x.Put.Item.sk.S), ['GEN#g2', 'EPOCH#e2', 'VERSION#2']);
  assert.throws(() => buildFreshnessRootInitialProvision(next), /unavailable/);
  assert.throws(() => buildFreshnessRootAdvance({ ...first }, next), /unavailable/);
  assert.throws(() => buildFreshnessRootAdvance(first, binding('3', 'g3', 'e3')), /unavailable/);
  assert.throws(() => buildFreshnessRootAdvance(first, binding('2', 'g1', 'e2')), /unavailable/);
  assert.throws(() => buildFreshnessRootAdvance(first, binding('2', 'g2', 'e1')), /unavailable/);
  assert.throws(() => buildFreshnessRootAdvance(first, binding('2', 'g2', 'e2', generateKeyPairSync('ed25519'))), /unavailable/);
});

test('initial and retirement snapshots refuse partial or tampered identity records', () => {
  const value = binding('1', 'g1', 'e1');
  const initial = buildFreshnessRootInitialProvision(value).TransactItems.map(x => x.Put.Item);
  const response = items => ({ $metadata: { httpStatusCode: 200 }, Responses: items.map(Item => Item ? { Item } : {}) });
  assert.equal(buildFreshnessRootObservation(value).TransactItems.length, 4);
  assert.deepEqual(parseFreshnessRootObservation(value, response([undefined, undefined, undefined, undefined])), { status: 'ABSENT', clean: false, admission: false, ack: false });
  for (const phase of ['CLOSED', 'ACTIVE', 'RETIRED']) {
    const rows = [{ ...initial[0], phase: { S: phase } }, ...initial.slice(1)];
    assert.deepEqual(parseFreshnessRootObservation(value, response(rows)), { status: 'BINDING_VISIBLE', phase, clean: false, admission: false, ack: false });
  }
  const partial = [...initial]; partial[2] = undefined;
  assert.equal(parseFreshnessRootObservation(value, response(partial)).status, 'DIVERGED');
  const malformed = [...initial]; malformed[1] = { ...malformed[1], root_version: { N: '1', S: '1' } };
  assert.equal(parseFreshnessRootObservation(value, response(malformed)).status, 'DIVERGED');
  assert.throws(() => parseFreshnessRootObservation(value, { $metadata: { httpStatusCode: 200 }, Responses: [] }), /unavailable/);
  assert.throws(() => parseFreshnessRootObservation(value, { $metadata: { httpStatusCode: 200 }, Responses: Array(4) }), /unavailable/);
});

test('advance snapshot atomically distinguishes the previous and next bindings', () => {
  const first = binding('1', 'g1', 'e1'), next = binding('2', 'g2', 'e2');
  const old = buildFreshnessRootInitialProvision(first).TransactItems.map(item => item.Put.Item);
  const advance = buildFreshnessRootAdvance(first, next).TransactItems;
  const response = items => ({ $metadata: { httpStatusCode: 200 }, Responses: items.map(Item => Item ? { Item } : {}) });
  const retired = { ...old[0], phase: { S: 'RETIRED' } };
  const previous = [retired, ...old.slice(1), undefined, undefined, undefined];
  assert.equal(buildFreshnessRootAdvanceObservation(first, next).TransactItems.length, 7);
  assert.deepEqual(parseFreshnessRootAdvanceObservation(first, next, response(previous)),
    { status: 'PREVIOUS_VISIBLE', phase: 'RETIRED', clean: false, admission: false, ack: false });
  const visible = [advance[0].Put.Item, ...old.slice(1), advance[4].Put.Item, advance[5].Put.Item, advance[6].Put.Item];
  assert.deepEqual(parseFreshnessRootAdvanceObservation(first, next, response(visible)),
    { status: 'NEXT_VISIBLE', phase: 'CLOSED', clean: false, admission: false, ack: false });
  const partial = [...visible]; partial[5] = undefined;
  assert.equal(parseFreshnessRootAdvanceObservation(first, next, response(partial)).status, 'DIVERGED');
  const wrongRoot = [...visible]; wrongRoot[0] = retired;
  assert.equal(parseFreshnessRootAdvanceObservation(first, next, response(wrongRoot)).status, 'DIVERGED');
  assert.throws(() => parseFreshnessRootAdvanceObservation(first, next,
    { $metadata: { httpStatusCode: 200 }, Responses: Array(7) }), /unavailable/);
});

test('initial recovery snapshot distinguishes both competing outcomes', () => {
  const pending = binding('1', 'g1', 'e1'), barrier = binding('1', 'g2', 'e2');
  const a = buildFreshnessRootInitialProvision(pending).TransactItems.map(x => x.Put.Item);
  const b = buildFreshnessRootInitialBarrier(pending, barrier).TransactItems.map(x => x.Put.Item);
  const response = items => ({ $metadata: { httpStatusCode: 200 }, Responses: items.map(Item => Item ? { Item } : {}) });
  assert.equal(buildFreshnessRootInitialBarrierObservation(pending, barrier).TransactItems.length, 6);
  assert.equal(parseFreshnessRootInitialBarrierObservation(pending, barrier, response(Array(6).fill(undefined))).status, 'ABSENT');
  assert.deepEqual(parseFreshnessRootInitialBarrierObservation(pending, barrier, response([a[0], a[1], a[2], undefined, undefined, a[3]])), { status: 'PENDING_VISIBLE', phase: 'CLOSED', clean: false, admission: false, ack: false });
  const won = [b[0], b[4], b[5], b[1], b[2], b[3]];
  assert.deepEqual(parseFreshnessRootInitialBarrierObservation(pending, barrier, response(won)), { status: 'BARRIER_VISIBLE', phase: 'CLOSED', clean: false, admission: false, ack: false });
  const damaged = [...won]; damaged[2] = undefined;
  assert.equal(parseFreshnessRootInitialBarrierObservation(pending, barrier, response(damaged)).status, 'DIVERGED');
  assert.throws(() => buildFreshnessRootInitialBarrier(pending, binding('1', 'g1', 'e2')), /unavailable/);
  assert.throws(() => buildFreshnessRootInitialBarrier(pending, binding('1', 'g2', 'e1')), /unavailable/);
  assert.throws(() => buildFreshnessRootInitialBarrier(pending, binding('1', 'g2', 'e2', generateKeyPairSync('ed25519'))), /unavailable/);
  assert.throws(() => parseFreshnessRootInitialBarrierObservation(pending, barrier, { $metadata: { httpStatusCode: 200 }, Responses: Array(6) }), /unavailable/);
});

test('initial provision records both identities before dispatch and survives reopening', async () => {
  const prior = process.env.NODE_ENV; process.env.NODE_ENV = 'test';
  const dir = mkdtempSync(join(tmpdir(), 'posta-admin-journal-')), path = join(dir, 'journal.sqlite');
  const pending = binding('1', 'g1', 'e1'), barrier = binding('1', 'g2', 'e2');
  let db = new DatabaseSync(path), calls = 0;
  try {
    initializeExperimentalInitialJournal(db);
    const admin = { async provision() { calls++; assert.equal(db.prepare('SELECT count(*) n FROM posta_initial_provision').get().n, 1); throw new Error('response lost'); }, async installInitialBarrier() { calls++; return { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false }; } };
    const journal = createExperimentalInitialProvisionJournal({ db, administrator: admin, pending, barrier });
    await assert.rejects(journal.provision(), /response lost/);
    await assert.rejects(journal.provision(), /unavailable/);
    assert.equal(calls, 1);
    db.close();
    db = new DatabaseSync(path);
    const recovered = createExperimentalInitialProvisionJournal({ db, administrator: admin, pending, barrier });
    assert.deepEqual(recovered.inspect(), { recorded: true, clean: false, admission: false, ack: false });
    assert.equal((await recovered.installBarrier()).transport, 'RESPONSE_RECEIVED');
    const altered = createExperimentalInitialProvisionJournal({ db, administrator: admin, pending, barrier: binding('1', 'g3', 'e3') });
    assert.throws(() => altered.inspect(), /unavailable/);
    await assert.rejects(altered.installBarrier(), /unavailable/);
    db.exec('PRAGMA synchronous=OFF');
    assert.throws(() => recovered.inspect(), /unavailable/);
    await assert.rejects(recovered.installBarrier(), /unavailable/);
    assert.equal(calls, 2);
  } finally { if (db.isOpen) db.close(); rmSync(dir, { recursive: true, force: true }); if (prior === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prior; }
});

test('initial journal rejects memory databases and production contexts', () => {
  const prior = process.env.NODE_ENV;
  const db = new DatabaseSync(':memory:');
  try {
    process.env.NODE_ENV = 'test';
    assert.throws(() => initializeExperimentalInitialJournal(db), /unavailable/);
    process.env.NODE_ENV = 'production';
    assert.throws(() => initializeExperimentalInitialJournal(db), /unavailable/);
  } finally { db.close(); if (prior === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prior; }
});

test('DynamoDB Local initial barrier and delayed provision exclude each other', { skip: process.env.POSTA_DYNAMO_LOCAL_ADMIN_TEST !== '1' }, async () => {
  const client = new DynamoDBClient({ endpoint: 'http://127.0.0.1:18000', region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1 });
  const pending = binding('1', 'g1', 'e1'), barrier = binding('1', 'g2', 'e2');
  const create = () => client.send(new CreateTableCommand({ TableName: table.tableName, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }] }));
  try {
    await create();
    await client.send(new TransactWriteItemsCommand(buildFreshnessRootInitialBarrier(pending, barrier)));
    await assert.rejects(client.send(new TransactWriteItemsCommand(buildFreshnessRootInitialProvision(pending))), e => e.name === 'TransactionCanceledException');
    let snapshot = await client.send(new TransactGetItemsCommand(buildFreshnessRootInitialBarrierObservation(pending, barrier)));
    assert.equal(parseFreshnessRootInitialBarrierObservation(pending, barrier, snapshot).status, 'BARRIER_VISIBLE');
    await client.send(new DeleteTableCommand({ TableName: table.tableName }));
    await create();
    await client.send(new TransactWriteItemsCommand(buildFreshnessRootInitialProvision(pending)));
    await assert.rejects(client.send(new TransactWriteItemsCommand(buildFreshnessRootInitialBarrier(pending, barrier))), e => e.name === 'TransactionCanceledException');
    snapshot = await client.send(new TransactGetItemsCommand(buildFreshnessRootInitialBarrierObservation(pending, barrier)));
    assert.equal(parseFreshnessRootInitialBarrierObservation(pending, barrier, snapshot).status, 'PENDING_VISIBLE');
  } finally { await client.send(new DeleteTableCommand({ TableName: table.tableName })); client.destroy(); }
});

test('DynamoDB Local committed provision remains identifiable after journal reopen', { skip: process.env.POSTA_DYNAMO_LOCAL_ADMIN_TEST !== '1' }, async () => {
  const prior = process.env.NODE_ENV; process.env.NODE_ENV = 'test';
  const client = new DynamoDBClient({ endpoint: 'http://127.0.0.1:18000', region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1 });
  const dir = mkdtempSync(join(tmpdir(), 'posta-admin-local-')), path = join(dir, 'journal.sqlite');
  const pending = binding('1', 'g1', 'e1'), barrier = binding('1', 'g2', 'e2');
  let db = new DatabaseSync(path), created = false;
  try {
    await client.send(new CreateTableCommand({ TableName: table.tableName, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }] }));
    created = true;
    initializeExperimentalInitialJournal(db);
    const admin = { async provision(value) { await client.send(new TransactWriteItemsCommand(buildFreshnessRootInitialProvision(value))); throw new Error('synthetic lost response'); }, async installInitialBarrier(a, b) { await client.send(new TransactWriteItemsCommand(buildFreshnessRootInitialBarrier(a, b))); } };
    const first = createExperimentalInitialProvisionJournal({ db, administrator: admin, pending, barrier });
    await assert.rejects(first.provision(), /synthetic lost response/);
    db.close(); db = new DatabaseSync(path);
    const recovered = createExperimentalInitialProvisionJournal({ db, administrator: admin, pending, barrier });
    assert.equal(recovered.inspect().recorded, true);
    await assert.rejects(recovered.installBarrier(), e => e.name === 'TransactionCanceledException');
    const snapshot = await client.send(new TransactGetItemsCommand(buildFreshnessRootInitialBarrierObservation(pending, barrier)));
    assert.equal(parseFreshnessRootInitialBarrierObservation(pending, barrier, snapshot).status, 'PENDING_VISIBLE');
  } finally { if (db.isOpen) db.close(); if (created) await client.send(new DeleteTableCommand({ TableName: table.tableName })); client.destroy(); rmSync(dir, { recursive: true, force: true }); if (prior === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prior; }
});

test('DynamoDB Local journal survives process death after remote commit', { skip: process.env.POSTA_DYNAMO_LOCAL_ADMIN_TEST !== '1', timeout: 15000 }, async () => {
  const prior = process.env.NODE_ENV; process.env.NODE_ENV = 'test';
  const client = new DynamoDBClient({ endpoint: 'http://127.0.0.1:18000', region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1 });
  const dir = mkdtempSync(join(tmpdir(), 'posta-admin-crash-'));
  let child, db, created = false;
  try {
    await client.send(new CreateTableCommand({ TableName: table.tableName, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }] }));
    created = true;
    child = spawn(process.execPath, ['tests/helpers/initial-admin-journal-crash.mjs', dir], { env: { ...process.env, NODE_ENV: 'test', POSTA_DYNAMO_LOCAL_ADMIN_TEST: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const childExit = once(child, 'exit');
    const signal = await Promise.race([once(child.stdout, 'data').then(([data]) => data.toString()), childExit.then(() => { throw new Error('fixture exited prematurely'); }), new Promise((_, reject) => setTimeout(() => reject(new Error('fixture timed out')), 8000).unref())]);
    assert.equal(signal, 'remote-committed\n');
    child.kill('SIGKILL');
    const [, killedBy] = await childExit;
    assert.equal(killedBy, 'SIGKILL');
    const saved = JSON.parse(readFileSync(join(dir, 'synthetic-bindings.json'), 'utf8'));
    const restore = value => verifyFreshnessAdminBinding(Buffer.from(JSON.stringify(value.bundle)), value.pins);
    const pending = restore(saved.pending), barrier = restore(saved.barrier);
    db = new DatabaseSync(join(dir, 'journal.sqlite'));
    let provisionCalls = 0;
    const admin = { async provision() { provisionCalls++; }, async installInitialBarrier(a, b) { await client.send(new TransactWriteItemsCommand(buildFreshnessRootInitialBarrier(a, b))); } };
    const recovery = createExperimentalInitialProvisionJournal({ db, administrator: admin, pending, barrier });
    assert.equal(recovery.inspect().recorded, true);
    await assert.rejects(recovery.provision(), /unavailable/);
    assert.equal(provisionCalls, 0);
    await assert.rejects(recovery.installBarrier(), e => e.name === 'TransactionCanceledException');
    const snapshot = await client.send(new TransactGetItemsCommand(buildFreshnessRootInitialBarrierObservation(pending, barrier)));
    assert.equal(parseFreshnessRootInitialBarrierObservation(pending, barrier, snapshot).status, 'PENDING_VISIBLE');
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
    if (db?.isOpen) db.close();
    if (created) await client.send(new DeleteTableCommand({ TableName: table.tableName }));
    client.destroy(); rmSync(dir, { recursive: true, force: true });
    if (prior === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prior;
  }
});

test('recovery observation distinguishes either winner and never authorizes admission', () => {
  const first = binding('1', 'g1', 'e1'), pending = binding('2', 'g2', 'e2'), barrier = binding('2', 'g3', 'e3');
  const old = buildFreshnessRootInitialProvision(first).TransactItems.map(x => x.Put.Item);
  const advance = buildFreshnessRootAdvance(first, pending).TransactItems;
  const recovery = buildFreshnessRootRecoveryBarrier(first, pending, barrier).TransactItems;
  const response = items => ({ $metadata: { httpStatusCode: 200 }, Responses: items.map(Item => Item ? { Item } : {}) });
  const retired = { ...old[0], phase: { S: 'RETIRED' } };
  const before = [retired, ...old.slice(1), undefined, undefined, undefined, undefined, undefined];
  assert.equal(parseFreshnessRootRecoveryObservation(first, pending, barrier, response(before)).status, 'PREVIOUS_VISIBLE');
  const won = [recovery[0].Put.Item, ...old.slice(1), recovery[7].Put.Item, recovery[8].Put.Item, recovery[4].Put.Item, recovery[5].Put.Item, recovery[6].Put.Item];
  assert.deepEqual(parseFreshnessRootRecoveryObservation(first, pending, barrier, response(won)), { status: 'BARRIER_VISIBLE', phase: 'CLOSED', clean: false, admission: false, ack: false });
  const pendingWon = [advance[0].Put.Item, ...old.slice(1), advance[4].Put.Item, advance[5].Put.Item, undefined, undefined, advance[6].Put.Item];
  assert.equal(parseFreshnessRootRecoveryObservation(first, pending, barrier, response(pendingWon)).status, 'PENDING_VISIBLE');
  const damaged = [...won]; damaged[5] = undefined;
  assert.equal(parseFreshnessRootRecoveryObservation(first, pending, barrier, response(damaged)).status, 'DIVERGED');
  const altered = [...won]; altered[4] = { ...altered[4], state: { S: 'REJECTED', N: '0' } };
  assert.equal(parseFreshnessRootRecoveryObservation(first, pending, barrier, response(altered)).status, 'DIVERGED');
  assert.throws(() => buildFreshnessRootRecoveryBarrier(first, pending, pending), /unavailable/);
  assert.throws(() => parseFreshnessRootRecoveryObservation(first, pending, barrier, { $metadata: { httpStatusCode: 200 }, Responses: [] }), /unavailable/);
  assert.throws(() => parseFreshnessRootRecoveryObservation(first, pending, barrier, { $metadata: { httpStatusCode: 200 }, Responses: Array(9) }), /unavailable/);
});

test('timed-out administrative write stays uncertain and closing waits for the underlying request', async () => {
  const first = binding('1', 'g1', 'e1'), next = binding('2', 'g2', 'e2');
  let release, writes = 0;
  const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
    if (command instanceof DescribeTableCommand) return { $metadata: { httpStatusCode: 200 }, Table: { TableName: table.tableName, TableId: table.tableId, TableArn: `arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
    assert.ok(command instanceof TransactWriteItemsCommand); writes++;
    return new Promise(resolve => { release = resolve; });
  } };
  const admin = createExperimentalFreshnessRootAdministrator({ client, anchor: table, timeoutMs: 30 });
  const operation = admin.advance(first, next);
  while (!release) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await operation, { transport: 'UNKNOWN', clean: false, admission: false, ack: false });
  assert.equal(admin.status().uncertain, true);
  assert.equal(admin.status().pending, 1);
  await assert.rejects(admin.retire(first), /unavailable/);
  let completed = false;
  const close = admin.closeAndWait().then(result => { completed = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false);
  release({ $metadata: { httpStatusCode: 200 } });
  assert.equal((await close).uncertain, true);
  assert.equal(writes, 1);
});

test('observing a visible result never clears client uncertainty', async () => {
  const first = binding('1', 'g1', 'e1'), next = binding('2', 'g2', 'e2'), barrier = binding('2', 'g3', 'e3');
  const old = buildFreshnessRootInitialProvision(first).TransactItems.map(x => x.Put.Item);
  const advanced = buildFreshnessRootAdvance(first, next).TransactItems;
  const rows = [advanced[0].Put.Item, ...old.slice(1), advanced[4].Put.Item, advanced[5].Put.Item, undefined, undefined, advanced[6].Put.Item];
  const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
    if (command instanceof DescribeTableCommand) return { $metadata: { httpStatusCode: 200 }, Table: { TableName: table.tableName, TableId: table.tableId, TableArn: `arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
    if (command instanceof TransactWriteItemsCommand) throw new Error('response lost');
    assert.ok(command instanceof TransactGetItemsCommand);
    const result = command.input.TransactItems.length === 4 ? [advanced[0].Put.Item, advanced[4].Put.Item, advanced[5].Put.Item, advanced[6].Put.Item] :
      command.input.TransactItems.length === 7 ? [advanced[0].Put.Item, ...old.slice(1), advanced[4].Put.Item, advanced[5].Put.Item, advanced[6].Put.Item] : rows;
    return { $metadata: { httpStatusCode: 200 }, Responses: result.map(Item => Item ? { Item } : {}) };
  } };
  const admin = createExperimentalFreshnessRootAdministrator({ client, anchor: table, timeoutMs: 500 });
  assert.equal((await admin.advance(first, next)).transport, 'UNKNOWN');
  assert.deepEqual(await admin.observeAdvance(first, next), { transport: 'RESPONSE_RECEIVED', status: 'NEXT_VISIBLE', phase: 'CLOSED', clean: false, admission: false, ack: false });
  assert.deepEqual(await admin.observeRecovery(first, next, barrier), { transport: 'RESPONSE_RECEIVED', status: 'PENDING_VISIBLE', phase: 'CLOSED', clean: false, admission: false, ack: false });
  assert.deepEqual(await admin.observe(next), { transport: 'RESPONSE_RECEIVED', status: 'BINDING_VISIBLE', phase: 'CLOSED', clean: false, admission: false, ack: false });
  assert.equal(admin.status().uncertain, true);
  await assert.rejects(admin.retire(next), /unavailable/);
  await admin.closeAndWait();
});

test('DynamoDB Local recovery barrier excludes a delayed advance', { skip: process.env.POSTA_DYNAMO_LOCAL_ADMIN_TEST !== '1' }, async () => {
  const client = new DynamoDBClient({ endpoint: 'http://127.0.0.1:18000', region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1 });
  const first = binding('1', 'g1', 'e1'), pending = binding('2', 'g2', 'e2'), barrier = binding('2', 'g3', 'e3');
  try {
    await client.send(new CreateTableCommand({ TableName: table.tableName, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }] }));
    await client.send(new TransactWriteItemsCommand(buildFreshnessRootInitialProvision(first)));
    await client.send(new TransactWriteItemsCommand(buildFreshnessRootRetire(first)));
    const delayed = new TransactWriteItemsCommand(buildFreshnessRootAdvance(first, pending));
    await client.send(new TransactWriteItemsCommand(buildFreshnessRootRecoveryBarrier(first, pending, barrier)));
    await assert.rejects(client.send(delayed), e => e.name === 'TransactionCanceledException');
    const snapshot = await client.send(new TransactGetItemsCommand(buildFreshnessRootRecoveryObservation(first, pending, barrier)));
    assert.deepEqual(parseFreshnessRootRecoveryObservation(first, pending, barrier, snapshot), { status: 'BARRIER_VISIBLE', phase: 'CLOSED', clean: false, admission: false, ack: false });
  } finally { await client.send(new DeleteTableCommand({ TableName: table.tableName })); client.destroy(); }
});

test('DynamoDB Local retires the binding before rejecting a delayed reservation', { skip: process.env.POSTA_DYNAMO_LOCAL_ADMIN_TEST !== '1' }, async () => {
  const client = new DynamoDBClient({ endpoint: 'http://127.0.0.1:18000', region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1 });
  const first = binding('1', 'g1', 'e1'), next = binding('2', 'g2', 'e2');
  const identity = { table: table.tableName, installationId: 'i', storeId: 's', generationId: 'g1', epochId: 'e1' };
  const genesis = { position: '0', version: '0', commitment: 'b'.repeat(64) };
  try {
    await client.send(new CreateTableCommand({ TableName: table.tableName, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }] }));
    await client.send(new TransactWriteItemsCommand(buildFreshnessRootInitialProvision(first)));
    const initialView = await client.send(new TransactGetItemsCommand(buildFreshnessRootObservation(first)));
    assert.equal(parseFreshnessRootObservation(first, initialView).phase, 'CLOSED');
    await assert.rejects(client.send(new TransactWriteItemsCommand(buildFreshnessRootAdvance(first, next))), e => e.name === 'TransactionCanceledException');
    await client.send(new TransactWriteItemsCommand(buildFreshnessRootRetire(first)));
    const retiredView = await client.send(new TransactGetItemsCommand(buildFreshnessRootObservation(first)));
    assert.equal(parseFreshnessRootObservation(first, retiredView).phase, 'RETIRED');
    await client.send(new PutItemCommand({ TableName: table.tableName, Item: dynamoFixture(genesis).read('STATE') }));
    const guard = createExperimentalFreshnessBindingGuard({ identity, rootVersion: '1', bindingDigest: first.digest });
    const delayed = guard.wrap(new TransactWriteItemsCommand(buildFreshnessReservation({ ...identity, operationId: 'op', operationType: 'nonce', expectedVersion: '0', previousPosition: '0', previousCommitment: genesis.commitment })));
    await assert.rejects(client.send(delayed.command), e => e.name === 'TransactionCanceledException');
    await client.send(new TransactWriteItemsCommand(buildFreshnessRootAdvance(first, next)));
    await assert.rejects(client.send(new TransactWriteItemsCommand(buildFreshnessRootAdvance(first, next))), e => e.name === 'TransactionCanceledException');
    await assert.rejects(client.send(new TransactWriteItemsCommand(buildFreshnessRootInitialProvision(first))), e => e.name === 'TransactionCanceledException');
  } finally { await client.send(new DeleteTableCommand({ TableName: table.tableName })); client.destroy(); }
});
