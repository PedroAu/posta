import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createExperimentalMediatedDlqPoller } from '../server/intake/mediated-dlq-poller.mjs';
import { createExperimentalRecoveredIntakeRunner } from '../server/intake/recovered-intake-runner.mjs';

const confirmed = { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false };
const cleanPass = count => ({ examined: count, applied: count, quarantined: 0, clean: false, httpAcknowledgementPermitted: false });
const closed = { closed: true, uncertain: false, clean: false, deletePermitted: false };

test('mediated recovery drains bounded batches before first receive', async () => {
  const calls = []; let pass = 0, signal;
  const entered = new Promise(resolve => { signal = resolve; });
  const mediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async input => { calls.push(`${name}:${input?.kind ?? 'claim'}`); return confirmed; }]));
  const reader = createExperimentalMediatedDlqPoller({ mediator, poller: { async pollOnce() { calls.push('receive'); signal(); return { status: 'empty', clean: false, deletePermitted: false }; }, async closeAndWait() { return closed; } }, recovery: { async drain() { calls.push('replay'); return cleanPass(pass++ === 0 ? 2 : 0); } } });
  const runner = createExperimentalRecoveredIntakeRunner({ reader, coordinator: { async close() { calls.push('coordinator-close'); } }, onFailure() {}, idleDelayMs: 10000, maxRecoveryPasses: 3 });
  await runner.start(); await entered; await runner.stop();
  assert.deepEqual(calls.slice(0, 10), ['dlqClaimSession:claim', 'dlqBegin:recovery', 'replay', 'dlqComplete:recovery', 'dlqAcknowledge:recovery', 'dlqBegin:recovery', 'replay', 'dlqComplete:recovery', 'dlqAcknowledge:recovery', 'dlqBegin:read']);
  assert.ok(calls.indexOf('receive') > calls.lastIndexOf('replay'));
});

test('recovery exhaustion fails closed before any queue receive', async () => {
  let polls = 0, passes = 0;
  const reader = { async start() { return { started: true, clean: false, deletePermitted: false }; }, async drain() { passes++; return cleanPass(1); }, async pollOnce() { polls++; }, async closeAndWait() { return closed; } };
  const runner = createExperimentalRecoveredIntakeRunner({ reader, coordinator: { async close() {} }, onFailure() {}, idleDelayMs: 10, maxRecoveryPasses: 2 });
  await assert.rejects(runner.start(), /reconciliation/);
  assert.equal(passes, 2); assert.equal(polls, 0);
  assert.equal((await runner.stop()).uncertain, true);
});

test('shutdown during recovery waits for admitted work and never begins polling', async () => {
  let release, markEntered, polls = 0, coordinatorClosed = false;
  const entered = new Promise(resolve => { markEntered = resolve; });
  const work = new Promise(resolve => { release = resolve; });
  const reader = {
    async start() { return { started: true, clean: false, deletePermitted: false }; },
    async drain() { markEntered(); return work; },
    async pollOnce() { polls++; },
    async closeAndWait() { await work; return closed; },
  };
  const runner = createExperimentalRecoveredIntakeRunner({ reader, coordinator: { async close() { coordinatorClosed = true; } }, onFailure() {}, idleDelayMs: 10, maxRecoveryPasses: 2 });
  const starting = runner.start(); await entered;
  const stopping = runner.stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(coordinatorClosed, false);
  release(cleanPass(0));
  await assert.rejects(starting, /reconciliation/);
  assert.equal((await stopping).uncertain, true);
  assert.equal(coordinatorClosed, true); assert.equal(polls, 0);
});
