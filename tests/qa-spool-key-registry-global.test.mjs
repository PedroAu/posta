import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, createHmac, randomBytes, sign } from 'node:crypto';
import { frame } from '../server/intake/envelope.mjs';
import { createSpoolKeyReservationFixture as fixture } from './helpers/spool-key-reservation-fixture.mjs';
import { canonicalOperationalSpoolKeyRegistryBytes as canonical, operationalSpoolKeyRegistrySigningBytes as signing, parseOperationalSpoolKeyRegistry as parse } from '../server/intake/operational-spool-key-registry.mjs';
import { buildOperationalSpoolKeyReservation as build, inspectOperationalSpoolKeyReservation as observe } from '../server/intake/operational-spool-key-reservation.mjs';
import { inspectOperationalSpoolKeyIndex as audit } from '../server/intake/operational-spool-key-index-audit.mjs';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const closed = result => { for (const field of ['authorityCurrent', 'materialUnique', 'materialWritePermitted', 'admission', 'ack', 'send']) assert.equal(result[field], false, field); };
const items = (...reservations) => [...new Map(reservations.flatMap(value => value.expectedItems).map(row => [`${row.pk.S}\0${row.sk.S}`, row])).values()];
const response = value => ({ $metadata: { httpStatusCode: 200 }, Responses: value.expectedItems.map(Item => ({ Item })) });
const signed = (payload, pair) => canonical({ payload, signature: sign(null, signing(payload), pair.privateKey).toString('base64url') });
function rotate(f, globalHead, operationId, purpose) {
  const prior = f.input.registryRecords.at(-1), payload = parse(prior).payload, key = randomBytes(32);
  const generationId = `generation-${BigInt(payload.version) + 1n}`;
  const entry = { purpose, keyId: `${purpose}-${generationId}`, epochId: `${purpose}-epoch-${generationId}`, materialCommitment: createHmac('sha256', key).update(frame(['posta/key-material-commitment/v1', payload.installationId])).digest('hex'), firstGenerationId: generationId };
  const record = signed({ ...payload, version: String(BigInt(payload.version) + 1n), previousDigest: sha(prior), generationId, epochId: `epoch-${generationId}`, entries: payload.entries.map(old => old.purpose === purpose ? entry : old) }, f.pair);
  return { ...f, input: { ...f.input, globalHead, operationId, registryRecords: [...f.input.registryRecords, record], materialFingerprints: [{ purpose, materialSha256: sha(key) }] } };
}
function history() {
  const a = fixture(), first = build(a.input);
  const b = fixture({ pair: a.pair, installationId: 'installation-b', operationId: '00000000-0000-4000-8000-000000000002', globalHead: first.nextGlobalHead }), second = build(b.input);
  const rotated = rotate(a, second.nextGlobalHead, '00000000-0000-4000-8000-000000000003', 'payload'), third = build(rotated.input);
  const rotatedAgain = rotate(rotated, third.nextGlobalHead, '00000000-0000-4000-8000-000000000004', 'dedup'), fourth = build(rotatedAgain.input);
  return { a, b, rotated, rotatedAgain, first, second, third, fourth, options: { table: a.input.table, root: a.input.root, initialGlobalHead: a.input.globalHead, currentGlobalHead: fourth.nextGlobalHead, administrativePublicKey: a.pair.publicKey, items: items(first, second, third, fourth) } };
}

test('QA partial key rotations and interleaved installations retain every historical material and audit in arbitrary item order', () => {
  const h = history();
  for (const value of [h.third, h.fourth]) {
    assert.equal(value.transaction.TransactItems.length, 7);
    assert.equal(value.expectedItems.filter(row => row.sk.S.startsWith('MATERIAL#')).length, 1);
    const scopedHead = value.transaction.TransactItems.at(-1).Put;
    assert.notEqual(scopedHead.ConditionExpression, 'attribute_not_exists(pk) AND attribute_not_exists(sk)');
    assert.equal(observe(value === h.third ? h.rotated.input : h.rotatedAgain.input, response(value)).reservationObserved, true);
  }
  const result = audit({ ...h.options, items: [...h.options.items].reverse() });
  assert.equal(result.indexMatchesHistory, true); assert.equal(result.operationCount, 4); closed(result);
  assert.equal(h.options.items.filter(row => row.sk.S.startsWith('MATERIAL#')).length, 6);
  assert.equal(h.options.items.filter(row => row.sk.S.startsWith('RECORD#')).length, 4);
});

