import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { GetQueueAttributesCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { snsStringToSign } from '../server/ses-events.mjs';
import { observeSyntheticKmsQueue } from '../scripts/sns-dlq-kms-observe.mjs';
import { assertDrillIdentity } from '../scripts/kms-drill-identity.mjs';

test('synthetic KMS observation verifies signed SNS content after inspected receive', async () => {
  {
    const key = readFileSync(new URL('./fixtures/sns-synthetic-cert/key.pem', import.meta.url)), cert = readFileSync(new URL('./fixtures/sns-synthetic-cert/cert.pem', import.meta.url));
    const topic = 'arn:aws:sns:us-east-2:620444453976:posta-sns-dlq-drill-12345678-DrillTopic-abc';
    const marker = 'POSTA_SYNTHETIC_DLQ_DRILL_0123456789abcdef0123456789abcdef';
    const messageId = 'synthetic-id';
    const anchor = { account: '620444453976', region: 'us-east-2', name: 'posta-sns-dlq-drill-12345678-DrillQueue-abc', createdTimestamp: '1700000000', retentionSeconds: '3600', kmsKeyArn: 'arn:aws:kms:us-east-2:620444453976:key/11111111-2222-3333-4444-555555555555' };
    const envelope = { Type: 'Notification', Message: marker, MessageId: messageId, TopicArn: topic, Timestamp: '2026-11-09T00:00:00.000Z', SignatureVersion: '2', SigningCertURL: 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-0123456789abcdef0123456789abcdef.pem' };
    envelope.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(envelope)), key).toString('base64');
    let body = JSON.stringify(envelope), receives = 0, drift = false;
    const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
      if (command instanceof GetQueueAttributesCommand) return { $metadata: { httpStatusCode: 200 }, Attributes: { QueueArn: `arn:aws:sqs:${anchor.region}:${anchor.account}:${anchor.name}`, CreatedTimestamp: anchor.createdTimestamp, MessageRetentionPeriod: anchor.retentionSeconds, KmsMasterKeyId: drift ? 'wrong' : anchor.kmsKeyArn } };
      assert.ok(command instanceof ReceiveMessageCommand); receives++;
      return { $metadata: { httpStatusCode: 200 }, ...(body === null ? {} : { Messages: [{ Body: body, ReceiptHandle: 'private' }] }) };
    } };
    const phases = [];
    const args = { client, anchor, topic, marker, messageId, fetchCertificate: async () => new Response(cert), progress: phase => phases.push(phase) };
    assert.deepEqual(await observeSyntheticKmsQueue(args), { status: 'verified', deletePermitted: false });
    assert.deepEqual(phases, ['queue_receive', 'queue_inspect_before', 'queue_attributes_before', 'queue_receive_request', 'queue_inspect_after', 'queue_attributes_after', 'queue_response', 'envelope', 'signature']);
    body = JSON.stringify({ ...envelope, Signature: Buffer.from('bad').toString('base64') });
    await assert.rejects(observeSyntheticKmsQueue(args), /reconciliation/);
    body = JSON.stringify({ ...envelope, Message: 'different' });
    await assert.rejects(observeSyntheticKmsQueue(args), /reconciliation/);
    body = null;
    assert.deepEqual(await observeSyntheticKmsQueue(args), { status: 'empty', deletePermitted: false });
    drift = true;
    await assert.rejects(observeSyntheticKmsQueue(args), /reconciliation/);
    assert.equal(receives, 4);
  }
});

test('synthetic observer process rejects invalid input without exposing it', () => {
  const result = spawnSync(process.execPath, ['scripts/run-sns-dlq-kms-observe.mjs'], { input: '{"secret":"synthetic-secret"}', encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), { status: 'inconclusive', deletePermitted: false, phase: 'input' });
  assert.ok(!result.stdout.includes('synthetic-secret'));
  assert.equal(result.stderr, '');
});

