import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { DescribeTableCommand, GetItemCommand, PutItemCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';
import { createExperimentalSignedDlqReservation } from '../server/intake/signed-dlq-reservation.mjs';
import { GetQueueAttributesCommand } from '@aws-sdk/client-sqs';
import { createExperimentalInspectedSqsReceiver } from '../server/intake/sqs-inspected-receiver.mjs';
import { createExperimentalSqsDlqPoller } from '../server/intake/sqs-dlq-poller.mjs';

const table = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
const payload = { format: 1, installationId: 'install', storeId: 'dlq', rootVersion: '7', table };
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const bytes = authorityAnchorSigningBytes(payload);
const args = { installationId: 'install', envelope: { payload, signature: sign(null, bytes, privateKey).toString('base64url') }, publicKey, expectedRootVersion: '7', expectedAnchorDigest: createHash('sha256').update(bytes).digest('hex'), timeoutMs: 1000 };
function fixture() {
  let descriptions = 0, writes = 0, mismatchAt = 0, session, loseSessionResponse = false, loseReleaseResponse = false;
  const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
    if (command instanceof DescribeTableCommand) {
      descriptions++;
      return { $metadata: { httpStatusCode: 200 }, Table: { TableName: table.tableName, TableId: descriptions === mismatchAt ? '11111111-1111-1111-1111-111111111111' : table.tableId, TableArn: `arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
    }
    if (command instanceof PutItemCommand) {
      if (session) throw new Error('session already held');
      session = command.input.Item;
      if (loseSessionResponse) throw new Error('session response lost');
      return { $metadata: { httpStatusCode: 200 } };
    }
    if (command instanceof TransactWriteItemsCommand) {
      if (command.input.TransactItems[0]?.ConditionCheck) {
        const release = command.input.TransactItems[2]?.Delete;
        if (!session || release?.ExpressionAttributeValues[':session'].S !== session.session_id.S) throw new Error('session mismatch');
        session = undefined;
        if (loseReleaseResponse) throw new Error('release response lost');
        return { $metadata: { httpStatusCode: 200 } };
      }
      const guard = command.input.TransactItems.at(-1)?.ConditionCheck;
      assert.equal(guard?.Key?.sk?.S, 'SESSION_OWNER');
      if (!session || guard.ExpressionAttributeValues[':session'].S !== session.session_id.S) throw new Error('session mismatch');
      writes++;
      return { $metadata: { httpStatusCode: 200 } };
    }
    assert.ok(command instanceof GetItemCommand);
    return { $metadata: { httpStatusCode: 200 } };
  } };
  return { client, mismatchAt: n => { mismatchAt = n; }, loseSessionResponse: () => { loseSessionResponse = true; }, loseReleaseResponse: () => { loseReleaseResponse = true; }, revokeSession: () => { session = undefined; }, hasSession: () => Boolean(session), counts: () => ({ descriptions, writes }) };
}

test('SQS response after timeout prevents signed session release through the full local shutdown chain', async () => {
  const f = fixture();
  const authority = createExperimentalSignedDlqReservation({ ...args, client: f.client });
  const anchor = { account: table.account, region: table.region, name: 'synthetic-queue', createdTimestamp: '1700000000', retentionSeconds: '3600', kmsKeyArn: `arn:aws:kms:${table.region}:${table.account}:key/11111111-2222-3333-4444-555555555555` };
  let release, receiveStarted, submissions = 0;
  const entered = new Promise(resolve => { receiveStarted = resolve; });
  const sqs = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
    if (command instanceof GetQueueAttributesCommand) return { $metadata: { httpStatusCode: 200 }, Attributes: { QueueArn: `arn:aws:sqs:${anchor.region}:${anchor.account}:${anchor.name}`, CreatedTimestamp: anchor.createdTimestamp, MessageRetentionPeriod: anchor.retentionSeconds, KmsMasterKeyId: anchor.kmsKeyArn } };
    return new Promise(resolve => { release = resolve; receiveStarted(); });
  } };
  const receiver = createExperimentalInspectedSqsReceiver({ client: sqs, anchor, timeoutMs: 25 });
  const raw = createExperimentalSqsDlqPoller({ receive: options => receiver.receive(options), closeReceiveAndWait: () => receiver.closeAndWait(), ingress: { async submitBody() { submissions++; } } });
  const poller = authority.poller(raw);
  const pending = poller.pollOnce();
  // Attach the rejection handler before waiting for receive: under load the
  // timeout can fire before the test resumes after the receive is dispatched.
  const rejected = assert.rejects(pending, /reconciliation/);
  await Promise.race([entered, rejected.then(() => { throw new Error('poll failed before the SQS receive started'); })]);
  await rejected;
  assert.equal(f.hasSession(), true);
  let closed = false;
  const closing = poller.closeAndWait().then(result => { closed = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  await assert.rejects(authority.closeGracefully(), /shutdown unavailable/);
  release({ $metadata: { httpStatusCode: 200 }, Messages: [{ Body: 'synthetic' }] });
  assert.equal((await closing).uncertain, true);
  await assert.rejects(authority.closeGracefully(), /shutdown unavailable/);
  assert.equal(f.hasSession(), true);
  assert.equal(submissions, 0);
});

test('signed anchor and table identity surround every reservation transaction', async () => {
  const f = fixture();
  const authority = createExperimentalSignedDlqReservation({ ...args, client: f.client });
  const poller = authority.poller({ async pollOnce() { return { status: 'empty', clean: false, deletePermitted: false }; } });
  assert.deepEqual(await poller.pollOnce(), { status: 'empty', clean: false, deletePermitted: false });
  assert.deepEqual(f.counts(), { descriptions: 7, writes: 3 });
  authority.close();
});

test('autoridade não libera sessão enquanto o encerramento do leitor aguarda', async () => {
  const f = fixture();
  const authority = createExperimentalSignedDlqReservation({ ...args, client: f.client });
  let release, started;
  const entered = new Promise(resolve => { started = resolve; });
  const poller = authority.poller({
    async pollOnce() { return { status: 'empty', clean: false, deletePermitted: false }; },
    async closeAndWait() { started(); return new Promise(resolve => { release = resolve; }); },
  });
  const closing = poller.closeAndWait();
  await entered;
  await assert.rejects(authority.closeGracefully(), /shutdown unavailable/);
  release({ closed: true, uncertain: false, clean: false, deletePermitted: false });
  assert.deepEqual(await closing, { closed: true, uncertain: false, clean: false, deletePermitted: false });
  assert.deepEqual(await authority.closeGracefully(), { released: false, clean: false, admission: false });
});

test('fechamento incerto ou sem espera impede liberar a sessão assinada', async () => {
  for (const mode of ['uncertain', 'missing']) {
    const f = fixture();
    const authority = createExperimentalSignedDlqReservation({ ...args, client: f.client });
    const source = { async pollOnce() { return { status: 'empty', clean: false, deletePermitted: false }; } };
    if (mode === 'uncertain') source.closeAndWait = async () => ({ closed: true, uncertain: true, clean: false, deletePermitted: false });
    const poller = authority.poller(source);
    if (mode === 'uncertain') assert.equal((await poller.closeAndWait()).uncertain, true);
    else await assert.rejects(poller.closeAndWait(), /reconciliation/);
    await assert.rejects(authority.closeGracefully(), /shutdown unavailable/);
  }
});

test('invalid signature or root prevents any AWS request', () => {
  const f = fixture();
  assert.throws(() => createExperimentalSignedDlqReservation({ ...args, client: f.client, expectedRootVersion: '8' }));
  assert.throws(() => createExperimentalSignedDlqReservation({ ...args, client: f.client, expectedAnchorDigest: 'b'.repeat(64) }));
  assert.deepEqual(f.counts(), { descriptions: 0, writes: 0 });
});

test('table mismatch before or after reservation stops processing and reuse', async () => {
  for (const mismatchAt of [1, 2, 3]) {
    const f = fixture(); f.mismatchAt(mismatchAt);
    let reads = 0;
    const authority = createExperimentalSignedDlqReservation({ ...args, client: f.client });
    const poller = authority.poller({ async pollOnce() { reads++; return { status: 'empty', clean: false, deletePermitted: false }; } });
    await assert.rejects(poller.pollOnce(), /reconciliation/);
    assert.equal(reads, 0);
    assert.equal(f.counts().writes, mismatchAt === 3 ? 1 : 0);
    const inspector = authority.inspector();
    await assert.rejects(inspector.inspect());
    authority.close();
  }
});

test('table mismatch around completion never returns a successful poll', async () => {
  for (const mismatchAt of [4, 5]) {
    const f = fixture(); f.mismatchAt(mismatchAt);
    let reads = 0;
    const authority = createExperimentalSignedDlqReservation({ ...args, client: f.client });
    const poller = authority.poller({ async pollOnce() { reads++; return { status: 'empty', clean: false, deletePermitted: false }; } });
    await assert.rejects(poller.pollOnce(), /reconciliation/);
    assert.equal(reads, 1);
    assert.equal(f.counts().writes, mismatchAt === 4 ? 1 : 2);
    await assert.rejects(poller.pollOnce(), /unavailable/);
    assert.equal(reads, 1);
    authority.close();
  }
});

test('table mismatch around acknowledgment leaves the call uncertain', async () => {
  for (const mismatchAt of [6, 7]) {
    const f = fixture(); f.mismatchAt(mismatchAt);
    let reads = 0;
    const authority = createExperimentalSignedDlqReservation({ ...args, client: f.client });
    const poller = authority.poller({ async pollOnce() { reads++; return { status: 'empty', clean: false, deletePermitted: false }; } });
    await assert.rejects(poller.pollOnce(), /reconciliation/);
    assert.equal(reads, 1);
    assert.equal(f.counts().writes, mismatchAt === 6 ? 2 : 3);
    await assert.rejects(poller.pollOnce(), /unavailable/);
    authority.close();
  }
});

test('a closed or failed session cannot be acquired by a new composition', async () => {
  const f = fixture();
  const first = createExperimentalSignedDlqReservation({ ...args, client: f.client });
  assert.equal((await first.poller({ async pollOnce() { return { status: 'empty', clean: false, deletePermitted: false }; } }).pollOnce()).status, 'empty');
  first.close();
  let reads = 0;
  const reopened = createExperimentalSignedDlqReservation({ ...args, client: f.client });
  await assert.rejects(reopened.poller({ async pollOnce() { reads++; return { status: 'empty', clean: false, deletePermitted: false }; } }).pollOnce(), /reconciliation/);
  assert.equal(reads, 0);
  reopened.close();
});

test('lost session claim response never begins a queue read or permits a replacement', async () => {
  const f = fixture(); f.loseSessionResponse();
  let reads = 0;
  const make = () => createExperimentalSignedDlqReservation({ ...args, client: f.client });
  const operation = authority => authority.poller({ async pollOnce() { reads++; return { status: 'empty', clean: false, deletePermitted: false }; } }).pollOnce();
  const first = make();
  await assert.rejects(operation(first), /reconciliation/);
  first.close();
  const reopened = make();
  await assert.rejects(operation(reopened), /reconciliation/);
  assert.equal(reads, 0);
  assert.equal(f.counts().writes, 0);
  reopened.close();
});

test('revoked session prevents a stale composition from completing its reservation', async () => {
  const f = fixture();
  const authority = createExperimentalSignedDlqReservation({ ...args, client: f.client });
  const poller = authority.poller({ async pollOnce() { f.revokeSession(); return { status: 'empty', clean: false, deletePermitted: false }; } });
  await assert.rejects(poller.pollOnce(), /reconciliation/);
  assert.equal(f.counts().writes, 1);
  await assert.rejects(poller.pollOnce(), /unavailable/);
  authority.close();
});

test('graceful close refuses an active operation and later releases its own session', async () => {
  const f = fixture();
  const authority = createExperimentalSignedDlqReservation({ ...args, client: f.client });
  let started, release;
  const entered = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const poller = authority.poller({ async pollOnce() { started(); await gate; return { status: 'empty', clean: false, deletePermitted: false }; } });
  const pending = poller.pollOnce();
  await entered;
  await assert.rejects(authority.closeGracefully(), /unavailable/);
  release();
  assert.equal((await pending).status, 'empty');
  assert.deepEqual(await authority.closeGracefully(), { released: true, clean: false, admission: false });
  await assert.rejects(poller.pollOnce(), /unavailable/);
  const reopened = createExperimentalSignedDlqReservation({ ...args, client: f.client });
  assert.equal((await reopened.poller({ async pollOnce() { return { status: 'empty', clean: false, deletePermitted: false }; } }).pollOnce()).status, 'empty');
  reopened.close();
});

test('failed session cannot be gracefully released', async () => {
  const f = fixture(); f.loseSessionResponse();
  const authority = createExperimentalSignedDlqReservation({ ...args, client: f.client });
  await assert.rejects(authority.poller({ async pollOnce() { throw new Error('unexpected'); } }).pollOnce());
  await assert.rejects(authority.closeGracefully(), /unavailable/);
  authority.close();
});

test('lost graceful release response remains uncertain and closes the old composition', async () => {
  const f = fixture();
  const authority = createExperimentalSignedDlqReservation({ ...args, client: f.client });
  const poller = authority.poller({ async pollOnce() { return { status: 'empty', clean: false, deletePermitted: false }; } });
  await poller.pollOnce();
  f.loseReleaseResponse();
  await assert.rejects(authority.closeGracefully(), /reconciliation/);
  await assert.rejects(poller.pollOnce(), /unavailable/);
  await assert.rejects(authority.closeGracefully(), /unavailable/);
});
