import {normalizeApprovalWindow} from './campaign-approval-contract.mjs';
import {validCampaignRevisionInspectId} from './campaign-approval-inspection-contract.mjs';
import {capturePlainData} from './plain-data.mjs';
import {parseStrictJson} from './intake/strict-json.mjs';

export const campaignRevisionWriteOperation = 'campaign.revision.write';
export const campaignRevisionOperationIdValid = value =>
  typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

export const campaignRevisionRejections = Object.freeze({
  campaign_not_found: Object.freeze({status: 404, error: 'Campanha não encontrada.'}),
  revision_not_found: Object.freeze({status: 404, error: 'Revisão não encontrada.'}),
  campaign_ineligible: Object.freeze({status: 409, error: 'Campanha incompleta ou público não reconciliado.'}),
  review_window_expired: Object.freeze({status: 409, error: 'Janela expirada ou relógio inválido.'}),
  approval_window_expired: Object.freeze({status: 409, error: 'Aprovação expirada ou relógio inválido.'}),
  revision_obsolete: Object.freeze({status: 409, error: 'Revisão obsoleta; crie nova revisão.'}),
  approval_invalidated: Object.freeze({status: 409, error: 'Aprovação invalidada; crie nova revisão.'}),
});
export const campaignRevisionConflicts = Object.freeze({
  request_conflict: Object.freeze({error: 'Chave vinculada a outro pedido.', reason: 'request_conflict'}),
  recovered_cancellation: Object.freeze({error: 'Operação cancelada na recuperação.', reason: 'recovered_cancellation'}),
});

const unavailable = () => new Error('campaign revision result unavailable');
function exact(source, fields) {
  const data = capturePlainData(source, fields);
  if (Object.keys(data).length !== fields.length) throw unavailable();
  return data;
}
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const utc = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

export function captureCampaignRevisionWritePayload(input) {
  const data = capturePlainData(input);
  if (data.action === 'review') {
    const {purpose, windowStart, windowEnd} = exact(data, ['action', 'purpose', 'windowStart', 'windowEnd']);
    const window = normalizeApprovalWindow({purpose, windowStart, windowEnd});
    if (!window.purpose.isWellFormed()) throw unavailable();
    return Object.freeze({action: 'review', ...window});
  }
  if (data.action === 'approve') {
    const {revision} = exact(data, ['action', 'revision']);
    if (!validCampaignRevisionInspectId(revision)) throw unavailable();
    return Object.freeze({action: 'approve', revision});
  }
  throw unavailable();
}

function reviewReply(input, request) {
  const data = exact(input, ['id', 'createdAt', 'versionHash', 'audienceHash', 'window', 'checks', 'counts']);
  const window = exact(data.window, ['windowStart', 'windowEnd']);
  const counts = exact(data.counts, ['requested', 'eligible', 'excluded']);
  if (!campaignRevisionOperationIdValid(data.id) || !utc(data.createdAt) ||
      !hash(data.versionHash) || !hash(data.audienceHash) || !Array.isArray(data.checks) ||
      window.windowStart !== request.windowStart || window.windowEnd !== request.windowEnd ||
      !Object.values(counts).every(count)) throw unavailable();
  for (const item of data.checks) {
    const {label, ok} = exact(item, ['label', 'ok']);
    if (typeof label !== 'string' || typeof ok !== 'boolean') throw unavailable();
  }
  return {...data, window: {purpose: request.purpose, ...window}};
}

function approvalReply(input, request) {
  const data = exact(input, ['id', 'revision', 'actor', 'approvedAt', 'idempotent']);
  if (!validCampaignRevisionInspectId(data.id) || data.revision !== request.revision ||
      !validCampaignRevisionInspectId(data.actor) || !utc(data.approvedAt) || typeof data.idempotent !== 'boolean') throw unavailable();
  return data;
}

export function validateCampaignRevisionWriteRejection(input, status) {
  if (![404, 409].includes(status)) throw unavailable();
  if (status === 409 && Object.hasOwn(input, 'reason')) {
    const data = exact(input, ['error', 'reason']);
    if (typeof data.reason !== 'string' || !Object.hasOwn(campaignRevisionConflicts, data.reason) ||
        campaignRevisionConflicts[data.reason].error !== data.error) throw unavailable();
    return data;
  }
  const data = exact(input, ['error']);
  if (!Object.values(campaignRevisionRejections).some(item => item.status === status && item.error === data.error)) throw unavailable();
  return data;
}

// The purpose can occupy more than the FD7 frame by itself. MAIN already
// proves the receipt's canonical request and checks the historical window.
// The HTTP adapter restores purpose from the matched canonical request.
export function encodeCampaignRevisionWriteReply(result, request) {
  let body = result.body;
  if (result.status === 201 && request.action === 'review') {
    const {purpose, ...window} = body.window;
    if (purpose !== request.purpose) throw unavailable();
    body = {...body, window};
  }
  validateReply(result.status, body, request);
  return {revisionResult: JSON.stringify({status: result.status, body})};
}

function validateReply(status, body, request) {
  if (status === 201 && request.action === 'review') return reviewReply(body, request);
  if (status === 200 && request.action === 'approve') return approvalReply(body, request);
  return validateCampaignRevisionWriteRejection(body, status);
}

export function decodeCampaignRevisionWriteReply(result, request) {
  const {revisionResult} = exact(result, ['revisionResult']);
  if (typeof revisionResult !== 'string') throw unavailable();
  const {status, body} = exact(parseStrictJson(Buffer.from(revisionResult), {maxBytes: 4096, maxDepth: 5}), ['status', 'body']);
  return {status, body: validateReply(status, body, request)};
}
