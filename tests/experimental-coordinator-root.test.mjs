import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateIntakeFixture } from './helpers/private-intake-fixture.mjs';
import { createAsyncCommitExecutor } from '../server/intake/async-commit-executor.mjs';
import { createExperimentalCoordinatorRoot } from '../server/intake/experimental-coordinator-root.mjs';
import { createPrivateOrderedAsyncSpool } from '../server/intake/private-async-spool.mjs';
import { InvalidSnsMessageError, snsStringToSign } from '../server/ses-events.mjs';
process.env.NODE_ENV = 'test';

test('root owns spool, replays before receive and stops before accepting more work', async () => {
  const fixture = privateIntakeFixture({ ordered: true });
  const mainDb = new DatabaseSync(join(fixture.spoolPath, '..', 'root-main.sqlite'));
  const executor = createAsyncCommitExecutor({ db: mainDb, authority: { async reserve() {}, async confirm() {}, async observe() {} }, assertFence: () => true,
    installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 9),
    genesis: { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: 'b'.repeat(64) }, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, resourceKind: 'main', requireScopedGuard: true });
  let root, entered, releaseLookup, lookupEntered;
  const received = new Promise(resolve => { entered = resolve; });
  const lookup = new Promise(resolve => { lookupEntered = resolve; });
  const lookupGate = new Promise(resolve => { releaseLookup = resolve; });
  const calls = [];
  const confirmation = { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false };
  const mediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async input => { calls.push(`${name}:${input?.kind ?? 'claim'}`); return confirmation; }]));
  try {
    await fixture.coordinator.close();
    root = await createExperimentalCoordinatorRoot({ spoolOptions: fixture.spoolOptions, withGlobalLock: fixture.withGlobalLock,
      resolveToken: async () => { lookupEntered(); await lookupGate; return { deliveryId: 'x', reference: Buffer.from('x') }; }, verifySns: async () => {}, mainDb, getMainRunner: () => executor.run,
      policy: { allowCurrent: true, allowHistorical: false }, batchSize: 2,
      topicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', region: 'us-east-2',
      receive: async () => { calls.push('receive'); entered(); return { Messages: [] }; },
      closeReceiveAndWait: async () => ({ closed: true, uncertain: false, clean: false, deletePermitted: false }), mediator,
      onFailure() {}, idleDelayMs: 10000, maxRecoveryPasses: 2 });
    assert.throws(() => root.submitUnsubscribe('x'), /unavailable/);
    await root.start();
    await received;
    assert.ok(calls.indexOf('dlqBegin:recovery') < calls.indexOf('receive'));
    const submission = root.submitUnsubscribe('x');
    await lookup;
    let stopped = false;
    const shutdown = root.stop().then(value => { stopped = true; return value; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    assert.throws(() => root.submitUnsubscribe('x'), /unavailable/);
    const lostResponse = assert.rejects(submission, /unavailable/);
    releaseLookup();
    await lostResponse;
    const result = await shutdown;
    assert.equal(result.stopped, true);
    assert.equal(result.uncertain, true);
    assert.throws(() => root.submitUnsubscribe('x'), /unavailable/);
  } finally { releaseLookup(); await root?.stop(); executor.close(); mainDb.close(); await fixture.close(); }
});

test('root refuses production before using supplied capabilities', async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try { await assert.rejects(createExperimentalCoordinatorRoot({}), /unavailable/); }
  finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
});

test('root refuses an injected certificate transport outside test mode before using it', async () => {
  const previous = process.env.NODE_ENV;
  let fetched = 0;
  process.env.NODE_ENV = 'development';
  try {
    await assert.rejects(createExperimentalCoordinatorRoot({ verifySns: async () => {}, fetchCertificate: async () => { fetched++; } }), /unavailable/);
    assert.equal(fetched, 0);
  } finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
});

test('root refuses a test watchdog override outside test mode', async () => {
  const previous = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'development';
    await assert.rejects(createExperimentalCoordinatorRoot({ verifySns: async () => {}, onFailure() {}, testActiveTimeoutMs: 1 }), /unavailable/);
    await assert.rejects(createExperimentalCoordinatorRoot({ verifySns: async () => {}, onFailure() {}, testPollTimeoutMs: 1 }), /unavailable/);
  } finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
});

