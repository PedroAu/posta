// Verify a provisioning bundle against separately supplied trust pins. The
// caller must obtain those pins from a protected, current administrative root.
// This verifies cryptographic identity; it does not establish host fencing.
import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';
import { capturePlainData } from '../plain-data.mjs';
import { parseStrictJson } from './strict-json.mjs';
import { mediatorBindingBytes } from './mediator-binding-bytes.mjs';
import { verifySignedAuthorityAnchor } from './signed-authority-anchor.mjs';

const bundleKeys = ['envelope', 'binding', 'bindingSignature', 'expectedAnchorDigest', 'expectedBindingDigest', 'expectedRootVersion', 'publicKeyPem'];
const pinKeys = ['publicKeyPem', 'rootVersion', 'anchorDigest', 'bindingDigest', 'installationId', 'storeId', 'generationId', 'epochId'];
const digestPattern = /^[a-f0-9]{64}$/;
function freezeTree(value) {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) freezeTree(child); Object.freeze(value); }
  return value;
}

export function loadMediatorRecord(bundleBytes, trustedPins) {
  const pins = capturePlainData(trustedPins, pinKeys);
  if (Object.keys(pins).length !== pinKeys.length || typeof pins.publicKeyPem !== 'string' || Buffer.byteLength(pins.publicKeyPem) > 4096 || typeof pins.rootVersion !== 'string' || typeof pins.anchorDigest !== 'string' || !digestPattern.test(pins.anchorDigest) || typeof pins.bindingDigest !== 'string' || !digestPattern.test(pins.bindingDigest)) throw new Error('mediator trust unavailable');
  const bundle = parseStrictJson(bundleBytes, { maxBytes: 16384 });
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle) || Object.keys(bundle).length !== bundleKeys.length || bundleKeys.some(k => !Object.hasOwn(bundle, k)) || typeof bundle.publicKeyPem !== 'string' || Buffer.byteLength(bundle.publicKeyPem) > 4096) throw new Error('mediator trust unavailable');
  let publicKey, bundledKey;
  try { publicKey = createPublicKey(pins.publicKeyPem); bundledKey = createPublicKey(bundle.publicKeyPem); }
  catch { throw new Error('mediator trust unavailable'); }
  if (publicKey.asymmetricKeyType !== 'ed25519' || bundledKey.asymmetricKeyType !== 'ed25519') throw new Error('mediator trust unavailable');
  const trustedDer = publicKey.export({ type: 'spki', format: 'der' });
  const bundledDer = bundledKey.export({ type: 'spki', format: 'der' });
  if (trustedDer.length !== bundledDer.length || !timingSafeEqual(trustedDer, bundledDer)) throw new Error('mediator trust unavailable');
  if (bundle.expectedRootVersion !== pins.rootVersion || bundle.expectedAnchorDigest !== pins.anchorDigest || bundle.expectedBindingDigest !== pins.bindingDigest) throw new Error('mediator trust unavailable');
  const verified = verifySignedAuthorityAnchor({ envelope: bundle.envelope, publicKey, expectedInstallationId: pins.installationId, expectedStoreId: pins.storeId, expectedRootVersion: pins.rootVersion, expectedAnchorDigest: pins.anchorDigest });
  const bindingBytes = mediatorBindingBytes(Reflect.get(bundle, "binding"));
  const digest = createHash('sha256').update(bindingBytes).digest();
  if (!timingSafeEqual(digest, Buffer.from(pins.bindingDigest, 'hex')) || typeof bundle.bindingSignature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(bundle.bindingSignature)) throw new Error('mediator trust unavailable');
  const signature = Buffer.from(bundle.bindingSignature, 'base64url');
  if (signature.length !== 64 || signature.toString('base64url') !== bundle.bindingSignature || !verify(null, bindingBytes, publicKey, signature)) throw new Error('mediator trust unavailable');
  const b = Reflect.get(bundle, "binding");
  if (b.installationId !== pins.installationId || b.storeId !== pins.storeId || b.generationId !== pins.generationId || b.epochId !== pins.epochId || b.rootVersion !== pins.rootVersion || b.anchorDigest !== pins.anchorDigest) throw new Error('mediator trust unavailable');
  return Object.freeze({ identity: Object.freeze({ table: verified.table.tableName, installationId: b.installationId, storeId: b.storeId, generationId: b.generationId, epochId: b.epochId }), envelope: freezeTree(bundle.envelope), publicKey, expectedRootVersion: pins.rootVersion, expectedAnchorDigest: pins.anchorDigest, record: freezeTree(Reflect.get(bundle, "binding")), bindingSignature: bundle.bindingSignature, expectedBindingDigest: pins.bindingDigest });
}

// Preserve the established composition API; the restricted host consumes the
// verified record directly and does not retain this legacy field adapter.
export function loadMediatorBinding(bundleBytes, trustedPins) {
  const { record, ...metadata } = loadMediatorRecord(bundleBytes, trustedPins);
  return Object.freeze({ ...metadata, binding: record });
}
