import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { DescribeTableCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { authorityAnchorSigningBytes, verifySignedAuthorityAnchor } from '../server/intake/signed-authority-anchor.mjs';
import { createSignedInspectedDynamoAuthority } from '../server/intake/inspected-dynamo-authority.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/freshness-dynamo-client.mjs';

const table = Object.freeze({ account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' });
const payload = Object.freeze({ format: 1, installationId: 'install', storeId: 'store', rootVersion: '7', table });
const identity = Object.freeze({ table: table.tableName, installationId: 'install', storeId: 'store', generationId: 'g', epochId: 'e' });
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const expectedAnchorDigest = createHash('sha256').update(authorityAnchorSigningBytes(payload)).digest('hex');
const envelope = value => ({ payload: value, signature: sign(null, authorityAnchorSigningBytes(value), privateKey).toString('base64url') });
const verify = (value, extra = {}) => verifySignedAuthorityAnchor({ envelope: value, publicKey, expectedInstallationId: 'install', expectedStoreId: 'store', expectedRootVersion: '7', expectedAnchorDigest, ...extra });

test('assinatura vincula identidade da instalação, store, versão e tabela', () => {
  const result = verify(envelope(payload));
  assert.deepEqual(result, { table, clean: false, admission: false, ack: false });
  const original = envelope(payload);
  for (const changed of [{ ...payload, installationId: 'other' }, { ...payload, storeId: 'other' }, { ...payload, rootVersion: '8' }, { ...payload, table: { ...table, tableId: '01234567-89ab-cdef-0123-456789abcdee' } }]) {
    assert.throws(() => verify({ ...original, payload: changed }), /unavailable/);
  }
  assert.throws(() => verify(original, { expectedRootVersion: '8' }), /unavailable/);
  assert.throws(() => verify(original, { publicKey: generateKeyPairSync('ed25519').publicKey }), /unavailable/);
  assert.throws(() => verify(original, { publicKey: privateKey }), /unavailable/);
  assert.throws(() => verify({ ...original, signature: `${original.signature}=` }), /unavailable/);
  const equivocated = { ...payload, table: { ...table, tableId: '01234567-89ab-cdef-0123-456789abcdee' } };
  assert.throws(() => verify(envelope(equivocated)), /unavailable/);
  assert.throws(() => verify(original, { expectedAnchorDigest: 'bad' }), /unavailable/);
  assert.throws(() => verify(original, { expectedAnchorDigest: 'b'.repeat(64) }), /unavailable/);
});

test('composição assinada valida antes de consultar ou mutar tabela', async () => {
  let calls = 0;
  const client = { config: { retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
    calls++;
    if (command instanceof TransactWriteItemsCommand) return { $metadata: { httpStatusCode: 200 } };
    assert.ok(command instanceof DescribeTableCommand);
    return { $metadata: { httpStatusCode: 200 }, Table: { TableName: table.tableName, TableId: table.tableId, TableArn: `arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
  } };
  const args = { client, identity, envelope: envelope(payload), publicKey, expectedRootVersion: '7', expectedAnchorDigest, expectedBindingDigest: 'c'.repeat(64), timeoutMs: 100 };
  assert.throws(() => createSignedInspectedDynamoAuthority({ ...args, expectedRootVersion: '8' }), /unavailable/);
  assert.throws(() => createSignedInspectedDynamoAuthority({ ...args, expectedAnchorDigest: 'b'.repeat(64) }), /unavailable/);
  assert.throws(() => createSignedInspectedDynamoAuthority({ ...args, expectedBindingDigest: undefined }), /unavailable/);
  assert.equal(calls, 0);
  const authority = createSignedInspectedDynamoAuthority(args);
  const result = await authority.reserve({ operationId: 'op', operationType: 'nonce', expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) });
  assert.equal(result.transport, 'RESPONSE_RECEIVED'); assert.equal(result.ack, false); assert.equal(calls, 3);
  authority.close();
});
