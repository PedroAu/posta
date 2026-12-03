// Dedicated spool-key HEAD witness. Cryptographic/freshness evidence only;
// independent provisioning, table custody and writable material capabilities
// belong to the fixed issuer composition, never to this protocol parser.
import { createHash, KeyObject, randomBytes, verify } from 'node:crypto';
import { capturePlainData } from '../plain-data.mjs';
import { parseStrictJson } from './strict-json.mjs';

const protocol = 'POSTA_SPOOL_KEY_WITNESS_V1';
const identityFields = ['authorityDomainId', 'objectId', 'witnessId', 'observerKeyId'];
const observationFields = ['protocol', ...identityFields, 'challenge', 'request', 'head', 'issuedAt', 'expiresAt'];
const id = /^[A-Za-z0-9._-]{1,128}$/;
const hash = /^[a-f0-9]{64}$/;
const pending = new WeakMap();
const unavailable = () => new Error('spool key witness unavailable');
const gates = Object.freeze({ authorityCurrent: false, materialUnique: false, materialWritePermitted: false, continuity: false, epochFresh: false, admission: false, ack: false, send: false });
function exact(value, fields) {
  const captured = capturePlainData(value, fields);
  if (Object.keys(captured).length !== fields.length || fields.some(field => !Object.hasOwn(captured, field))) throw unavailable();
  return captured;
}
function text(value, pattern = id) {
  if (typeof value !== 'string' || !pattern.test(value)) throw unavailable();
  return value;
}
function head(value) {
  const captured = exact(value, ['version', 'digest']);
  text(captured.version, /^(0|[1-9][0-9]{0,19})$/);
  if (BigInt(captured.version) > (1n << 64n) - 1n) throw unavailable();
  text(captured.digest, hash);
  return Object.freeze(captured);
}
function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw unavailable();
  return value;
}
function observation(value) {
  const captured = exact(value, observationFields);
  if (captured.protocol !== protocol || captured.request !== 'observe') throw unavailable();
  for (const field of identityFields) text(captured[field]);
  text(captured.challenge, hash);
  timestamp(captured.issuedAt); timestamp(captured.expiresAt);
  if (Date.parse(captured.issuedAt) >= Date.parse(captured.expiresAt)) throw unavailable();
  return Object.freeze(Object.fromEntries(observationFields.map(field => [field, field === 'head' ? head(captured.head) : captured[field]])));
}
export function operationalSpoolKeyWitnessSigningBytes(value) {
  return Buffer.from(JSON.stringify(['posta/spool-key-witness/ed25519/v1', observation(value)]));
}
function envelope(value) {
  const captured = exact(value, ['observation', 'signature']);
  text(captured.signature, /^[A-Za-z0-9_-]{86}$/);
  const signature = Buffer.from(captured.signature, 'base64url');
  if (signature.length !== 64 || signature.toString('base64url') !== captured.signature) throw unavailable();
  return Object.freeze({ observation: observation(captured.observation), signature: captured.signature });
}
export function canonicalOperationalSpoolKeyWitnessBytes(value) {
  return Buffer.from(JSON.stringify(envelope(value)) + '\n');
}
export function parseOperationalSpoolKeyWitness(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 4096) throw unavailable();
  const value = envelope(parseStrictJson(bytes, { maxBytes: 4096, maxDepth: 6 }));
  if (!canonicalOperationalSpoolKeyWitnessBytes(value).equals(bytes)) throw unavailable();
  return value;
}
function capturePins(value) {
  const captured = exact(value, [...identityFields, 'signingKeySha256']);
  for (const field of identityFields) text(captured[field]);
  text(captured.signingKeySha256, hash);
  return Object.freeze(captured);
}
export function operationalSpoolKeyWitnessPinsBytes(value) {
  const pins = capturePins(value);
  return Buffer.from(JSON.stringify(['posta/spool-key-witness/pins/v1', Object.fromEntries([...identityFields, 'signingKeySha256'].map(field => [field, pins[field]]))]) + '\n');
}
export function captureOperationalSpoolKeyWitnessRequest(value) {
  const captured = exact(value, ['protocol', ...identityFields, 'challenge', 'request']);
  if (captured.protocol !== protocol || captured.request !== 'observe') throw unavailable();
  for (const field of identityFields) text(captured[field]);
  text(captured.challenge, hash);
  return Object.freeze(captured);
}

// The request handle is original, one-shot and has a local monotonic deadline.
// Caller data cannot choose a challenge, extend the deadline or reuse a handle.
// Explicit clock bounds below are evidence inputs, not a trust capability.
export function beginOperationalSpoolKeyWitnessObservation(options) {
  const input = exact(options, ['pins', 'publicKey', 'expectedHead', 'timeoutMs']);
  const pins = capturePins(input.pins), expectedHead = head(input.expectedHead);
  const publicKey = input.publicKey;
  if (!(publicKey instanceof KeyObject) || publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519' ||
      createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex') !== pins.signingKeySha256 ||
      !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 5000) throw unavailable();
  const request = Object.freeze({ protocol, ...Object.fromEntries(identityFields.map(field => [field, pins[field]])), challenge: randomBytes(32).toString('hex'), request: 'observe' });
  const handle = Object.freeze({ request });
  pending.set(handle, { pins, publicKey, expectedHead, challenge: request.challenge, deadline: process.hrtime.bigint() + BigInt(input.timeoutMs) * 1000000n });
  return handle;
}
export function finishOperationalSpoolKeyWitnessObservation(handle, bytes, validityInterval) {
  const state = pending.get(handle);
  if (!state) throw unavailable();
  pending.delete(handle); // Even an invalid, timed-out or malformed response consumes it.
  const interval = exact(validityInterval, ['lowerMs', 'upperMs']);
  if (!Number.isSafeInteger(interval.lowerMs) || !Number.isSafeInteger(interval.upperMs) || interval.lowerMs < 0 || interval.lowerMs > interval.upperMs) throw unavailable();
  const value = parseOperationalSpoolKeyWitness(bytes), observed = value.observation;
  if (identityFields.some(field => observed[field] !== state.pins[field]) || observed.challenge !== state.challenge ||
      observed.head.version !== state.expectedHead.version || observed.head.digest !== state.expectedHead.digest ||
      Date.parse(observed.issuedAt) > interval.lowerMs || Date.parse(observed.expiresAt) <= interval.upperMs ||
      !verify(null, operationalSpoolKeyWitnessSigningBytes(observed), state.publicKey, Buffer.from(value.signature, 'base64url')) ||
      process.hrtime.bigint() >= state.deadline) throw unavailable();
  return Object.freeze({ observation: observed, responseSha256: createHash('sha256').update(bytes).digest('hex'), signatureVerified: true, challengeMatched: true, monotonicDeadlineMet: true, clockIntervalContained: true, ...gates });
}
