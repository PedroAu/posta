import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  beginOperationalSpoolKeyWitnessObservation as begin,
  finishOperationalSpoolKeyWitnessObservation as finish,
  operationalSpoolKeyWitnessSigningBytes as signingBytes,
  canonicalOperationalSpoolKeyWitnessBytes as canonical,
  parseOperationalSpoolKeyWitness as parse,
} from '../server/intake/operational-spool-key-witness.mjs';

function fixture(timeoutMs = 5000) {
  const pair = generateKeyPairSync('ed25519');
  const pins = { authorityDomainId: 'global-domain', objectId: 'global-head', witnessId: 'independent-witness', observerKeyId: 'issuer-observer', signingKeySha256: createHash('sha256').update(pair.publicKey.export({ type: 'spki', format: 'der' })).digest('hex') };
  const options = { pins, publicKey: pair.publicKey, expectedHead: { version: '2', digest: 'a'.repeat(64) }, timeoutMs };
  const now = Date.now();
  const interval = { lowerMs: now, upperMs: now + 1 };
  const response = (handle, patch = {}, key = pair.privateKey) => {
    const observation = { ...handle.request, head: options.expectedHead, issuedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 1000).toISOString(), ...patch };
    return canonical({ observation, signature: sign(null, signingBytes(observation), key).toString('base64url') });
  };
  return { options, interval, response };
}

test('fresh exact challenge and head produce evidence only, never material authority', () => {
  const f = fixture(), handle = begin(f.options), other = begin(f.options);
  assert.match(handle.request.challenge, /^[a-f0-9]{64}$/);
  assert.notEqual(handle.request.challenge, other.request.challenge);
  const bytes = f.response(handle);
  assert.deepEqual(canonical(parse(bytes)), bytes);
  const result = finish(handle, bytes, f.interval);
  assert.equal(result.signatureVerified, true);
  assert.equal(result.clockIntervalContained, true);
  for (const field of ['authorityCurrent','materialUnique','materialWritePermitted','continuity','epochFresh','admission','ack','send']) assert.equal(result[field], false);
  assert.throws(() => finish(handle, bytes, f.interval));
  assert.throws(() => finish({ ...other }, f.response(other), f.interval));
});

test('identity, key, challenge, head and validity interval divergence consume the handle', () => {
  const f = fixture();
  const patches = [
    { authorityDomainId: 'other' }, { objectId: 'other' }, { witnessId: 'other' }, { observerKeyId: 'other' },
    { challenge: 'b'.repeat(64) }, { head: { version: '1', digest: 'a'.repeat(64) } },
    { head: { version: '2', digest: 'b'.repeat(64) } },
    { issuedAt: new Date(f.interval.lowerMs + 1).toISOString() },
    { expiresAt: new Date(f.interval.upperMs).toISOString() },
  ];
  for (const patch of patches) {
    const handle = begin(f.options);
    assert.throws(() => finish(handle, f.response(handle, patch), f.interval));
    assert.throws(() => finish(handle, f.response(handle), f.interval));
  }
  const handle = begin(f.options);
  assert.throws(() => finish(handle, f.response(handle, {}, generateKeyPairSync('ed25519').privateKey), f.interval));
});

test('canonical wire rejects unknown fields, main protocol, duplicate fields and numeric heads', () => {
  const f = fixture(), handle = begin(f.options), bytes = f.response(handle);
  for (const text of [bytes.toString().trim(), bytes.toString().replace('"observation":', '"extra":false,"observation":'),
    bytes.toString().replace('POSTA_SPOOL_KEY_WITNESS_V1', 'POSTA_MAIN_KEY_WITNESS_V1'),
    bytes.toString().replace('"version":"2"', '"version":2'),
    bytes.toString().replace('"request":"observe"', '"request":"observe","request":"observe"')]) {
    assert.throws(() => parse(Buffer.from(text)));
  }
  assert.throws(() => begin({ ...f.options, pins: { ...f.options.pins, signingKeySha256: 'f'.repeat(64) } }));
  assert.throws(() => begin({ ...f.options, timeoutMs: 5001 }));
});

test('monotonic expiry refuses a still-valid signed timestamp and mutable pins cannot change a request', async () => {
  const f = fixture(5), handle = begin(f.options), bytes = f.response(handle);
  f.options.pins.objectId = 'changed'; f.options.expectedHead.version = '3';
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.throws(() => finish(handle, bytes, f.interval));
  const g = fixture(), pinned = begin(g.options), good = g.response(pinned);
  g.options.pins.objectId = 'changed'; g.options.expectedHead.version = '99';
  assert.equal(finish(pinned, good, g.interval).observation.head.version, '2');
});
