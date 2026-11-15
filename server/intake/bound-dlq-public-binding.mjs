// Pure verification of the public DLQ mediator package. This module does not
// import a network client, open a database, read a private key or grant work.
// Freshness and rollback resistance of `trust` remain external requirements.
import { createHash, verify, X509Certificate } from 'node:crypto';
import { capturePlainData } from '../plain-data.mjs';
import { loadDlqMediatorBinding } from './dlq-mediator-binding-loader.mjs';

const publicFields = ['bundleBytes', 'origin', 'expectedOrigin', 'certificatePem', 'serverCaPem', 'expectedServerCaSha256', 'endpointSignature'];
const trustFields = ['trustedPins', 'expectedOrigin', 'expectedServerCaSha256'];
const digestPattern = /^[a-f0-9]{64}$/;

export function validateDlqServerCaPem(pem) {
  if (typeof pem !== 'string' || !pem || Buffer.byteLength(pem) > 65536) throw new Error('bound mediator unavailable');
  const pattern = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;
  const certificates = pem.match(pattern) ?? [];
  if (!certificates.length || pem.replace(pattern, '').trim() !== '') throw new Error('bound mediator unavailable');
  try { if (certificates.some(text => !new X509Certificate(text).ca)) throw new Error(); }
  catch { throw new Error('bound mediator unavailable'); }
}

export function dlqMediatorEndpointSigningBytes({ bindingDigest, origin, serverCaSha256 }) {
  if (typeof bindingDigest !== 'string' || !digestPattern.test(bindingDigest) || typeof serverCaSha256 !== 'string' || !digestPattern.test(serverCaSha256) || typeof origin !== 'string' || Buffer.byteLength(origin) > 2048) throw new Error('bound mediator unavailable');
  let url;
  try { url = new URL(origin); } catch { throw new Error('bound mediator unavailable'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.origin !== origin) throw new Error('bound mediator unavailable');
  return Buffer.from(JSON.stringify(['posta/dlq-mediator-endpoint/v1', bindingDigest, origin, serverCaSha256]));
}

export function verifyBoundDlqPublicBinding(publicFiles, trust) {
  const files = capturePlainData(publicFiles, publicFields);
  const independent = capturePlainData(trust, trustFields);
  if (Object.keys(files).length !== publicFields.length || Object.keys(independent).length !== trustFields.length ||
      !Buffer.isBuffer(files.bundleBytes) || typeof files.origin !== 'string' || files.origin !== files.expectedOrigin ||
      files.origin !== independent.expectedOrigin || typeof files.serverCaPem !== 'string' ||
      typeof files.expectedServerCaSha256 !== 'string' || !digestPattern.test(files.expectedServerCaSha256) ||
      files.expectedServerCaSha256 !== independent.expectedServerCaSha256 || typeof files.certificatePem !== 'string') {
    throw new Error('bound mediator unavailable');
  }
  const caDigest = createHash('sha256').update(files.serverCaPem).digest('hex');
  if (caDigest !== files.expectedServerCaSha256) throw new Error('bound mediator unavailable');
  const loaded = loadDlqMediatorBinding(Buffer.from(files.bundleBytes), independent.trustedPins);
  validateDlqServerCaPem(files.serverCaPem);
  const endpointBytes = dlqMediatorEndpointSigningBytes({ bindingDigest: loaded.expectedBindingDigest, origin: files.origin, serverCaSha256: files.expectedServerCaSha256 });
  if (typeof files.endpointSignature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(files.endpointSignature)) throw new Error('bound mediator unavailable');
  const signature = Buffer.from(files.endpointSignature, 'base64url');
  if (signature.length !== 64 || signature.toString('base64url') !== files.endpointSignature || !verify(null, endpointBytes, loaded.publicKey, signature)) throw new Error('bound mediator unavailable');
  let certificate;
  try { certificate = new X509Certificate(files.certificatePem); } catch { throw new Error('bound mediator unavailable'); }
  if (certificate.fingerprint256.replaceAll(':', '').toLowerCase() !== loaded.binding.certificateSha256) throw new Error('bound mediator unavailable');
  return loaded;
}
