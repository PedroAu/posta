// Synthetic integration against a DynamoDB Local process inside the isolated
// VM only. This explicitly uses loopback and fake credentials, never AWS.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { CreateTableCommand, DynamoDBClient, PutItemCommand, TransactGetItemsCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';
import { mediatorBindingBytes } from '../server/intake/mediator-composition-candidate.mjs';
import { buildFreshnessReservation } from '../server/intake/freshness-dynamo-protocol.mjs';
import { buildExperimentalGenerationHandoverFinalization, buildGenerationHandoverObservation, buildGenerationHandoverTransaction, generationHandoverSigningBytes, inspectExperimentalGenerationFinalizationObservation, inspectGenerationHandoverObservation, verifyGenerationHandover } from '../server/intake/generation-handover.mjs';

const client = new DynamoDBClient({ endpoint: 'http://127.0.0.1:18000', region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1 });
const tableName = 'posta-local-generation-fixture';
const digest = input => createHash('sha256').update(input).digest('hex');
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const table = { account: '620444453976', region: 'us-east-2', tableName, tableId: '01234567-89ab-cdef-0123-456789abcdef' };
const mkAnchor = (storeId, rootVersion) => {
  const payload = { format: 1, installationId: 'synthetic', storeId, rootVersion, table };
  const bytes = authorityAnchorSigningBytes(payload);
  return { envelope: { payload, signature: sign(null, bytes, privateKey).toString('base64url') }, digest: digest(bytes) };
};
const s = value => ({ S: value }), n = value => ({ N: value });

async function setup(storeId) {
  const old = mkAnchor(storeId, '1'), next = mkAnchor(storeId, '2');
  const oldBinding = { installationId: 'synthetic', storeId, generationId: 'old', epochId: 'epoch1', apiId: 'abcde', certificateSha256: 'a'.repeat(64), anchorDigest: old.digest, rootVersion: '1' };
  const newBinding = { ...oldBinding, generationId: 'new', epochId: 'epoch2', certificateSha256: 'b'.repeat(64), anchorDigest: next.digest, rootVersion: '2' };
  const payload = { format: 1, handoverId: `id-${storeId}`, installationId: 'synthetic', storeId, oldGenerationId: 'old', newGenerationId: 'new', oldEpochId: 'epoch1', newEpochId: 'epoch2', oldRootVersion: '1', newRootVersion: '2', oldBindingDigest: digest(mediatorBindingBytes(oldBinding)), newBindingDigest: digest(mediatorBindingBytes(newBinding)), oldHead: { position: '4', version: '8', commitment: 'e'.repeat(64), snapshot: 'f'.repeat(64) }, newGenesis: { position: '0', version: '9', commitment: '1'.repeat(64), snapshot: '2'.repeat(64) } };
  const bytes = generationHandoverSigningBytes(payload);
  const verified = verifyGenerationHandover({ envelope: { payload, signature: sign(null, bytes, privateKey).toString('base64url') }, publicKey, oldBinding, newBinding, oldAnchor: old.envelope, newAnchor: next.envelope, expectedDigest: digest(bytes) });
  const pk = s(`INSTALL#synthetic#STORE#${storeId}`);
  await client.send(new PutItemCommand({ TableName: tableName, Item: { pk, sk: s('STATE'), protocol: n('1'), installation_id: s('synthetic'), store_id: s(storeId), generation_id: s('old'), epoch_id: s('epoch1'), version: n('8'), position: n('4'), commitment: s('e'.repeat(64)), state: s('CONFIRMED') } }));
  await client.send(new PutItemCommand({ TableName: tableName, Item: { pk, sk: s('GEN#old'), generation_id: s('old'), binding_digest: s(payload.oldBindingDigest) } }));
  const reservation = buildFreshnessReservation({ table: tableName, installationId: 'synthetic', storeId, generationId: 'old', epochId: 'epoch1', operationId: 'late', operationType: 'nonce', expectedVersion: '8', previousPosition: '4', previousCommitment: 'e'.repeat(64) });
  return { verified, reservation, pk };
}

async function cancelled(request) {
  await assert.rejects(client.send(new TransactWriteItemsCommand(request)), error => error.name === 'TransactionCanceledException' && error.CancellationReasons?.some(item => item.Code === 'ConditionalCheckFailed'));
}

