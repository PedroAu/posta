import assert from 'node:assert/strict';
import test from 'node:test';
import { createSpoolKeyReservationFixture as fixture } from './helpers/spool-key-reservation-fixture.mjs';
import { buildOperationalSpoolKeyReservation as build, inspectOperationalSpoolKeyReservation as inspect } from '../server/intake/operational-spool-key-reservation.mjs';

test('reservation is one transaction with exact ROOT/HEAD guards and absence for every new record', () => {
  const { input } = fixture(); const result = build(input);
  assert.equal(result.transaction.TransactItems.length, 9);
  assert.equal(result.observation.TransactItems.length, 9);
  assert.equal(result.transaction.TransactItems.filter(item => item.ConditionCheck).length, 1);
  assert.equal(result.transaction.TransactItems.filter(item => item.Update).length, 1);
  assert.equal(result.transaction.TransactItems.filter(item => item.Put).length, 7);
  for (const item of result.transaction.TransactItems.filter(item => item.Put)) assert.equal(item.Put.ConditionExpression, 'attribute_not_exists(pk) AND attribute_not_exists(sk)');
  assert.equal(result.nextGlobalHead.version, '1');
  assert.deepEqual(build(input), result);
  const response = { $metadata: { httpStatusCode: 200 }, Responses: result.expectedItems.map(Item => ({ Item })) };
  assert.equal(inspect(input, response).reservationObserved, true);
  for (const name of ['authorityCurrent','materialWritePermitted','materialUnique','continuity','epochFresh','admission','ack','send']) assert.equal(inspect(input, response)[name], false, name);
});

test('same raw material across installations targets same GLOBAL key despite different installation HMACs', () => {
  const a = fixture(); const b = fixture({ pair: a.pair, keys: a.keys, installationId: 'installation-b', operationId: '00000000-0000-4000-8000-000000000002' });
  const first = build(a.input); const second = build(b.input);
  const rows = x => x.expectedItems.filter(item => item.sk.S.startsWith('MATERIAL#'));
  assert.deepEqual(rows(first).map(item => [item.pk,item.sk]), rows(second).map(item => [item.pk,item.sk]));
  assert.notEqual(rows(first)[0].material_commitment.S, rows(second)[0].material_commitment.S);
  assert.notEqual(first.operationDigest, second.operationDigest);
});

test('no initial ROOT/HEAD is silently created and partial, foreign or shifted observation stays closed', () => {
  const { input } = fixture(); const result = build(input);
  assert.equal(result.transaction.TransactItems[0].ConditionCheck.Key.sk.S, 'ROOT');
  assert.equal(result.transaction.TransactItems[1].Update.Key.sk.S, 'HEAD');
  for (const index of result.expectedItems.keys()) {
    const Responses = result.expectedItems.map(Item => ({ Item: structuredClone(Item) }));
    Responses[index] = {};
    assert.equal(inspect(input, { $metadata: { httpStatusCode: 200 }, Responses }).reservationObserved, false);
  }
  const Responses = result.expectedItems.map(Item => ({ Item: structuredClone(Item) }));
  Responses[0].Item.extra = { S: 'not-pinned' };
  assert.equal(inspect(input, { $metadata: { httpStatusCode: 200 }, Responses }).reservationObserved, false);
  assert.equal(inspect(input, { $metadata: { httpStatusCode: 503 }, Responses: result.expectedItems.map(Item => ({ Item })) }).reservationObserved, false);
});

test('foreign signer/domain, duplicate material, overflow and caller fields are rejected before dispatch', () => {
  const { input } = fixture();
  for (const candidate of [{ ...input, root: { ...input.root, phase: 'CLOSED' } }, { ...input, root: { ...input.root, signerSha256: 'f'.repeat(64) } }, { ...input, root: { ...input.root, authorityDomainId: 'other' } }, { ...input, globalHead: { ...input.globalHead, version: '18446744073709551615' } }, { ...input, callback() {} }, { ...input, materialFingerprints: [{ purpose: 'payload', materialSha256: 'a'.repeat(64) }, { purpose: 'dedup', materialSha256: 'a'.repeat(64) }] }]) assert.throws(() => build(candidate));
  assert.throws(() => build({ ...input, materialFingerprints: new Proxy(input.materialFingerprints, {}) }));
});

test('full global OP reconstruction detects missing or extra material records, rollback and witness-head mismatch', async () => {
  const { inspectOperationalSpoolKeyIndex: audit } = await import('../server/intake/operational-spool-key-index-audit.mjs');
  const f = fixture(); const a = build(f.input);
  const second = fixture({ pair: f.pair, installationId: 'installation-b', operationId: '00000000-0000-4000-8000-000000000002', globalHead: a.nextGlobalHead });
  const b = build(second.input);
  const rows = new Map();
  for (const row of [...a.expectedItems, ...b.expectedItems]) rows.set(`${row.pk.S}\0${row.sk.S}`, row);
  const options = { table: f.input.table, root: f.input.root, initialGlobalHead: f.input.globalHead,
    currentGlobalHead: b.nextGlobalHead, administrativePublicKey: f.pair.publicKey, items: [...rows.values()] };
  assert.equal(audit(options).indexMatchesHistory, true);
  assert.equal(audit(options).materialUnique, false);
  const missingMaterial = options.items.filter(row => row.sk.S !== a.expectedItems[3].sk.S);
  assert.equal(audit({ ...options, items: missingMaterial }).indexMatchesHistory, false);
  assert.equal(audit({ ...options, items: a.expectedItems }).indexMatchesHistory, false);
  assert.equal(audit({ ...options, currentGlobalHead: { ...b.nextGlobalHead, digest: 'f'.repeat(64) } }).indexMatchesHistory, false);
  assert.equal(audit({ ...options, items: [...options.items, { pk: { S: 'SPOOLKEYGLOBAL#fixture-domain' }, sk: { S: 'MATERIAL#rogue' } }] }).indexMatchesHistory, false);
  assert.equal(audit({ ...options, items: [...options.items, options.items[0]] }).indexMatchesHistory, false);
});
