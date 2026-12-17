// Build supervisor bindings from canonical domain requests, not HTTP fields.
// The application session, password, logout key and message never enter FD6.
import {createHash} from 'node:crypto';
import {capturePlainData} from '../plain-data.mjs';
import {describeCampaignRevisionReceiptRequest} from '../campaign-revision-receipts.mjs';
import {campaignRevisionOperationIdValid} from '../campaign-revision-write-contract.mjs';
import {captureOwnerRevisionLiveSelection} from './owner-revision-selection.mjs';
import {operationalAuthAuthorityId,operationalLogoutFingerprint} from './operational-auth-domain.mjs';
import {ownerSessionContext,ownerSessionReference} from './owner-session-profile.mjs';
import {validOperationalOwnerEmail} from './operational-consent-domain.mjs';

const fail = () => { throw new Error('Owner operation unavailable.'); };
function exact(value,keys) {
  const data = capturePlainData(value,keys);
  if (Object.keys(data).length !== keys.length) fail();
  return data;
}

export function bindOwnerRevisionRequest(selection,input) {
  const {archive} = captureOwnerRevisionLiveSelection(selection);
  const request = exact(input,['installationId','storeId','tenant','actor','campaign','operationId','payload']);
  if (request.installationId !== archive.installationId || request.storeId !== archive.storeId ||
      request.tenant !== archive.tenantId || request.actor !== archive.actor || request.campaign !== archive.campaign) fail();
  const {authorityId,action,requestDigest} = describeCampaignRevisionReceiptRequest(request);
  return Object.freeze({operationKind:'campaign-revision',operationId:authorityId,
    operationUuid:request.operationId,action,requestDigest});
}

// Login is captured only after password verification and password disposal.
// For logout, derive the same keyed fingerprint as the persistent tombstone.
export function bindOwnerAuthRequest(selection,anchor,input,logoutKey) {
  if (anchor?.protocol === 'POSTA_INTAKE_MAIN_ANCHOR_V5') fail();
  return authPins(selection,anchor,input,logoutKey);
}

// V5 login still binds the normalized e-mail, never the persisted session
// fingerprint. For logout, only the profile can derive the receipt reference.
// V5 checks the password inside its FD6 scope. Its distinct action lets the
// supervisor grant it only on the charged HTTP-login pair. The authority ID
// keeps the shared auth.login domain of the journal and earlier seals.
export function bindOwnerSessionRequest(profile,input) {
  const {selection,anchor} = ownerSessionContext(profile);
  const pins = authPins(selection,anchor,input,undefined,profile);
  return pins.action === 'auth.login' ? Object.freeze({...pins,action:'auth.login.v5'}) : pins;
}

function authPins(selection,anchor,input,logoutKey,profile) {
  const {archive} = captureOwnerRevisionLiveSelection(selection);
  const request = exact(input,['operation','operationId','session','payload']);
  if (!campaignRevisionOperationIdValid(request.operationId) ||
      anchor.installationId !== archive.installationId || anchor.tenantId !== archive.tenantId ||
      anchor.generationId !== archive.generationId || anchor.epochId !== archive.epochId ||
      anchor.storeId !== archive.storeId || !validOperationalOwnerEmail(anchor.ownerEmail)) fail();
  let requestDigest;
  if (request.operation === 'auth.login') {
    const {email} = exact(request.payload,['email']);
    if (email !== anchor.ownerEmail || request.session !== '' || logoutKey !== undefined) fail();
    requestDigest = createHash('sha256').update(JSON.stringify(['posta/login-request/v1',email])).digest('hex');
  } else if (request.operation === 'auth.logout') {
    exact(request.payload,[]);
    if (typeof request.session !== 'string' || !/^[a-f0-9]{64}$/.test(request.session)) fail();
    if (profile) requestDigest = ownerSessionReference(profile,request.session);
    else {
      if (!Buffer.isBuffer(logoutKey) || logoutKey.length !== 32 ||
          createHash('sha256').update(logoutKey).digest('hex') !== anchor.authFingerprintKeySha256) fail();
      requestDigest = operationalLogoutFingerprint(request,anchor.authFingerprintKeyId,logoutKey).value;
    }
  } else fail();
  return Object.freeze({operationKind:'auth-session',action:request.operation,
    operationId:operationalAuthAuthorityId(anchor,request),operationUuid:request.operationId,requestDigest});
}
