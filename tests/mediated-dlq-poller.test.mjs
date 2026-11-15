import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createExperimentalMediatedDlqPoller } from '../server/intake/mediated-dlq-poller.mjs';
import { createExperimentalSqsDlqPoller } from '../server/intake/sqs-dlq-poller.mjs';

const ok = Object.freeze({ transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false });
const cleanClose = Object.freeze({ closed: true, uncertain: false, clean: false, deletePermitted: false });

test('shutdown seals the inner reader before an already resolved receive resumes', async () => {
  let release, entered, writes = 0;
  const receiving = new Promise(resolve => { entered = resolve; });
  const inner = createExperimentalSqsDlqPoller({
    receive() { entered(); return new Promise(resolve => { release = resolve; }); },
    ingress: { async submitBody() { writes++; return { status: 'persisted', clean: false, httpAcknowledgementPermitted: false, deletePermitted: false }; } },
    async closeReceiveAndWait() { return cleanClose; },
  });
  const mediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => ok]));
  const reader = createExperimentalMediatedDlqPoller({ mediator, poller: inner });
  await reader.start();
  const pending = reader.pollOnce();
  const observed = assert.rejects(pending, /reconciliation/);
  await receiving;
  release({ Messages: [{ Body: '{}' }] });
  const closing = reader.closeAndWait();
  await observed;
  assert.equal((await closing).uncertain, true);
  assert.equal(writes, 0);
});