test('direct SNS ingress cannot bypass the configured topic and signature verifier', async () => {
  const fixture = privateIntakeFixture({ ordered: true });
  const mainDb = new DatabaseSync(join(fixture.spoolPath, '..', 'verified-root-main.sqlite'));
  const executor = createAsyncCommitExecutor({ db: mainDb, authority: { async reserve() {}, async confirm() {}, async observe() {} }, assertFence: () => true,
    installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 9),
    genesis: { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: 'b'.repeat(64) }, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, resourceKind: 'main', requireScopedGuard: true });
  const confirmation = { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false };
  const mediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => confirmation]));
  const topicArn = 'arn:aws:sns:us-east-2:123456789012:fixture';
  const cert = readFileSync(new URL('./fixtures/sns-synthetic-cert/cert.pem', import.meta.url));
  const key = readFileSync(new URL('./fixtures/sns-synthetic-cert/key.pem', import.meta.url));
  const signed = { Type: 'Notification', Message: JSON.stringify({ eventType: 'Delivery', mail: { messageId: 'synthetic-provider' }, delivery: { recipients: ['recipient@example.invalid'] } }), MessageId: 'synthetic-root-message', Timestamp: new Date().toISOString(), TopicArn: topicArn,
    SignatureVersion: '2', SigningCertURL: 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem' };
  signed.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(signed)), key).toString('base64');
  let root, rejectAdditional = false, additionalCalls = 0, certificateOffline = true, changeContext = false;
  let releaseReceive, notifyReceive;
  const receiveGate = new Promise(resolve => { releaseReceive = resolve; });
  const receiving = new Promise(resolve => { notifyReceive = resolve; });
  const originalLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
  const originalNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'test';
    await fixture.coordinator.close();
    const options = { spoolOptions: fixture.spoolOptions, withGlobalLock: fixture.withGlobalLock,
      resolveToken: () => ({ deliveryId: 'x', reference: Buffer.from('x') }), verifySns: async () => { additionalCalls++; if (rejectAdditional) throw new Error('supplementary verifier unavailable'); }, mainDb, getMainRunner: () => executor.run,
      policy: { allowCurrent: true, allowHistorical: false }, batchSize: 2, topicArn, region: 'us-east-2', fetchCertificate: async () => { if (certificateOffline) throw new Error('certificate offline'); if (changeContext) process.env.AWS_LAMBDA_FUNCTION_NAME = 'fixture'; return new Response(cert); },
      receive: async () => { notifyReceive(); await receiveGate; return { Messages: [] }; }, closeReceiveAndWait: async () => { releaseReceive(); return { closed: true, uncertain: false, clean: false, deletePermitted: false }; },
      mediator, onFailure() {}, idleDelayMs: 10000, maxRecoveryPasses: 2 };
    root = await createExperimentalCoordinatorRoot(options);
    await root.start(); await receiving;
    await assert.rejects(root.submitSns(signed), error => !(error instanceof InvalidSnsMessageError));
    certificateOffline = false;
    changeContext = true;
    await assert.rejects(root.submitSns(signed), /unavailable/);
    if (originalLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME; else process.env.AWS_LAMBDA_FUNCTION_NAME = originalLambda;
    changeContext = false;
    await assert.rejects(root.submitSns({ ...signed, Message: '{"eventType":"Bounce"}' }), InvalidSnsMessageError);
    await assert.rejects(root.submitSns({ ...signed, TopicArn: 'arn:aws:sns:us-east-2:123456789012:other' }), InvalidSnsMessageError);
    assert.equal((await root.submitSns(signed)).status, 'persisted');
    // A cached mismatch is temporary until the next attempt fetches the
    // certificate again and confirms the invalid signature.
    await assert.rejects(root.submitSns({ ...signed, Message: '{"eventType":"Bounce"}' }), error => !(error instanceof InvalidSnsMessageError));
    await assert.rejects(root.submitSns({ ...signed, Message: '{"eventType":"Bounce"}' }), InvalidSnsMessageError);
    rejectAdditional = true;
    await assert.rejects(root.submitSns(signed), /supplementary verifier unavailable/);
    rejectAdditional = false;
    assert.equal((await root.submitSns(signed)).status, 'duplicate');
    process.env.NODE_ENV = 'development';
    assert.throws(() => root.submitSns(signed), /unavailable/);
    process.env.NODE_ENV = 'test';
    await root.stop();
    rejectAdditional = true;
    const callsBeforeReplay = additionalCalls;
    let receives = 0;
    root = await createExperimentalCoordinatorRoot({ ...options, receive: async () => { receives++; return { Messages: [] }; } });
    await assert.rejects(root.start(), /reconciliation/);
    assert.equal(additionalCalls, callsBeforeReplay + 1);
    assert.equal(receives, 0);
    assert.equal((await root.stop()).uncertain, true);
    const inspect = new DatabaseSync(fixture.spoolPath, { readOnly: true });
    try {
      assert.equal(inspect.prepare("SELECT count(*) AS n FROM intake_spool_intents WHERE kind='sns' AND state='pending'").get().n, 1);
      assert.equal(inspect.prepare("SELECT count(*) AS n FROM intake_spool_intents WHERE state='quarantine'").get().n, 0);
    } finally { inspect.close(); }
  } finally { releaseReceive(); if (originalLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME; else process.env.AWS_LAMBDA_FUNCTION_NAME = originalLambda; if (originalNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalNodeEnv; await root?.stop(); executor.close(); mainDb.close(); await fixture.close(); }
});

