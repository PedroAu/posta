import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chmodSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/async-commit-executor.mjs';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { privateIntakeFixture } from './helpers/private-intake-fixture.mjs';
import { createExperimentalOwnedCoordinator, drainExperimentalOwnedResources } from '../server/intake/experimental-owned-coordinator.mjs';
process.env.NODE_ENV = 'test';
import { snsStringToSign } from '../server/ses-events.mjs';
import { TokenNotInIndex } from '../server/intake/token-reference-snapshot.mjs';
import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';
import { createExperimentalSyntheticSqsTransport } from '../server/intake/owned-sqs-receiver.mjs';

const confirmation = { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false };
const mediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => confirmation]));
const options = fixture => ({ spoolOptions: fixture.spoolOptions, withGlobalLock: fixture.withGlobalLock,
  resolveToken: () => ({ deliveryId: 'x', reference: Buffer.from('x') }), verifySns: async () => {},
  policy: { allowCurrent: true, allowHistorical: false }, batchSize: 2,
  topicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', region: 'us-east-2',
  receive: async () => ({ Messages: [] }), closeReceiveAndWait: async () => ({ closed: true, uncertain: false, clean: false, deletePermitted: false }),
  mediator, onFailure() {}, idleDelayMs: 10000, maxRecoveryPasses: 2,
  mainExecutorOptions: { authority: { async reserve() {}, async confirm() {}, async observe() {} }, assertFence: () => true,
    installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 9),
    genesis: { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: 'b'.repeat(64) }, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, resourceKind: 'main', requireScopedGuard: true } });

test('owned root opens private main database and completes shutdown', async () => {
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'owned-main.sqlite');
  new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
  let root;
  try {
    await f.coordinator.close();
    let polled;
    const seenPoll = new Promise(resolve => { polled = resolve; });
    root = await createExperimentalOwnedCoordinator({ ...options(f), mainPath, receive: async () => { polled(); return { Messages: [] }; } });
    await root.start(); await seenPoll; await new Promise(resolve => setImmediate(resolve));
    assert.equal(root.status().ownedDatabaseClosed, false);
    assert.equal(root.status().shutdownDisposition, 'running');
    assert.equal((await root.stop()).stopped, true);
    assert.equal(root.status().ownedDatabaseClosed, true);
    assert.equal(root.status().shutdownDisposition, 'drained');
    assert.throws(() => root.submitUnsubscribe('x'), /unavailable/);
    const reopened = new DatabaseSync(mainPath); reopened.close();
  } finally { await root?.stop(); await f.close(); }
});

test('owned root refuses missing or non-private main database', async () => {
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'missing-main.sqlite');
  try {
    await assert.rejects(createExperimentalOwnedCoordinator({ ...options(f), mainPath }));
    assert.equal(existsSync(mainPath), false);
    assert.throws(() => new DatabaseSync(`${pathToFileURL(mainPath).href}?mode=rw`));
    assert.equal(existsSync(mainPath), false);
    new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o644);
    await assert.rejects(createExperimentalOwnedCoordinator({ ...options(f), mainPath }), /unavailable/);
  } finally { await f.close(); }
});

test('owner rejects an unsafe environment returned by fence before inspecting database', async () => {
  for (const change of ['production', 'lambda']) {
    const f = privateIntakeFixture({ ordered: true });
    const mainPath = join(f.spoolPath, '..', 'guard-transition.sqlite');
    new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
    const config = options(f);
    config.mainExecutorOptions.assertFence = () => {
      if (change === 'production') process.env.NODE_ENV = 'production';
      else process.env.AWS_LAMBDA_FUNCTION_NAME = 'synthetic';
      unlinkSync(mainPath);
      return true;
    };
    try {
      await assert.rejects(createExperimentalOwnedCoordinator({ ...config, mainPath }), error => error.message === 'owned coordinator unavailable');
      assert.equal(existsSync(mainPath), false);
    } finally {
      process.env.NODE_ENV = 'test'; delete process.env.AWS_LAMBDA_FUNCTION_NAME;
      await f.close();
    }
  }
});

