import {ownerTestInspectOperation,readOwnerTestStatus} from '../owner-test-contract.mjs';
import {inspectQueueControl} from './operational-queue-controls.mjs';
import {capturePlainData} from '../plain-data.mjs';
import {findSessionUser,SESSION_USER_SQL} from '../session-identity.mjs';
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
  if(!['queue.report','queue.control','queue.result','queue.cleanup',ownerTestInspectOperation,campaignRevisionInspectOperation].includes(request.operation)||typeof request.operationId!=='string'||!uuid.test(request.operationId)||typeof request.session!=='string'||Buffer.byteLength(request.session)>4096)throw failure(400);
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
 const now=Date.now();
 const user=findSessionUser(db,request.session,now);if(!user)throw failure(401);
 if(user.demo||typeof user.email!=='string'||user.email.toLowerCase()!==anchor.ownerEmail||user.tenant!==anchor.tenantId)throw failure(403);
 // Match the original session join again with byte-exact identity checks.
 // Never select another account using a decoded user ID as the lookup key.
 if([ownerTestInspectOperation,campaignRevisionInspectOperation].includes(request.operation) && !db.prepare(`${SESSION_USER_SQL}
    AND typeof(users.id)='text' AND CAST(users.id AS BLOB)=CAST(? AS BLOB)
    AND typeof(users.tenant)='text' AND CAST(users.tenant AS BLOB)=CAST(? AS BLOB)
    AND typeof(users.email)='text' AND CAST(lower(users.email) AS BLOB)=CAST(? AS BLOB)`)
    .get(request.session,now,user.id,anchor.tenantId,anchor.ownerEmail))throw failure(403);
 return {tenant:user.tenant,actor:user.id,campaign:request.payload.campaign};
}
export function inspectOperationalQueueRequest(db,anchor,request){
 if(db.isTransaction!==true)throw failure(503);
 const args=authorizeOperationalQueueRequest(db,anchor,request);
 if(request.operation===ownerTestInspectOperation)return inspectOwnerAttempt(db,anchor,request,args);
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

// Check stored bytes before the SQLite driver decodes TEXT. SQLite length(TEXT)
// stops at NUL, and the identifiers in this history are visible ASCII only.
const visible = column => `(typeof(${column})='text' AND length(${column})>0
  AND length(CAST(${column} AS BLOB))=length(${column}) AND ${column} NOT GLOB '*[^!-~]*')`;
const historyFields = ['j.id','j.status','j.email','j.campaign','j.mode','a.channel','a.state','o.state'];

// Called only after the normal supervisor, authenticated MAIN head and owner
// session have been checked. Do not return message, address or provider IDs.
function inspectOwnerAttempt(db,anchor,request,{tenant,campaign}) {
  // A limited login installation can have no history at all. Report the
  // capability conflict without treating it as a broken coordinator channel.
  if (db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE type='table'
    AND name IN ('maintenance_operations','maintenance_send_attempts','jobs','job_feedback')`).get().n!==4)
    throw failure(409);
  const rows=db.prepare(`SELECT j.id,j.status,j.email,j.campaign,j.mode,
    a.channel,a.state,o.state AS operation_state,f.status AS feedback,
    (${historyFields.map(visible).join(' AND ')}
      AND (f.job IS NULL OR ${visible('f.status')})
      AND CASE WHEN a.state='accepted' THEN
        ${visible('j.provider_id')} AND length(j.provider_id)<=200 AND typeof(a.provider_id)='text'
        AND CAST(j.provider_id AS BLOB)=CAST(a.provider_id AS BLOB)
      ELSE j.provider_id IS NULL AND a.provider_id IS NULL END) AS valid_bytes
    FROM maintenance_operations o JOIN maintenance_send_attempts a ON a.operation_id=o.operation_id
    JOIN jobs j ON j.id=a.job_id AND j.tenant=a.tenant_id
    LEFT JOIN job_feedback f ON f.job=j.id
    WHERE o.operation_id=? AND o.installation_id=? AND o.kind='http' AND a.tenant_id=? LIMIT 2`)
    .all(request.operationId,anchor.installationId,tenant);
  if (rows.length>1) throw failure(503);
  const row=rows[0];
  if (row && row.valid_bytes!==1) throw failure(503);
  if (!row || row.campaign!==campaign || row.mode!=='ses-test' || row.channel!=='ses-test' ||
      row.email.toLowerCase()!==anchor.ownerEmail) throw failure(404);
  const state={prepared:'processing',accepted:'accepted',uncertain:'failed',not_started:'cancelled'};
  if (!Object.hasOwn(state,row.state) || row.status!==state[row.state] ||
      row.operation_state!==(row.state==='prepared'?'open':'closed')) throw failure(503);
  try {
    return readOwnerTestStatus(request,{operationId:request.operationId,campaign,id:row.id,
      attemptState:row.state,feedback:row.feedback,resendAllowed:false});
  } catch { throw failure(503); }
}
