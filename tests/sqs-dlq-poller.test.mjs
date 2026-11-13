import test from 'node:test';
import assert from 'node:assert/strict';
import { createExperimentalSqsDlqPoller } from '../server/intake/sqs-dlq-poller.mjs';

test('Lambda transition after receive or persistence never releases a successful result', async () => {
  const prior = process.env.AWS_LAMBDA_FUNCTION_NAME;
  let submitted = 0;
  try {
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    const first = createExperimentalSqsDlqPoller({ receive: async () => { process.env.AWS_LAMBDA_FUNCTION_NAME = 'synthetic'; return { Messages: [{ Body: 'fixture' }] }; }, ingress: { async submitBody() { submitted++; } } });
    await assert.rejects(first.pollOnce(), /reconciliation/);
    assert.equal(submitted, 0);
    assert.throws(() => createExperimentalSqsDlqPoller({ receive: async () => ({}), ingress: { async submitBody() {} } }), /unavailable/);
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    const second = createExperimentalSqsDlqPoller({ receive: async () => ({ Messages: [{ Body: 'fixture' }] }), ingress: { async submitBody() { submitted++; process.env.AWS_LAMBDA_FUNCTION_NAME = 'synthetic'; return { status: 'persisted', clean: false, httpAcknowledgementPermitted: false, deletePermitted: false }; } } });
    await assert.rejects(second.pollOnce(), /reconciliation/);
    assert.equal(submitted, 1);
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    await assert.rejects(second.pollOnce(), /unavailable/);
  } finally { if (prior === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME; else process.env.AWS_LAMBDA_FUNCTION_NAME = prior; }
});

test('a poller without a drainable transport cannot report a certain shutdown', async () => {
  const poller = createExperimentalSqsDlqPoller({ receive: async () => ({}), ingress: { async submitBody() {} } });
  assert.deepEqual(await poller.closeAndWait(), { closed: true, uncertain: true, clean: false, deletePermitted: false });
});

test('empty, malformed and unavailable queue results never grant deletion', async () => {
  let submissions = 0;
  const ingress = { async submitBody() { submissions++; return { status: 'persisted', clean: false, httpAcknowledgementPermitted: false, deletePermitted: false }; } };
  const empty = createExperimentalSqsDlqPoller({ receive: async () => ({}), ingress });
  assert.deepEqual(await empty.pollOnce(), { status: 'empty', deletePermitted: false, clean: false });
  for (const response of [null, { Messages: null }, { Messages: [null] }, { Messages: [{ Body: '' }] }, { Messages: [{ Body: 'a' }, { Body: 'b' }] }, { Messages: [{ Body: 'x'.repeat(1024 * 1024 + 1) }] }]) {
    const poller = createExperimentalSqsDlqPoller({ receive: async () => response, ingress });
    await assert.rejects(poller.pollOnce(), /reconciliation/);
  }
  const offline = createExperimentalSqsDlqPoller({ receive: async () => { throw new Error('secret'); }, ingress });
  await assert.rejects(offline.pollOnce(), error => error.message === 'DLQ polling requires reconciliation');
  assert.equal(submissions, 0);
});

test('closing while receive is pending blocks ingress and concurrent polls', async () => {
  let release, calls = 0;
  const receive = () => new Promise(resolve => { release = resolve; });
  const ingress = { async submitBody() { calls++; } };
  const poller = createExperimentalSqsDlqPoller({ receive, ingress });
  const pending = poller.pollOnce();
  await assert.rejects(poller.pollOnce(), /unavailable/);
  poller.close();
  release({ Messages: [{ Body: 'synthetic' }] });
  await assert.rejects(pending, /reconciliation/);
  assert.equal(calls, 0);
  await assert.rejects(poller.pollOnce(), /unavailable/);
});

test('closeAndWait espera o ingresso admitido e preserva resultado incerto', async () => {
  let release, started;
  const entered = new Promise(resolve => { started = resolve; });
  const poller = createExperimentalSqsDlqPoller({
    receive: async () => ({ Messages: [{ Body: 'synthetic' }] }),
    ingress: { async submitBody() { started(); return new Promise(resolve => { release = resolve; }); } },
  });
  const pending = poller.pollOnce();
  await entered;
  let closed = false;
  const closing = poller.closeAndWait().then(result => { closed = true; return result; });
  await Promise.resolve();
  assert.equal(closed, false);
  await assert.rejects(poller.pollOnce(), /unavailable/);
  release({ status: 'persisted', clean: false, httpAcknowledgementPermitted: false, deletePermitted: false });
  await assert.rejects(pending, /reconciliation/);
  assert.deepEqual(await closing, { closed: true, uncertain: true, clean: false, deletePermitted: false });
});

test('a large SQS envelope is submitted without granting deletion', async () => {
  const body = 'x'.repeat(262145);
  let received = 0;
  const poller = createExperimentalSqsDlqPoller({ receive: async () => ({ Messages: [{ Body: body }] }), ingress: { async submitBody(bytes) { received = bytes.length; return { status: 'persisted', clean: false, httpAcknowledgementPermitted: false, deletePermitted: false }; } } });
  assert.deepEqual(await poller.pollOnce(), { status: 'persisted', clean: false, deletePermitted: false });
  assert.equal(received, body.length);
});

test('uncertain ingress or receive prevents another poll on the same instance', async () => {
  for (const failure of ['receive', 'ingress']) {
    let receives = 0, submissions = 0;
    const poller = createExperimentalSqsDlqPoller({
      async receive() {
        receives++;
        if (failure === 'receive') throw new Error('uncertain receive');
        return { Messages: [{ Body: 'synthetic' }] };
      },
      ingress: { async submitBody() { submissions++; throw new Error('uncertain commit'); } },
    });
    await assert.rejects(poller.pollOnce(), /reconciliation/);
    await assert.rejects(poller.pollOnce(), /unavailable/);
    assert.equal(receives, 1);
    assert.equal(submissions, failure === 'ingress' ? 1 : 0);
  }
});
