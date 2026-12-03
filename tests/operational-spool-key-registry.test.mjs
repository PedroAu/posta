import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import {
  OPERATIONAL_SPOOL_KEY_REGISTRY_PROTOCOL as protocol,
  operationalSpoolKeyRegistrySigningBytes as signing,
  canonicalOperationalSpoolKeyRegistryBytes as canonical,
  parseOperationalSpoolKeyRegistry as parse,
  verifyOperationalSpoolKeyRegistryChain as verifyChain,
} from '../server/intake/operational-spool-key-registry.mjs';
const pair = generateKeyPairSync('ed25519');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function payload() { return { protocol, registryId: 'registry', installationId: 'installation', storeId: 'spool', version: '0', previousDigest: null, generationId: 'generation', epochId: 'generation-epoch', policyVersion: 'policy', authorityDomainId: 'spool-authority', objectId: 'spool-registry', witnessId: 'spool-witness', observerKeySha256: 'a'.repeat(64), entries: [{ purpose: 'payload', keyId: 'payload-key', epochId: 'payload-epoch', materialCommitment: 'b'.repeat(64), firstGenerationId: 'generation' }, { purpose: 'dedup', keyId: 'dedup-key', epochId: 'dedup-epoch', materialCommitment: 'c'.repeat(64), firstGenerationId: 'generation' }], nonceHead: { position: '0', version: '2', commitment: 'd'.repeat(64), snapshot: 'e'.repeat(64) } }; }
const signed = p => canonical({ payload: p, signature: sign(null, signing(p), pair.privateKey).toString('base64url') });
function advance(prior, changes = {}) { const p = parse(prior).payload; return signed({ ...p, version: String(BigInt(p.version) + 1n), previousDigest: digest(prior), nonceHead: { ...p.nonceHead, position: String(BigInt(p.nonceHead.position) + 1n), version: String(BigInt(p.nonceHead.version) + 2n), commitment: 'f'.repeat(64) }, ...changes }); }
const verify = records => verifyChain({ records, publicKey: pair.publicKey, expectedHeadDigest: digest(records.at(-1)), expectedRegistryId: 'registry', expectedInstallationId: 'installation' });

test('complete signed registry history verifies only historical data and never writable-key authority', () => {
  const first = signed(payload()); const second = advance(first); const third = advance(second, { generationId: 'successor', epochId: 'successor-epoch', nonceHead: { position: '0', version: '20', commitment: '1'.repeat(64), snapshot: '2'.repeat(64) } });
  const result = verify([first, second, third]);
  assert.equal(result.recordsVerified, 3); assert.equal(result.signatureAndHistoryVerified, true);
  assert.equal(result.head.entries[0].epochId, 'payload-epoch');
  for (const name of ['authorityCurrent','materialWritePermitted','continuity','epochFresh','admission','ack','send']) assert.equal(result[name], false, name);
});

test('truncated, reordered, forked, wrong-head and wrong-signer chains are rejected', () => {
  const first = signed(payload()); const second = advance(first); const third = advance(second);
  for (const records of [[second], [first, third], [second, first], [first, second, second]]) assert.throws(() => verify(records));
  assert.throws(() => verifyChain({ records: [first], publicKey: pair.publicKey, expectedHeadDigest: digest(second), expectedRegistryId: 'registry', expectedInstallationId: 'installation' }));
  assert.throws(() => verifyChain({ records: [first], publicKey: generateKeyPairSync('ed25519').publicKey, expectedHeadDigest: digest(first), expectedRegistryId: 'registry', expectedInstallationId: 'installation' }));
  const corrupt = JSON.parse(first); corrupt.signature = 'A'.repeat(86); assert.throws(() => verify([canonical(corrupt)]));
});

test('exact canonical bytes reject duplicates, fields, purposes, malformed keys and store substitution', () => {
  const first = signed(payload());
  assert.throws(() => parse(Buffer.from(JSON.stringify(JSON.parse(first)))));
  const reordered = JSON.parse(first); reordered.payload.nonceHead = Object.fromEntries(Object.entries(reordered.payload.nonceHead).reverse());
  assert.throws(() => parse(Buffer.from(JSON.stringify(reordered) + '\n')));
  assert.throws(() => parse(Buffer.from(first.toString().replace('"protocol":', '"protocol":"duplicate","protocol":'))));
  for (const p of [{ ...payload(), storeId: 'main' }, { ...payload(), extra: true }, { ...payload(), version: '01' }, { ...payload(), previousDigest: 'a'.repeat(64) }, { ...payload(), entries: [...payload().entries].reverse() }, { ...payload(), entries: [payload().entries[0], payload().entries[0]] }]) assert.throws(() => signed(p));
  const p = payload(); p.entries[1].materialCommitment = p.entries[0].materialCommitment; assert.throws(() => signed(p));
});

test('rotation requires a new key and commitment; immutable bindings and history cannot be rewritten', () => {
  const first = signed(payload());
  for (const changes of [{ policyVersion: 'other' }, { observerKeySha256: 'f'.repeat(64) }, { witnessId: 'main-witness' }, { authorityDomainId: 'main-authority' }]) assert.throws(() => verify([first, advance(first, changes)]));
  for (const alter of [e => { e.keyId = 'new-id'; }, e => { e.epochId = 'new-epoch'; }, e => { e.materialCommitment = 'f'.repeat(64); }, e => { e.firstGenerationId = 'other'; }]) {
    const entries = structuredClone(payload().entries); alter(entries[0]);
    assert.throws(() => verify([first, advance(first, { entries })]));
  }
  const entries = structuredClone(payload().entries); entries[0] = { purpose: 'payload', keyId: 'new-payload', epochId: 'new-key-epoch', materialCommitment: '3'.repeat(64), firstGenerationId: 'successor' };
  const rotated = advance(first, { generationId: 'successor', epochId: 'successor-epoch', entries });
  assert.equal(verify([first, rotated]).recordsVerified, 2);
  const resurrected = advance(rotated, { generationId: 'third', epochId: 'third-epoch', entries: payload().entries });
  assert.throws(() => verify([first, rotated, resurrected]));
});

test('nonce-head rollback, divergent same head and reused generation/epoch are refused', () => {
  const first = signed(payload()); const second = advance(first);
  for (const nonceHead of [payload().nonceHead, { ...parse(second).payload.nonceHead, snapshot: '1'.repeat(64) }]) assert.throws(() => verify([first, second, advance(second, { nonceHead })]));
  const next = advance(second, { generationId: 'successor', epochId: 'successor-epoch' });
  assert.throws(() => verify([first, second, next, advance(next, { generationId: 'generation', epochId: 'generation-epoch' })]));
  assert.throws(() => verify([first, advance(first, { generationId: 'successor' })]));
});

test('accessors and proxies cannot run while capturing registry arrays or envelopes', () => {
  let reads = 0; const p = payload();
  p.entries = new Proxy(p.entries, { ownKeys() { reads++; throw new Error('trap'); } });
  assert.throws(() => signing(p));
  const first = signed(payload());
  const records = [first]; Object.defineProperty(records, '0', { get() { reads++; return first; } });
  assert.throws(() => verifyChain({ records, publicKey: pair.publicKey, expectedHeadDigest: digest(first), expectedRegistryId: 'registry', expectedInstallationId: 'installation' }));
  assert.equal(reads, 0);
});