test('owned coordinator connects its inspected SQS receiver to a loopback SDK', { timeout: 15000 }, async () => {
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'owned-sqs-main.sqlite');
  new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
  const anchor = { account: '123456789012', region: 'us-east-2', name: 'synthetic-queue', createdTimestamp: '1700000000', retentionSeconds: '3600', kmsKeyArn: 'arn:aws:kms:us-east-2:123456789012:key/11111111-2222-3333-4444-555555555555' };
  const actions = [];
  let observed;
  const inspected = new Promise(resolve => { observed = resolve; });
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* Consume the synthetic request. */ }
    const action = request.headers['x-amz-target'];
    actions.push(action);
    response.setHeader('content-type', 'application/x-amz-json-1.0');
    if (action === 'AmazonSQS.GetQueueAttributes') response.end(JSON.stringify({ Attributes: {
      QueueArn: `arn:aws:sqs:${anchor.region}:${anchor.account}:${anchor.name}`, CreatedTimestamp: anchor.createdTimestamp,
      MessageRetentionPeriod: anchor.retentionSeconds, KmsMasterKeyId: anchor.kmsKeyArn } }));
    else if (action === 'AmazonSQS.ReceiveMessage') response.end(JSON.stringify({ Messages: [] }));
    else { response.statusCode = 500; response.end('{}'); }
    if (actions.length === 3) observed();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const client = new SQSClient({ region: anchor.region, endpoint: `http://127.0.0.1:${server.address().port}`, useQueueUrlAsEndpoint: false,
    credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy });
  const { receive: _receive, closeReceiveAndWait: _close, ...base } = options(f);
  let root;
  try {
    await f.coordinator.close();
    const connection = { client, anchor, timeoutMs: 1000 };
    await assert.rejects(createExperimentalOwnedCoordinator({ ...base, mainPath, sqsConnection: connection, receive: async () => ({}) }), /unavailable/);
    await assert.rejects(createExperimentalOwnedCoordinator({ ...base, mainPath, sqsConnection: { ...connection, anchor: { ...anchor, account: '999999999999' } } }), /unavailable/);
    assert.equal(actions.length, 0);
    root = await createExperimentalOwnedCoordinator({ ...base, mainPath, sqsConnection: connection });
    await root.start(); await inspected;
    assert.deepEqual(actions.slice(0, 3), ['AmazonSQS.GetQueueAttributes', 'AmazonSQS.ReceiveMessage', 'AmazonSQS.GetQueueAttributes']);
    assert.equal(root.status().ack, false);
    await root.stop();
    assert.equal(actions.some(action => /DeleteMessage/.test(action)), false);
  } finally {
    await root?.stop(); client.destroy();
    await new Promise(resolve => server.close(resolve));
    await f.close();
  }
});

test('owned inspected receiver does not read a queue with changed identity', async () => {
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'owned-sqs-mismatch.sqlite');
  new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
  const anchor = { account: '123456789012', region: 'us-east-2', name: 'synthetic-queue', createdTimestamp: '1700000000', retentionSeconds: '3600', kmsKeyArn: 'arn:aws:kms:us-east-2:123456789012:key/11111111-2222-3333-4444-555555555555' };
  let root, failures = 0, notified, sends = 0;
  const failed = new Promise(resolve => { notified = resolve; });
  const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
    sends++; assert.ok(command instanceof GetQueueAttributesCommand);
    return { $metadata: { httpStatusCode: 200 }, Attributes: { QueueArn: 'arn:aws:sqs:us-east-2:123456789012:other' } };
  } };
  const { receive: _receive, closeReceiveAndWait: _close, ...base } = options(f);
  try {
    await f.coordinator.close();
    root = await createExperimentalOwnedCoordinator({ ...base, mainPath, sqsConnection: { client, anchor, timeoutMs: 1000 }, onFailure() { failures++; notified(); } });
    await root.start(); await failed;
    assert.equal(sends, 1); assert.equal(failures, 1);
    assert.equal(root.status().uncertain, true);
    assert.equal((await root.stop()).uncertain, true);
  } finally { await root?.stop(); await f.close(); }
});

test('owned inspected receiver waits for noncooperative SDK work on shutdown', async () => {
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'owned-sqs-pending.sqlite');
  new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
  const anchor = { account: '123456789012', region: 'us-east-2', name: 'synthetic-queue', createdTimestamp: '1700000000', retentionSeconds: '3600', kmsKeyArn: 'arn:aws:kms:us-east-2:123456789012:key/11111111-2222-3333-4444-555555555555' };
  let root, enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
    if (command instanceof GetQueueAttributesCommand) return { $metadata: { httpStatusCode: 200 }, Attributes: { QueueArn: `arn:aws:sqs:${anchor.region}:${anchor.account}:${anchor.name}`, CreatedTimestamp: anchor.createdTimestamp, MessageRetentionPeriod: anchor.retentionSeconds, KmsMasterKeyId: anchor.kmsKeyArn } };
    enter(); return new Promise(resolve => { release = resolve; });
  } };
  const { receive: _receive, closeReceiveAndWait: _close, ...base } = options(f);
  try {
    await f.coordinator.close();
    root = await createExperimentalOwnedCoordinator({ ...base, mainPath, sqsConnection: { client, anchor, timeoutMs: 1000 } });
    await root.start(); await entered;
    let stopped = false;
    const shutdown = root.stop().then(result => { stopped = true; return result; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    release({ $metadata: { httpStatusCode: 200 }, Messages: [{ Body: 'synthetic-late' }] });
    assert.equal((await shutdown).uncertain, true);
    assert.equal(root.status().ownedDatabaseClosed, false);
  } finally { release?.({ $metadata: { httpStatusCode: 200 }, Messages: [] }); await root?.stop(); await f.close(); }
});

