// Offline composition. The eventual gateway supplies authenticated scope
// and owns the enclosing transaction, journal, and remote confirmation.
import {createHash} from 'node:crypto';
import {campaignRevisionAuthorityId} from './campaign-revision-authority.mjs';
import {campaignRevisionConflicts, campaignRevisionOperationIdValid, campaignRevisionRejections, captureCampaignRevisionWritePayload} from './campaign-revision-write-contract.mjs';
import {validCampaignRevisionInspectId} from './campaign-approval-inspection-contract.mjs';
import {
  campaignRevisionRejectionCode,
  createCampaignApprovalOperations,
} from './campaign-approvals-engine.mjs';
import {parseStoredCampaign} from './campaign-content-contract.mjs';
import {capturePlainData} from './plain-data.mjs';
import {campaignRevisionFixtureKind} from './intake/operational-campaign-revision-fixture.mjs';
export const campaignRevisionReceiptSql = Object.freeze({
  read: `SELECT * FROM campaign_revision_receipts
    WHERE tenant=? AND actor=? AND campaign=? AND operation_id=?`,
  approval: `SELECT a.id,a.revision,a.actor,a.approved_at FROM campaign_approvals a
      JOIN campaign_revision_identity i ON i.id=a.revision AND i.tenant=a.tenant AND i.campaign=a.campaign
      JOIN campaign_revisions r ON r.id=i.id AND r.tenant=i.tenant AND r.campaign=i.campaign
      WHERE a.tenant=? AND a.campaign=? AND a.revision=? AND a.id=?`,
  insert: `INSERT INTO campaign_revision_receipts(
      tenant,actor,campaign,operation_id,authority_id,contract_version,action,request_digest,finished_at,status,revision_id,approval_id,idempotent,reject_code
    ) VALUES(?,?,?,?,?,1,?,?,?,?,?,?,?,?)`,
  journal: 'SELECT operation_type FROM main.posta_freshness_log WHERE operation_id=?',
  windowEnd: 'SELECT window_end FROM campaign_revisions WHERE tenant=? AND campaign=? AND id=?',
});

const {createCampaignRevisionInTransaction, approveCampaignRevisionInTransaction, readHistoricalCampaignRevision} =
  createCampaignApprovalOperations(parseStoredCampaign);
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const failure = (status, message) => Object.assign(new Error(message), {status});
const unavailable = () => failure(503, 'Recibo indisponível.');

function exact(input, fields) {
  const captured = capturePlainData(input, fields);
  if (Object.keys(captured).length !== fields.length) throw unavailable();
  return captured;
}

function captureRequest(input) {
  try {
    const {installationId, storeId, tenant, actor, campaign, operationId, payload} = exact(input, [
      'installationId', 'storeId', 'tenant', 'actor', 'campaign', 'operationId', 'payload',
    ]);
    if (![installationId, storeId, tenant, actor, campaign].every(validCampaignRevisionInspectId) ||
        !campaignRevisionOperationIdValid(operationId)) throw unavailable();
    const {action, ...body} = captureCampaignRevisionWritePayload(payload);
    const scope = [tenant, actor, campaign, operationId];
    const authorityId = campaignRevisionAuthorityId(installationId, storeId, ...scope);
    const values = action === 'review' ? [body.purpose, body.windowStart, body.windowEnd] : [body.revision];
    const requestDigest = digest(['posta/campaign-revision/request/v1', ...scope, action, ...values]);
    return {scope, tenant, actor, campaign, action, body, authorityId, requestDigest};
  } catch {
    throw failure(400, 'Operação inválida.');
  }
}

export function describeCampaignRevisionReceiptRequest(input) {
  const {authorityId, requestDigest, action} = captureRequest(input);
  return Object.freeze({authorityId, requestDigest, action});
}

function readReceipt(db, request) {
  return db.prepare(campaignRevisionReceiptSql.read).get(...request.scope);
}

