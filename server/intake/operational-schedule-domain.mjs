import {effectiveCampaign} from '../campaign-runtime-status.mjs';
import { createHash } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import { findSessionUser } from "../session-identity.mjs";
import { validOperationalOwnerEmail, consentDomainFailure as failure } from "./operational-consent-domain.mjs";
import { parseStoredCampaign } from "../campaign-content-contract.mjs";
import { createCampaignApprovalOperations } from "../campaign-approvals-engine.mjs";
import { createScheduleIntentOperations } from "../campaign-schedule-intents-engine.mjs";

export const operationalScheduleOperations = createScheduleIntentOperations(createCampaignApprovalOperations(parseStoredCampaign).inspectCampaignApproval);
const id = /^[A-Za-z0-9._:-]{1,128}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const exact = (value, fields) => {
  const data = capturePlainData(value, fields);
  if (Object.keys(data).length !== fields.length) throw failure(400);
  return data;
};
// The store is private and always uses the executor's revocable statement view.
// Neither HTTP input nor a caller callback can select SQL or a connection.
export function operationalScheduleStore(db) {
  return Object.freeze({
    db,
    get(tenant, kind, entityId) {
      if (kind !== 'campaigns') throw failure(503);
      const row=db.prepare("SELECT id,data,created FROM entities WHERE tenant=? AND kind='campaigns' AND id=?").get(tenant,entityId);
      return row ? effectiveCampaign(db,tenant,entityId,{...JSON.parse(row.data),id:row.id,created:row.created}) : null;
    },
    contacts(tenant) {
      return db.prepare("SELECT * FROM contacts WHERE tenant=? ORDER BY created DESC").all(tenant).map(row=>({...row,consent:!!row.consent}));
    },
  });
}
function captureScheduleRequest(value) {
  const request=exact(value,['operation','operationId','session','payload']);
  if (!['schedule.submit','schedule.inspect','schedule.close'].includes(request.operation) || !uuid.test(request.operationId) || typeof request.session !== 'string' || Buffer.byteLength(request.session)>4096) throw failure(400);
  const payload=exact(request.payload,request.operation==='schedule.inspect'?['campaign']:['campaign','request']);
  if (typeof payload.campaign !== 'string' || !id.test(payload.campaign)) throw failure(400);
  let work;
  if (request.operation !== 'schedule.inspect') {
    const raw=capturePlainData(payload.request,['action','revision','dueAt','mode','intentId']);
    work=exact(raw,raw.action==='create'?['action','revision','dueAt','mode']:['action','intentId']);
    if (work.action==='create') {
      if (typeof work.revision!=='string' || !id.test(work.revision) || typeof work.dueAt!=='string' || work.dueAt.length>100 || !['ses','smtp'].includes(work.mode)) throw failure(400);
    } else if(work.action!=='cancel' || typeof work.intentId!=='string' || !id.test(work.intentId)) throw failure(400);
  }
  return Object.freeze({...request,payload:Object.freeze({...payload,...(work?{request:Object.freeze(work)}:{})})});
}
export function authorizeOperationalScheduleRequest(db,anchor,request) {
  if (!validOperationalOwnerEmail(anchor.ownerEmail)) throw failure(503);
  const user=findSessionUser(db,request.session,Date.now());
  if (!user) throw failure(401);
  if(user.demo || typeof user.email!=='string' || user.email.toLowerCase()!==anchor.ownerEmail || user.tenant!==anchor.tenantId) throw failure(403);
  const args={tenant:user.tenant,actor:user.id,campaign:request.payload.campaign,operationId:request.operationId,payload:request.payload.request};
  const store=operationalScheduleStore(db);
  const result=request.operation==='schedule.inspect'?operationalScheduleOperations.inspectScheduleOperation(store,args):operationalScheduleOperations.inspectBoundScheduleOperation(store,args);
  return {args,result};
}
export function operationalScheduleAuthorityId(anchor,request,args) {
  return createHash('sha256').update(JSON.stringify(['posta/schedule-domain-operation/v1',anchor.installationId,args.tenant,args.actor,request.operation,request.operationId])).digest('hex');
}
export function applyOperationalScheduleRequest(tx,anchor,request,authorityId) {
  const {args}=authorizeOperationalScheduleRequest(tx,anchor,request);
  if(operationalScheduleAuthorityId(anchor,request,args)!==authorityId) throw failure(503);
  const store=operationalScheduleStore(tx);
  return request.operation==='schedule.close'?operationalScheduleOperations.closeScheduleOperationInTransaction(store,args):operationalScheduleOperations.executeScheduleOperationInTransaction(store,args);
}

export function captureOperationalScheduleRequest(value) {
  try { return captureScheduleRequest(value); } catch { throw failure(400); }
}