test('injected mediator is rejected outside the test process and on Lambda', async () => {
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'must-not-open.sqlite');
  const oldMode = process.env.NODE_ENV, oldLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
  try {
    process.env.NODE_ENV = 'development';
    await assert.rejects(createExperimentalOwnedCoordinator({ ...options(f), mainPath }), /unavailable/);
    process.env.NODE_ENV = 'test'; process.env.AWS_LAMBDA_FUNCTION_NAME = 'synthetic';
    await assert.rejects(createExperimentalOwnedCoordinator({ ...options(f), mainPath }), /unavailable/);
    assert.equal(existsSync(mainPath), false);
  } finally {
    if (oldMode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldMode;
    if (oldLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME; else process.env.AWS_LAMBDA_FUNCTION_NAME = oldLambda;
    await f.close();
  }
});

test('mode change during an injected receive stops mediation without a completion', async () => {
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'mode-transition.sqlite');
  new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
  let root, enter, release, notify, calls = [];
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const failed = new Promise(resolve => { notify = resolve; });
  const guardedMediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => { calls.push(name); return confirmation; }]));
  try {
    await f.coordinator.close();
    root = await createExperimentalOwnedCoordinator({ ...options(f), mainPath, mediator: guardedMediator,
      receive: async () => { enter(); await gate; return { Messages: [] }; }, onFailure: notify });
    await root.start(); await entered;
    const completions = calls.filter(name => name === 'dlqComplete').length;
    process.env.NODE_ENV = 'development'; release();
    await failed;
    process.env.NODE_ENV = 'test';
    assert.equal((await root.stop()).uncertain, true);
    assert.equal(calls.filter(name => name === 'dlqComplete').length, completions);
  } finally { process.env.NODE_ENV = 'test'; release(); await root?.stop(); await f.close(); }
});

test('a confirmed unknown unsubscribe token does not stop the queue', async () => {
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'unknown-token-main.sqlite');
  new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
  let root, failures = 0;
  try {
    await f.coordinator.close();
    root = await createExperimentalOwnedCoordinator({ ...options(f), mainPath,
      onFailure() { failures++; },
      resolveToken(token) { if (token === 'missing') throw new TokenNotInIndex(); return { deliveryId: 'x', reference: Buffer.from('x') }; } });
    await root.start();
    const missing = root.submitUnsubscribe('missing');
    const valid = root.submitUnsubscribe('valid');
    await assert.rejects(missing, TokenNotInIndex);
    assert.equal(root.status().state, 'running');
    assert.equal(failures, 0);
    assert.equal((await valid).status, 'persisted');
  } finally { await root?.stop(); await f.close(); }
});

test('a token-miss error from the external lock still seals admissions', async () => {
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'untrusted-miss-main.sqlite');
  new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
  let root, rejectLock = false, failures = 0;
  try {
    await f.coordinator.close();
    root = await createExperimentalOwnedCoordinator({ ...options(f), mainPath,
      withGlobalLock(callback) { if (rejectLock) throw new TokenNotInIndex(); return f.withGlobalLock(callback); },
      onFailure() { failures++; } });
    await root.start();
    rejectLock = true;
    await assert.rejects(root.submitUnsubscribe('x'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(failures, 1);
    assert.equal(root.status().failed, true);
    assert.equal(root.status().uncertain, true);
  } finally { await root?.stop(); await f.close(); }
});

test('shutdown rejects queued ingress and waits for the active lookup', async () => {
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'shutdown-main.sqlite');
  new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
  let root, enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  try {
    await f.coordinator.close();
    root = await createExperimentalOwnedCoordinator({ ...options(f), mainPath,
      async resolveToken() { enter(); await gate; return { deliveryId: 'x', reference: Buffer.from('x') }; } });
    await root.start();
    const first = root.submitUnsubscribe('first'); first.catch(() => {});
    await entered;
    const second = root.submitUnsubscribe('second'); second.catch(() => {});
    let stopped = false;
    const shutdown = root.stop().then(result => { stopped = true; return result; });
    await assert.rejects(second);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    release();
    await assert.rejects(first);
    const result = await shutdown;
    assert.equal(result.stopped, true);
    assert.equal(result.uncertain, true);
    assert.equal(result.ack, false);
  } finally { release(); await root?.stop(); await f.close(); }
});

