import test from 'node:test';
import assert from 'node:assert/strict';
import { createExperimentalLocalSerialArbiter } from '../server/intake/experimental-local-serial-arbiter.mjs';

test('ingress, replay and send use one externally held lock without overlap', async () => {
  let held = false, active = 0, maximum = 0;
  const calls = [];
  const arbiter = createExperimentalLocalSerialArbiter({ async withGlobalLock(callback) {
    assert.equal(held, false); held = true;
    try { return await callback({ assertHeld: () => held }); } finally { held = false; }
  } });
  const task = kind => arbiter.run(async cap => {
    assert.equal(cap.assertHeld(), true);
    active++; maximum = Math.max(maximum, active); calls.push(kind);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cap.assertHeld(), true);
    active--;
    return kind;
  });
  assert.deepEqual(await Promise.all(['ingress', 'replay', 'send'].map(task)), ['ingress', 'replay', 'send']);
  assert.deepEqual(calls, ['ingress', 'replay', 'send']);
  assert.equal(maximum, 1);
  await arbiter.closeAndWait();
});

test('stop rejects waiters without invoking them and waits for active work', async () => {
  let release, entered, calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const arbiter = createExperimentalLocalSerialArbiter({ withGlobalLock: callback => callback({ assertHeld: () => true }) });
  const first = arbiter.run(async () => { entered(); await gate; return 'committed'; });
  const failedFirst = assert.rejects(first, /unavailable/);
  await started;
  const waiting = assert.rejects(arbiter.run(() => { calls++; }), /unavailable/);
  let stopped = false;
  const closing = arbiter.closeAndWait().then(() => { stopped = true; });
  await waiting;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  release(); await failedFirst; await closing;
  assert.equal(calls, 0);
});

test('wait deadline seals the queue and does not invoke expired work', async () => {
  let release, entered, calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const arbiter = createExperimentalLocalSerialArbiter({ withGlobalLock: callback => callback({ assertHeld: () => true }), waitTimeoutMs: 20 });
  const active = arbiter.run(async () => { entered(); await gate; });
  const activeFailure = assert.rejects(active, /unavailable/);
  await started;
  await assert.rejects(arbiter.run(() => { calls++; }), /unavailable/);
  await assert.rejects(arbiter.run(() => { calls++; }), /unavailable/);
  release(); await activeFailure; await arbiter.closeAndWait();
  assert.equal(calls, 0);
});

test('failure and reentrancy seal the queue without starting later work', async () => {
  let calls = 0;
  const a = createExperimentalLocalSerialArbiter({ withGlobalLock: callback => callback({ assertHeld: () => true }) });
  const first = a.run(async () => { await assert.rejects(a.run(() => { calls++; }), /unavailable/); });
  await assert.rejects(first, /unavailable/);
  await assert.rejects(a.run(() => { calls++; }), /unavailable/);
  await a.closeAndWait();
  const b = createExperimentalLocalSerialArbiter({ withGlobalLock: async () => { throw new Error('external lock failed'); } });
  const failed = assert.rejects(b.run(() => { calls++; }), /external lock failed/);
  const waiting = assert.rejects(b.run(() => { calls++; }), /unavailable/);
  await Promise.all([failed, waiting]); await b.closeAndWait();
  assert.equal(calls, 0);
});

test('a broken lock cannot report success while its discarded callback remains active', async () => {
  let release, entered, finished = false;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  // This lying capability deliberately models a guard that cannot prove the
  // external lock is held; the arbiter can only wait and fail closed.
  const arbiter = createExperimentalLocalSerialArbiter({ withGlobalLock(callback) { void callback({ assertHeld: () => true }); return 'invalid'; } });
  const work = arbiter.run(async () => { entered(); await gate; return 'actual'; });
  const failure = assert.rejects(work, /unavailable/).then(() => { finished = true; });
  await started;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  release(); await failure; await arbiter.closeAndWait();
});

test('a delayed external lock callback cannot start work after the arbiter is sealed', async () => {
  let callback, releaseLock, entered, effects = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const arbiter = createExperimentalLocalSerialArbiter({ withGlobalLock(fn) {
    callback = fn; entered();
    return new Promise(resolve => { releaseLock = resolve; });
  } });
  const failure = assert.rejects(arbiter.run(() => { effects++; }), /unavailable/);
  await started;
  const closing = arbiter.closeAndWait();
  assert.throws(() => callback({}), /unavailable/);
  releaseLock('unexpected');
  await failure;
  assert.equal((await closing).uncertain, true);
  assert.equal(effects, 0);
});

test('discarded callback cannot perform effects after a truthful external guard is released', async () => {
  let held = false, effects = 0;
  const arbiter = createExperimentalLocalSerialArbiter({ withGlobalLock(callback) {
    held = true;
    void callback({ assertHeld: () => held });
    held = false;
    return 'discarded';
  } });
  await assert.rejects(arbiter.run(() => { effects++; }), /unavailable/);
  assert.equal(effects, 0);
  await assert.rejects(arbiter.run(() => { effects++; }), /unavailable/);
  assert.equal((await arbiter.closeAndWait()).uncertain, true);
  assert.equal(effects, 0);
});

for (const key of ['NODE_ENV', 'AWS_LAMBDA_FUNCTION_NAME']) test(`context change after an effect seals the arbiter: ${key}`, async () => {
  const original = process.env[key];
  let effects = 0;
  const arbiter = createExperimentalLocalSerialArbiter({ async withGlobalLock(callback) {
    const value = await callback({ assertHeld: () => true });
    process.env[key] = key === 'NODE_ENV' ? 'production' : 'synthetic-function';
    return value;
  } });
  try {
    await assert.rejects(arbiter.run(() => { effects++; return 'committed'; }), /unavailable/);
    if (original === undefined) delete process.env[key]; else process.env[key] = original;
    await assert.rejects(arbiter.run(() => { effects++; }), /unavailable/);
    assert.equal((await arbiter.closeAndWait()).uncertain, true);
    assert.equal(effects, 1);
  } finally { if (original === undefined) delete process.env[key]; else process.env[key] = original; }
});

test('deadline applies only to waiters and never declares a stuck external lock drained', async () => {
  let entered, release, closed = false, effects = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const arbiter = createExperimentalLocalSerialArbiter({ waitTimeoutMs: 20, withGlobalLock() { entered(); return gate; } });
  const active = assert.rejects(arbiter.run(() => { effects++; }), /unavailable/);
  await started;
  const closing = arbiter.closeAndWait().then(result => { closed = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(closed, false);
  assert.equal(effects, 0);
  release('unknown');
  await active;
  assert.equal((await closing).uncertain, true);
});
