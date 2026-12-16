// The operational application and MAIN validate the same small FD7 envelope.
// No sender, message, mode, tenant, credentials or provider options cross HTTP.
import {capturePlainData} from './plain-data.mjs';
import {validCampaignEmail} from './campaign-content-contract.mjs';
import {campaignRevisionOperationIdValid} from './campaign-revision-write-contract.mjs';
import {validCampaignRevisionInspectId} from './campaign-approval-inspection-contract.mjs';

export const ownerTestOperation = 'campaign.owner-test';
function invalid() { throw Object.assign(new Error('Pedido inválido.'), {status:400}); }
function exact(input, fields) {
  const data = capturePlainData(input, fields);
  if (Object.keys(data).length !== fields.length) invalid();
  return data;
}

export function captureOwnerTestRequest(input) {
  try {
    const request = exact(input, ['operation','operationId','session','payload']);
    const payload = exact(request.payload, ['campaign','confirmName','email']);
    if (request.operation !== ownerTestOperation || !campaignRevisionOperationIdValid(request.operationId) ||
        typeof request.session !== 'string' || Buffer.byteLength(request.session) > 4096 ||
        Array.from(request.session).some(char => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127) || !validCampaignRevisionInspectId(payload.campaign) ||
        !validCampaignEmail(payload.email) || payload.email.length > 254 ||
        typeof payload.confirmName !== 'string' || !payload.confirmName.isWellFormed() ||
        !payload.confirmName.trim() || Array.from(payload.confirmName).length > 160) invalid();
    return Object.freeze({...request,payload});
  } catch { invalid(); }
}

export function ownerTestPayload(campaign, body) {
  const fields = exact(body, ['email','confirmName']);
  return {campaign, ...fields};
}

export function readOwnerTestReceipt(request, result) {
  const row = exact(result, ['operationId','campaign','id','status','email']);
  if (row.operationId !== request.operationId || row.campaign !== request.payload.campaign ||
      !campaignRevisionOperationIdValid(row.id) || row.status !== 'accepted' ||
      row.email !== request.payload.email.toLowerCase()) invalid();
  return {id:row.id, status:row.status, email:row.email};
}

// Read-only reconciliation. This operation cannot be used as an invitation to
// submit the draft again. Provider feedback is distinct from the attempt state.
export const ownerTestInspectOperation = 'queue.owner-test-inspect';

export function readOwnerTestStatus(request, result) {
  const row = exact(result, ['operationId','campaign','id','attemptState','feedback','resendAllowed']);
  if (request.operation !== ownerTestInspectOperation || row.operationId !== request.operationId ||
      row.campaign !== request.payload.campaign || !campaignRevisionOperationIdValid(row.id) ||
      !['prepared','accepted','uncertain','not_started'].includes(row.attemptState) ||
      row.resendAllowed !== false || (row.feedback !== null &&
      (row.attemptState !== 'accepted' || !['delivered','bounced','complained'].includes(row.feedback)))) invalid();
  return {...row};
}
