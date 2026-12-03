// Internal synchronous domain decisions. Neither serialized baselines nor
// caller-supplied counts authorize an effect: every decision is issued against
// an original gateway receipt, and is rebuilt under the commit transaction.
import {randomUUID} from 'node:crypto';
import {inspectCompactRevisionValidation,applyCompactRevisionValidation} from './compact-revision-validation.mjs';
import {requireSynchronousGuard} from './guard-result.mjs';
import {capturePlainData} from '../plain-data.mjs';
import {renderEmail} from '../domain-content.mjs';
import {approvalWindowState} from '../campaign-approval-contract.mjs';
import {inspectScheduleMaterializationBaseline,stageValidatedScheduleBatch,publishValidatedScheduleStage,scheduleMaterializationIdentity,scheduleStepAuthorityId,SCHEDULE_BATCH_SIZE} from '../campaign-schedule-staging.mjs';
import {describeMainCheckpointV2ReadRoots,pageMainCheckpointV2ReadSet,pageMainCheckpointV2RevisionMembers,withMainReadBatch,assertMainCheckpointV2ReadBatch,assertMainCheckpointV2GatewayDatabase,describeMainCheckpointV2Gateway} from './main-checkpoint-v2-gateway.mjs';
import {captureScheduleValidationRoots,assertScheduleValidationRoots,scheduleValidationRootIdentity} from './schedule-validation-roots-v2.mjs';
const decisions=new WeakMap();
const fail=reason=>{throw Object.assign(new Error('Materialização V2 indisponível.'),{status:409,reason});};
const argFields=['tenant','intentId','installationId','generationId','ownerEmail','now','ready','sendEnabled','providerMode','appUrl','sender','remaining'];
const text=value=>({type:'text',value:Buffer.from(value)});
const integer=value=>({type:'integer',value:Buffer.from(String(value))});
function decode(item){
 const result={};
 for(const cell of item.cells){
  if(cell.type==='null')result[cell.name]=null;
  else if(cell.type==='text') {const value=new TextDecoder('utf-8',{fatal:true}).decode(cell.value);if(value.includes('\0'))fail('invalid_text');result[cell.name]=value;}
  else if(cell.type==='integer'){const value=Number(Buffer.from(cell.value).toString('ascii'));if(!Number.isSafeInteger(value))fail('invalid_integer');result[cell.name]=value;}
  else fail('invalid_storage');
 }
 return result;
}
function readers(gateway,receipt,assertFence=()=>true,batchToken){
 const check=()=>{requireSynchronousGuard(assertFence(),'Materialização V2 indisponível.');assertMainCheckpointV2ReadBatch(gateway,batchToken);return describeMainCheckpointV2ReadRoots(gateway,receipt);};
 const roots=check();
 function page(indexId,cells,limit=2){check();return pageMainCheckpointV2ReadSet(gateway,{expectedGlobalRoot:roots.globalRoot,indexId,cells,limit});}
 return {roots,
  one(indexId,cells,optional=false){const value=page(indexId,cells);if(!value.complete || value.cardinality>1 || value.items.length>1 || (value.items[0]&&value.items[0].count!==1))fail('ambiguous_read');if(!value.cardinality){if(optional)return null;fail('missing_read');}return decode(value.items[0]);},
  audit(intentId){const value=page('read_schedule_audit_v1',[text(intentId)],3);if(!value.complete || value.cardinality!==value.items.length || value.cardinality<1 || value.cardinality>2)fail('audit_inconsistent');return value.items.map(decode);},
  members(intent,cursor,limit){check();return pageMainCheckpointV2RevisionMembers(gateway,{expectedGlobalRoot:roots.globalRoot,tenant:intent.tenant,revision:intent.revision,cursor,limit});},
 };
}
function compact(saved){
 const names=['name','subject','preheader','senderName','senderEmail','replyTo','blocks'];
 return {content: Object.fromEntries(names.filter(name=>saved.content[name]!==undefined).map(name=>[name,saved.content[name]])),settings:{company:saved.settings.company,address:saved.settings.address},window:saved.window};
}
function baseline(db,args){const checked=inspectScheduleMaterializationBaseline(db,args);return {...checked,saved:compact(checked.saved)};}
function readCurrent(db,args,proof){
 // Apply receives the executor's restricted transaction view, not its raw DB.
 // The fixed batch dispatcher performs all reads on the gateway-owned handle.
 if(db?.isTransaction!==true)fail('transaction_unavailable');
 return withMainReadBatch(proof.gateway,proof.receipt,{kind:'schedule-materialization',args,assertFence:proof.assertFence});
}
// Only the gateway's original active read token can invoke this fixed handler.
export function readScheduleMaterializationBatchV2(db,input,proof){
 assertMainCheckpointV2ReadBatch(proof.gateway,proof.batchToken);
 assertMainCheckpointV2GatewayDatabase(proof.gateway,db);
 const args=capturePlainData(input,argFields);if(Object.keys(args).length!==argFields.length)fail('invalid_arguments');
 if(db.isTransaction!==true)fail('transaction_unavailable');
 const {gateway,receipt}=proof,read=readers(gateway,receipt,proof.assertFence,proof.batchToken);
 const intent=read.one('read_intents_id_v1',[text(args.intentId)]);
 if(intent.tenant!==args.tenant)fail('intent_unavailable');
 const audit=read.audit(intent.id),created=audit.filter(row=>row.action==='create');
 if(audit.some(row=>row.action==='cancel'))fail('cancelled');
 if(created.length!==1 || audit.length!==1 || created[0].tenant!==intent.tenant || created[0].campaign!==intent.campaign || created[0].actor!==intent.actor || created[0].created_at!==intent.created_at)fail('audit_inconsistent');
 const actor=read.one('read_users_id_v1',[text(intent.actor)]),tenant=read.one('read_tenants_id_v1',[text(intent.tenant)]);
 if(actor.tenant!==intent.tenant || tenant.demo!==0 || actor.email.toLowerCase()!==args.ownerEmail)fail('actor_unavailable');
 const maintenance=read.one('read_meta_key_v1',[text('posta_maintenance_state')],true);
 if(maintenance && maintenance.value!=='inactive')fail('maintenance');
 if(!Number.isSafeInteger(args.now) || args.now<Date.parse(intent.due_at))fail('not_due');
 if(args.providerMode!==intent.mode || args.ready!==true || args.sendEnabled!==true || typeof args.appUrl!=='string' || !args.appUrl.startsWith('https://'))fail('provider_unavailable');
 const roots=captureScheduleValidationRoots(gateway,receipt);
 const compactValidation=inspectCompactRevisionValidation(read,intent,roots,describeMainCheckpointV2Gateway(gateway).schemaHash,args.generationId);
 let campaign=compactValidation?.checked.campaign;
 if(!compactValidation){const entity=read.one('read_entities_id_v1',[text(intent.campaign)]);if(entity.tenant!==intent.tenant||entity.kind!=='campaigns')fail('campaign_changed');campaign={...JSON.parse(entity.data),id:entity.id,created:entity.created};}
 if(campaign.status!=='draft')fail('campaign_changed');
 const stage=read.one('read_staging_intent_v1',[text(intent.tenant),text(intent.id)],true);
 const materialized=read.one('read_materializations_v1',[text(intent.id)],true);if(materialized)fail('already_materialized');
 const identity=scheduleMaterializationIdentity(args.installationId,intent.tenant,intent.id,intent.revision,args.generationId);
 if(stage && (stage.state!=='building' || stage.materialization_id!==identity || stage.authority_generation!==args.generationId || stage.revision!==intent.revision || stage.campaign!==intent.campaign || stage.actor!==intent.actor))fail('stage_changed');
 const cert=read.one('read_schedule_validation_v1',[text(intent.tenant),text(intent.id)],true);
 if(cert && (!stage || cert.materialization_id!==identity || cert.authority_generation!==args.generationId || cert.revision!==intent.revision || cert.campaign!==intent.campaign || cert.eligible_count!==stage.total))fail('validation_changed');
 const quota=read.one('read_queue_quota_v1',[text('global')]);
 const counts=stage?read.one('read_queue_intent_counts_v1',[text(intent.id)]):null;
 const campaignCounts=read.one('read_queue_campaign_counts_v1',[text(intent.tenant),text(intent.campaign),text(intent.mode)],true);
 let checked,action;
 if(compactValidation?.action){checked=compactValidation.checked;action=compactValidation.action;}
 else if(!cert){checked=compactValidation?.checked??baseline(db,args);action=stage?'certify':'initial';}
 else {
  const saved={content:JSON.parse(cert.content_json),settings:JSON.parse(cert.settings_json),window:{purpose:cert.purpose_id,windowStart:cert.window_start,windowEnd:cert.window_end}};
  checked={intent,campaign,saved,review:{counts:{eligible:cert.eligible_count}},compact:!!compactValidation};
  if(cert.dependency_roots!==roots){
   const current=compactValidation?.checked??baseline(db,args);
   if(JSON.stringify(current.saved)!==JSON.stringify(saved) || current.review.counts.eligible!==cert.eligible_count)fail('approval_changed');
   action='recertify';
  }else {assertScheduleValidationRoots(gateway,receipt,cert.dependency_roots);action=cert.state==='validating'?'revalidate':stage.staged_count<stage.total?'batch':'publish';}
 }
 if(checked.saved.content.senderEmail!==args.sender || approvalWindowState(checked.saved.window,args.now)!=='active')fail('approval_window');
 if(!Number.isSafeInteger(args.remaining) || args.remaining<quota.pending_ses+checked.review.counts.eligible)fail('quota_unavailable');
 if(counts && (counts.total!==stage.staged_count || counts.matching_mode!==counts.total || counts.fully_bound!==counts.total || counts.staged!==counts.total || counts.visible!==0 || campaignCounts?.total!==counts.total))fail('stage_inconsistent');
 if(cert?.state==='active' && cert.validated_count!==stage.staged_count && action!=='recertify'&&!action.startsWith('compact-'))fail('validation_incomplete');
 if(action==='publish' && (counts.total!==stage.total || cert.validated_count!==stage.total))fail('stage_incomplete');
 let members;
 if(action==='compact-page')members=read.members(intent,compactValidation.page.next_cursor??undefined,SCHEDULE_BATCH_SIZE);
 else if(['initial','batch'].includes(action))members=read.members(intent,cert?.cursor??undefined,SCHEDULE_BATCH_SIZE);
 else if(action==='revalidate' && cert.validated_count<cert.target_count)members=read.members(intent,cert.cursor??undefined,SCHEDULE_BATCH_SIZE);
 if(action==='revalidate' && members && members.rows.length>cert.target_count-cert.validated_count)fail('validation_boundary_requires_reconciliation');
 if(members && (!members.rows.length || members.rows.length>SCHEDULE_BATCH_SIZE || ((stage?.staged_count??0)+members.rows.length>checked.review.counts.eligible && action!=='revalidate'&&action!=='compact-page'))) fail('audience_changed');
 if(action==='compact-page' && (compactValidation.page.validated_count+members.rows.length>compactValidation.projection.eligibleCount || ((compactValidation.page.validated_count+members.rows.length===compactValidation.projection.eligibleCount)!==members.complete)))fail('compact_members_incomplete');
 if(['initial','batch'].includes(action) && ((stage?.staged_count??0)+members.rows.length===checked.review.counts.eligible)!==members.complete)fail('audience_incomplete');
 if(members)for(const member of members.rows){
  const contact=read.one('read_contacts_scope_v1',[text(intent.tenant),text(member.contact)]);
  const epoch=read.one('read_epochs_scope_v1',[text(intent.tenant),text(member.contact),text(checked.saved.window.purpose),integer(1)]);
  const suppression=read.one('read_suppressions_email_v1',[text(intent.tenant),text(member.email)],true);
  if(contact.email!==member.email || contact.name!==member.name || contact.status!=='subscribed' || contact.consent!==1 || suppression)fail('consent_changed');
  if(action==='revalidate'){
   const bound=read.one('read_staged_members_v1',[text(intent.id),text(member.contact)]),job=read.one('read_jobs_id_v1',[text(bound.job)]);
   if(bound.tenant!==intent.tenant || bound.epoch_id!==epoch.epoch_id || bound.purpose_id!==checked.saved.window.purpose || job.tenant!==intent.tenant || job.campaign!==intent.campaign || job.contact!==member.contact || job.email!==member.email || job.status!=='staged' || job.mode!==intent.mode || job.subject!==checked.saved.content.subject || job.sender!==JSON.stringify({name:checked.saved.content.senderName,address:checked.saved.content.senderEmail}) || job.reply_to!==checked.saved.content.replyTo || job.html!==renderEmail(checked.saved.content,{name:member.name},checked.saved.settings,`${args.appUrl}/u/${job.token}`))fail('staged_consent_changed');
  }
 }
 return {read,intent,stage,cert,checked,roots,action,members,identity,compactValidation};
}
function actionIdentity(value){return scheduleStepAuthorityId(value.identity,'v2-'+value.action,JSON.stringify([value.compactValidation?.tip?.validation_id??null,value.compactValidation?.tip?.position??null,value.compactValidation?.active?.validation_id??null,value.cert?.round??0,value.cert?.validated_count??0,value.stage?.staged_count??0,value.cert?.cursor??null,scheduleValidationRootIdentity(value.roots)]));}
export function prepareScheduleMaterializationV2(db,args,proof){
 const values=capturePlainData(args,argFields);if(Object.keys(values).length!==argFields.length)fail('invalid_arguments');
 const current=readCurrent(db,values,proof),decision=Object.freeze({});
 const authorityId=actionIdentity(current);decisions.set(decision,{gateway:proof.gateway,args:Object.freeze(values),authorityId,consumed:false});
 return Object.freeze({decision,authorityId,operationKind:current.action==='publish'?'schedule-publish':'schedule-stage',step:current.action,window:Object.freeze({startsAt:new Date(Math.max(Date.parse(current.intent.due_at),Date.parse(current.checked.saved.window.windowStart))).toISOString(),endsAt:current.checked.saved.window.windowEnd})});
}
const certificateInsert="INSERT INTO campaign_schedule_validations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,'validating',?,0,NULL,?,?)";
const progress="UPDATE campaign_schedule_validations SET state=?,target_count=?,validated_count=?,cursor=?,updated_at=? WHERE intent_id=? AND round=?";
export function applyScheduleMaterializationV2(tx,decision,proof){
 const state=decisions.get(decision);if(!state || state.consumed || state.gateway!==proof.gateway)fail('decision_unavailable');
 const current=readCurrent(tx,state.args,proof);if(actionIdentity(current)!==state.authorityId)fail('decision_changed');state.consumed=true;
 const {args}=state,{action,checked,intent,cert,roots,members}=current,stamp=new Date(args.now).toISOString();
 if(action.startsWith('compact-'))return applyCompactRevisionValidation(tx,current,stamp);
 const insert=stage=>tx.prepare(certificateInsert).run(intent.id,intent.tenant,intent.campaign,intent.revision,stage.materializationId??stage.materialization_id,args.generationId,roots,JSON.stringify(checked.saved.content),JSON.stringify(checked.saved.settings),checked.saved.window.purpose,checked.saved.window.windowStart,checked.saved.window.windowEnd,checked.review.counts.eligible,stage.count??stage.staged_count,stamp,stamp);
 if(action==='initial'||action==='batch'){
  const stage=stageValidatedScheduleBatch(tx,{...args,expectedCount:current.stage?.staged_count??0,expectedCursor:current.stage?.cursor??null},checked,members.rows);
  if(action==='initial')insert(stage);
  if(tx.prepare(progress).run('active',stage.count,stage.count,members.nextCursor,stamp,intent.id,cert?.round??0).changes!==1)fail('validation_changed');
  return {...stage,validationState:'active',step:action};
 }
 if(action==='certify'){insert(current.stage);return {state:'building',step:action,validationState:'validating'};}
 if(action==='recertify'){
  if(tx.prepare("UPDATE campaign_schedule_validations SET dependency_roots=?,round=round+1,state='validating',target_count=?,validated_count=0,cursor=NULL,updated_at=? WHERE intent_id=? AND round=?").run(roots,current.stage.staged_count,stamp,intent.id,cert.round).changes!==1)fail('validation_changed');
  return {state:'building',step:action,validationState:'validating'};
 }
 if(action==='revalidate'){
  const count=cert.validated_count+(members?.rows.length??0),complete=count===cert.target_count;
  if(count>cert.target_count || (complete && count>0 && members.rows.at(-1).contact!==current.stage.cursor))fail('audience_changed');
  if(tx.prepare(progress).run(complete?'active':'validating',cert.target_count,count,members?.nextCursor??null,stamp,intent.id,cert.round).changes!==1)fail('validation_changed');
  return {state:'building',step:action,validationState:complete?'active':'validating',validated:count};
 }
 if(action!=='publish')fail('invalid_step');
 tx.prepare('INSERT INTO campaign_schedule_publish_scope VALUES(1,?,?,?,?,?)').run(intent.id,current.identity,current.read.roots.globalRoot,roots,randomUUID());
 const result=publishValidatedScheduleStage(tx,args,checked);
 if(tx.prepare('DELETE FROM campaign_schedule_publish_scope WHERE singleton=1 AND intent_id=?').run(intent.id).changes!==1)fail('publication_scope');
 return {...result,step:action};
}
