import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { buildExperimentalGenerationHandoverFinalization, buildGenerationHandoverObservation, buildGenerationHandoverTransaction, generationHandoverSigningBytes, inspectExperimentalGenerationFinalizationObservation, inspectGenerationHandoverObservation, matchesGenerationHandoverNewHead, verifyGenerationHandover } from '../server/intake/generation-handover.mjs';
import { mediatorBindingBytes } from '../server/intake/mediator-composition-candidate.mjs';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';
import { buildFreshnessReservation } from '../server/intake/freshness-dynamo-protocol.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
const oldBinding = { installationId: 'install', storeId: 'store', generationId: 'generation-1', epochId: 'epoch-1', apiId: 'abcde', certificateSha256: 'a'.repeat(64), anchorDigest: 'b'.repeat(64), rootVersion: '1' };
const newBinding = { ...oldBinding, generationId: 'generation-2', epochId: 'epoch-2', certificateSha256: 'c'.repeat(64), anchorDigest: 'd'.repeat(64), rootVersion: '2' };
const payload = { format: 1, handoverId: 'fixture', installationId: 'install', storeId: 'store', oldGenerationId: 'generation-1', newGenerationId: 'generation-2', oldEpochId: 'epoch-1', newEpochId: 'epoch-2', oldRootVersion: '1', newRootVersion: '2', oldBindingDigest: sha(mediatorBindingBytes(oldBinding)), newBindingDigest: sha(mediatorBindingBytes(newBinding)), oldHead: { position: '4', version: '8', commitment: 'e'.repeat(64), snapshot: 'f'.repeat(64) }, newGenesis: { position: '0', version: '9', commitment: '1'.repeat(64), snapshot: '2'.repeat(64) } };