async function delayedResponseDrop() {
  let capture, release, dropped, rejectCapture, rejectDropped;
  const captured = new Promise((resolve, reject) => { capture = resolve; rejectCapture = reject; });
  const gate = new Promise(resolve => { release = resolve; });
  const responseDropped = new Promise((resolve, reject) => { dropped = resolve; rejectDropped = reject; });
  const sockets = new Set();
  let requests = 0;
  const server = createServer(downstream => {
    sockets.add(downstream);
    downstream.on('close', () => sockets.delete(downstream));
    downstream.on('error', () => {});
    let buffer = Buffer.alloc(0), forwarding = false;
    downstream.on('data', chunk => {
      if (forwarding) return;
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const headers = buffer.subarray(0, end).toString('latin1');
      const length = /^content-length:\s*(\d+)\s*$/im.exec(headers);
      if (!length || !/^x-amz-target:\s*DynamoDB_20120810.TransactWriteItems\s*$/im.test(headers) || Number(length[1]) > 1024 * 1024) { rejectCapture(new Error('invalid proxy request')); downstream.destroy(); return; }
      if (buffer.length < end + 4 + Number(length[1])) return;
      if (buffer.length !== end + 4 + Number(length[1]) || ++requests !== 1) { rejectCapture(new Error('invalid proxy framing')); downstream.destroy(); return; }
      forwarding = true;
      capture();
      gate.then(() => {
        const upstream = connect(18000, '127.0.0.1');
        sockets.add(upstream);
        upstream.on('close', () => sockets.delete(upstream));
        upstream.on('error', error => { rejectDropped(error); downstream.destroy(); });
        upstream.once('connect', () => upstream.write(buffer));
        upstream.once('data', data => {
          if (!data.toString('latin1').startsWith('HTTP/1.1 200 ')) { rejectDropped(new Error('transaction did not return success')); }
          else dropped();
          upstream.destroy(); downstream.destroy();
        });
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { port: server.address().port, captured, release, responseDropped, async close() { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); } };
}

try {
  await client.send(new CreateTableCommand({ TableName: tableName, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }] }));
  const first = await setup('rotation-first');
  const read = async v => inspectGenerationHandoverObservation(v, await client.send(new TransactGetItemsCommand(buildGenerationHandoverObservation(v))));
  assert.equal((await read(first.verified)).remoteState, 'UNCERTAIN');
  // Ignore the transaction's response to simulate loss after a confirmed commit.
  await client.send(new TransactWriteItemsCommand(buildGenerationHandoverTransaction(first.verified)));
  assert.equal((await read(first.verified)).remoteState, 'HANDOVER_RECORDED');
  await cancelled(first.reservation);
  const premature = buildFreshnessReservation({ table: tableName, installationId: 'synthetic', storeId: 'rotation-first', generationId: 'new', epochId: 'epoch2', operationId: 'premature', operationType: 'nonce', expectedVersion: '9', previousPosition: '0', previousCommitment: '1'.repeat(64) });
  await cancelled(premature);
  const finish = buildExperimentalGenerationHandoverFinalization(first.verified);
  await client.send(new TransactWriteItemsCommand(finish));
  await cancelled(finish);
  await cancelled(first.reservation);
  await client.send(new TransactWriteItemsCommand(premature));
  const second = await setup('reservation-first');
  await client.send(new TransactWriteItemsCommand(second.reservation));
  await cancelled(buildGenerationHandoverTransaction(second.verified));
  assert.equal((await read(second.verified)).remoteState, 'UNCERTAIN');
  const reused = await setup('reused');
  await client.send(new PutItemCommand({ TableName: tableName, Item: { pk: reused.pk, sk: s('GEN#new') } }));
  await cancelled(buildGenerationHandoverTransaction(reused.verified));
  assert.equal((await read(reused.verified)).remoteState, 'UNCERTAIN');
  const network = await setup('network-loss');
  const proxy = await delayedResponseDrop();
  const losingClient = new DynamoDBClient({ endpoint: `http://127.0.0.1:${proxy.port}`, region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1 });
  try {
    const result = losingClient.send(new TransactWriteItemsCommand(buildGenerationHandoverTransaction(network.verified))).then(() => 'unexpected-success', () => 'response-lost');
    await proxy.captured;
    assert.equal((await read(network.verified)).remoteState, 'UNCERTAIN');
    proxy.release();
    await proxy.responseDropped;
    assert.equal(await result, 'response-lost');
    assert.equal((await read(network.verified)).remoteState, 'HANDOVER_RECORDED');
    await cancelled(network.reservation);
  } finally { losingClient.destroy(); await proxy.close(); }
  const finalLoss = await setup('finalization-loss');
  await client.send(new TransactWriteItemsCommand(buildGenerationHandoverTransaction(finalLoss.verified)));
  const finalProxy = await delayedResponseDrop();
  const finalClient = new DynamoDBClient({ endpoint: `http://127.0.0.1:${finalProxy.port}`, region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1 });
  const observeFinal = async () => inspectExperimentalGenerationFinalizationObservation(finalLoss.verified, await client.send(new TransactGetItemsCommand(buildGenerationHandoverObservation(finalLoss.verified))));
  try {
    const pending = finalClient.send(new TransactWriteItemsCommand(buildExperimentalGenerationHandoverFinalization(finalLoss.verified))).then(() => 'unexpected-success', () => 'response-lost');
    await finalProxy.captured;
    assert.equal((await observeFinal()).remoteState, 'UNCERTAIN');
    finalProxy.release();
    await finalProxy.responseDropped;
    assert.equal(await pending, 'response-lost');
    assert.equal((await observeFinal()).remoteState, 'FINALIZATION_RECORDED');
    await cancelled(finalLoss.reservation);
  } finally { finalClient.destroy(); await finalProxy.close(); }
  console.log(JSON.stringify({ synthetic: true, recordedAfterLostResponse: true, actualConnectionLossAfterCommit: true, finalizationObservedAfterConnectionLoss: true, staleReservationBlocked: true, prematureGenerationBlocked: true, finalizationOnce: true, newGenerationReservationAfterFinalization: true, reservationFirstBlockedHandover: true, reusedGenerationBlocked: true, production: false }));
} finally { client.destroy(); }
