import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { GetQueueAttributesCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { createExperimentalInspectedSqsReceiver } from '../server/intake/sqs-inspected-receiver.mjs';
import { createExperimentalSqsDlqPoller } from '../server/intake/sqs-dlq-poller.mjs';

const anchor = { account: '620444453976', region: 'us-east-2', name: 'synthetic-queue', createdTimestamp: '1700000000', retentionSeconds: '3600', kmsKeyArn: 'arn:aws:kms:us-east-2:620444453976:key/11111111-2222-3333-4444-555555555555' };
const options = { maxNumberOfMessages: 1, waitTimeSeconds: 0, visibilityTimeout: 30 };
const attrs = () => ({ QueueArn: `arn:aws:sqs:${anchor.region}:${anchor.account}:${anchor.name}`, CreatedTimestamp: anchor.createdTimestamp, MessageRetentionPeriod: anchor.retentionSeconds, KmsMasterKeyId: anchor.kmsKeyArn });

test('experimental receiver refuses Lambda even when NODE_ENV is not production', async () => {
  const original = process.env.AWS_LAMBDA_FUNCTION_NAME;
  let sends = 0;
  const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, send() { sends++; } };
  try {
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    const receiver = createExperimentalInspectedSqsReceiver({ client, anchor, timeoutMs: 50 });
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'synthetic';
    assert.throws(() => createExperimentalInspectedSqsReceiver({ client, anchor, timeoutMs: 50 }), /unavailable/);
    await assert.rejects(receiver.receive(options), /unavailable/);
    assert.equal(sends, 0);
    await receiver.closeAndWait();
  } finally {
    if (original === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    else process.env.AWS_LAMBDA_FUNCTION_NAME = original;
  }
});

test('poller shutdown waits for a timed-out underlying SQS request and stays uncertain', async () => {
  let release, submitted = 0;
  const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
    if (command instanceof GetQueueAttributesCommand) return { $metadata: { httpStatusCode: 200 }, Attributes: attrs() };
    return new Promise(resolve => { release = resolve; });
  } };
  const receiver = createExperimentalInspectedSqsReceiver({ client, anchor, timeoutMs: 20 });
  const poller = createExperimentalSqsDlqPoller({ receive: x => receiver.receive(x), closeReceiveAndWait: () => receiver.closeAndWait(), ingress: { async submitBody() { submitted++; } } });
  const pending = poller.pollOnce();
  while (!release) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(pending, /reconciliation/);
  let finished = false;
  const closing = poller.closeAndWait().then(result => { finished = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  release({ $metadata: { httpStatusCode: 200 }, Messages: [{ Body: 'synthetic' }] });
  assert.deepEqual(await closing, { closed: true, uncertain: true, clean: false, deletePermitted: false });
  assert.equal(submitted, 0);
});

test('a completed empty receive and drained transport permit a certain local shutdown', async () => {
  const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
    if (command instanceof GetQueueAttributesCommand) return { $metadata: { httpStatusCode: 200 }, Attributes: attrs() };
    return { $metadata: { httpStatusCode: 200 }, Messages: [] };
  } };
  const receiver = createExperimentalInspectedSqsReceiver({ client, anchor, timeoutMs: 500 });
  const poller = createExperimentalSqsDlqPoller({ receive: x => receiver.receive(x), closeReceiveAndWait: () => receiver.closeAndWait(), ingress: { async submitBody() { throw new Error('unexpected'); } } });
  assert.equal((await poller.pollOnce()).status, 'empty');
  assert.deepEqual(await poller.closeAndWait(), { closed: true, uncertain: false, clean: false, deletePermitted: false });
  await assert.rejects(receiver.receive(options), /unavailable/);
});

test('inspects both sides of a single SQS receive and strips the receipt', async () => {
  const seen = [];
  const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
    seen.push(command);
    if (command instanceof GetQueueAttributesCommand) return { $metadata: { httpStatusCode: 200 }, Attributes: attrs() };
    assert.ok(command instanceof ReceiveMessageCommand);
    return { $metadata: { httpStatusCode: 200 }, Messages: [{ Body: 'synthetic', ReceiptHandle: 'secret', MessageId: 'id' }] };
  } };
  const receiver = createExperimentalInspectedSqsReceiver({ client, anchor, timeoutMs: 500 });
  assert.deepEqual(await receiver.receive(options), { Messages: [{ Body: 'synthetic' }] });
  assert.deepEqual(seen.map(x => x.constructor.name), ['GetQueueAttributesCommand', 'ReceiveMessageCommand', 'GetQueueAttributesCommand']);
  assert.deepEqual(seen[1].input, { QueueUrl: 'https://sqs.us-east-2.amazonaws.com/620444453976/synthetic-queue', MaxNumberOfMessages: 1, WaitTimeSeconds: 0, VisibilityTimeout: 30 });
  assert.equal(receiver.status().deletePermitted, false);
});