test('ingress queue overflow seals admissions and does not release active work', async () => {
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'bounded-main.sqlite');
  new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
  let root, enter, release, received, releaseReceive, transportClosing = false, failures = 0;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const receiving = new Promise(resolve => { received = resolve; });
  const receiveGate = new Promise(resolve => { releaseReceive = resolve; });
  try {
    await f.coordinator.close();
    root = await createExperimentalOwnedCoordinator({ ...options(f), mainPath, onFailure() { failures++; },
      async receive() { received(); await receiveGate; return { Messages: [] }; },
      async closeReceiveAndWait() { transportClosing = true; return { closed: true, uncertain: false, clean: false, deletePermitted: false }; },
      async resolveToken() { enter(); await gate; return { deliveryId: 'x', reference: Buffer.from('x') }; } });
    await root.start(); await receiving;
    const first = root.submitUnsubscribe('first'); first.catch(() => {});
    await entered;
    const queued = Array.from({ length: 32 }, (_, index) => root.submitUnsubscribe(`queued-${index}`));
    const results = Promise.allSettled(queued);
    await assert.rejects(root.submitUnsubscribe('overflow'));
    assert.ok((await results).every(result => result.status === 'rejected'));
    assert.throws(() => root.submitUnsubscribe('later'), /unavailable/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(failures, 1);
    assert.equal(root.status().failed, true);
    assert.equal(root.status().uncertain, true);
    assert.equal(root.status().state, 'stopping');
    assert.equal(transportClosing, true);
    releaseReceive();
    let stopped = false;
    const shutdown = root.stop().then(result => { stopped = true; return result; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    release();
    await assert.rejects(first);
    assert.equal((await shutdown).uncertain, true);
  } finally { releaseReceive(); release(); await root?.stop(); await f.close(); }
});

test('shutdown marks SNS verification outside the arbiter as uncertain', async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'certificate-main.sqlite');
  new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
  let root, enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  try {
    await f.coordinator.close();
    root = await createExperimentalOwnedCoordinator({ ...options(f), mainPath,
      async fetchCertificate() { enter(); await gate; throw new Error('offline'); } });
    await root.start();
    const envelope = { Type: 'Notification', Message: '{}', MessageId: 'fixture', Timestamp: '2026-11-05T12:00:00Z',
      TopicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', SignatureVersion: '2', Signature: 'Zg==',
      SigningCertURL: 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem' };
    const first = root.submitSns(envelope); first.catch(() => {});
    await entered;
    let stopped = false;
    const shutdown = root.stop().then(result => { stopped = true; return result; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    assert.equal(root.status().uncertain, true);
    release();
    await assert.rejects(first);
    assert.equal((await shutdown).uncertain, true);
  } finally {
    release(); await root?.stop(); await f.close();
    if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous;
  }
});

test('active SNS watchdog reports failure but waits for an uncooperative fetch', { timeout: 5000 }, async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'watchdog-main.sqlite');
  new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
  let root, enter, release, notify, failureCount = 0;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const failed = new Promise(resolve => { notify = resolve; });
  try {
    await f.coordinator.close();
    root = await createExperimentalOwnedCoordinator({ ...options(f), mainPath, testActiveTimeoutMs: 500,
      onFailure() { failureCount++; notify(); },
      async fetchCertificate() { enter(); await gate; throw new Error('offline'); } });
    await root.start();
    const envelope = { Type: 'Notification', Message: '{}', MessageId: 'fixture', Timestamp: '2026-11-05T12:00:00Z',
      TopicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', SignatureVersion: '2', Signature: 'Zg==',
      SigningCertURL: 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem' };
    const submission = root.submitSns(envelope); submission.catch(() => {});
    await entered;
    await failed;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(failureCount, 1);
    assert.equal(root.status().state, 'stopping');
    assert.equal(root.status().failed, true);
    assert.equal(root.status().uncertain, true);
    assert.equal(root.status().ownedDatabaseClosed, false);
    assert.throws(() => root.submitUnsubscribe('later'), /unavailable/);
    let stopped = false;
    const shutdown = root.stop().then(result => { stopped = true; return result; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    release();
    await assert.rejects(submission);
    const result = await shutdown;
    assert.equal(result.uncertain, true);
    assert.equal(result.ack, false);
    assert.equal(root.status().ownedDatabaseClosed, false);
    assert.equal(failureCount, 1);
  } finally {
    release(); await root?.stop(); await f.close();
    if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous;
  }
});

test('SQS verification watchdog stops intake without abandoning the certificate fetch', { timeout: 5000 }, async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'sqs-watchdog-main.sqlite');
  new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
  let root, enter, release, notify, failures = 0, receives = 0;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const failed = new Promise(resolve => { notify = resolve; });
  const body = JSON.stringify({ Type: 'Notification', Message: '{}', MessageId: 'fixture', Timestamp: '2026-11-05T12:00:00Z',
    TopicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', SignatureVersion: '2', Signature: 'Zg==',
    SigningCertURL: 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem' });
  try {
    await f.coordinator.close();
    root = await createExperimentalOwnedCoordinator({ ...options(f), mainPath, testPollTimeoutMs: 500,
      onFailure() { failures++; notify(); },
      async receive(options) { assert.equal(options.waitTimeSeconds, 0); receives++; return { Messages: [{ Body: body }] }; },
      async fetchCertificate() { enter(); await gate; throw new Error('offline'); } });
    await root.start();
    await entered;
    await failed;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(failures, 1);
    assert.equal(receives, 1);
    assert.equal(root.status().state, 'stopping');
    assert.equal(root.status().uncertain, true);
    assert.equal(root.status().ownedDatabaseClosed, false);
    let stopped = false;
    const shutdown = root.stop().then(result => { stopped = true; return result; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    release();
    const result = await shutdown;
    assert.equal(result.uncertain, true);
    assert.equal(result.ack, false);
    assert.equal(root.status().ownedDatabaseClosed, false);
    assert.equal(failures, 1);
  } finally {
    release(); await root?.stop(); await f.close();
    if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous;
  }
});

for (const scenario of ['before-start', 'during-poll', 'sns-sqs', 'sns-sdk', 'sns-managed', 'sns-conflict', 'shutdown-during-replay']) test(`owned root replays ${scenario} into its private main connection`, { timeout: 15000 }, async () => {
  const previous = process.env.NODE_ENV;
  if (scenario.startsWith('sns-')) process.env.NODE_ENV = 'test';
  const reference = { version: 2, installationId: 'i', tenantId: 't', jobId: 'j', contactId: 'c', email: 'person@example.invalid', subscriptionEpochId: 'epoch', purposeId: 'purpose', consentSnapshot: [{ epochId: 'epoch', purposeId: 'purpose', active: true }] };
  const f = privateIntakeFixture({ ordered: true, resolveToken: token => ({ deliveryId: token, reference: Buffer.from(JSON.stringify(reference)) }) });
  const mainPath = join(f.spoolPath, '..', 'replay-main.sqlite');
  let root, main = new DatabaseSync(mainPath), received, receivedAgain, releaseFirstPoll, enteredLookup, releaseLookup, failureSignal, replayEntered, releaseReplay, queueServer, queueClient, managedTransport, receiveCount = 0;
  const queueActions = [];
  const gotPoll = new Promise(resolve => { received = resolve; });
  const gotSecondPoll = new Promise(resolve => { receivedAgain = resolve; });
  const firstPollGate = new Promise(resolve => { releaseFirstPoll = resolve; });
  const lookupEntered = new Promise(resolve => { enteredLookup = resolve; });
  const lookupGate = new Promise(resolve => { releaseLookup = resolve; });
  const failed = new Promise(resolve => { failureSignal = resolve; });
  const replayStarted = new Promise(resolve => { replayEntered = resolve; });
  const replayGate = new Promise(resolve => { releaseReplay = resolve; });
  try {
    if (scenario === 'before-start') await f.coordinator.submitUnsubscribe('fixture-secret-token');
    if (scenario === 'shutdown-during-replay') {
      await f.coordinator.submitUnsubscribe('first-token');
      await f.coordinator.submitUnsubscribe('second-token');
    }
    await f.coordinator.close();
    main.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,email TEXT,status TEXT,mode TEXT,provider_id TEXT);
      CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER);
      CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,PRIMARY KEY(tenant,email));
      CREATE TABLE intake_subscription_epochs(tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,current INTEGER,PRIMARY KEY(tenant,contact,epoch_id,purpose_id));
      CREATE TABLE intake_replay_effects(installation TEXT,tenant TEXT,epoch_id TEXT,purpose_id TEXT,PRIMARY KEY(installation,tenant,epoch_id,purpose_id));
      CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT,payload_digest BLOB,applied_at TEXT,PRIMARY KEY(installation,intent_id));
      CREATE TABLE job_feedback(job TEXT PRIMARY KEY,status TEXT,created TEXT);
      CREATE TABLE provider_events(id TEXT PRIMARY KEY,provider_id TEXT,type TEXT,created TEXT);
      CREATE TABLE sns_event_identities(topic_arn TEXT,message_id TEXT,digest_version INTEGER,digest BLOB,mapping_digest BLOB,PRIMARY KEY(topic_arn,message_id));
      CREATE TABLE intake_job_consent(job TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,created TEXT);
      CREATE TABLE intake_consent_audit(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,actor TEXT,action TEXT,evidence TEXT,created TEXT);
      INSERT INTO jobs VALUES('j','t','c','person@example.invalid','queued','ses','provider');
      INSERT INTO contacts VALUES('c','t','person@example.invalid','subscribed',1);
      INSERT INTO intake_subscription_epochs VALUES('t','c','epoch','purpose',1);
      INSERT INTO intake_job_consent VALUES('j','t','c','epoch','purpose','fixture');`);
    main.exec(FRESHNESS_JOURNAL_SCHEMA.head); main.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    const identity = { ...f.identity, storeId: 'main' };
    const common = { integrityKey: f.integrityKey, assertFence: () => true, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 };
    main.exec('BEGIN');
    const snapshot = computeMainCommitment({ db: main, ...identity, ...common });
    main.exec('ROLLBACK');
    const genesis = { position: '0', version: '0', commitment: 'b'.repeat(64), snapshot: snapshot.commitment };
    main.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
    main.close(); main = undefined; chmodSync(mainPath, 0o600);
    const state = { state: 'CONFIRMED', version: '0', position: '0', commitment: genesis.commitment };
    const authority = {
      async reserve(r) { if (state.state !== 'CONFIRMED' || state.version !== r.expectedVersion || state.position !== r.previousPosition || state.commitment !== r.previousCommitment) return { transport: 'UNKNOWN' }; Object.assign(state, { state: 'PREPARED', operationId: r.operationId }); return { transport: 'RESPONSE_RECEIVED' }; },
      async confirm(r) { if (state.state !== 'PREPARED' || state.operationId !== r.operationId) return { transport: 'UNKNOWN' }; if (scenario === 'shutdown-during-replay' && r.operationType === 'replay-main') { replayEntered(); await replayGate; } Object.assign(state, { state: 'CONFIRMED', version: (BigInt(r.expectedVersion) + 2n).toString(), position: r.position, commitment: r.nextCommitment }); return { transport: 'RESPONSE_RECEIVED' }; },
      async observe(r) { return { transport: 'RESPONSE_RECEIVED', remoteState: state.state === 'PREPARED' && state.operationId === r.operationId ? 'PREPARED' : state.state === 'CONFIRMED' && state.commitment === r.nextCommitment ? 'CONFIRMED' : 'UNCERTAIN' }; },
    };
    let snsBody, conflictingBody, certificate;
    if (scenario.startsWith('sns-')) {
      certificate = readFileSync(new URL('./fixtures/sns-synthetic-cert/cert.pem', import.meta.url));
      const key = readFileSync(new URL('./fixtures/sns-synthetic-cert/key.pem', import.meta.url));
      const envelope = { Type: 'Notification', Message: JSON.stringify({ eventType: 'Delivery', mail: { messageId: 'provider' }, delivery: { recipients: ['person@example.invalid'] } }),
        MessageId: 'fixture-sqs-delivery', Timestamp: new Date().toISOString(), TopicArn: 'arn:aws:sns:us-east-2:123456789012:fixture',
        SignatureVersion: '2', SigningCertURL: 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem' };
      envelope.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(envelope)), key).toString('base64');
      snsBody = JSON.stringify(envelope);
      if (scenario === 'sns-conflict') {
        envelope.Message = JSON.stringify({ eventType: 'Delivery', mail: { messageId: 'provider' }, delivery: { recipients: ['other@example.invalid'] } });
        envelope.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(envelope)), key).toString('base64');
        conflictingBody = JSON.stringify(envelope);
      }
    }
    let sourceOptions;
    if (scenario === 'sns-sdk') {
      const anchor = { account: '123456789012', region: 'us-east-2', name: 'synthetic-queue', createdTimestamp: '1700000000', retentionSeconds: '3600', kmsKeyArn: 'arn:aws:kms:us-east-2:123456789012:key/11111111-2222-3333-4444-555555555555' };
      queueServer = createServer(async (request, response) => {
        for await (const _chunk of request) { /* Consume the synthetic request. */ }
        const action = request.headers['x-amz-target']; queueActions.push(action);
        response.setHeader('content-type', 'application/x-amz-json-1.0');
        if (action === 'AmazonSQS.GetQueueAttributes') response.end(JSON.stringify({ Attributes: { QueueArn: `arn:aws:sqs:${anchor.region}:${anchor.account}:${anchor.name}`, CreatedTimestamp: anchor.createdTimestamp, MessageRetentionPeriod: anchor.retentionSeconds, KmsMasterKeyId: anchor.kmsKeyArn } }));
        else if (action === 'AmazonSQS.ReceiveMessage') {
          receiveCount++;
          if (receiveCount === 1) received();
          if (receiveCount === 3) receivedAgain();
          const messages = receiveCount <= 2 ? [{ Body: snsBody, MD5OfBody: createHash('md5').update(snsBody).digest('hex'), ReceiptHandle: 'synthetic-handle' }] : [];
          response.end(JSON.stringify({ Messages: messages }));
        } else { response.statusCode = 500; response.end('{}'); }
      });
      queueServer.listen(0, '127.0.0.1'); await once(queueServer, 'listening');
      queueClient = new SQSClient({ region: anchor.region, endpoint: `http://127.0.0.1:${queueServer.address().port}`, useQueueUrlAsEndpoint: false,
        credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy });
      sourceOptions = { sqsConnection: { client: queueClient, anchor, timeoutMs: 1000 } };
    } else if (scenario === 'sns-managed') {
      const anchor = { account: '123456789012', region: 'us-east-2', name: 'synthetic-queue', createdTimestamp: '1700000000', retentionSeconds: '3600', kmsKeyArn: 'arn:aws:kms:us-east-2:123456789012:key/11111111-2222-3333-4444-555555555555' };
      managedTransport = createExperimentalSyntheticSqsTransport({ anchor, bodies: [snsBody, snsBody], holdReceive: false });
      sourceOptions = { sqsManagedConnection: { anchor, timeoutMs: 1000, credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, testRequestHandler: managedTransport.handler } };
    } else sourceOptions = { receive: async () => {
      receiveCount++;
      if (receiveCount === 1) { received(); if (scenario === 'during-poll') await firstPollGate; }
      if (receiveCount === (scenario.startsWith('sns-') ? 3 : 2)) receivedAgain();
      return { Messages: snsBody && receiveCount <= 2 ? [{ Body: receiveCount === 2 && conflictingBody ? conflictingBody : snsBody }] : [] };
    } };
    const { receive: _receive, closeReceiveAndWait: _close, ...base } = options(f);
    root = await createExperimentalOwnedCoordinator({ ...(['sns-sdk', 'sns-managed'].includes(scenario) ? base : options(f)), mainPath, ...sourceOptions,
      ...(certificate ? { fetchCertificate: async () => new Response(certificate) } : {}),
      onFailure() { failureSignal(); },
      resolveToken: async () => { enteredLookup(); await lookupGate; return { deliveryId: 'delivery', reference: Buffer.from(JSON.stringify(reference)) }; },
      mainExecutorOptions: { ...identity, ...common, authority, genesis, resourceKind: 'main', requireScopedGuard: true },
      idleDelayMs: 10, maxRecoveryPasses: 1 });
    if (scenario === 'shutdown-during-replay') {
      const starting = root.start(); starting.catch(() => {});
      await replayStarted;
      const stopping = root.stop();
      releaseReplay();
      await assert.rejects(starting);
      assert.equal((await stopping).uncertain, true);
      assert.equal(receiveCount, 0);
      const read = new DatabaseSync(mainPath, { readOnly: true });
      try { assert.equal(read.prepare('SELECT count(*) n FROM intake_replay_applied').get().n, 1); }
      finally { read.close(); }
      const spoolRead = new DatabaseSync(f.spoolPath, { readOnly: true });
      try { assert.equal(spoolRead.prepare("SELECT count(*) n FROM intake_spool_intents WHERE state='pending'").get().n, 2); }
      finally { spoolRead.close(); }
      return;
    }
    await root.start();
    if (scenario === 'sns-managed') {
      while (managedTransport.status().actions.filter(action => action === 'AmazonSQS.ReceiveMessage').length < 3) await new Promise(resolve => setTimeout(resolve, 10));
    } else await gotPoll;
    if (scenario === 'during-poll') {
      const submission = root.submitUnsubscribe('fixture-secret-token');
      await lookupEntered;
      const concurrentSubmission = root.submitUnsubscribe('fixture-secret-token');
      concurrentSubmission.catch(() => {});
      releaseFirstPoll();
      // Let the empty receive reach replay while the direct unsubscribe still
      // holds the external lock; the local arbiter must queue, not overlap.
      await new Promise(resolve => setImmediate(resolve));
      releaseLookup();
      assert.equal((await submission).status, 'persisted');
      assert.equal((await concurrentSubmission).status, 'duplicate');
      await gotSecondPoll;
    }
    if (['sns-sqs', 'sns-sdk'].includes(scenario)) await gotSecondPoll;
    if (scenario === 'sns-conflict') {
      await failed;
      assert.equal(root.status().failed, true);
      assert.equal(root.status().uncertain, true);
      assert.equal(receiveCount, 2);
    }
    if (scenario === 'sns-sdk') assert.equal(queueActions.some(action => /DeleteMessage/.test(action)), false);
    if (scenario === 'sns-managed') assert.equal(managedTransport.status().actions.some(action => /DeleteMessage/.test(action)), false);
    await root.stop();
    if (scenario === 'sns-managed') assert.equal(managedTransport.status().destroyed, 1);
    const read = new DatabaseSync(mainPath, { readOnly: true });
    try {
      if (scenario.startsWith('sns-')) {
        assert.equal(read.prepare('SELECT status FROM job_feedback').get().status, 'delivered');
        assert.equal(read.prepare('SELECT count(*) n FROM sns_event_identities').get().n, 1);
      } else assert.equal(read.prepare('SELECT status FROM contacts').get().status, 'unsubscribed');
      assert.equal(read.prepare('SELECT count(*) n FROM intake_replay_applied').get().n, 1);
    }
    finally { read.close(); }
    if (scenario === 'sns-conflict') {
      const spoolRead = new DatabaseSync(f.spoolPath, { readOnly: true });
      try { assert.equal(spoolRead.prepare('SELECT count(*) n FROM intake_spool_conflicts').get().n, 1); }
      finally { spoolRead.close(); }
    }
  } finally { releaseReplay(); releaseLookup(); releaseFirstPoll(); await root?.stop(); queueClient?.destroy(); if (queueServer) await new Promise(resolve => queueServer.close(resolve)); main?.close(); await f.close(); if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
});


