// Isolated profile for a new generation. The caller must authenticate the
// selection, files, authority and operation. Opening this profile grants none.
import {createHash, createHmac, scrypt} from 'node:crypto';
import {types} from 'node:util';
import {campaignRevisionOperationIdValid} from '../campaign-revision-write-contract.mjs';
import {verifyPasswordCredential} from '../password-credential.mjs';
import {capturePlainData} from '../plain-data.mjs';
import {parseMainCheckpointV2Anchor} from './main-checkpoint-v2-anchor.mjs';
import {captureOwnerRevisionLiveSelection} from './owner-revision-selection.mjs';
import {parseStrictJson} from './strict-json.mjs';

const profiles = new WeakMap();
const version = 'POSTA_INTAKE_MAIN_ANCHOR_V5';
const name = 'owner-ref-v1';
const identity = ['installationId','storeId','tenantId','generationId','epochId','policyVersion','mainDev','mainIno'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const keyId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const fail = () => { throw new Error('Perfil de sessão do titular indisponível.'); };

function scalarFields(input) {
  const data = capturePlainData(input);
  if (!Object.values(data).every(value => typeof value === 'string' || Number.isSafeInteger(value))) fail();
  return data;
}

function checkedAnchor(input) {
  const {protocol, sessionProfile, issueKeyId, issueKeySha256, lookupKeyId, lookupKeySha256,
    genesis, checkpoint, ...base} = capturePlainData(input);
  if (protocol !== version || sessionProfile !== name || !keyId(issueKeyId) || !keyId(lookupKeyId) ||
      issueKeyId === lookupKeyId || !hex(issueKeySha256) || !hex(lookupKeySha256) ||
      new Set([issueKeySha256,lookupKeySha256,base.integrityKeySha256]).size !== 3) fail();
  // Capture scalars first so serialization cannot invoke user-supplied toJSON
  // or silently discard an extra property with an undefined value.
  const legacy = parseMainCheckpointV2Anchor(Buffer.from(JSON.stringify({
    protocol:'POSTA_INTAKE_MAIN_ANCHOR_V3', ...scalarFields(base),
    genesis:scalarFields(genesis), checkpoint:scalarFields(checkpoint),
  })));
  if (legacy.mainIno === '0') fail();
  return Object.freeze({...legacy, protocol, sessionProfile, issueKeyId, issueKeySha256, lookupKeyId, lookupKeySha256});
}

function encode(anchor) {
  const bytes = Buffer.from(JSON.stringify(anchor) + '\n');
  if (bytes.length > 16384) fail();
  return bytes;
}

export function canonicalOwnerSessionAnchorBytes(anchor) {
  try { return encode(checkedAnchor(anchor)); } catch { fail(); }
}

function snapshot(bytes,min,max) {
  if (!types.isUint8Array(bytes) || Object.getPrototypeOf(bytes) !== Buffer.prototype ||
      Object.hasOwn(bytes,'length') || Object.hasOwn(bytes,'buffer') ||
      bytes.length < min || bytes.length > max || types.isSharedArrayBuffer(bytes.buffer)) fail();
  // Never put private keys on a shared Node allocation pool.
  const copy = Buffer.alloc(bytes.length);
  copy.set(bytes);
  return copy;
}

export function parseOwnerSessionAnchor(bytes) {
  try {
    const copy = snapshot(bytes,1,16384);
    const anchor = checkedAnchor(parseStrictJson(copy,{maxBytes:16384,maxDepth:4}));
    if (!encode(anchor).equals(copy)) fail();
    return anchor;
  } catch { fail(); }
}

export function openOwnerSessionProfile(input) {
  let issue, lookup;
  try {
    const data = capturePlainData(input,['anchorBytes','selection','issueKey','lookupKey']);
    const anchor = parseOwnerSessionAnchor(data.anchorBytes);
    const selection = captureOwnerRevisionLiveSelection(data.selection);
    const {archive} = selection;
    if (archive.anchorSha256 !== sha(encode(anchor)) || identity.some(field => anchor[field] !== archive[field])) fail();
    issue = snapshot(data.issueKey,32,32);
    lookup = snapshot(data.lookupKey,32,32);
    if (sha(issue) !== anchor.issueKeySha256 || sha(lookup) !== anchor.lookupKeySha256) fail();
    const scope = [name,anchor.installationId,anchor.storeId,anchor.tenantId,anchor.generationId,
      anchor.epochId,archive.actor,archive.campaign,anchor.ownerEmail];
    const profile = Object.freeze(Object.create(null));
    profiles.set(profile,{context:Object.freeze({anchor,selection}),scope,issue,lookup});
    return profile;
  } catch {
    issue?.fill(0);
    lookup?.fill(0);
    fail();
  }
}

export function closeOwnerSessionProfile(profile) {
  const state = profiles.get(profile);
  if (!state) return;
  profiles.delete(profile);
  state.issue.fill(0);
  state.lookup.fill(0);
}

function active(profile) {
  return profiles.get(profile) ?? fail();
}

export function ownerSessionContext(profile) {
  return active(profile).context;
}

export function ownerSessionFingerprint(profile,reference) {
  if (!hex(reference)) fail();
  return sha(JSON.stringify(['login',active(profile).scope,reference]));
}

export function ownerSessionReference(profile,token) {
  if (!hex(token)) fail();
  const {lookup,scope} = active(profile);
  return createHmac('sha256',lookup).update(JSON.stringify(['lookup',scope,token])).digest('hex');
}

export function ownerSessionMarker(reference) {
  if (!hex(reference)) fail();
  return '\u001fowner-ref-v1:' + reference;
}

// A successful callback must synchronously recheck the original credential,
// operation state, expiry, authority head and fence. It may itself close the
// profile. No transaction may span either scrypt.
function check(profile,revalidate) {
  active(profile);
  const result = revalidate();
  if (types.isPromise(result)) Promise.prototype.then.call(result,undefined,() => {});
  if (result !== true) fail();
  return active(profile);
}

export function ownerSessionCredentialSupported(saved) {
  return typeof saved === 'string' && /^[a-f0-9]{32}:[a-f0-9]{128}$/.test(saved);
}

export async function deriveOwnerLoginToken(profile,input,revalidate) {
  let secret;
  try {
    const {password,saved,operationId} = capturePlainData(input,['password','saved','operationId']);
    if (typeof password !== 'string' || !password || password.length > 400 || !password.isWellFormed() ||
        Array.from(password).length > 200 || !ownerSessionCredentialSupported(saved) ||
        !campaignRevisionOperationIdValid(operationId) || typeof revalidate !== 'function' ||
        types.isProxy(revalidate) || types.isAsyncFunction(revalidate)) fail();
    check(profile,revalidate);
    const verified = await verifyPasswordCredential(password,saved);
    const {scope} = check(profile,revalidate);
    if (!verified) fail();
    const salt = JSON.stringify(['kdf',scope,operationId,saved.slice(0,32)]);
    secret = await new Promise((resolve,reject) => scrypt(password,salt,64,
      (error,key) => error ? reject(error) : resolve(key)));
    const {issue} = check(profile,revalidate);
    // Canonical UTF-8 header followed by exactly 64 raw bytes. Never turn
    // the derived secret into an immutable string.
    return createHmac('sha256',issue).update(JSON.stringify(['issue',scope,operationId])).update(secret).digest('hex');
  } catch { fail(); }
  finally { secret?.fill(0); }
}
