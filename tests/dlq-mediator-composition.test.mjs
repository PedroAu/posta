import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, generateKeyPairSync, sign, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DescribeTableCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';
import { createExperimentalDlqMediatorComposition, dlqMediatorBindingBytes } from '../server/intake/dlq-mediator-composition.mjs';
import { createMediatorRequestSigner } from '../server/intake/mediator-request-signer.mjs';

test('signed DLQ identity binds certificate, generation and session to domain transaction', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-dlq-compose-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key'), '-out', join(dir, 'cert'), '-days', '1', '-subj', '/CN=fixture'], { stdio: 'ignore' });
    const pem = readFileSync(join(dir, 'cert'), 'utf8');
    const keys = generateKeyPairSync('ed25519');
    const table = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
    const payload = { format: 1, installationId: 'install', storeId: 'dlq', rootVersion: '7', table };
    const anchorBytes = authorityAnchorSigningBytes(payload);
    const expectedAnchorDigest = createHash('sha256').update(anchorBytes).digest('hex');
    const envelope = { payload, signature: sign(null, anchorBytes, keys.privateKey).toString('base64url') };
    const binding = { installationId: 'install', generationId: 'gen', epochId: 'epoch', sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', apiId: 'abcde', certificateSha256: new X509Certificate(pem).fingerprint256.replaceAll(':', '').toLowerCase(), anchorDigest: expectedAnchorDigest, rootVersion: '7' };
    const bytes = dlqMediatorBindingBytes(binding);
    const calls = [];
    const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
      calls.push(command);
      if (command instanceof TransactWriteItemsCommand) return { $metadata: { httpStatusCode: 200 } };
      assert.ok(command instanceof DescribeTableCommand);
      return { $metadata: { httpStatusCode: 200 }, Table: { TableName: table.tableName, TableId: table.tableId, TableArn: `arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
    } };
    const args = { client, envelope, publicKey: keys.publicKey, expectedRootVersion: '7', expectedAnchorDigest, binding, bindingSignature: sign(null, bytes, keys.privateKey).toString('base64url'), expectedBindingDigest: createHash('sha256').update(bytes).digest('hex'), timeoutMs: 200 };
    for (const changed of [{ sessionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }, { generationId: 'old' }, { certificateSha256: '0'.repeat(64) }]) assert.throws(() => createExperimentalDlqMediatorComposition({ ...args, binding: { ...binding, ...changed } }), /unavailable/);
    assert.throws(() => createExperimentalDlqMediatorComposition({ ...args, expectedRootVersion: '6' }), /unavailable/);
    assert.equal(calls.length, 0);
    const mediator = createExperimentalDlqMediatorComposition(args);
    const signer = createMediatorRequestSigner({ privateKey: createPrivateKey(readFileSync(join(dir, 'key'))), certificatePem: pem, apiId: 'abcde' });
    const claim = { version: '2.0', rawPath: '/v1/authority/dlqClaimSession', isBase64Encoded: false, requestContext: { apiId: 'abcde', http: { method: 'POST' }, authentication: { clientCert: { clientCertPem: pem } } }, body: '{}' };
    claim.headers = signer.sign(claim.rawPath, claim.body);
    assert.equal((await mediator.handler(claim)).statusCode, 200);
    const event = { version: '2.0', rawPath: '/v1/authority/dlqBegin', isBase64Encoded: false, requestContext: { apiId: 'abcde', http: { method: 'POST' }, authentication: { clientCert: { clientCertPem: pem } } }, body: JSON.stringify({ reservationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'read' }) };
    event.headers = signer.sign(event.rawPath, event.body);
    const result = await mediator.handler(event);
    assert.equal(result.statusCode, 200);
    assert.deepEqual(JSON.parse(result.body), { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false });
    assert.deepEqual(calls.map(call => call.constructor), [DescribeTableCommand, TransactWriteItemsCommand, DescribeTableCommand, DescribeTableCommand, TransactWriteItemsCommand, DescribeTableCommand]);
    assert.equal(calls[1].input.TransactItems[0].Put.Item.session_id.S, binding.sessionId);
    const guard = calls[4].input.TransactItems.at(-2).ConditionCheck;
    assert.equal(guard.Key.pk.S, 'DLQ#install');
    assert.equal(guard.ExpressionAttributeValues[':session'].S, binding.sessionId);
    assert.equal(calls[4].input.TransactItems.at(-1).ConditionCheck.Key.pk.S, 'DLQROOT#install');
    mediator.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
