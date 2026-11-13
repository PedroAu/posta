// Signs requests for the mediator. The caller owns protected key loading and
// the TLS connection; this function does not attest host or authority state.
import { constants, createPublicKey, KeyObject, sign, timingSafeEqual, X509Certificate } from 'node:crypto';
import { mediatorRequestSigningBytes } from './mediator-http-candidate.mjs';

export function createMediatorRequestSigner({ privateKey, certificatePem, apiId }) {
  if (!(privateKey instanceof KeyObject) || privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'rsa' || typeof certificatePem !== 'string' || Buffer.byteLength(certificatePem) > 16384 || typeof apiId !== 'string' || !/^[a-z0-9]{5,20}$/.test(apiId)) throw new Error('mediator signer unavailable');
  let certificate;
  try { certificate = new X509Certificate(certificatePem); } catch { throw new Error('mediator signer unavailable'); }
  const publicKey = certificate.publicKey;
  const size = publicKey.asymmetricKeyDetails?.modulusLength;
  if (publicKey.asymmetricKeyType !== 'rsa' || !Number.isSafeInteger(size) || size < 2048 || size > 4096) throw new Error('mediator signer unavailable');
  const expected = publicKey.export({ type: 'spki', format: 'der' });
  const supplied = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) throw new Error('mediator signer unavailable');
  return Object.freeze({
    sign(path, body) {
      const now = Date.now();
      const starts = Date.parse(certificate.validFrom);
      const expires = Date.parse(certificate.validTo);
      if (!Number.isFinite(now) || !Number.isFinite(starts) || !Number.isFinite(expires) || now < starts || now >= expires) throw new Error('mediator signer unavailable');
      const signature = sign('sha256', mediatorRequestSigningBytes(apiId, path, body), { key: privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }).toString('base64url');
      return Object.freeze({ 'x-posta-signature': signature });
    },
  });
}