test('mediated poll reserves before reading and returns only after all transitions', async () => {
  const calls = [];
  const mediator = Object.fromEntries(['dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async input => { calls.push([name, input]); return ok; }]));
  mediator.dlqClaimSession = async () => ok;
  const poller = { async pollOnce() { calls.push(['read']); return { status: 'persisted', clean: false, deletePermitted: false }; }, async closeAndWait() { return cleanClose; } };
  const reader = createExperimentalMediatedDlqPoller({ mediator, poller });
  await assert.rejects(reader.pollOnce(), /unavailable/);
  assert.deepEqual(await reader.start(), { started: true, clean: false, deletePermitted: false });
  await assert.rejects(reader.start(), /unavailable/);
  assert.deepEqual(await reader.pollOnce(), { status: 'persisted', clean: false, deletePermitted: false });
  assert.deepEqual(calls.map(call => call[0]), ['dlqBegin', 'read', 'dlqComplete', 'dlqAcknowledge']);
  assert.equal(calls[0][1], calls[2][1]);
  assert.equal(calls[0][1], calls[3][1]);
  assert.equal(calls[0][1].kind, 'read');
  assert.deepEqual(await reader.closeAndWait(), cleanClose);
});

test('each uncertain stage poisons the reader and does not perform later stages', async () => {
  for (const fail of ['dlqBegin', 'read', 'dlqComplete', 'dlqAcknowledge']) {
    const calls = [];
    const mediator = Object.fromEntries(['dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => { calls.push(name); return name === fail ? { transport: 'UNKNOWN' } : ok; }]));
    mediator.dlqClaimSession = async () => ok;
    const poller = { async pollOnce() { calls.push('read'); if (fail === 'read') throw new Error('response lost'); return { status: 'empty', clean: false, deletePermitted: false }; }, async closeAndWait() { return cleanClose; } };
    const reader = createExperimentalMediatedDlqPoller({ mediator, poller });
    await reader.start();
    await assert.rejects(reader.pollOnce(), error => /reconciliation/.test(error.message) && typeof error.reservationId === 'string');
    assert.deepEqual(calls, ['dlqBegin', 'read', 'dlqComplete', 'dlqAcknowledge'].slice(0, ['dlqBegin', 'read', 'dlqComplete', 'dlqAcknowledge'].indexOf(fail) + 1));
    await assert.rejects(reader.pollOnce(), /unavailable/);
    assert.equal((await reader.closeAndWait()).uncertain, true);
  }
});

test('shutdown closes the inner receiver and waits for the active operation', async () => {
  let release, receiverClosed = false;
  const mediator = Object.fromEntries(['dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => ok]));
  mediator.dlqClaimSession = async () => ok;
  const poller = { async pollOnce() { return new Promise(resolve => { release = resolve; }); }, async closeAndWait() { receiverClosed = true; return cleanClose; } };
  const reader = createExperimentalMediatedDlqPoller({ mediator, poller });
  await reader.start();
  const pending = reader.pollOnce();
  while (!release) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(reader.pollOnce(), /unavailable/);
  let finished = false;
  const closing = reader.closeAndWait().then(value => { finished = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(receiverClosed, true);
  assert.equal(finished, false);
  release({ status: 'empty', clean: false, deletePermitted: false });
  await assert.rejects(pending, /reconciliation/);
  assert.deepEqual(await closing, { ...cleanClose, uncertain: true });
});

test('mediated reservation surrounds an SQS poll and durable ingress without deletion', async () => {
  const calls = [];
  const mediator = Object.fromEntries(['dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => { calls.push(name); return ok; }]));
  mediator.dlqClaimSession = async () => ok;
  const source = createExperimentalSqsDlqPoller({
    async receive() { calls.push('receive'); return { Messages: [{ Body: 'synthetic-event' }] }; },
    async closeReceiveAndWait() { return cleanClose; },
    ingress: { async submitBody(body) { calls.push('persist'); assert.equal(body.toString(), 'synthetic-event'); return { status: 'persisted', clean: false, httpAcknowledgementPermitted: false, deletePermitted: false }; } },
  });
  const reader = createExperimentalMediatedDlqPoller({ mediator, poller: source });
  await reader.start();
  assert.deepEqual(await reader.pollOnce(), { status: 'persisted', clean: false, deletePermitted: false });
  assert.deepEqual(calls, ['dlqBegin', 'receive', 'persist', 'dlqComplete', 'dlqAcknowledge']);
  assert.deepEqual(await reader.closeAndWait(), cleanClose);
});

test('lost session claim never starts a read and cannot be retried by the instance', async () => {
  let claims = 0, reads = 0;
  const mediator = { async dlqClaimSession() { claims++; return { transport: 'UNKNOWN' }; }, async dlqBegin() { throw new Error('unexpected'); }, async dlqComplete() { throw new Error('unexpected'); }, async dlqAcknowledge() { throw new Error('unexpected'); } };
  const poller = { async pollOnce() { reads++; }, async closeAndWait() { return cleanClose; } };
  const reader = createExperimentalMediatedDlqPoller({ mediator, poller });
  await assert.rejects(reader.start(), /reconciliation/);
  await assert.rejects(reader.start(), /unavailable/);
  await assert.rejects(reader.pollOnce(), /unavailable/);
  assert.equal(claims, 1);
  assert.equal(reads, 0);
  assert.equal((await reader.closeAndWait()).uncertain, true);
});

test('shutdown during session claim waits and does not start a reader', async () => {
  let release, reads = 0;
  const mediator = { async dlqClaimSession() { return new Promise(resolve => { release = resolve; }); }, async dlqBegin() { throw new Error('unexpected'); }, async dlqComplete() { throw new Error('unexpected'); }, async dlqAcknowledge() { throw new Error('unexpected'); } };
  const poller = { async pollOnce() { reads++; }, async closeAndWait() { return cleanClose; } };
  const reader = createExperimentalMediatedDlqPoller({ mediator, poller });
  const starting = reader.start();
  while (!release) await new Promise(resolve => setImmediate(resolve));
  let finished = false;
  const closing = reader.closeAndWait().then(result => { finished = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  release(ok);
  await assert.rejects(starting, /reconciliation/);
  assert.equal((await closing).uncertain, true);
  assert.equal(reads, 0);
});

test('shutdown after reservation confirmation but before continuation cannot start a send', async () => {
  let reader, closing, sent = 0;
  const mediator = {
    async dlqClaimSession() { return ok; },
    async dlqBegin() { queueMicrotask(() => queueMicrotask(() => { closing = reader.closeAndWait(); })); return ok; },
    async dlqComplete() { throw new Error('unexpected'); },
    async dlqAcknowledge() { throw new Error('unexpected'); },
  };
  const poller = { async pollOnce() { throw new Error('unexpected'); }, async closeAndWait() { return cleanClose; } };
  const sendFlow = { async worker() { sent++; return { status: 'accepted' }; }, async sesTest() { throw new Error('unexpected'); } };
  reader = createExperimentalMediatedDlqPoller({ mediator, poller, sendFlow });
  await reader.start();
  await assert.rejects(reader.worker('token', 'job'), /reconciliation/);
  assert.equal(sent, 0);
  assert.equal((await closing).uncertain, true);
});

test('shutdown after session confirmation but before continuation cannot report startup', async () => {
  let reader, closing;
  const mediator = {
    async dlqClaimSession() { queueMicrotask(() => queueMicrotask(() => { closing = reader.closeAndWait(); })); return ok; },
    async dlqBegin() { throw new Error('unexpected'); }, async dlqComplete() { throw new Error('unexpected'); }, async dlqAcknowledge() { throw new Error('unexpected'); },
  };
  const poller = { async pollOnce() { throw new Error('unexpected'); }, async closeAndWait() { return cleanClose; } };
  reader = createExperimentalMediatedDlqPoller({ mediator, poller });
  await assert.rejects(reader.start(), /reconciliation/);
  assert.equal((await closing).uncertain, true);
});

test('shutdown after acknowledgement confirmation prevents reporting a successful read', async () => {
  let reader, closing;
  const mediator = {
    async dlqClaimSession() { return ok; },
    async dlqBegin() { return ok; },
    async dlqComplete() { return ok; },
    async dlqAcknowledge() { queueMicrotask(() => queueMicrotask(() => { closing = reader.closeAndWait(); })); return ok; },
  };
  const poller = { async pollOnce() { return { status: 'persisted', clean: false, deletePermitted: false }; }, async closeAndWait() { return cleanClose; } };
  reader = createExperimentalMediatedDlqPoller({ mediator, poller });
  await reader.start();
  await assert.rejects(reader.pollOnce(), /reconciliation/);
  assert.equal((await closing).uncertain, true);
});

test('mediated reads and synthetic sends share a reservation and cannot overlap', async () => {
  let release, started, sends = 0;
  const entered = new Promise(resolve => { started = resolve; });
  const calls = [];
  const mediator = Object.fromEntries(['dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async input => { calls.push([name, input.kind]); return ok; }]));
  mediator.dlqClaimSession = async () => ok;
  const poller = { async pollOnce() { started(); return new Promise(resolve => { release = resolve; }); }, async closeAndWait() { return cleanClose; } };
  const sendFlow = { async worker() { sends++; return { status: 'accepted', privateProviderId: 'hidden' }; }, async sesTest() { sends++; return { status: 'accepted' }; } };
  const reader = createExperimentalMediatedDlqPoller({ mediator, poller, sendFlow });
  await reader.start();
  const reading = reader.pollOnce();
  await entered;
  await assert.rejects(reader.worker('token', 'job'), /unavailable/);
  assert.equal(sends, 0);
  release({ status: 'empty', clean: false, deletePermitted: false });
  await reading;
  assert.deepEqual(await reader.worker('token', 'job'), { status: 'accepted' });
  assert.deepEqual(calls.map(call => call[1]), ['read', 'read', 'read', 'send', 'send', 'send']);
  await reader.closeAndWait();
});

test('uncertain synthetic send keeps the reader closed for reconciliation', async () => {
  let reads = 0;
  const mediator = Object.fromEntries(['dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => ok]));
  mediator.dlqClaimSession = async () => ok;
  const poller = { async pollOnce() { reads++; }, async closeAndWait() { return cleanClose; } };
  const sendFlow = { async worker() { return { status: 'uncertain' }; }, async sesTest() { throw new Error('unused'); } };
  const reader = createExperimentalMediatedDlqPoller({ mediator, poller, sendFlow });
  await reader.start();
  await assert.rejects(reader.worker('token', 'job'), /reconciliation/);
  await assert.rejects(reader.pollOnce(), /unavailable/);
  assert.equal(reads, 0);
  assert.equal((await reader.closeAndWait()).uncertain, true);
});

test('mediated recovery excludes reads and sends until completion', async () => {
  let release, started, reads = 0, sends = 0;
  const entered = new Promise(resolve => { started = resolve; });
  const kinds = [];
  const mediator = Object.fromEntries(['dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async input => { kinds.push(input.kind); return ok; }]));
  mediator.dlqClaimSession = async () => ok;
  const poller = { async pollOnce() { reads++; }, async closeAndWait() { return cleanClose; } };
  const sendFlow = { async worker() { sends++; }, async sesTest() { sends++; } };
  const recovery = { async drain() { started(); return new Promise(resolve => { release = resolve; }); } };
  const reader = createExperimentalMediatedDlqPoller({ mediator, poller, sendFlow, recovery });
  await reader.start();
  const draining = reader.drain();
  await entered;
  await assert.rejects(reader.pollOnce(), /unavailable/);
  await assert.rejects(reader.worker('token', 'job'), /unavailable/);
  assert.equal(reads, 0);
  assert.equal(sends, 0);
  release({ examined: 2, applied: 2, quarantined: 0, clean: false, httpAcknowledgementPermitted: false });
  assert.deepEqual(await draining, { examined: 2, applied: 2, quarantined: 0, clean: false, httpAcknowledgementPermitted: false });
  assert.deepEqual(kinds, ['recovery', 'recovery', 'recovery']);
  assert.equal((await reader.closeAndWait()).uncertain, false);
});

test('deferred or quarantined recovery retains uncertainty and blocks further work', async () => {
  for (const partial of [{ quarantined: 1 }, { quarantined: 0, deferred: 1 }, { quarantined: 0 }]) {
    const mediator = Object.fromEntries(['dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => ok]));
    mediator.dlqClaimSession = async () => ok;
    const poller = { async pollOnce() { throw new Error('unexpected'); }, async closeAndWait() { return cleanClose; } };
    const recovery = { async drain() { return { examined: 1, applied: 0, clean: false, httpAcknowledgementPermitted: false, ...partial }; } };
    const reader = createExperimentalMediatedDlqPoller({ mediator, poller, recovery });
    await reader.start();
    await assert.rejects(reader.drain(), /reconciliation/);
    await assert.rejects(reader.pollOnce(), /unavailable/);
    assert.equal((await reader.closeAndWait()).uncertain, true);
  }
});
