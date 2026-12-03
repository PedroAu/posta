// Candidate loader. Trust pins must be supplied by an independent, current and
// rollback-resistant administrative source; the bundle cannot attest itself.
import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';
import { capturePlainData } from '../plain-data.mjs';
import { parseStrictJson } from './strict-json.mjs';
import { verifySignedAuthorityAnchor } from './signed-authority-anchor.mjs';
import { dlqMediatorBindingBytes } from './dlq-mediator-binding-bytes.mjs';

const bundleKeys = ['envelope', 'binding', 'bindingSignature', 'expectedAnchorDigest', 'expectedBindingDigest', 'expectedRootVersion', 'publicKeyPem'];
const pinKeys = ['publicKeyPem', 'rootVersion', 'anchorDigest', 'bindingDigest', 'installationId', 'generationId', 'epochId', 'sessionId'];
const hash = /^[a-f0-9]{64}$/;
function freezeTree(value) {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) freezeTree(child); Object.freeze(value); }
  return value;
}

export function loadDlqMediatorRecord(bundleBytes, trustedPins) {
  const pins = capturePlainData(trustedPins, pinKeys);
  if (Object.keys(pins).length !== pinKeys.length || typeof pins.publicKeyPem !== 'string' || Buffer.byteLength(pins.publicKeyPem) > 4096 || typeof pins.rootVersion !== 'string' || typeof pins.anchorDigest !== 'string' || !hash.test(pins.anchorDigest) || typeof pins.bindingDigest !== 'string' || !hash.test(pins.bindingDigest)) throw new Error('DLQ mediator trust unavailable');
  const bundle = parseStrictJson(bundleBytes, { maxBytes: 16384 });
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle) || Object.keys(bundle).length !== bundleKeys.length || bundleKeys.some(k => !Object.hasOwn(bundle, k)) || typeof bundle.publicKeyPem !== 'string' || Buffer.byteLength(bundle.publicKeyPem) > 4096) throw new Error('DLQ mediator trust unavailable');
  let publicKey, bundledKey;
  try { publicKey = createPublicKey(pins.publicKeyPem); bundledKey = createPublicKey(bundle.publicKeyPem); } catch { throw new Error('DLQ mediator trust unavailable'); }
  if (publicKey.asymmetricKeyType !== 'ed25519' || bundledKey.asymmetricKeyType !== 'ed25519') throw new Error('DLQ mediator trust unavailable');
  const expectedKey = publicKey.export({ type: 'spki', format: 'der' });
  const actualKey = bundledKey.export({ type: 'spki', format: 'der' });
  if (expectedKey.length !== actualKey.length || !timingSafeEqual(expectedKey, actualKey) || bundle.expectedRootVersion !== pins.rootVersion || bundle.expectedAnchorDigest !== pins.anchorDigest || bundle.expectedBindingDigest !== pins.bindingDigest) throw new Error('DLQ mediator trust unavailable');
  verifySignedAuthorityAnchor({ envelope: bundle.envelope, publicKey, expectedInstallationId: pins.installationId, expectedStoreId: 'dlq', expectedRootVersion: pins.rootVersion, expectedAnchorDigest: pins.anchorDigest });
  const bytes = dlqMediatorBindingBytes(Reflect.get(bundle, "binding"));
  if (!timingSafeEqual(createHash('sha256').update(bytes).digest(), Buffer.from(pins.bindingDigest, 'hex')) || typeof bundle.bindingSignature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(bundle.bindingSignature)) throw new Error('DLQ mediator trust unavailable');
  const signature = Buffer.from(bundle.bindingSignature, 'base64url');
  if (signature.length !== 64 || signature.toString('base64url') !== bundle.bindingSignature || !verify(null, bytes, publicKey, signature)) throw new Error('DLQ mediator trust unavailable');
  const b = Reflect.get(bundle, "binding");
  if (['installationId', 'generationId', 'epochId', 'sessionId'].some(k => b[k] !== pins[k]) || b.rootVersion !== pins.rootVersion || b.anchorDigest !== pins.anchorDigest) throw new Error('DLQ mediator trust unavailable');
  return Object.freeze({ envelope: freezeTree(bundle.envelope), publicKey, expectedRootVersion: pins.rootVersion, expectedAnchorDigest: pins.anchorDigest, record: freezeTree(b), bindingSignature: bundle.bindingSignature, expectedBindingDigest: pins.bindingDigest });
}

// Preserve the established composition API; the restricted host consumes the
// verified record directly and does not retain this legacy field adapter.
export function loadDlqMediatorBinding(bundleBytes, trustedPins) {
  const { record, ...metadata } = loadDlqMediatorRecord(bundleBytes, trustedPins);
  return Object.freeze({ ...metadata, binding: record });
}
