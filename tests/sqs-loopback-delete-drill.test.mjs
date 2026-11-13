import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { SQSClient } from '@aws-sdk/client-sqs';
import { createSqsLoopbackDeleteDrill } from '../server/intake/sqs-loopback-delete-drill.mjs';

test('drill uses a private receipt and deletes only after simulated persistence', async t => {
  const calls = [];
  let failDelete = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const operation = req.headers['x-amz-target'];
    calls.push(operation);
    res.setHeader('content-type', 'application/x-amz-json-1.0');
    if (operation === 'AmazonSQS.ReceiveMessage') {
      res.end(JSON.stringify({ Messages: [{ Body: 'fixture', MD5OfBody: createHash('md5').update('fixture').digest('hex'), ReceiptHandle: 'private-fixture' }] }));
    } else if (operation === 'AmazonSQS.DeleteMessage') {
      assert.equal(JSON.parse(Buffer.concat(chunks).toString()).ReceiptHandle, 'private-fixture');
      if (failDelete) { res.statusCode = 500; res.end('{}'); } else res.end('{}');
    } else { res.statusCode = 400; res.end('{}'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const client = new SQSClient({ region: 'us-east-2', endpoint, credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' }, maxAttempts: 1 });
  t.after(() => client.destroy());
  const consumer = createSqsLoopbackDeleteDrill({ client, endpoint, persist: async body => { assert.equal(body, 'fixture'); calls.push('persist'); return { durable: true, authorityHeld: true }; } });
  assert.deepEqual(await consumer.pollOnce(), { status: 'deleted' });
  assert.deepEqual(calls, ['AmazonSQS.ReceiveMessage', 'persist', 'AmazonSQS.DeleteMessage']);
  assert.equal(consumer.status().productionReady, false);

  calls.length = 0;
  const refused = createSqsLoopbackDeleteDrill({ client, endpoint, persist: async () => ({ durable: true, authorityHeld: false }) });
  await assert.rejects(refused.pollOnce(), /reconciliation/);
  await assert.rejects(refused.pollOnce(), /unavailable/);
  assert.deepEqual(calls, ['AmazonSQS.ReceiveMessage']);

  calls.length = 0;
  let release;
  let entered;
  const enteredPersistence = new Promise(resolve => { entered = resolve; });
  const closing = createSqsLoopbackDeleteDrill({ client, endpoint, persist: () => { entered(); return new Promise(resolve => { release = resolve; }); } });
  const pending = closing.pollOnce();
  await enteredPersistence;
  closing.close();
  release({ durable: true, authorityHeld: true });
  await assert.rejects(pending, /reconciliation/);
  assert.deepEqual(calls, ['AmazonSQS.ReceiveMessage']);

  calls.length = 0;
  failDelete = true;
  const unknown = createSqsLoopbackDeleteDrill({ client, endpoint, persist: async () => ({ durable: true, authorityHeld: true }) });
  await assert.rejects(unknown.pollOnce(), /reconciliation/);
  await assert.rejects(unknown.pollOnce(), /unavailable/);
  assert.deepEqual(calls, ['AmazonSQS.ReceiveMessage', 'AmazonSQS.DeleteMessage']);
  assert.throws(() => createSqsLoopbackDeleteDrill({ client, endpoint: 'https://sqs.us-east-2.amazonaws.com', persist: async () => ({}) }), /unavailable/);
});