test('identity, configuration, timeouts and post-receive drift fail closed', async () => {
  for (const field of ['QueueArn', 'CreatedTimestamp', 'KmsMasterKeyId', 'MessageRetentionPeriod', 'RedrivePolicy', 'FifoQueue']) {
    for (const changedAt of [1, 2]) {
      let inspections = 0, reads = 0;
      const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
        if (command instanceof ReceiveMessageCommand) { reads++; return { $metadata: { httpStatusCode: 200 }, Messages: [{ Body: 'synthetic' }] }; }
        inspections++;
        return { $metadata: { httpStatusCode: 200 }, Attributes: { ...attrs(), ...(inspections === changedAt ? { [field]: 'unexpected' } : {}) } };
      } };
      const receiver = createExperimentalInspectedSqsReceiver({ client, anchor, timeoutMs: 500 });
      await assert.rejects(receiver.receive(options), /reconciliation/);
      assert.equal(reads, changedAt === 1 ? 0 : 1);
      assert.equal(receiver.status().poisoned, true);
      await assert.rejects(receiver.receive(options), /unavailable/);
    }
  }
  let calls = 0;
  const slow = createExperimentalInspectedSqsReceiver({ client: { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, send() { calls++; return new Promise(() => {}); } }, anchor, timeoutMs: 5 });
  await assert.rejects(slow.receive(options), /reconciliation/);
  assert.equal(calls, 1);
  await assert.rejects(slow.receive(options), /unavailable/);
  assert.throws(() => createExperimentalInspectedSqsReceiver({ client: { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, send() {} }, anchor: { ...anchor, account: 620444453976 }, timeoutMs: 5 }), /unavailable/);
  assert.throws(() => createExperimentalInspectedSqsReceiver({ client: { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, send() {} }, anchor: { ...anchor, name: 'synthetic.fifo' }, timeoutMs: 5 }), /unavailable/);
});

test('reports which queue operation failed without exposing provider errors', async () => {
  for (const [failureAt, expected] of [[1, 'queue_inspect_before'], [2, 'queue_receive_request'], [3, 'queue_inspect_after']]) {
    let calls = 0;
    const phases = [];
    const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
      if (++calls === failureAt) throw new Error('private-provider-details');
      if (command instanceof GetQueueAttributesCommand) return { $metadata: { httpStatusCode: 200 }, Attributes: attrs() };
      return { $metadata: { httpStatusCode: 200 }, Messages: [{ Body: 'synthetic' }] };
    } };
    const receiver = createExperimentalInspectedSqsReceiver({ client, anchor, timeoutMs: 500, progress: phase => phases.push(phase) });
    await assert.rejects(receiver.receive(options), error => error.message === 'SQS receiver requires reconciliation');
    assert.equal(phases.at(-1), expected);
    assert.equal(receiver.status().deletePermitted, false);
    assert.equal(receiver.status().poisoned, true);
  }
  for (const [driftAt, expected] of [[1, 'queue_attributes_before'], [2, 'queue_attributes_after']]) {
    let inspections = 0;
    const phases = [];
    const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
      if (command instanceof GetQueueAttributesCommand) return { $metadata: { httpStatusCode: 200 }, Attributes: { ...attrs(), ...(++inspections === driftAt ? { KmsMasterKeyId: 'unexpected' } : {}) } };
      return { $metadata: { httpStatusCode: 200 }, Messages: [] };
    } };
    const receiver = createExperimentalInspectedSqsReceiver({ client, anchor, timeoutMs: 500, progress: phase => phases.push(phase) });
    await assert.rejects(receiver.receive(options), /reconciliation/);
    assert.equal(phases.at(-1), expected);
    assert.equal(receiver.status().poisoned, true);
  }
});

test('late receive after timeout or close never releases a message or starts a post-check', async () => {
  for (const termination of ['timeout', 'close']) {
    let finishReceive, inspections = 0, receives = 0, signal;
    const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command, options) {
      if (command instanceof GetQueueAttributesCommand) { inspections++; return { $metadata: { httpStatusCode: 200 }, Attributes: attrs() }; }
      receives++; signal = options.abortSignal;
      return new Promise(resolve => { finishReceive = resolve; });
    } };
    const receiver = createExperimentalInspectedSqsReceiver({ client, anchor, timeoutMs: 10 });
    const pending = receiver.receive(options);
    while (!finishReceive) await new Promise(resolve => setImmediate(resolve));
    if (termination === 'close') receiver.close();
    if (termination === 'close') finishReceive({ $metadata: { httpStatusCode: 200 }, Messages: [{ Body: 'synthetic' }] });
    await assert.rejects(pending, /reconciliation/);
    assert.equal(signal.aborted, true);
    if (termination === 'timeout') {
      finishReceive({ $metadata: { httpStatusCode: 200 }, Messages: [{ Body: 'synthetic' }] });
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(inspections, 1);
    assert.equal(receives, 1);
    assert.equal(receiver.status().poisoned, true);
    await assert.rejects(receiver.receive(options), /unavailable/);
  }
});

