import {capturePlainData} from '../plain-data.mjs';
import {findSessionUser, SESSION_USER_SQL} from '../session-identity.mjs';
import {campaignApprovalSql,createCampaignApprovalOperations} from '../campaign-approvals-engine.mjs';
import {parseStoredCampaign} from '../campaign-content-contract.mjs';
import {CAMPAIGN_RUNTIME_SQL} from '../campaign-runtime-status.mjs';
import {validCampaignRevisionInspectId,validateCampaignRevisionInspection} from '../campaign-approval-inspection-contract.mjs';
import {campaignRevisionReceiptSql} from '../campaign-revision-receipts.mjs';
import {consentDomainFailure as failure, validOperationalOwnerEmail} from './operational-consent-domain.mjs';

const {inspectCampaignApproval}=createCampaignApprovalOperations(parseStoredCampaign);

export const campaignRevisionFixtureStatements = Object.freeze([
  [SESSION_USER_SQL, 'get'], [campaignApprovalSql.settings, 'get'],
  [campaignApprovalSql.suppressions, 'all'], [campaignApprovalSql.revision, 'get'],
  [campaignApprovalSql.invalidateRevision, 'run'], [campaignApprovalSql.invalidateApproval, 'run'],
  [campaignApprovalSql.insertRevision, 'run'], [campaignApprovalSql.historicalRevision, 'get'],
  [campaignApprovalSql.approvalScoped, 'get'], [campaignApprovalSql.insertApproval, 'run'],
  [campaignApprovalSql.inspectApprovalScoped, 'get'],
  [CAMPAIGN_RUNTIME_SQL.available, 'get'], [CAMPAIGN_RUNTIME_SQL.read, 'get'], [CAMPAIGN_RUNTIME_SQL.published, 'get'],
  ["SELECT id,data,created FROM entities WHERE tenant=? AND kind='campaigns' AND id=?", 'get'],
  ["SELECT * FROM contacts WHERE tenant=? ORDER BY created DESC", 'all'],
  [campaignRevisionReceiptSql.read, 'get'], [campaignRevisionReceiptSql.approval, 'get'],
  [campaignRevisionReceiptSql.insert, 'run'], [campaignRevisionReceiptSql.journal, 'all'],
  [campaignRevisionReceiptSql.windowEnd, 'get'],
]);

export function captureOperationalCampaignRevisionFixtureRequest(input) {
  try {
    const fields = ['session', 'operationId', 'campaign', 'payload'];
    const request = capturePlainData(input, fields);
    if (Object.keys(request).length !== fields.length || typeof request.session !== 'string' ||
        Buffer.byteLength(request.session) > 4096 || !validCampaignRevisionInspectId(request.campaign)) throw failure(400);
    return Object.freeze({...request, payload: capturePlainData(request.payload)});
  } catch {
    throw failure(400);
  }
}

export function authorizeOperationalCampaignRevisionSessionFixture(db, anchor, session, now) {
  if (db.isTransaction !== true || !validOperationalOwnerEmail(anchor.ownerEmail)) throw failure(503);
  const user = findSessionUser(db, session, now);
  if (!user) throw failure(401);
  if (user.demo || user.tenant !== anchor.tenantId || typeof user.email !== 'string' ||
      user.email.toLowerCase() !== anchor.ownerEmail) throw failure(403);
  return {tenant:user.tenant,actor:user.id};
}

export function authorizeOperationalCampaignRevisionFixture(db, anchor, request, now) {
  const {tenant,actor}=authorizeOperationalCampaignRevisionSessionFixture(db,anchor,request.session,now);
  return {
    installationId: anchor.installationId, storeId: anchor.storeId, tenant, actor,
    campaign: request.campaign, operationId: request.operationId, payload: request.payload,
  };
}

export function inspectOperationalCampaignRevisionFixture(store, args, revision, now) {
  if(store?.db?.isTransaction!==true)throw failure(503);
  try {
    const result=inspectCampaignApproval(store,{...args,revision,now,strict:true});
    validateCampaignRevisionInspection(result,revision);
    return {inspection:JSON.stringify(result)};
  } catch(error) {
    throw failure(error?.status===404?404:503);
  }
}

export function fixtureCampaignRevisionClock(bounds, windowEnd) {
  if (windowEnd !== null) {
    const time = Date.parse(windowEnd);
    if (!Number.isSafeInteger(time)) throw failure(503);
    const end = BigInt(time) * 1000000n;
    if (bounds.lower < end && bounds.upper >= end) throw failure(503);
  }
  // Authorize through the latest plausible instant. The saved timestamp and
  // expiry decision use the lower bound, so expiry must be certain.
  return {
    sessionNow: Number((bounds.upper + 999999n) / 1000000n),
    writeNow: Number(bounds.lower / 1000000n),
  };
}