test('signed handover ties both mediator identities and journal endpoints to an independent digest', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const table = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
  const anchor = rootVersion => {
    const data = { format: 1, installationId: 'install', storeId: 'store', rootVersion, table };
    const bytes = authorityAnchorSigningBytes(data);
    return { envelope: { payload: data, signature: sign(null, bytes, privateKey).toString('base64url') }, digest: sha(bytes) };
  };
  const old = anchor('1'), next = anchor('2');
  const before = { ...oldBinding, anchorDigest: old.digest }, after = { ...newBinding, anchorDigest: next.digest };
  const statement = { ...payload, oldBindingDigest: sha(mediatorBindingBytes(before)), newBindingDigest: sha(mediatorBindingBytes(after)) };
  const bytes = generationHandoverSigningBytes(statement);
  const envelope = { payload: statement, signature: sign(null, bytes, privateKey).toString('base64url') };
  const options = { envelope, publicKey, oldBinding: before, newBinding: after, oldAnchor: old.envelope, newAnchor: next.envelope, expectedDigest: sha(bytes) };
  const verified = verifyGenerationHandover(options);
  const newIdentity = { installationId: 'install', storeId: 'store', generationId: 'generation-2', epochId: 'epoch-2' };
  assert.equal(matchesGenerationHandoverNewHead(verified, newIdentity, statement.newGenesis), true);
  assert.equal(matchesGenerationHandoverNewHead(verified, { ...newIdentity, epochId: 'epoch-1' }, statement.newGenesis), false);
  assert.equal(matchesGenerationHandoverNewHead(verified, newIdentity, { ...statement.newGenesis, snapshot: '0'.repeat(64) }), false);
  assert.throws(() => matchesGenerationHandoverNewHead({ ...verified }, newIdentity, statement.newGenesis), /unavailable/);
  assert.deepEqual({ clean: verified.clean, admission: verified.admission, ack: verified.ack }, { clean: false, admission: false, ack: false });
  assert.ok(Object.isFrozen(verified.handover.oldHead));
  assert.throws(() => verifyGenerationHandover({ ...options, newBinding: { ...after, generationId: 'other' } }), /unavailable/);
  assert.throws(() => verifyGenerationHandover({ ...options, oldBinding: { ...before, certificateSha256: '3'.repeat(64) } }), /unavailable/);
  assert.throws(() => verifyGenerationHandover({ ...options, expectedDigest: '0'.repeat(64) }), /unavailable/);
  assert.throws(() => verifyGenerationHandover({ ...options, publicKey: generateKeyPairSync('ed25519').publicKey }), /unavailable/);
  assert.throws(() => verifyGenerationHandover({ ...options, envelope: { ...envelope, payload: { ...statement, oldHead: { ...statement.oldHead, commitment: '4'.repeat(64) } } } }), /unavailable/);
  assert.throws(() => verifyGenerationHandover({ ...options, envelope: { ...envelope, signature: 'A'.repeat(86) } }), /unavailable/);
  assert.throws(() => verifyGenerationHandover({ ...options, newAnchor: old.envelope }), /unavailable/);
  assert.throws(() => buildGenerationHandoverTransaction({ ...verified }), /unavailable/);
  const transaction = buildGenerationHandoverTransaction(verified);
  assert.equal(transaction.TransactItems.length, 3);
  assert.equal(transaction.TransactItems[0].Update.Key.pk.S, 'INSTALL#install#STORE#store');
  assert.equal(transaction.TransactItems[1].ConditionCheck.Key.sk.S, 'GEN#generation-1');
  assert.equal(transaction.TransactItems[2].Put.Item.sk.S, 'GEN#generation-2');
  assert.equal(transaction.TransactItems[2].Put.Item.handover_digest.S, sha(bytes));

  // Minimal atomic interpreter for these expressions; it does not model AWS
  // credentials, storage durability, or host fencing.
  const pk = 'INSTALL#install#STORE#store';
  const initial = {
    STATE: { pk: { S: pk }, sk: { S: 'STATE' }, protocol: { N: '1' }, installation_id: { S: 'install' }, store_id: { S: 'store' }, generation_id: { S: 'generation-1' }, epoch_id: { S: 'epoch-1' }, version: { N: '8' }, position: { N: '4' }, commitment: { S: 'e'.repeat(64) }, state: { S: 'CONFIRMED' } },
    'GEN#generation-1': { pk: { S: pk }, sk: { S: 'GEN#generation-1' }, generation_id: { S: 'generation-1' }, binding_digest: { S: statement.oldBindingDigest } },
  };
  function fixture(extra = {}) {
    let state = structuredClone({ ...initial, ...extra });
    return {
      apply(tx) {
        const copy = structuredClone(state);
        for (const action of tx.TransactItems) {
          const op = action.Update || action.Put || action.ConditionCheck;
          const prior = copy[(op.Key || op.Item).sk.S];
          const name = value => op.ExpressionAttributeNames?.[value] || value;
          for (const part of op.ConditionExpression.split(' AND ')) {
            const absent = /^attribute_not_exists\((\w+)\)$/.exec(part);
            if (absent) { if (prior && Object.hasOwn(prior, absent[1])) return false; continue; }
            const equal = /^([#\w]+) = (:\w+)$/.exec(part);
            assert.ok(equal, part);
            if (!prior || JSON.stringify(prior[name(equal[1])]) !== JSON.stringify(op.ExpressionAttributeValues[equal[2]])) return false;
          }
          if (action.Put) copy[op.Item.sk.S] = structuredClone(op.Item);
          if (action.Update) for (const pair of op.UpdateExpression.slice(4).split(', ')) {
            const [key, value] = pair.split(' = ');
            copy[op.Key.sk.S][name(key)] = structuredClone(op.ExpressionAttributeValues[value]);
          }
        }
        state = copy;
        return true;
      },
      read(key) { return structuredClone(state[key]); },
    };
  }
  const reservation = buildFreshnessReservation({ table: 'posta-fixture', installationId: 'install', storeId: 'store', generationId: 'generation-1', epochId: 'epoch-1', operationId: 'late', operationType: 'nonce', expectedVersion: '8', previousPosition: '4', previousCommitment: 'e'.repeat(64) });
  const rotationWins = fixture();
  const observation = buildGenerationHandoverObservation(verified);
  assert.deepEqual(observation.TransactItems.map(item => item.Get.Key.sk.S), ['STATE', 'GEN#generation-1', 'GEN#generation-2']);
  const snapshot = db => ({ $metadata: { httpStatusCode: 200 }, Responses: observation.TransactItems.map(({ Get }) => { const item = db.read(Get.Key.sk.S); return item ? { Item: item } : {}; }) });
  // An empty snapshot cannot prove that a delayed transaction will not land.
  assert.equal(inspectGenerationHandoverObservation(verified, snapshot(rotationWins)).remoteState, 'UNCERTAIN');
  assert.equal(rotationWins.apply(transaction), true);
  const observed = snapshot(rotationWins);
  assert.deepEqual(inspectGenerationHandoverObservation(verified, observed), { remoteState: 'HANDOVER_RECORDED', clean: false, admission: false, ack: false });
  const mutated = structuredClone(observed);
  mutated.Responses[2].Item.new_snapshot.S = '0'.repeat(64);
  assert.equal(inspectGenerationHandoverObservation(verified, mutated).remoteState, 'UNCERTAIN');
  mutated.Responses[2].Item.new_snapshot.S = statement.newGenesis.snapshot;
  mutated.Responses[0].Item.state.S = 'CONFIRMED';
  assert.equal(inspectGenerationHandoverObservation(verified, mutated).remoteState, 'UNCERTAIN');
  assert.equal(inspectGenerationHandoverObservation(verified, { ...observed, $metadata: { httpStatusCode: 500 } }).remoteState, 'UNCERTAIN');
  assert.equal(rotationWins.apply(reservation), false);
  assert.equal(rotationWins.read('STATE').generation_id.S, 'generation-2');
  assert.equal(rotationWins.read('STATE').version.N, '9');
  assert.equal(rotationWins.read('STATE').state.S, 'HANDOVER');
  const premature = buildFreshnessReservation({ table: 'posta-fixture', installationId: 'install', storeId: 'store', generationId: 'generation-2', epochId: 'epoch-2', operationId: 'new', operationType: 'nonce', expectedVersion: '9', previousPosition: '0', previousCommitment: '1'.repeat(64) });
  assert.equal(rotationWins.apply(premature), false);
  const finish = buildExperimentalGenerationHandoverFinalization(verified);
  assert.throws(() => buildExperimentalGenerationHandoverFinalization({ ...verified }), /unavailable/);
  assert.equal(inspectExperimentalGenerationFinalizationObservation(verified, snapshot(rotationWins)).remoteState, 'UNCERTAIN');
  const previousEnvironment = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    assert.throws(() => buildExperimentalGenerationHandoverFinalization(verified), /unavailable/);
  } finally {
    if (previousEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnvironment;
  }
  assert.equal(fixture().apply(finish), false);
  const forgedGeneration = structuredClone(transaction.TransactItems[2].Put.Item);
  forgedGeneration.new_snapshot.S = '0'.repeat(64);
  assert.equal(fixture({ STATE: rotationWins.read('STATE'), 'GEN#generation-2': forgedGeneration }).apply(finish), false);
  assert.equal(rotationWins.apply(finish), true);
  assert.equal(rotationWins.read('STATE').state.S, 'CONFIRMED');
  assert.deepEqual(inspectExperimentalGenerationFinalizationObservation(verified, snapshot(rotationWins)), { remoteState: 'FINALIZATION_RECORDED', clean: false, admission: false, ack: false });
  const alteredFinal = snapshot(rotationWins);
  alteredFinal.Responses[2].Item.handover_digest.S = '0'.repeat(64);
  assert.equal(inspectExperimentalGenerationFinalizationObservation(verified, alteredFinal).remoteState, 'UNCERTAIN');
  assert.equal(rotationWins.apply(finish), false);
  assert.equal(rotationWins.apply(reservation), false);
  assert.equal(rotationWins.apply(premature), true);
  assert.equal(inspectExperimentalGenerationFinalizationObservation(verified, snapshot(rotationWins)).remoteState, 'UNCERTAIN');
  const reservationWins = fixture();
  assert.equal(reservationWins.apply(reservation), true);
  assert.equal(reservationWins.apply(transaction), false);
  assert.equal(reservationWins.read('STATE').state.S, 'PREPARED');
  const reused = fixture({ 'GEN#generation-2': { pk: { S: pk }, sk: { S: 'GEN#generation-2' } } });
  assert.equal(reused.apply(transaction), false);
  assert.equal(reused.read('STATE').generation_id.S, 'generation-1');
});

test('handover format refuses reuse, nonmonotonic roots and ambiguous input', () => {
  assert.throws(() => generationHandoverSigningBytes({ ...payload, newGenerationId: payload.oldGenerationId }), /unavailable/);
  assert.throws(() => generationHandoverSigningBytes({ ...payload, newRootVersion: '1' }), /unavailable/);
  assert.throws(() => generationHandoverSigningBytes({ ...payload, oldHead: { ...payload.oldHead, version: '08' } }), /unavailable/);
  assert.throws(() => generationHandoverSigningBytes({ ...payload, oldHead: { ...payload.oldHead, extra: true } }));
  const unsafe = { ...payload };
  Object.defineProperty(unsafe, 'handoverId', { get() { throw new Error('getter executed'); }, enumerable: true });
  assert.throws(() => generationHandoverSigningBytes(unsafe), /inválida/);
});
