// Authenticated historical data only. A valid chain is not a live witness,
// nonce-allocation continuity proof, host fence, or writable-key capability.
import { createHash, KeyObject, verify } from 'node:crypto';
import { types } from 'node:util';
import { capturePlainData } from '../plain-data.mjs';
import { parseStrictJson } from './strict-json.mjs';

export const OPERATIONAL_SPOOL_KEY_REGISTRY_PROTOCOL = 'POSTA_SPOOL_KEY_REGISTRY_V1';
const fields = ['protocol', 'registryId', 'installationId', 'storeId', 'version', 'previousDigest', 'generationId', 'epochId', 'policyVersion', 'authorityDomainId', 'objectId', 'witnessId', 'observerKeySha256', 'entries', 'nonceHead'];
const entryFields = ['purpose', 'keyId', 'epochId', 'materialCommitment', 'firstGenerationId'];
const headFields = ['position', 'version', 'commitment', 'snapshot'];
const hash = /^[a-f0-9]{64}$/;
const id = /^[A-Za-z0-9._-]{1,128}$/;
const maxUint64 = (1n << 64n) - 1n;
const unavailable = () => new Error('spool key registry unavailable');
function exact(value, names) {
  const result = capturePlainData(value, names);
  if (Object.keys(result).length !== names.length || names.some(name => !Object.hasOwn(result, name))) throw unavailable();
  return result;
}
function text(value, pattern = id) {
  if (typeof value !== 'string' || !pattern.test(value)) throw unavailable();
  return value;
}
function uint(value) {
  text(value, /^(0|[1-9][0-9]{0,19})$/);
  if (BigInt(value) > maxUint64) throw unavailable();
  return value;
}
function items(value, maximum) {
  // Descriptor capture avoids getters/proxies, including Array iterator hooks.
  // Array identity is checked separately because capturePlainData rejects it.
  if (!Array.isArray(value) || types.isProxy(value)) throw unavailable();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const length = descriptors.length?.value;
  if (!Number.isSafeInteger(length) || length < 1 || length > maximum ||
      Reflect.ownKeys(descriptors).length !== length + 1) throw unavailable();
  const result = [];
  for (let i = 0; i < length; i++) {
    const item = descriptors[String(i)];
    if (!item || !Object.hasOwn(item, 'value')) throw unavailable();
    result.push(item.value);
  }
  return result;
}
function capturePayload(value) {
  const input = exact(value, fields);
  if (input.protocol !== OPERATIONAL_SPOOL_KEY_REGISTRY_PROTOCOL || input.storeId !== 'spool') throw unavailable();
  for (const name of ['registryId','installationId','generationId','epochId','policyVersion','authorityDomainId','objectId','witnessId']) text(input[name]);
  uint(input.version); text(input.observerKeySha256, hash);
  if (input.version === '0') { if (input.previousDigest !== null) throw unavailable(); }
  else text(input.previousDigest, hash);
  const entries = items(input.entries, 2).map((raw, index) => {
    const entry = exact(raw, entryFields);
    if (entry.purpose !== ['payload', 'dedup'][index]) throw unavailable();
    for (const name of ['keyId','epochId','firstGenerationId']) text(entry[name]);
    text(entry.materialCommitment, hash);
    return Object.freeze(Object.fromEntries(entryFields.map(name => [name, entry[name]])));
  });
  if (entries.length !== 2 || entries[0].keyId === entries[1].keyId || entries[0].materialCommitment === entries[1].materialCommitment) throw unavailable();
  const head = exact(input.nonceHead, headFields);
  uint(head.position); uint(head.version); text(head.commitment, hash); text(head.snapshot, hash);
  return Object.freeze(Object.fromEntries(fields.map(name => [name, name === 'entries' ? Object.freeze(entries) : name === 'nonceHead' ? Object.freeze(Object.fromEntries(headFields.map(field => [field, head[field]]))) : input[name]])));
}
export function operationalSpoolKeyRegistrySigningBytes(value) {
  return Buffer.from(JSON.stringify(['posta/spool-key-registry/ed25519/v1', capturePayload(value)]), 'utf8');
}
function envelope(value) {
  const input = exact(value, ['payload', 'signature']);
  const payload = capturePayload(input.payload);
  text(input.signature, /^[A-Za-z0-9_-]{86}$/);
  const signature = Buffer.from(input.signature, 'base64url');
  if (signature.length !== 64 || signature.toString('base64url') !== input.signature) throw unavailable();
  return Object.freeze({ payload, signature: input.signature });
}
export function canonicalOperationalSpoolKeyRegistryBytes(value) {
  return Buffer.from(JSON.stringify(envelope(value)) + '\n', 'utf8');
}
export function parseOperationalSpoolKeyRegistry(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 16384) throw unavailable();
  const value = envelope(parseStrictJson(bytes, { maxBytes: 16384, maxDepth: 8 }));
  if (!canonicalOperationalSpoolKeyRegistryBytes(value).equals(bytes)) throw unavailable();
  return value;
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export function verifyOperationalSpoolKeyRegistryChain(options) {
  const input = exact(options, ['records','publicKey','expectedHeadDigest','expectedRegistryId','expectedInstallationId']);
  const { publicKey } = input;
  if (!(publicKey instanceof KeyObject) || publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') throw unavailable();
  text(input.expectedHeadDigest, hash); text(input.expectedRegistryId); text(input.expectedInstallationId);
  const records = items(input.records, 4096);
  let previous, previousDigest;
  const keys = new Map(); const material = new Map(); const generations = new Set(); const epochs = new Set();
  const immutable = ['registryId','installationId','storeId','policyVersion','authorityDomainId','objectId','witnessId','observerKeySha256'];
  for (let index = 0; index < records.length; index++) {
    const bytes = records[index];
    const current = parseOperationalSpoolKeyRegistry(bytes);
    const p = current.payload;
    if (!verify(null, operationalSpoolKeyRegistrySigningBytes(p), publicKey, Buffer.from(current.signature, 'base64url')) ||
        p.registryId !== input.expectedRegistryId || p.installationId !== input.expectedInstallationId ||
        p.version !== String(index) || p.previousDigest !== (previousDigest ?? null)) throw unavailable();
    if (previous && immutable.some(name => p[name] !== previous[name])) throw unavailable();
    if (previous && p.generationId === previous.generationId && (p.epochId !== previous.epochId ||
        BigInt(p.nonceHead.position) < BigInt(previous.nonceHead.position) || BigInt(p.nonceHead.version) < BigInt(previous.nonceHead.version))) throw unavailable();
    if (previous && p.generationId === previous.generationId &&
        p.nonceHead.position === previous.nonceHead.position && p.nonceHead.version === previous.nonceHead.version &&
        headFields.some(name => p.nonceHead[name] !== previous.nonceHead[name])) throw unavailable();
    if (!previous || p.generationId !== previous.generationId) {
      if (generations.has(p.generationId) || epochs.has(p.epochId)) throw unavailable();
      generations.add(p.generationId); epochs.add(p.epochId);
    }
    for (const entry of p.entries) {
      const prior = keys.get(entry.keyId);
      const materialPrior = material.get(entry.materialCommitment);
      if (prior) {
        if (entryFields.some(name => entry[name] !== prior[name]) || previous?.entries.find(item => item.purpose === entry.purpose)?.keyId !== entry.keyId) throw unavailable();
      } else {
        if (materialPrior || entry.firstGenerationId !== p.generationId) throw unavailable();
        keys.set(entry.keyId, entry); material.set(entry.materialCommitment, entry);
      }
    }
    previous = p; previousDigest = digest(bytes);
  }
  if (previousDigest !== input.expectedHeadDigest) throw unavailable();
  return Object.freeze({ head: previous, headDigest: previousDigest, recordsVerified: records.length,
    signatureAndHistoryVerified: true, authorityCurrent: false, materialWritePermitted: false,
    continuity: false, epochFresh: false, admission: false, ack: false, send: false });
}
