import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createExperimentalMediatedIntakeRunner } from '../server/intake/mediated-intake-runner.mjs';

const opened = { started: true, clean: false, deletePermitted: false };
const closed = { closed: true, uncertain: false, clean: false, deletePermitted: false };

test('runner acquires before polling and stops the reader before the coordinator', async () => {
  const calls = [];
  let read;
  const entered = new Promise(resolve => { read = resolve; });
  const reader = { async start() { calls.push('start'); return opened; }, async pollOnce() { calls.push('poll'); read(); return { status: 'empty', clean: false, deletePermitted: false }; }, async closeAndWait() { calls.push('reader-close'); return closed; } };
  const runner = createExperimentalMediatedIntakeRunner({ reader, coordinator: { async close() { calls.push('coordinator-close'); } }, onFailure() { throw new Error('unexpected'); }, idleDelayMs: 10000 });
  await runner.start();
  await entered;
  assert.deepEqual(await runner.stop(), { stopped: true, uncertain: false, clean: false, admission: false, ack: false });
  assert.deepEqual(calls, ['start', 'poll', 'reader-close', 'coordinator-close']);
  await assert.rejects(runner.start(), /unavailable/);
});

test('failed read stops automatic polling, signals failure and stays uncertain', async () => {
  let polls = 0, failures = 0, signal;
  const signalled = new Promise(resolve => { signal = resolve; });
  const reader = { async start() { return opened; }, async pollOnce() { polls++; throw new Error('lost response'); }, async closeAndWait() { return closed; } };
  const runner = createExperimentalMediatedIntakeRunner({ reader, coordinator: { async close() {} }, onFailure() { failures++; signal(); }, idleDelayMs: 10 });
  await runner.start();
  await signalled;
  assert.equal(runner.status().failed, true);
  assert.equal(runner.status().uncertain, true);
  assert.equal(polls, 1);
  assert.equal(failures, 1);
  assert.equal((await runner.stop()).uncertain, true);
});

test('failed acquisition never polls and signals an uncertain startup', async () => {
  let polls = 0, failures = 0;
  const reader = { async start() { throw new Error('claim response lost'); }, async pollOnce() { polls++; }, async closeAndWait() { return closed; } };
  const runner = createExperimentalMediatedIntakeRunner({ reader, coordinator: { async close() {} }, onFailure() { failures++; }, idleDelayMs: 10 });
  await assert.rejects(runner.start(), /reconciliation/);
  assert.equal(polls, 0);
  assert.equal(failures, 1);
  assert.equal(runner.status().failed, true);
  assert.equal((await runner.stop()).uncertain, true);
});

test('reader failure automatically closes reader then coordinator without an external stop', async () => {
  const calls = [];
  let finished;
  const shutdown = new Promise(resolve => { finished = resolve; });
  const reader = { async start() { return opened; }, async pollOnce() { throw new Error('lost response'); }, async closeAndWait() { calls.push('reader'); return closed; } };
  const runner = createExperimentalMediatedIntakeRunner({ reader, coordinator: { async close() { calls.push('coordinator'); finished(); } }, onFailure() {}, idleDelayMs: 10 });
  await runner.start();
  await shutdown;
  assert.deepEqual(calls, ['reader', 'coordinator']);
  assert.equal(runner.status().failed, true);
  assert.equal((await runner.stop()).uncertain, true);
});

test('shutdown during acquisition waits before closing the coordinator', async () => {
  let release, closedCoordinator = false;
  const reader = { async start() { return new Promise(resolve => { release = resolve; }); }, async pollOnce() { throw new Error('unexpected'); }, async closeAndWait() { return closed; } };
  const runner = createExperimentalMediatedIntakeRunner({ reader, coordinator: { async close() { closedCoordinator = true; } }, onFailure() {}, idleDelayMs: 10 });
  const starting = runner.start();
  while (!release) await new Promise(resolve => setImmediate(resolve));
  const stopping = runner.stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closedCoordinator, false);
  release(opened);
  await assert.rejects(starting, /reconciliation/);
  assert.equal((await stopping).uncertain, true);
  assert.equal(closedCoordinator, true);
});

test('startup watchdog signals failure and drains an uncooperative acquisition', { timeout: 5000 }, async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  let release, notified, failures = 0, polls = 0, closedCoordinator = false;
  const signal = new Promise(resolve => { notified = resolve; });
  const reader = { async start() { return new Promise(resolve => { release = resolve; }); }, async pollOnce() { polls++; }, async closeAndWait() { return closed; } };
  const runner = createExperimentalMediatedIntakeRunner({ reader, coordinator: { async close() { closedCoordinator = true; } },
    onFailure() { failures++; notified(); }, idleDelayMs: 10, testPollTimeoutMs: 50 });
  try {
    const starting = runner.start(); starting.catch(() => {});
    await signal;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runner.status().state, 'stopping');
    assert.equal(runner.status().failed, true);
    assert.equal(runner.status().uncertain, true);
    assert.equal(closedCoordinator, false);
    assert.equal(polls, 0);
    let stopped = false;
    const stopping = runner.stop().then(result => { stopped = true; return result; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    release(opened);
    await assert.rejects(starting, /reconciliation/);
    assert.equal((await stopping).uncertain, true);
    assert.equal(closedCoordinator, true);
    assert.equal(failures, 1);
    assert.equal(polls, 0);
  } finally {
    release?.(opened); await runner.stop();
    if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous;
  }
});

for (const failure of ['startup', 'poll']) {
  test(`rejected asynchronous failure notification does not prevent ${failure} shutdown`, async () => {
    const calls = [];
    let finished;
    const shutdown = new Promise(resolve => { finished = resolve; });
    const reader = {
      async start() { if (failure === 'startup') throw new Error('lost claim'); return opened; },
      async pollOnce() { throw new Error('lost read'); },
      async closeAndWait() { calls.push('reader'); return closed; },
    };
    const runner = createExperimentalMediatedIntakeRunner({ reader, coordinator: { async close() { calls.push('coordinator'); finished(); } }, async onFailure() { throw new Error('notification failed'); }, idleDelayMs: 10 });
    if (failure === 'startup') await assert.rejects(runner.start(), /reconciliation/);
    else await runner.start();
    await shutdown;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['reader', 'coordinator']);
    assert.equal((await runner.stop()).uncertain, true);
  });
}

test('pending failure notification does not delay shutdown', async () => {
  let finished;
  const shutdown = new Promise(resolve => { finished = resolve; });
  const reader = { async start() { return opened; }, async pollOnce() { throw new Error('lost read'); }, async closeAndWait() { return closed; } };
  const runner = createExperimentalMediatedIntakeRunner({ reader, coordinator: { async close() { finished(); } }, onFailure() { return new Promise(() => {}); }, idleDelayMs: 10 });
  await runner.start();
  await shutdown;
  assert.equal((await runner.stop()).uncertain, true);
});