test('SDK identity must match the CLI caller before observing SQS', async () => {
  const expected = 'arn:aws:iam::620444453976:root';
  const response = { Account: '620444453976', Arn: expected, $metadata: { httpStatusCode: 200 } };
  const sts = { async send() { return response; } };
  await assertDrillIdentity(sts, expected);
  response.Arn = 'arn:aws:iam::620444453976:user/other';
  await assert.rejects(assertDrillIdentity(sts, expected));
  response.Arn = expected;
  response.Account = '000000000000';
  await assert.rejects(assertDrillIdentity(sts, expected));
});

test('real SDK and signed synthetic notification compose through loopback', async () => {
  const calls = [];
  let body = '', anchor;
  const server = createServer((request, response) => {
    const action = request.headers['x-amz-target'];
    calls.push(action);
    response.setHeader('content-type', 'application/x-amz-json-1.0');
    if (action === 'AmazonSQS.GetQueueAttributes') response.end(JSON.stringify({ Attributes: { QueueArn: `arn:aws:sqs:${anchor.region}:${anchor.account}:${anchor.name}`, CreatedTimestamp: anchor.createdTimestamp, MessageRetentionPeriod: anchor.retentionSeconds, KmsMasterKeyId: anchor.kmsKeyArn } }));
    else if (action === 'AmazonSQS.ReceiveMessage') response.end(JSON.stringify({ Messages: [{ Body: body, MessageId: 'fixture', MD5OfBody: createHash('md5').update(body).digest('hex'), ReceiptHandle: 'private' }] }));
    else { response.statusCode = 400; response.end('{}'); }
  });
  let client;
  try {
    const key = readFileSync(new URL('./fixtures/sns-synthetic-cert/key.pem', import.meta.url)), cert = readFileSync(new URL('./fixtures/sns-synthetic-cert/cert.pem', import.meta.url));
    const topic = 'arn:aws:sns:us-east-2:620444453976:posta-sns-dlq-drill-12345678-DrillTopic-abc';
    const marker = 'POSTA_SYNTHETIC_DLQ_DRILL_0123456789abcdef0123456789abcdef';
    anchor = { account: '620444453976', region: 'us-east-2', name: 'posta-sns-dlq-drill-12345678-DrillQueue-abc', createdTimestamp: '1700000000', retentionSeconds: '3600', kmsKeyArn: 'arn:aws:kms:us-east-2:620444453976:key/11111111-2222-3333-4444-555555555555' };
    const envelope = { Type: 'Notification', Message: marker, MessageId: 'synthetic-id', TopicArn: topic, Timestamp: '2026-11-09T00:00:00.000Z', SignatureVersion: '2', SigningCertURL: 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-0123456789abcdef0123456789abcdef.pem' };
    envelope.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(envelope)), key).toString('base64');
    body = JSON.stringify(envelope);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    client = new SQSClient({ region: 'us-east-2', endpoint: `http://127.0.0.1:${server.address().port}`, useQueueUrlAsEndpoint: false, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy, credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' } });
    assert.deepEqual(await observeSyntheticKmsQueue({ client, anchor, topic, marker, messageId: 'synthetic-id', fetchCertificate: async () => new Response(cert) }), { status: 'verified', deletePermitted: false });
    assert.deepEqual(calls, ['AmazonSQS.GetQueueAttributes', 'AmazonSQS.ReceiveMessage', 'AmazonSQS.GetQueueAttributes']);
    body = JSON.stringify({ ...envelope, Signature: Buffer.from('invalid').toString('base64') });
    await assert.rejects(observeSyntheticKmsQueue({ client, anchor, topic, marker, messageId: 'synthetic-id', fetchCertificate: async () => new Response(cert) }), /reconciliation/);
    assert.equal(calls.filter(action => action === 'AmazonSQS.ReceiveMessage').length, 2);
    assert.equal(calls.some(action => action === 'AmazonSQS.DeleteMessage'), false);
  } finally {
    client?.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
});
