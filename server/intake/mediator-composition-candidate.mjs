// Composes the experimental HTTP and DynamoDB boundaries. Signature and
// externally supplied root version still do not prove host fencing or current
// AWS policy. This entry point is not a production Lambda bootstrap.
import { createHash, KeyObject, timingSafeEqual, verify } from 'node:crypto';
import { capturePlainData } from '../plain-data.mjs';
import { createOperationalSignedInspectedDynamoAuthority, createSignedInspectedDynamoAuthority } from './inspected-dynamo-authority.mjs';
import { createExperimentalMediatorHandler, createOperationalMediatorHandler } from './mediator-http-candidate.mjs';

const keys = ['installationId', 'storeId', 'generationId', 'epochId', 'apiId', 'certificateSha256', 'anchorDigest', 'rootVersion'];
const id = /^[A-Za-z0-9._-]{1,128}$/;
const hash = /^[a-f0-9]{64}$/;

export function mediatorBindingBytes(binding) {
  const b = capturePlainData(binding, keys);
  if (Object.keys(b).length !== keys.length || !['installationId', 'storeId', 'generationId', 'epochId'].every(k => typeof b[k] === 'string' && id.test(b[k])) || typeof b.apiId !== 'string' || !/^[a-z0-9]{5,20}$/.test(b.apiId) || typeof b.certificateSha256 !== 'string' || !hash.test(b.certificateSha256) || typeof b.anchorDigest !== 'string' || !hash.test(b.anchorDigest) || typeof b.rootVersion !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(b.rootVersion) || BigInt(b.rootVersion) > (1n << 64n) - 1n) throw new Error('mediator binding unavailable');
  return Buffer.from(JSON.stringify(['posta/mediator-binding/v1', ...keys.map(k => b[k])]));
}

export function createExperimentalMainMediatorAuthority({ client, identity, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, binding, bindingSignature, expectedBindingDigest, timeoutMs, assertDispatchAllowed }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('mediator composition unavailable');
  return createMainMediatorAuthority({ client, identity, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, binding, bindingSignature, expectedBindingDigest, timeoutMs, assertDispatchAllowed }, createSignedInspectedDynamoAuthority);
}

export function createOperationalMainMediatorAuthority({ client, identity, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, binding, bindingSignature, expectedBindingDigest, timeoutMs, assertDispatchAllowed }) {
  if (process.env.NODE_ENV !== 'production' || !process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('mediator composition unavailable');
  return createMainMediatorAuthority({ client, identity, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, binding, bindingSignature, expectedBindingDigest, timeoutMs, assertDispatchAllowed }, createOperationalSignedInspectedDynamoAuthority);
}

function createMainMediatorAuthority({ client, identity, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, binding, bindingSignature, expectedBindingDigest, timeoutMs, assertDispatchAllowed }, createAuthority) {
  if (!(publicKey instanceof KeyObject) || publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519' || typeof bindingSignature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(bindingSignature) || typeof expectedBindingDigest !== 'string' || !hash.test(expectedBindingDigest)) throw new Error('mediator composition unavailable');
  const b = capturePlainData(binding, keys);
  const boundIdentity = capturePlainData(identity, ['table', 'installationId', 'storeId', 'generationId', 'epochId']);
  const bytes = mediatorBindingBytes(b);
  const signature = Buffer.from(bindingSignature, 'base64url');
  const digest = createHash('sha256').update(bytes).digest();
  if (signature.length !== 64 || signature.toString('base64url') !== bindingSignature || !timingSafeEqual(digest, Buffer.from(expectedBindingDigest, 'hex')) || !verify(null, bytes, publicKey, signature) || b.rootVersion !== expectedRootVersion || b.anchorDigest !== expectedAnchorDigest || ['installationId', 'storeId', 'generationId', 'epochId'].some(k => b[k] !== boundIdentity[k])) throw new Error('mediator composition unavailable');
  const authority = createAuthority({ client, identity: boundIdentity, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, expectedBindingDigest, timeoutMs, assertDispatchAllowed });
  return Object.freeze({ authority, binding: b });
}

export function createExperimentalMediatorComposition(options) {
  const { authority, binding } = createExperimentalMainMediatorAuthority(options);
  try {
    const handler = createExperimentalMediatorHandler({ authority, certificateSha256: binding.certificateSha256, apiId: binding.apiId });
    return Object.freeze({ handler, close: () => authority.close(), closeAndWait: () => authority.closeAndWait(), status: () => authority.status() });
  } catch (error) { authority.close(); throw error; }
}

export function createOperationalMediatorComposition(options) {
  const { authority, binding } = createOperationalMainMediatorAuthority(options);
  try {
    const handler = createOperationalMediatorHandler({ authority, certificateSha256: binding.certificateSha256, apiId: binding.apiId });
    return Object.freeze({ handler, close: () => authority.close(), closeAndWait: () => authority.closeAndWait(), status: () => authority.status() });
  } catch (error) { authority.close(); throw error; }
}
