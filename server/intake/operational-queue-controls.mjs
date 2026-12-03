import {createHash} from 'node:crypto';
import {CAMPAIGN_RUNTIME_SQL,saveCampaignRuntimeStatus} from '../campaign-runtime-status.mjs';
import {operationalScheduleStore} from './operational-schedule-domain.mjs';
import {createCampaignApprovalOperations} from '../campaign-approvals-engine.mjs';
import {parseStoredCampaign} from '../campaign-content-contract.mjs';
import {SESSION_USER_SQL} from '../session-identity.mjs';
import {scheduleOperationStatements} from './operational-schedule-statements.mjs';
import {consentDomainFailure as failure} from './operational-consent-domain.mjs';
const approvals=createCampaignApprovalOperations(parseStoredCampaign);
const operational=['status','scheduledAt','sendMode','approvalRevision','queueRevision','queueUpdatedAt','queueUpdatedBy','pauseReason','error','sentAt'];
const hash=value=>createHash('sha256').update(value).digest('hex');
const editorial=value=>Object.fromEntries(Object.entries(value).filter(([key])=>!operational.includes(key)));
const SQL=Object.freeze({
 state:'SELECT * FROM campaign_queue_control_state WHERE tenant=? AND campaign=?',
 operation:'SELECT * FROM campaign_queue_control_operations WHERE operation_id=?',
 insert:'INSERT INTO campaign_queue_control_operations(operation_id,tenant,actor,campaign,action,fingerprint,version,base_digest,result_fields,result_keys,result_digest,result_bytes,created_at,cleanup_done) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
 entity:"UPDATE entities SET data=? WHERE tenant=? AND kind='campaigns' AND id=?",
 uncertain:"SELECT 1 FROM maintenance_send_attempts WHERE state IN ('prepared','uncertain') LIMIT 1",
 cleanup:"SELECT j.rowid AS ordinal FROM jobs j WHERE j.tenant=? AND j.campaign=? AND j.status IN('queued','staged') AND EXISTS(SELECT 1 FROM posta_visible_jobs v WHERE v.id IS j.id AND v.tenant=j.tenant AND v.status='cancelled') ORDER BY j.rowid LIMIT 128",
 cancel:"UPDATE jobs SET status='cancelled' WHERE tenant=? AND campaign=? AND rowid=? AND status IN('queued','staged')",
 progress:'UPDATE campaign_queue_control_operations SET cleanup_count=?,cleanup_done=? WHERE operation_id=? AND cleanup_count=? AND cleanup_done=0',
});
export const operationalQueueStatements=Object.freeze([
 [SESSION_USER_SQL,'get'],...scheduleOperationStatements.filter(([,method])=>method!=='run'),
 ...[SQL.state,SQL.operation,SQL.uncertain].map(sql=>[sql,'get']),[SQL.cleanup,'all'],
 ...[SQL.insert,SQL.entity,SQL.cancel,SQL.progress,CAMPAIGN_RUNTIME_SQL.update].map(sql=>[sql,'run']),
 ["SELECT 1 FROM sqlite_master WHERE type='table' AND name='campaign_approvals'",'get'],
 ["SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=? AND revision=? AND invalidated_at IS NULL",'get'],
 ["SELECT 1 FROM campaign_revisions r JOIN campaign_approvals a ON a.revision=r.id AND a.tenant=r.tenant AND a.campaign=r.campaign WHERE r.id=? AND r.tenant=? AND r.campaign=? AND r.invalidated_at IS NULL AND a.invalidated_at IS NULL",'get'],
]);
function operation(db,args,request){
 const row=db.prepare(SQL.operation).get(request.operationId);if(!row)return null;
 if(row.tenant!==args.tenant||row.actor!==args.actor||row.campaign!==args.campaign)throw failure(404);
 return row;
}
function fingerprint(args,request){return hash(JSON.stringify(['posta/queue-control/v1',args.tenant,args.actor,args.campaign,request.payload.action,request.payload.confirmName,request.payload.expectedVersion]));}
function metadata(row,progress=false){return {protocol:'POSTA_QUEUE_RESULT_V1',operationId:row.operation_id,version:row.version,status:JSON.parse(row.result_fields).status,digest:row.result_digest,bytes:row.result_bytes,cleanupPending:row.action==='cancel'&&(!progress||!row.cleanup_done)};}
// Shared historical receipt semantics. This pure helper grants no authority;
// its caller must supply either a fully audited snapshot or an original proof.
export function inspectCompletedQueueControl(row,args,request){
 if(!row||request.operation!=='queue.control')throw failure(503);
 if(row.operation_id!==request.operationId||row.tenant!==args.tenant||row.actor!==args.actor||row.campaign!==args.campaign)throw failure(404);
 if(row.fingerprint!==fingerprint(args,request))throw failure(409);
 return metadata(row);
}
// Pure historical byte reconstruction; no authority is granted by these rows.
export function inspectCompletedQueueResult(row,{campaign,state},request){
 if(!state||state.status!==campaign.status||!Number.isSafeInteger(state.version))throw failure(503);
  if(hash(JSON.stringify(editorial(campaign)))!==row.base_digest)throw failure(409);
  const source={...editorial(campaign),...JSON.parse(row.result_fields)};
  const result=Object.fromEntries(JSON.parse(row.result_keys).map(key=>[key,source[key]]));
  const bytes=Buffer.from(JSON.stringify(result));
  if(bytes.length!==row.result_bytes||hash(bytes)!==row.result_digest)throw failure(409);
  const offset=request.payload.offset;if(offset<0||offset%2048!==0||offset>=bytes.length)throw failure(400);
  const end=Math.min(offset+2048,bytes.length);
  return {...metadata(row),offset,nextOffset:end===bytes.length?null:end,chunk:bytes.subarray(offset,end).toString('base64')};
}
function current(db,args){
 const campaign=operationalScheduleStore(db).get(args.tenant,'campaigns',args.campaign);if(!campaign)throw failure(404);
 const state=db.prepare(SQL.state).get(args.tenant,args.campaign);if(!state||state.status!==campaign.status||!Number.isSafeInteger(state.version))throw failure(503);
 return {campaign,state};
}
export function inspectQueueControl(db,args,request){
 const row=operation(db,args,request);
 if(request.operation==='queue.result'){
  if(!row||row.result_digest!==request.payload.digest)throw failure(404);
  return inspectCompletedQueueResult(row,current(db,args),request);
 }
 if(request.operation==='queue.cleanup'){
  if(!row||row.action!=='cancel')throw failure(404);
  if(row.cleanup_done)return {result:metadata(row,true)};
  const {campaign}=current(db,args);if(campaign.status!=='cancelled')throw failure(409);
  return {cleanupCount:row.cleanup_count,result:null};
 }
 if(row)return {result:inspectCompletedQueueControl(row,args,request)};
 const {campaign,state}=current(db,args);
 if(request.payload.expectedVersion!==null&&request.payload.expectedVersion!==state.version)throw failure(409);
 const action=request.payload.action;
 if(action!=='pause'&&request.payload.confirmName!==campaign.name)throw failure(400);
 if(!(action==='pause'?['queued','paused']:action==='resume'?['paused','queued']:['scheduled','queued','paused','cancelled']).includes(campaign.status))throw failure(409);
 let window;
 if(action==='resume'&&campaign.sendMode!=='local'){
  if(!['ses','smtp'].includes(campaign.sendMode)||!campaign.approvalRevision||db.prepare(SQL.uncertain).get())throw failure(409);
  const approval=approvals.requireCampaignApproval(operationalScheduleStore(db),{...args,revision:campaign.approvalRevision});
  window={startsAt:approval.window.windowStart,endsAt:approval.window.windowEnd};
 }
 return {result:null,version:state.version,mode:campaign.sendMode,window};
}
export function queueAuthorityId(anchor,args,request,plan){return hash(JSON.stringify(['posta/queue-authority/v1',anchor.installationId,args.tenant,args.actor,request.operationId,request.operation,plan.cleanupCount??null]));}
export function applyQueueControl(db,args,request,plan){
 const checked=inspectQueueControl(db,args,request);if(checked.result)return checked.result;
 if(request.operation==='queue.cleanup'){
  if(checked.cleanupCount!==plan.cleanupCount)throw failure(409);
  const jobs=db.prepare(SQL.cleanup).all(args.tenant,args.campaign);
  for(const job of jobs)if(db.prepare(SQL.cancel).run(args.tenant,args.campaign,job.ordinal).changes!==1)throw failure(409);
  const done=jobs.length<128;
  if(db.prepare(SQL.progress).run(plan.cleanupCount+jobs.length,Number(done),request.operationId,plan.cleanupCount).changes!==1)throw failure(409);
  return metadata(operation(db,args,request),true);
 }
 if(checked.version!==plan.version)throw failure(409);
 const {campaign}=current(db,args),action=request.payload.action,status={pause:'paused',resume:'queued',cancel:'cancelled'}[action];
 let result=campaign;
 if(campaign.status!==status){
  result={...campaign,status,queueRevision:(campaign.queueRevision||0)+1,pauseReason:action==='pause'?'Pausada pelo proprietário.':'',queueUpdatedAt:new Date().toISOString(),queueUpdatedBy:args.actor,...(action==='cancel'?{scheduledAt:null}:{})};
  if(!saveCampaignRuntimeStatus(db,args.tenant,args.campaign,campaign,result)){
   if(db.prepare(SQL.entity).run(JSON.stringify(result),args.tenant,args.campaign).changes!==1)throw failure(409);
  }
 }
 const version=current(db,args).state.version;
 const fields=Object.fromEntries(operational.filter(key=>Object.hasOwn(result,key)).map(key=>[key,result[key]]));
 const bytes=Buffer.from(JSON.stringify(result));
 db.prepare(SQL.insert).run(request.operationId,args.tenant,args.actor,args.campaign,action,fingerprint(args,request),version,hash(JSON.stringify(editorial(result))),JSON.stringify(fields),JSON.stringify(Object.keys(result)),hash(bytes),bytes.length,new Date().toISOString(),Number(action!=='cancel'));
 return metadata(operation(db,args,request));
}