test('untrusted main runner fails recovery before queue receive or HTTP ingress', async () => {
  const fixture = privateIntakeFixture({ ordered: true });
  const mainDb = new DatabaseSync(join(fixture.spoolPath, '..', 'bad-root-main.sqlite'));
  const confirmation = { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false };
  const mediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => confirmation]));
  let root, receives = 0;
  try {
    await fixture.coordinator.close();
    root = await createExperimentalCoordinatorRoot({ spoolOptions: fixture.spoolOptions, withGlobalLock: fixture.withGlobalLock,
      resolveToken: () => ({ deliveryId: 'x', reference: Buffer.from('x') }), verifySns: async () => {}, mainDb, getMainRunner: () => async () => {},
      policy: { allowCurrent: true, allowHistorical: false }, batchSize: 2,
      topicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', region: 'us-east-2', receive: async () => { receives++; return {}; },
      closeReceiveAndWait: async () => ({ closed: true, uncertain: false, clean: false, deletePermitted: false }), mediator,
      onFailure() {}, idleDelayMs: 10, maxRecoveryPasses: 2 });
    await assert.rejects(root.start(), /reconciliation/);
    assert.equal(receives, 0);
    assert.throws(() => root.submitUnsubscribe('x'), /unavailable/);
    assert.equal((await root.stop()).uncertain, true);
  } finally { await root?.stop(); mainDb.close(); await fixture.close(); }
});

test('failed construction drains transport and closes the owned spool', async () => {
  const fixture = privateIntakeFixture({ ordered: true });
  const mainDb = new DatabaseSync(join(fixture.spoolPath, '..', 'failed-root-main.sqlite'));
  let closed = 0, reopened;
  try {
    await fixture.coordinator.close();
    await assert.rejects(createExperimentalCoordinatorRoot({ spoolOptions: fixture.spoolOptions, withGlobalLock: fixture.withGlobalLock,
      resolveToken: () => { throw new Error('unexpected'); }, verifySns: async () => {}, mainDb, getMainRunner: () => async () => {},
      policy: { allowCurrent: true, allowHistorical: false }, batchSize: 2,
      topicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', region: 'us-east-2', receive: async () => ({}),
      closeReceiveAndWait: async () => { closed++; return { closed: true, uncertain: false, clean: false, deletePermitted: false }; }, mediator: {},
      onFailure() {}, idleDelayMs: 10, maxRecoveryPasses: 2 }), /unavailable/);
    assert.equal(closed, 1);
    reopened = createPrivateOrderedAsyncSpool(fixture.spoolOptions);
  } finally { await reopened?.close(); mainDb.close(); await fixture.close(); }
});

test('automatic reader failure waits for an admitted ingress before closing', async () => {
  const fixture = privateIntakeFixture({ ordered: true });
  const mainDb = new DatabaseSync(join(fixture.spoolPath, '..', 'failure-root-main.sqlite'));
  const executor = createAsyncCommitExecutor({ db: mainDb, authority: { async reserve() {}, async confirm() {}, async observe() {} }, assertFence: () => true,
    installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 9),
    genesis: { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: 'b'.repeat(64) }, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, resourceKind: 'main', requireScopedGuard: true });
  const confirmation = { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false };
  const mediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => confirmation]));
  let root, releaseRead, readEntered, releaseLookup, lookupEntered, failureObserved;
  const read = new Promise(resolve => { readEntered = resolve; });
  const readGate = new Promise(resolve => { releaseRead = resolve; });
  const lookup = new Promise(resolve => { lookupEntered = resolve; });
  const lookupGate = new Promise(resolve => { releaseLookup = resolve; });
  const failure = new Promise(resolve => { failureObserved = resolve; });
  try {
    await fixture.coordinator.close();
    root = await createExperimentalCoordinatorRoot({ spoolOptions: fixture.spoolOptions, withGlobalLock: fixture.withGlobalLock,
      resolveToken: async () => { lookupEntered(); await lookupGate; return { deliveryId: 'x', reference: Buffer.from('x') }; },
      verifySns: async () => {}, mainDb, getMainRunner: () => executor.run, policy: { allowCurrent: true, allowHistorical: false }, batchSize: 2,
      topicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', region: 'us-east-2',
      receive: async () => { readEntered(); await readGate; throw new Error('lost response'); },
      closeReceiveAndWait: async () => ({ closed: true, uncertain: false, clean: false, deletePermitted: false }), mediator,
      onFailure() { failureObserved(); }, idleDelayMs: 10, maxRecoveryPasses: 2 });
    await root.start(); await read;
    const submission = root.submitUnsubscribe('x'); await lookup;
    releaseRead(); await failure;
    assert.throws(() => root.submitUnsubscribe('x'), /unavailable/);
    let stopped = false;
    const stopping = root.stop().then(result => { stopped = true; return result; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    const lostResponse = assert.rejects(submission, /unavailable/);
    releaseLookup();
    await lostResponse;
    assert.equal((await stopping).uncertain, true);
    assert.equal(mainDb.isOpen, true);
  } finally { releaseRead(); releaseLookup(); await root?.stop(); executor.close(); mainDb.close(); await fixture.close(); }
});