test('QA retry rebuild preserves exact bytes and token while a changed global predecessor is a different command', () => {
  const f = fixture(), original = build(f.input);
  const clone = { ...f.input, table: { ...f.input.table }, root: { ...f.input.root }, globalHead: { ...f.input.globalHead }, registryRecords: f.input.registryRecords.map(bytes => Buffer.from(bytes)), materialFingerprints: f.input.materialFingerprints.map(row => ({ ...row })) };
  assert.equal(JSON.stringify(build(clone).transaction), JSON.stringify(original.transaction));
  assert.equal(build(clone).transaction.ClientRequestToken, original.transaction.ClientRequestToken);
  const changed = build({ ...clone, globalHead: original.nextGlobalHead });
  assert.notEqual(changed.operationDigest, original.operationDigest); assert.notEqual(changed.transaction.ClientRequestToken, original.transaction.ClientRequestToken);
  assert.equal(observe(clone, response(original)).reservationObserved, true);
  assert.equal(observe(clone, response(changed)).reservationObserved, false);
  closed(original); closed(observe(clone, response(original)));
});

test('QA same bytes used for a different purpose and installation still collide in the global domain', () => {
  const a = fixture(), first = build(a.input);
  const b = fixture({ pair: a.pair, keys: { payload: randomBytes(32), dedup: a.keys.payload }, installationId: 'installation-b', operationId: '00000000-0000-4000-8000-000000000002', globalHead: first.nextGlobalHead }), second = build(b.input);
  const from = first.expectedItems.find(row => row.sk.S.startsWith('MATERIAL#') && row.purpose.S === 'payload');
  const to = second.expectedItems.find(row => row.sk.S.startsWith('MATERIAL#') && row.purpose.S === 'dedup');
  assert.deepEqual([from.pk, from.sk], [to.pk, to.sk]); assert.notEqual(from.material_commitment.S, to.material_commitment.S);
  const rejected = audit({ table: a.input.table, root: a.input.root, initialGlobalHead: a.input.globalHead, currentGlobalHead: second.nextGlobalHead, administrativePublicKey: a.pair.publicKey, items: items(first, second) });
  assert.equal(rejected.indexMatchesHistory, false); closed(rejected);
});

test('QA registry audit requires every item across rotations and refuses stale or mixed snapshots', () => {
  const h = history();
  for (let index = 0; index < h.options.items.length; index++) {
    const result = audit({ ...h.options, items: h.options.items.filter((_, position) => position !== index) });
    assert.equal(result.indexMatchesHistory, false, `omitted item ${index}`); closed(result);
  }
  assert.equal(audit({ ...h.options, items: [...h.options.items, h.options.items[0]] }).indexMatchesHistory, false);
  assert.equal(audit({ ...h.options, currentGlobalHead: h.third.nextGlobalHead }).indexMatchesHistory, false);
  assert.equal(audit({ ...h.options, items: items(h.first, h.second, h.third) }).indexMatchesHistory, false);
});

test('QA uniqueness is explicitly domain-scoped and matching offline history never issues a writable key', () => {
  const a = fixture(), first = build(a.input), payload = parse(a.input.registryRecords[0]).payload;
  const other = { ...a.input, root: { ...a.input.root, authorityDomainId: 'independent-domain' }, registryRecords: [signed({ ...payload, authorityDomainId: 'independent-domain' }, a.pair)] }, second = build(other);
  assert.notEqual(first.expectedItems[3].pk.S, second.expectedItems[3].pk.S); assert.equal(first.expectedItems[3].sk.S, second.expectedItems[3].sk.S);
  for (const [input, built] of [[a.input, first], [other, second]]) {
    const result = audit({ table: input.table, root: input.root, initialGlobalHead: input.globalHead, currentGlobalHead: built.nextGlobalHead, administrativePublicKey: a.pair.publicKey, items: built.expectedItems });
    assert.equal(result.indexMatchesHistory, true); closed(result); closed(observe(input, response(built)));
  }
});

test('QA later legitimate reservations keep old OP history auditable but do not masquerade as its exact-head observation', () => {
  const h = history();
  const latest = new Map(h.options.items.map(row => [`${row.pk.S}\0${row.sk.S}`, row]));
  const oldObservation = { $metadata: { httpStatusCode: 200 }, Responses: h.first.expectedItems.map(row => ({ Item: latest.get(`${row.pk.S}\0${row.sk.S}`) })) };
  assert.equal(observe(h.a.input, oldObservation).reservationObserved, false);
  assert.equal(audit(h.options).indexMatchesHistory, true);
  assert.equal(observe(h.rotatedAgain.input, response(h.fourth)).reservationObserved, true);
  closed(observe(h.a.input, oldObservation));
});
