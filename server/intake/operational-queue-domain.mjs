import {inspectQueueControl} from './operational-queue-controls.mjs';
import {capturePlainData} from '../plain-data.mjs';
import {findSessionUser} from '../session-identity.mjs';
import {consentDomainFailure as failure,validOperationalOwnerEmail} from './operational-consent-domain.mjs';
import {campaignReportInTransaction} from '../campaign-report.mjs';
import {createCampaignApprovalOperations} from '../campaign-approvals-engine.mjs';
import {parseStoredCampaign} from '../campaign-content-contract.mjs';
import {operationalScheduleStore} from './operational-schedule-domain.mjs';
import {campaignRevisionInspectOperation, validCampaignRevisionInspectId, validateCampaignRevisionInspection} from '../campaign-approval-inspection-contract.mjs';
const {inspectCampaignApproval}=createCampaignApprovalOperations(parseStoredCampaign);
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const exact=(value,fields)=>{const data=capturePlainData(value,fields);if(Object.keys(data).length!==fields.length)throw failure(400);return data;};
export function captureOperationalQueueRequest(input){
 try{
  const request=exact(input,['operation','operationId','session','payload']);
  if(!['queue.report','queue.control','queue.result','queue.cleanup',campaignRevisionInspectOperation].includes(request.operation)||typeof request.operationId!=='string'||!uuid.test(request.operationId)||typeof request.session!=='string'||Buffer.byteLength(request.session)>4096)throw failure(400);
  const fields=request.operation==='queue.control'?['campaign','action','confirmName','expectedVersion']:request.operation==='queue.result'?['campaign','digest','offset']:request.operation===campaignRevisionInspectOperation?['campaign','revision']:['campaign'];
  const payload=exact(request.payload,fields);if(!validCampaignRevisionInspectId(payload.campaign))throw failure(400);
  if(request.operation===campaignRevisionInspectOperation&&!validCampaignRevisionInspectId(payload.revision))throw failure(400);
  if(request.operation==='queue.control'&&(!['pause','resume','cancel'].includes(payload.action)||(payload.confirmName!==null&&typeof payload.confirmName!=='string')||(payload.expectedVersion!==null&&(!Number.isSafeInteger(payload.expectedVersion)||payload.expectedVersion<0))))throw failure(400);
  if(request.operation==='queue.result'&&(!/^[a-f0-9]{64}$/.test(payload.digest)||!Number.isSafeInteger(payload.offset)))throw failure(400);
  return Object.freeze({...request,payload:Object.freeze(payload)});
 }catch{throw failure(400);}
}
export function authorizeOperationalQueueRequest(db,anchor,request){
 if(!validOperationalOwnerEmail(anchor.ownerEmail))throw failure(503);
 const user=findSessionUser(db,request.session,Date.now());if(!user)throw failure(401);
 if(user.demo||typeof user.email!=='string'||user.email.toLowerCase()!==anchor.ownerEmail||user.tenant!==anchor.tenantId)throw failure(403);
 return {tenant:user.tenant,actor:user.id,campaign:request.payload.campaign};
}
export function inspectOperationalQueueRequest(db,anchor,request){
 if(db.isTransaction!==true)throw failure(503);
 const args=authorizeOperationalQueueRequest(db,anchor,request);
 if(request.operation===campaignRevisionInspectOperation){
  let result;
  try{
   result=inspectCampaignApproval(operationalScheduleStore(db),{...args,revision:request.payload.revision,strict:true});
   validateCampaignRevisionInspection(result,request.payload.revision);
  }catch(error){
   // Only the scoped revision lookup emits 404 during this inspection.
   throw failure(error.status===404?404:503);
  }
  return {inspection:JSON.stringify(result)};
 }
 if(request.operation!=='queue.report')return inspectQueueControl(db,args,request);
 const result=campaignReportInTransaction(db,args);if(!result)throw failure(404);return result;
}
