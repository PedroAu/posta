// Synthetic records only. Caller supplies a newly created disposable table;
// no AWS resource is created, deleted or selected by this scenario itself.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { PutItemCommand, TransactGetItemsCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';
import { mediatorBindingBytes } from '../server/intake/mediator-composition-candidate.mjs';
import { buildFreshnessReservation } from '../server/intake/freshness-dynamo-protocol.mjs';
import { buildGenerationHandoverObservation, buildGenerationHandoverTransaction, generationHandoverSigningBytes, inspectGenerationHandoverObservation, verifyGenerationHandover } from '../server/intake/generation-handover.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const s = value => ({ S: value }), n = value => ({ N: value });
const expect = (condition, message) => { if (!condition) throw new Error(message); };

export async function exerciseSyntheticGeneration({ client, tableName, tableId, suffix }) {
  expect(/^posta-synthetic-authority-[a-f0-9]{24}$/.test(tableName) && tableName.endsWith(suffix) && /^[a-f0-9-]{36}$/.test(tableId), 'fixture identity unavailable');
  const table = { account: '620444453976', region: 'us-east-2', tableName, tableId };
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const setup = async storeId => {
    const anchor = rootVersion => {
      const payload = { format: 1, installationId: 'synthetic', storeId, rootVersion, table };
      const bytes = authorityAnchorSigningBytes(payload);
      return { envelope: { payload, signature: sign(null, bytes, privateKey).toString('base64url') }, digest: digest(bytes) };
    };
    const old = anchor('1'), next = anchor('2');
    const before = { installationId: 'synthetic', storeId, generationId: 'old', epochId: 'epoch1', apiId: 'abcde', certificateSha256: 'a'.repeat(64), anchorDigest: old.digest, rootVersion: '1' };
    const after = { ...before, generationId: 'new', epochId: 'epoch2', certificateSha256: 'b'.repeat(64), anchorDigest: next.digest, rootVersion: '2' };
    const payload = { format: 1, handoverId: `id-${storeId}`, installationId: 'synthetic', storeId, oldGenerationId: 'old', newGenerationId: 'new', oldEpochId: 'epoch1', newEpochId: 'epoch2', oldRootVersion: '1', newRootVersion: '2', oldBindingDigest: digest(mediatorBindingBytes(before)), newBindingDigest: digest(mediatorBindingBytes(after)), oldHead: { position: '4', version: '8', commitment: 'e'.repeat(64), snapshot: 'f'.repeat(64) }, newGenesis: { position: '0', version: '9', commitment: '1'.repeat(64), snapshot: '2'.repeat(64) } };
    const bytes = generationHandoverSigningBytes(payload);
    const verified = verifyGenerationHandover({ envelope: { payload, signature: sign(null, bytes, privateKey).toString('base64url') }, publicKey, oldBinding: before, newBinding: after, oldAnchor: old.envelope, newAnchor: next.envelope, expectedDigest: digest(bytes) });
    const pk = s(`INSTALL#synthetic#STORE#${storeId}`);
    await client.send(new PutItemCommand({ TableName: tableName, Item: { pk, sk: s('STATE'), protocol: n('1'), installation_id: s('synthetic'), store_id: s(storeId), generation_id: s('old'), epoch_id: s('epoch1'), version: n('8'), position: n('4'), commitment: s('e'.repeat(64)), state: s('CONFIRMED') }, ConditionExpression: 'attribute_not_exists(pk)' }));
    await client.send(new PutItemCommand({ TableName: tableName, Item: { pk, sk: s('GEN#old'), generation_id: s('old'), binding_digest: s(payload.oldBindingDigest) }, ConditionExpression: 'attribute_not_exists(pk)' }));
    const reservation = buildFreshnessReservation({ table: tableName, installationId: 'synthetic', storeId, generationId: 'old', epochId: 'epoch1', operationId: 'late', operationType: 'nonce', expectedVersion: '8', previousPosition: '4', previousCommitment: 'e'.repeat(64) });
    return { verified, reservation, pk };
  };
  const rejectConditional = async request => {
    let rejected = false;
    try { await client.send(new TransactWriteItemsCommand(request)); }
    catch (error) { rejected = error?.name === 'TransactionCanceledException' && error?.CancellationReasons?.some(reason => reason.Code === 'ConditionalCheckFailed') === true; }
    expect(rejected, 'conditional conflict not demonstrated');
  };
  const read = async value => inspectGenerationHandoverObservation(value, await client.send(new TransactGetItemsCommand(buildGenerationHandoverObservation(value))));
  const first = await setup('generation-first');
  expect((await read(first.verified)).remoteState === 'UNCERTAIN', 'unexpected initial observation');
  await client.send(new TransactWriteItemsCommand(buildGenerationHandoverTransaction(first.verified)));
  expect((await read(first.verified)).remoteState === 'HANDOVER_RECORDED', 'handover not observed');
  await rejectConditional(first.reservation);
  await rejectConditional(buildFreshnessReservation({ table: tableName, installationId: 'synthetic', storeId: 'generation-first', generationId: 'new', epochId: 'epoch2', operationId: 'premature', operationType: 'nonce', expectedVersion: '9', previousPosition: '0', previousCommitment: '1'.repeat(64) }));
  const second = await setup('reservation-first');
  await client.send(new TransactWriteItemsCommand(second.reservation));
  await rejectConditional(buildGenerationHandoverTransaction(second.verified));
  expect((await read(second.verified)).remoteState === 'UNCERTAIN', 'reservation conflict observation unexpected');
  const reused = await setup('reused');
  await client.send(new PutItemCommand({ TableName: tableName, Item: { pk: reused.pk, sk: s('GEN#new') }, ConditionExpression: 'attribute_not_exists(pk)' }));
  await rejectConditional(buildGenerationHandoverTransaction(reused.verified));
  expect((await read(reused.verified)).remoteState === 'UNCERTAIN', 'generation reuse observation unexpected');
  return Object.freeze({ handoverRecorded: true, staleBlocked: true, prematureBlocked: true, reservationFirstBlocked: true, generationReuseBlocked: true });
}
