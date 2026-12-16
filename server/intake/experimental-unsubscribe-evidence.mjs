// Closed experiment. No token lookup service, receipt, ACK or grant.
// Use only with an authenticated, frozen generation held under exclusion.
import {createHmac,timingSafeEqual} from 'node:crypto';
import {types} from 'node:util';
import {frame} from './envelope.mjs';
import {capturePlainData} from '../plain-data.mjs';

const fail = () => { throw new Error('Evidência de descadastro indisponível.'); };
function requireTest() {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) fail();
}

// Exactly 64 opaque ASCII bytes, as accepted by the historical index. The
// independent proof must NOT be derived from the first HMAC.
export function unsubscribeEvidencePair(input) {
  requireTest();
  const {installationId,tenantId,token,lookupKey,proofKey} = capturePlainData(input,
    ['installationId','tenantId','token','lookupKey','proofKey']);
  if (![installationId,tenantId].every(v => typeof v === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(v)) ||
      typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token) ||
      ![lookupKey,proofKey].every(k => Buffer.isBuffer(k) && k.length === 32) ||
      timingSafeEqual(lookupKey,proofKey)) fail();
  const mac = (key,parts) => {
    const bytes = frame(parts);
    try { return createHmac('sha256',key).update(bytes).digest(); }
    finally { bytes.fill(0); }
  };
  return Buffer.concat([
    mac(lookupKey,['posta/token-lookup/v1',installationId,token]),
    mac(proofKey,['posta/token-lookup-proof/v1',installationId,tenantId,token]),
  ]);
}

// The index below is already decrypted and authenticated by its owner. Scan
// all entries, refusing even a single collision on either half. Never resolve
// against a current subscription or reconstruct the bearer from a digest.
export function matchUnsubscribeEvidence(pair,entries) {
  requireTest();
  if (!Buffer.isBuffer(pair) || pair.length !== 64 || types.isProxy(entries) || !Array.isArray(entries) || entries.length === 0) fail();
  const lookups = new Set(), proofs = new Set();
  let match;
  for (let i = 0; i < entries.length; i++) {
    const row = Object.getOwnPropertyDescriptor(entries,i);
    if (!row || !('value' in row)) fail();
    const entry = capturePlainData(row.value,['pair','deliveryId','reference']);
    if (!Buffer.isBuffer(entry.pair) || entry.pair.length !== 64 ||
        typeof entry.deliveryId !== 'string' || !/^[0-9a-f]{64}$/.test(entry.deliveryId) ||
        !Buffer.isBuffer(entry.reference) || !entry.reference.length || entry.reference.length > 16384) fail();
    const lookup = entry.pair.toString('hex',0,32), proof = entry.pair.toString('hex',32);
    if (lookups.has(lookup) || proofs.has(proof)) fail();
    lookups.add(lookup);
    proofs.add(proof);
    const first = timingSafeEqual(pair.subarray(0,32),entry.pair.subarray(0,32));
    const second = timingSafeEqual(pair.subarray(32),entry.pair.subarray(32));
    if (first !== second || (first && match)) fail();
    if (first) match = entry;
  }
  if (!match) fail();
  return Object.freeze({deliveryId:match.deliveryId,reference:Buffer.from(match.reference)});
}
