// Candidate only: a signed binding authenticates its contents, not freshness,
// exclusive possession of the certificate, or containment of an old process.
import { createHash, KeyObject, timingSafeEqual, verify } from 'node:crypto';
import { capturePlainData } from '../plain-data.mjs';
import { verifySignedAuthorityAnchor } from './signed-authority-anchor.mjs';
import { createExperimentalDlqMediatorAuthority as createDlqAuthority, createOperationalDlqMediatorAuthority as createOperationalDlqAuthority } from './dlq-mediator-authority.mjs';
import { createExperimentalMediatorHandler, createOperationalMediatorHandler } from './mediator-http-candidate.mjs';

const fields = ['installationId', 'generationId', 'epochId', 'sessionId', 'apiId', 'certificateSha256', 'anchorDigest', 'rootVersion'];
const id = /^[A-Za-z0-9._-]{1,128}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hash = /^[a-f0-9]{64}$/;

export function dlqMediatorBindingBytes(value) {
  const binding = capturePlainData(value, fields);
  if (Object.keys(binding).length !== fields.length || !['installationId', 'generationId', 'epochId'].every(k => typeof binding[k] === 'string' && id.test(binding[k])) || typeof binding.sessionId !== 'string' || !uuid.test(binding.sessionId) || typeof binding.apiId !== 'string' || !/^[a-z0-9]{5,20}$/.test(binding.apiId) || typeof binding.certificateSha256 !== 'string' || !hash.test(binding.certificateSha256) || typeof binding.anchorDigest !== 'string' || !hash.test(binding.anchorDigest) || typeof binding.rootVersion !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(binding.rootVersion) || BigInt(binding.rootVersion) > (1n << 64n) - 1n) throw new Error('DLQ mediator binding unavailable');
  return Buffer.from(JSON.stringify(['posta/dlq-mediator-binding/v1', ...fields.map(k => binding[k])]));
}

export function createExperimentalDlqMediatorAuthority({ client, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, binding, bindingSignature, expectedBindingDigest, timeoutMs, assertDispatchAllowed }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('DLQ mediator composition unavailable');
  return createDlqMediatorCompositionAuthority({ client, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, binding, bindingSignature, expectedBindingDigest, timeoutMs, assertDispatchAllowed }, createDlqAuthority);
}

export function createOperationalDlqMediatorAuthority({ client, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, binding, bindingSignature, expectedBindingDigest, timeoutMs, assertDispatchAllowed }) {
  if (process.env.NODE_ENV !== 'production' || !process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('DLQ mediator composition unavailable');
  return createDlqMediatorCompositionAuthority({ client, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, binding, bindingSignature, expectedBindingDigest, timeoutMs, assertDispatchAllowed }, createOperationalDlqAuthority);
}

function createDlqMediatorCompositionAuthority({ client, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, binding, bindingSignature, expectedBindingDigest, timeoutMs, assertDispatchAllowed }, createAuthority) {
  if (!(publicKey instanceof KeyObject) || publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519' || typeof bindingSignature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(bindingSignature) || typeof expectedBindingDigest !== 'string' || !hash.test(expectedBindingDigest)) throw new Error('DLQ mediator composition unavailable');
  const bound = capturePlainData(binding, fields);
  const bytes = dlqMediatorBindingBytes(bound);
  const signature = Buffer.from(bindingSignature, 'base64url');
  if (signature.length !== 64 || signature.toString('base64url') !== bindingSignature || !timingSafeEqual(createHash('sha256').update(bytes).digest(), Buffer.from(expectedBindingDigest, 'hex')) || !verify(null, bytes, publicKey, signature) || bound.rootVersion !== expectedRootVersion || bound.anchorDigest !== expectedAnchorDigest) throw new Error('DLQ mediator composition unavailable');
  const verified = verifySignedAuthorityAnchor({ envelope, publicKey, expectedInstallationId: bound.installationId, expectedStoreId: 'dlq', expectedRootVersion, expectedAnchorDigest });
  const authority = createAuthority({ client, anchor: verified.table, installationId: bound.installationId, sessionId: bound.sessionId, rootVersion: bound.rootVersion, bindingDigest: expectedBindingDigest, timeoutMs, assertDispatchAllowed });
  return Object.freeze({ authority, binding: bound, table: verified.table });
}

export function createExperimentalDlqMediatorComposition(options) {
  const { authority, binding } = createExperimentalDlqMediatorAuthority(options);
  try {
    const handler = createExperimentalMediatorHandler({ authority: {}, dlqAuthority: authority, certificateSha256: binding.certificateSha256, apiId: binding.apiId });
    return Object.freeze({ handler, close: () => authority.close(), closeAndWait: () => authority.closeAndWait(), status: () => authority.status() });
  } catch (error) { authority.close(); throw error; }
}

export function createOperationalDlqMediatorComposition(options) {
  const { authority, binding } = createOperationalDlqMediatorAuthority(options);
  try {
    const handler = createOperationalMediatorHandler({ authority: {}, dlqAuthority: authority, certificateSha256: binding.certificateSha256, apiId: binding.apiId });
    return Object.freeze({ handler, close: () => authority.close(), closeAndWait: () => authority.closeAndWait(), status: () => authority.status() });
  } catch (error) { authority.close(); throw error; }
}