test('owner starts root drain while session is pending and retains SQLite until session finishes', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE fixture(value INTEGER); INSERT INTO fixture VALUES (1)');
  let release, rootStarted = false, executorClosed = false, settled = false;
  const held = new Promise(resolve => { release = resolve; });
  const root = { stop: async () => { rootStarted = true; return { stopped: true, uncertain: false, clean: false, admission: false, ack: false }; } };
  const sessionPeer = { close: async () => { await held; } };
  try {
    const closing = drainExperimentalOwnedResources({ root, sessionPeer, executor: { close() { executorClosed = true; } }, db }).then(result => { settled = true; return result; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(rootStarted, true);
    assert.equal(settled, false);
    assert.equal(executorClosed, false);
    assert.equal(db.prepare('SELECT value FROM fixture').get().value, 1);
    release();
    const result = await closing;
    assert.equal(result.result.uncertain, false);
    assert.equal(result.databaseClosed, true);
    assert.equal(executorClosed, true);
    assert.equal(db.isOpen, false);
  } finally { if (db.isOpen) db.close(); }
});

test('failed session close still drains root and mediator, retaining SQLite for reconciliation', async () => {
  const db = new DatabaseSync(':memory:');
  let rootStarted = false, mediatorClosed = false, executorClosed = false;
  const root = { stop: async () => { rootStarted = true; return { stopped: true, uncertain: false, clean: false, admission: false, ack: false }; } };
  const ownedMediator = { closeAndWait: async () => { mediatorClosed = true; return { closed: true, uncertain: false, clean: false, admission: false, ack: false }; } };
  try {
    await assert.rejects(drainExperimentalOwnedResources({ root, ownedMediator,
      sessionPeer: { close: async () => { throw new Error('synthetic session failure'); } },
      executor: { close() { executorClosed = true; } }, db }), error => error instanceof AggregateError && error.errors.some(cause => cause.message === 'synthetic session failure'));
    assert.equal(rootStarted, true); assert.equal(mediatorClosed, true); assert.equal(executorClosed, false);
    assert.equal(db.isOpen, true);
    assert.equal(db.prepare('SELECT 1 AS n').get().n, 1);
  } finally { if (db.isOpen) db.close(); }
});

test('owner retains resources for malformed or uncertain drain evidence', async () => {
  const rootResult = { stopped: true, uncertain: false, clean: false, admission: false, ack: false };
  const clearMediator = { closed: true, uncertain: false, clean: false, admission: false, ack: false };
  for (const [rootValue, mediatorValue, rejects] of [
    [null, clearMediator, true], [rootResult, { ...clearMediator, admission: true }, true],
    [rootResult, { ...clearMediator, uncertain: true }, false],
    [{ ...rootResult, uncertain: true }, clearMediator, false],
  ]) {
    const db = new DatabaseSync(':memory:');
    let executorClosed = false, mediatorClosed = false;
    try {
      const task = drainExperimentalOwnedResources({ root: { stop: async () => rootValue },
        ownedMediator: { closeAndWait: async () => { mediatorClosed = true; return mediatorValue; } }, executor: { close() { executorClosed = true; } }, db });
      if (rejects) await assert.rejects(task, /shutdown unavailable/);
      else { const outcome = await task; assert.equal(outcome.result.uncertain, true); assert.equal(outcome.databaseClosed, false); }
      if (rootValue === null || rootValue?.uncertain) assert.equal(mediatorClosed, false);
      assert.equal(db.isOpen, true); assert.equal(executorClosed, false);
    } finally { if (db.isOpen) db.close(); }
  }
});

test('owner waits for both owned mediators and preserves SQLite after one fails', async () => {
  const db = new DatabaseSync(':memory:');
  let release, mainStarted = false, executorClosed = false, settled = false;
  const held = new Promise(resolve => { release = resolve; });
  try {
    const closing = drainExperimentalOwnedResources({
      root: { stop: async () => ({ stopped: true, uncertain: false, clean: false, admission: false, ack: false }) },
      ownedMediator: { closeAndWait: async () => { throw new Error('synthetic DLQ close failure'); } },
      ownedMainMediator: { closeAndWait: async () => { mainStarted = true; await held; return { closed: true, uncertain: false, clean: false, admission: false, ack: false }; } },
      executor: { close() { executorClosed = true; } }, db,
    });
    const observed = closing.then(() => { settled = true; }, () => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(mainStarted, true); assert.equal(settled, false); assert.equal(db.isOpen, true);
    release(); await assert.rejects(closing, /shutdown unavailable/); await observed;
    assert.equal(executorClosed, false); assert.equal(db.isOpen, true);
  } finally { release(); if (db.isOpen) db.close(); }
});

test('owner retains mediator and database when root stop fails', async () => {
  const db = new DatabaseSync(':memory:');
  let mediatorClosed = false, executorClosed = false;
  try {
    await assert.rejects(drainExperimentalOwnedResources({
      root: { stop: async () => { throw new Error('synthetic root failure'); } },
      ownedMediator: { closeAndWait: async () => { mediatorClosed = true; throw new Error('must not run'); } },
      executor: { close() { executorClosed = true; } }, db,
    }), error => error instanceof AggregateError && error.errors.some(cause => cause.message === 'synthetic root failure'));
    assert.equal(mediatorClosed, false); assert.equal(executorClosed, false); assert.equal(db.isOpen, true);
  } finally { if (db.isOpen) db.close(); }
});

test('real owner still starts shutdown after mode changes and retains uncertain database', async () => {
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'unsafe-mode-stop.sqlite');
  new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
  let root;
  try {
    await f.coordinator.close();
    root = await createExperimentalOwnedCoordinator({ ...options(f), mainPath });
    await root.start();
    process.env.NODE_ENV = 'development';
    const result = await root.stop();
    assert.equal(result.stopped, true);
    assert.equal(result.uncertain, true);
    assert.equal(root.status().ownedDatabaseClosed, false);
    assert.equal(root.status().shutdownDisposition, 'reconciliation-required');
    process.env.NODE_ENV = 'test';
    assert.equal((await root.stop()).uncertain, true);
    assert.equal(root.status().shutdownDisposition, 'reconciliation-required');
    assert.throws(() => root.submitUnsubscribe('later'), /unavailable/);
  } finally { process.env.NODE_ENV = 'test'; await root?.stop(); await f.close(); }
});

test('mode change during pending shutdown makes outcome uncertain and retains SQLite', async () => {
  const db = new DatabaseSync(':memory:');
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const root = { stop: async () => ({ stopped: true, uncertain: false, clean: false, admission: false, ack: false }) };
  try {
    const closing = drainExperimentalOwnedResources({ root, sessionPeer: { close: async () => waiting }, executor: { close() {} }, db });
    await new Promise(resolve => setImmediate(resolve));
    process.env.NODE_ENV = 'development'; release();
    const outcome = await closing;
    assert.equal(outcome.result.uncertain, true); assert.equal(outcome.databaseClosed, false); assert.equal(db.isOpen, true);
  } finally { process.env.NODE_ENV = 'test'; if (db.isOpen) db.close(); }
});