function projectReceipt(store, request, receipt) {
  if (!receipt || receipt.contract_version !== 1 || receipt.authority_id !== request.authorityId) throw unavailable();
  if (receipt.action !== request.action || receipt.request_digest !== request.requestDigest) {
    throw Object.assign(failure(409, campaignRevisionConflicts.request_conflict.error), {reason: 'request_conflict'});
  }
  const {status} = receipt;
  if (status === 201 && request.action === 'review') {
    const body = readHistoricalCampaignRevision(store, {
      ...request, revision: receipt.revision_id, recordedAt: receipt.finished_at,
    });
    if (Object.keys(request.body).some(key => request.body[key] !== body.window[key])) throw unavailable();
    return {status, body};
  }
  if (status === 200 && request.action === 'approve') {
    if (receipt.revision_id !== request.body.revision || ![0, 1].includes(receipt.idempotent)) throw unavailable();
    const approval = store.db.prepare(campaignRevisionReceiptSql.approval)
      .get(request.tenant, request.campaign, receipt.revision_id, receipt.approval_id);
    if (!approval || (!receipt.idempotent && (approval.actor !== request.actor || approval.approved_at !== receipt.finished_at))) {
      throw unavailable();
    }
    return {status, body: {id: approval.id, revision: approval.revision, actor: approval.actor,
      approvedAt: approval.approved_at, idempotent: receipt.idempotent === 1}};
  }
  const rejection = campaignRevisionRejections[receipt.reject_code];
  if (!rejection || rejection.status !== status) throw unavailable();
  return {status, body: {error: rejection.error}};
}

// The MAIN caller authenticates its head before reading the historical result.
export function inspectCampaignRevisionReceiptInTransaction(store, input) {
  if (store?.db?.isTransaction !== true) throw unavailable();
  const request = captureRequest(input);
  const row = readReceipt(store.db, request);
  const entries = store.db.prepare(campaignRevisionReceiptSql.journal).all(request.authorityId);
  if (entries.length > 1) throw unavailable();
  const kind = entries[0]?.operation_type;
  let result;
  if (kind === campaignRevisionFixtureKind && row) result = projectReceipt(store, request, row);
  else if (kind === `cancel-${campaignRevisionFixtureKind}` && !row) {
    result = {status: 409, body: campaignRevisionConflicts.recovered_cancellation};
  } else if (kind || row) throw unavailable();
  return {authorityId: request.authorityId, result};
}

export function campaignRevisionRequestWindowEndInTransaction(store, input) {
  if (store?.db?.isTransaction !== true) throw unavailable();
  const request = captureRequest(input);
  if (request.action === 'review') return request.body.windowEnd;
  const row = store.db.prepare(campaignRevisionReceiptSql.windowEnd).get(request.tenant, request.campaign, request.body.revision);
  return row ? row.window_end : null;
}

function applyEffect(store, request, now) {
  const args = {tenant: request.tenant, actor: request.actor, campaign: request.campaign, ...request.body, now};
  if (request.action === 'review') {
    const result = createCampaignRevisionInTransaction(store, args);
    return {status: 201, revision: result.id, approvalId: null, idempotent: null, rejectCode: null};
  }
  const result = approveCampaignRevisionInTransaction(store, args);
  return {status: 200, revision: result.revision, approvalId: result.id, idempotent: Number(result.idempotent), rejectCode: null};
}

export function executeCampaignRevisionReceiptInTransaction(store, input, now) {
  const db = store?.db;
  if (db?.isTransaction !== true || !Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime())) throw unavailable();
  const request = captureRequest(input);
  const existing = readReceipt(db, request);
  if (existing) return projectReceipt(store, request, existing);
  db.exec('SAVEPOINT campaign_revision_effect');
  try {
    let outcome;
    try {
      outcome = applyEffect(store, request, now);
    } catch (error) {
      const rejectCode = campaignRevisionRejectionCode(error);
      if (!rejectCode) throw error;
      db.exec('ROLLBACK TO campaign_revision_effect');
      outcome = {status: campaignRevisionRejections[rejectCode].status, revision: null, approvalId: null, idempotent: null, rejectCode};
    }
    db.prepare(campaignRevisionReceiptSql.insert).run(
      ...request.scope, request.authorityId, request.action, request.requestDigest, new Date(now).toISOString(),
      outcome.status, outcome.revision, outcome.approvalId, outcome.idempotent, outcome.rejectCode,
    );
    const result = projectReceipt(store, request, readReceipt(db, request));
    db.exec('RELEASE campaign_revision_effect');
    return result;
  } catch (error) {
    db.exec('ROLLBACK TO campaign_revision_effect; RELEASE campaign_revision_effect');
    throw error;
  }
}