test('closing during the final progress callback does not release a received body', async () => {
  const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
    if (command instanceof GetQueueAttributesCommand) return { $metadata: { httpStatusCode: 200 }, Attributes: attrs() };
    return { $metadata: { httpStatusCode: 200 }, Messages: [{ Body: 'synthetic' }] };
  } };
  let receiver;
  receiver = createExperimentalInspectedSqsReceiver({ client, anchor, timeoutMs: 500, progress: phase => { if (phase === 'queue_response') receiver.close(); } });
  await assert.rejects(receiver.receive(options), /reconciliation/);
  assert.equal(receiver.status().closed, true);
  assert.equal(receiver.status().poisoned, true);
  assert.equal(receiver.status().deletePermitted, false);
});

test('rejects SDK retries and never dispatches after delayed configuration times out', async () => {
  let sends = 0, resolveConfig;
  const configured = createExperimentalInspectedSqsReceiver({ client: { config: { maxAttempts: async () => 3, retryStrategy: async () => singleAttemptRetryStrategy }, send() { sends++; } }, anchor, timeoutMs: 50 });
  await assert.rejects(configured.receive(options), /reconciliation/);
  assert.equal(sends, 0);
  const delayed = createExperimentalInspectedSqsReceiver({ client: { config: { maxAttempts: () => new Promise(resolve => { resolveConfig = resolve; }), retryStrategy: async () => singleAttemptRetryStrategy }, send() { sends++; } }, anchor, timeoutMs: 5 });
  await assert.rejects(delayed.receive(options), /reconciliation/);
  resolveConfig(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends, 0);
  assert.equal(delayed.status().poisoned, true);
});

test('rejects custom retry strategy even when maxAttempts equals one', async () => {
  let sends = 0, release;
  const bad = createExperimentalInspectedSqsReceiver({ client: { config: { maxAttempts: async () => 1, retryStrategy: async () => ({ mode: 'standard' }) }, send() { sends++; } }, anchor, timeoutMs: 50 });
  await assert.rejects(bad.receive(options), /reconciliation/);
  assert.equal(sends, 0);
  const delayed = createExperimentalInspectedSqsReceiver({ client: { config: { maxAttempts: async () => 1, retryStrategy: () => new Promise(resolve => { release = resolve; }) }, send() { sends++; } }, anchor, timeoutMs: 5 });
  const pending = delayed.receive(options);
  await assert.rejects(pending, /reconciliation/);
  release(singleAttemptRetryStrategy);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends, 0);
  bad.close(); delayed.close();
});

test('real SDK serializes a bounded receive against an isolated loopback endpoint', async (t) => {
  const calls = [];
  let failReceive = false;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const action = request.headers['x-amz-target'];
    calls.push({ action, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    response.setHeader('content-type', 'application/x-amz-json-1.0');
    if (action === 'AmazonSQS.GetQueueAttributes') {
      const attributes = calls.at(-1).body.AttributeNames;
      if (attributes.includes('FifoQueue')) { response.statusCode = 400; response.end(JSON.stringify({ __type: 'InvalidAttributeName', message: 'Unknown Attribute FifoQueue' })); }
      else response.end(JSON.stringify({ Attributes: attrs() }));
    }
    else if (action === 'AmazonSQS.ReceiveMessage' && !failReceive) response.end(JSON.stringify({ Messages: [{ MessageId: 'synthetic-id', Body: 'synthetic', MD5OfBody: createHash('md5').update('synthetic').digest('hex'), ReceiptHandle: 'private-handle' }] }));
    else { response.statusCode = 500; response.end(JSON.stringify({ __type: 'InternalError', message: 'fixture' })); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = new SQSClient({ region: 'us-east-2', endpoint: `http://127.0.0.1:${server.address().port}`, useQueueUrlAsEndpoint: false, credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' }, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy });
  t.after(() => client.destroy());
  const receiver = createExperimentalInspectedSqsReceiver({ client, anchor, timeoutMs: 1000 });
  let received;
  try { received = await receiver.receive(options); }
  catch (error) { assert.fail(`isolated SDK request failed: ${error.message}; actions=${JSON.stringify(calls.map(call => call.action))}`); }
  assert.deepEqual(received, { Messages: [{ Body: 'synthetic' }] });
  assert.deepEqual(calls.map(call => call.action), ['AmazonSQS.GetQueueAttributes', 'AmazonSQS.ReceiveMessage', 'AmazonSQS.GetQueueAttributes']);
  assert.deepEqual(calls[1].body, { QueueUrl: 'https://sqs.us-east-2.amazonaws.com/620444453976/synthetic-queue', MaxNumberOfMessages: 1, WaitTimeSeconds: 0, VisibilityTimeout: 30 });
  calls.length = 0;
  failReceive = true;
  await assert.rejects(receiver.receive(options), /reconciliation/);
  assert.deepEqual(calls.map(call => call.action), ['AmazonSQS.GetQueueAttributes', 'AmazonSQS.ReceiveMessage']);
});
