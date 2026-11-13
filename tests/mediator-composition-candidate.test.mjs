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
import { createExperimentalMediatorComposition, mediatorBindingBytes } from '../server/intake/mediator-composition-candidate.mjs';
import { createMediatorRequestSigner } from '../server/intake/mediator-request-signer.mjs';

test('signed certificate binding connects HTTP to the exact inspected authority', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-mediated-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key'), '-out', join(dir, 'cert'), '-days', '1', '-subj', '/CN=fixture'], { stdio: 'ignore' });
    const pem = readFileSync(join(dir, 'cert'), 'utf8');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const table = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
    const identity = { table: table.tableName, installationId: 'install', storeId: 'store', generationId: 'gen', epochId: 'epoch' };
    const payload = { format: 1, installationId: 'install', storeId: 'store', rootVersion: '7', table };
    const anchorBytes = authorityAnchorSigningBytes(payload);
    const expectedAnchorDigest = createHash('sha256').update(anchorBytes).digest('hex');
    const envelope = { payload, signature: sign(null, anchorBytes, privateKey).toString('base64url') };
    const binding = { installationId: 'install', storeId: 'store', generationId: 'gen', epochId: 'epoch', apiId: 'abcde', certificateSha256: new X509Certificate(pem).fingerprint256.replaceAll(':', '').toLowerCase(), anchorDigest: expectedAnchorDigest, rootVersion: '7' };
    const bindingBytes = mediatorBindingBytes(binding);
    const bindingSignature = sign(null, bindingBytes, privateKey).toString('base64url');
    const expectedBindingDigest = createHash('sha256').update(bindingBytes).digest('hex');
    const calls = [];
    let holdWrite = false, releaseWrite, writeEntered;
    const client = { config: { retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
      calls.push(command);
      if (command instanceof TransactWriteItemsCommand) {
        if (holdWrite) { writeEntered(); return new Promise(resolve => { releaseWrite = resolve; }); }
        return { $metadata: { httpStatusCode: 200 } };
      }
      assert.ok(command instanceof DescribeTableCommand);
      return { $metadata: { httpStatusCode: 200 }, Table: { TableName: table.tableName, TableId: table.tableId, TableArn: `arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
    } };
    const args = { client, identity, envelope, publicKey, expectedRootVersion: '7', expectedAnchorDigest, binding, bindingSignature, expectedBindingDigest, timeoutMs: 200 };
    assert.throws(() => createExperimentalMediatorComposition({ ...args, identity: { ...identity, generationId: 'other' } }), /unavailable/);
    assert.throws(() => createExperimentalMediatorComposition({ ...args, binding: { ...binding, certificateSha256: '0'.repeat(64) } }), /unavailable/);
    assert.equal(calls.length, 0);
    const mediator = createExperimentalMediatorComposition(args);
    const event = { version: '2.0', rawPath: '/v1/authority/reserve', isBase64Encoded: false, requestContext: { apiId: 'abcde', http: { method: 'POST' }, authentication: { clientCert: { clientCertPem: pem } } }, body: JSON.stringify({ operationId: 'op', operationType: 'nonce', expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) }) };
    const requestSigner = createMediatorRequestSigner({ privateKey: createPrivateKey(readFileSync(join(dir, 'key'))), certificatePem: pem, apiId: 'abcde' });
    assert.throws(() => createMediatorRequestSigner({ privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey, certificatePem: pem, apiId: 'abcde' }), /unavailable/);
    event.headers = requestSigner.sign(event.rawPath, event.body);
    const result = await mediator.handler(event);
    assert.equal(result.statusCode, 200);
    assert.equal(JSON.parse(result.body).ack, false);
    assert.deepEqual(calls.map(call => call.constructor), [DescribeTableCommand, TransactWriteItemsCommand, DescribeTableCommand]);
    mediator.close();

    // Closing the signed HTTP composition must retain the underlying SDK
    // mutation, even if its caller times out or disconnects.
    holdWrite = true;
    calls.length = 0;
    const entered = new Promise(resolve => { writeEntered = resolve; });
    const drainingMediator = createExperimentalMediatorComposition(args);
    const request = drainingMediator.handler(event);
    await entered;
    let drained = false;
    const closing = drainingMediator.closeAndWait().then(value => { drained = true; return value; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(drained, false);
    assert.equal(drainingMediator.status().closed, true);
    assert.equal(drainingMediator.status().pending, 1);
    releaseWrite({ $metadata: { httpStatusCode: 200 } });
    assert.equal((await request).statusCode, 503);
    assert.equal((await closing).uncertain, true);
    assert.deepEqual(calls.map(call => call.constructor), [DescribeTableCommand, TransactWriteItemsCommand]);
    assert.equal((await drainingMediator.handler(event)).statusCode, 503);
    assert.equal(calls.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
