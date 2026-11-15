import test from 'node:test';
import assert from 'node:assert/strict';
import { createExperimentalOwnedSqsReceiver, createExperimentalSyntheticSqsTransport } from '../server/intake/owned-sqs-receiver.mjs';

const anchor = { account: '123456789012', region: 'us-east-2', name: 'synthetic-queue', createdTimestamp: '1700000000', retentionSeconds: '3600', kmsKeyArn: 'arn:aws:kms:us-east-2:123456789012:key/11111111-2222-3333-4444-555555555555' };
const credentials = { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' };
const readOptions = { maxNumberOfMessages: 1, waitTimeSeconds: 0, visibilityTimeout: 30 };

test('owned SQS refuses non-test and Lambda contexts before transport creation', () => {
  const previousMode = process.env.NODE_ENV, previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
  try {
    process.env.NODE_ENV = 'development'; delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    assert.throws(() => createExperimentalOwnedSqsReceiver({ anchor, timeoutMs: 10 }), /unavailable/);
    process.env.NODE_ENV = 'test'; process.env.AWS_LAMBDA_FUNCTION_NAME = 'synthetic';
    assert.throws(() => createExperimentalOwnedSqsReceiver({ anchor, timeoutMs: 10 }), /unavailable/);
  } finally {
    if (previousMode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousMode;
    if (previousLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME; else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambda;
  }
});

test('owned SQS ignores configured endpoint overrides and exposes no delete', async () => {
  const previousMode = process.env.NODE_ENV, previousEndpoint = process.env.AWS_ENDPOINT_URL_SQS;
  process.env.NODE_ENV = 'test'; process.env.AWS_ENDPOINT_URL_SQS = 'http://127.0.0.1:9';
  const transport = createExperimentalSyntheticSqsTransport({ anchor, bodies: [], holdReceive: false });
  let receiver;
  try {
    assert.throws(() => createExperimentalOwnedSqsReceiver({ anchor, timeoutMs: 1000 }), /invalid|unavailable/i);
    assert.throws(() => createExperimentalOwnedSqsReceiver({ anchor, timeoutMs: 1000, credentials, testRequestHandler: { async handle() {} } }), /unavailable/);
    assert.throws(() => createExperimentalOwnedSqsReceiver({ anchor, timeoutMs: 1000, credentials: { accessKeyId: 'real', secretAccessKey: 'synthetic' }, testRequestHandler: transport.handler }), /unavailable/);
    receiver = createExperimentalOwnedSqsReceiver({ anchor, timeoutMs: 1000, credentials, testRequestHandler: transport.handler });
    assert.deepEqual(await receiver.receive(readOptions), { Messages: [] });
    assert.deepEqual(transport.status().actions, ['AmazonSQS.GetQueueAttributes', 'AmazonSQS.ReceiveMessage', 'AmazonSQS.GetQueueAttributes']);
    assert.ok(transport.status().hosts.every(host => host === 'sqs.us-east-2.amazonaws.com'));
    assert.equal(Object.hasOwn(receiver, 'deleteMessage'), false);
    assert.equal((await receiver.closeAndWait()).uncertain, false);
    assert.equal(transport.status().destroyed, 1);
    await receiver.closeAndWait(); assert.equal(transport.status().destroyed, 1);
  } finally {
    await receiver?.closeAndWait();
    if (previousMode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousMode;
    if (previousEndpoint === undefined) delete process.env.AWS_ENDPOINT_URL_SQS; else process.env.AWS_ENDPOINT_URL_SQS = previousEndpoint;
  }
});

test('owned SQS retains its client while a request ignores cancellation', async () => {
  const previousMode = process.env.NODE_ENV; process.env.NODE_ENV = 'test';
  const transport = createExperimentalSyntheticSqsTransport({ anchor, bodies: [], holdReceive: true });
  const receiver = createExperimentalOwnedSqsReceiver({ anchor, timeoutMs: 30, credentials, testRequestHandler: transport.handler });
  try {
    const pending = receiver.receive(readOptions); pending.catch(() => {});
    while (!transport.status().receiving) await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(pending, /reconciliation/);
    let done = false;
    const closing = receiver.closeAndWait().then(value => { done = true; return value; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false); assert.equal(transport.status().destroyed, 0);
    transport.release();
    assert.equal((await closing).uncertain, true);
    assert.equal(transport.status().destroyed, 1);
  } finally {
    transport.release(); await receiver.closeAndWait();
    if (previousMode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousMode;
  }
});

test('owned SQS closes on mode change during a synthetic receive', async () => {
  const previousMode = process.env.NODE_ENV; process.env.NODE_ENV = 'test';
  const transport = createExperimentalSyntheticSqsTransport({ anchor, bodies: ['synthetic-private'], holdReceive: true });
  const receiver = createExperimentalOwnedSqsReceiver({ anchor, timeoutMs: 1000, credentials, testRequestHandler: transport.handler });
  try {
    const pending = receiver.receive(readOptions); pending.catch(() => {});
    while (!transport.status().receiving) await new Promise(resolve => setImmediate(resolve));
    process.env.NODE_ENV = 'development';
    transport.release();
    await assert.rejects(pending);
    assert.equal(receiver.status().uncertain, true);
    const result = await receiver.closeAndWait();
    assert.equal(result.uncertain, true);
    assert.equal(result.deletePermitted, false);
    assert.equal(transport.status().destroyed, 1);
    process.env.NODE_ENV = 'test';
    await assert.rejects(receiver.receive(readOptions));
  } finally {
    transport.release(); await receiver.closeAndWait();
    if (previousMode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousMode;
  }
});
