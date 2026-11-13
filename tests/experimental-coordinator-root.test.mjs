import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { privateIntakeFixture } from './helpers/private-intake-fixture.mjs';
import { createAsyncCommitExecutor } from '../server/intake/async-commit-executor.mjs';
import { createExperimentalCoordinatorRoot } from '../server/intake/experimental-coordinator-root.mjs';
import { createPrivateOrderedAsyncSpool } from '../server/intake/private-async-spool.mjs';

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
    releaseLookup();
    assert.equal((await submission).status, 'persisted');
    assert.equal((await shutdown).stopped, true);
    assert.throws(() => root.submitUnsubscribe('x'), /unavailable/);
  } finally { releaseLookup(); await root?.stop(); executor.close(); mainDb.close(); await fixture.close(); }
});

test('root refuses production before using supplied capabilities', async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try { await assert.rejects(createExperimentalCoordinatorRoot({}), /unavailable/); }
  finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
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
    releaseLookup();
    assert.deepEqual(await submission, { status: 'persisted', clean: false, httpAcknowledgementPermitted: false });
    assert.equal((await stopping).uncertain, true);
    assert.equal(mainDb.isOpen, true);
  } finally { releaseRead(); releaseLookup(); await root?.stop(); executor.close(); mainDb.close(); await fixture.close(); }
});
