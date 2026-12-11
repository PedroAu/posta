// Internal synchronous domain decisions. Neither serialized baselines nor
// caller-supplied counts authorize an effect: every decision is issued against
// an original gateway receipt, and is rebuilt under the commit transaction.
import {randomUUID,randomBytes} from 'node:crypto';
import {inspectCompactRevisionValidation,applyCompactRevisionValidation,compactRevisionExpectedChanges} from './compact-revision-validation.mjs';
import {requireSynchronousGuard} from './guard-result.mjs';
import {capturePlainData} from '../plain-data.mjs';
import {renderEmail} from '../domain-content.mjs';
import {supportsSchedulePublishSchemaV2} from './schedule-publish-schema-v2.mjs';
import {expectedSchedulePublishChangesV2,applyProvedSchedulePublishV2} from './schedule-publish-write-v2.mjs';
import {supportsStageBatchWriteSchemaV2} from './stage-batch-write-schema-v2.mjs';
import {applyProvedStageBatchV2} from './stage-batch-write-v2.mjs';
import {expectedStageBatchChangesV2} from './stage-batch-delta-v2.mjs';
import {supportsStageInitialSchemaV2} from './stage-initial-schema-v2.mjs';
import {applyProvedStageInitialV2} from './stage-initial-write-v2.mjs';
import {expectedStageInitialChangesV2} from './stage-initial-delta-v2.mjs';
import {expectedScheduleCertificateChangesV2,SCHEDULE_CERTIFICATE_SQL} from './schedule-certificate-delta-v2.mjs';
import {approvalWindowState} from '../campaign-approval-contract.mjs';
import {inspectScheduleMaterializationBaseline,stageValidatedScheduleBatch,publishValidatedScheduleStage,scheduleMaterializationIdentity,scheduleStepAuthorityId,SCHEDULE_BATCH_SIZE} from '../campaign-schedule-staging.mjs';
import {describeMainCheckpointV2ReadRoots,pageMainCheckpointV2ReadSet,pageMainCheckpointV2RevisionMembers,proveMainCheckpointV2RevisionTail,withMainReadBatch,assertMainCheckpointV2ReadBatch,assertMainCheckpointV2GatewayDatabase,describeMainCheckpointV2Gateway,armMainStageBatchTransition,readMainScheduleRevisionIdentityProfile} from './main-checkpoint-v2-gateway.mjs';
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
  campaignStates(intent){const value=page('read_compact_states_campaign_v1',[text(intent.tenant),text(intent.campaign)],64);if(!value.complete)return null;if(value.items.some(item=>item.count!==1)||value.cardinality!==value.items.length)fail('ambiguous_read');return value.items.map(decode);},
  tail(intent,contact){check();return proveMainCheckpointV2RevisionTail(gateway,{expectedGlobalRoot:roots.globalRoot,tenant:intent.tenant,revision:intent.revision,contact});},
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
 return withMainReadBatch(proof.gateway,proof.receipt,{kind:'schedule-materialization',args,assertFence:proof.assertFence,...(proof.decision?{decision:proof.decision}:{})});
}
// Only the gateway's original active read token can invoke this fixed handler.
export function readScheduleMaterializationBatchV2(db,input,proof){
 assertMainCheckpointV2ReadBatch(proof.gateway,proof.batchToken);
 assertMainCheckpointV2GatewayDatabase(proof.gateway,db);
 const args=capturePlainData(input,argFields);if(Object.keys(args).length!==argFields.length)fail('invalid_arguments');
 const planned=proof.decision===undefined?null:decisions.get(proof.decision);
 if(proof.decision!==undefined && (!planned || planned.consumed || planned.gateway!==proof.gateway || argFields.some(key=>planned.args[key]!==args[key])))fail('decision_unavailable');
 if(db.isTransaction!==true)fail('transaction_unavailable');
 const {gateway,receipt}=proof,read=readers(gateway,receipt,proof.assertFence,proof.batchToken);
 const revisionIdentityProfile=readMainScheduleRevisionIdentityProfile(gateway,proof.batchToken);
 if(planned&&!planned.preparing&&planned.revisionIdentityProfile!==revisionIdentityProfile)fail('revision_profile_changed');
 const profiledIdentity=['0018','0019'].includes(revisionIdentityProfile);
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
 const runtimeStatus=read.roots.indexes.some(row=>row.id==='read_stage_scope_v1');
 if(runtimeStatus){
  if(!compactValidation || read.one('read_stage_scope_v1',[integer(1)],true) || read.one('read_runtime_campaign_v1',[text(intent.tenant),text(intent.campaign)],true) || read.one('read_runtime_campaign_global_v1',[text(intent.campaign)],true) || read.one('read_runtime_materialization_v1',[text(identity)],true))fail('runtime_state_changed');
 }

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
 if(runtimeStatus)checked={...checked,runtimeStatus:{versionHash:compactValidation.projection.versionHash}};
 if(checked.saved.content.senderEmail!==args.sender || approvalWindowState(checked.saved.window,args.now)!=='active')fail('approval_window');
 if(!Number.isSafeInteger(args.remaining) || args.remaining<quota.pending_ses+checked.review.counts.eligible)fail('quota_unavailable');
 if(counts && (counts.total!==stage.staged_count || counts.matching_mode!==counts.total || counts.fully_bound!==counts.total || counts.staged!==counts.total || counts.visible!==0 || campaignCounts?.total!==counts.total))fail('stage_inconsistent');
 if(cert?.state==='active' && cert.validated_count!==stage.staged_count && action!=='recertify'&&!action.startsWith('compact-'))fail('validation_incomplete');
 if(action==='publish' && (counts.total!==stage.total || cert.validated_count!==stage.total))fail('stage_incomplete');
 const identityParent=['initial','batch'].includes(action)&&profiledIdentity;
 if(planned&&!planned.preparing&&planned.identityParent!==identityParent)fail('revision_parent_changed');
 if(identityParent){
  // A proves only referential identity. B, its active validation, purpose,
  // invalidation state and all member/job guards remain independently proved.
  const parent=read.one('read_revision_identity_id_v1',[text(intent.revision)]);
  if(parent.id!==intent.revision||parent.tenant!==intent.tenant||parent.campaign!==intent.campaign||!compactValidation)fail('revision_changed');
 }
 if(['certify','recertify','revalidate'].includes(action)){
  const globalStage=read.one('read_staging_id_v1',[text(intent.id)]),globalCert=read.one('read_schedule_validation_id_v1',[text(intent.id)],true);
  if(globalStage.tenant!==intent.tenant || globalStage.materialization_id!==identity || (!!globalCert)!==!!cert || (globalCert && (globalCert.tenant!==intent.tenant||globalCert.materialization_id!==identity)) || (action==='revalidate' && cert.target_count!==stage.staged_count))fail('validation_changed');
 }
 if(action==='batch'){
  const globalStage=read.one('read_staging_id_v1',[text(intent.id)]);
  const attempt=read.one('read_attempts_intent_v1',[text(intent.id)],true);
  const mapping=read.one('read_revision_purpose_v1',[text(intent.revision)]);
  // The reviewed 0016 path retains its historical FK and full parent proof.
  // Reviewed identity profiles replace that dependency with authenticated A and B.
  if(planned?.scopedStep==='batch'&&!identityParent){const revision=read.one('read_revisions_id_v1',[text(intent.revision)]);if(revision.tenant!==intent.tenant||revision.campaign!==intent.campaign)fail('revision_changed');}
  if(globalStage.tenant!==intent.tenant || globalStage.materialization_id!==identity || (attempt && (attempt.tenant!==intent.tenant||attempt.campaign!==intent.campaign)) || mapping.tenant!==intent.tenant || mapping.campaign!==intent.campaign || mapping.purpose_id!==checked.saved.window.purpose)fail('stage_changed');
  if(counts.queued!==0 || counts.processing!==0 || counts.pending_ses!==(intent.mode==='ses'?stage.staged_count:0) || campaignCounts.staged!==stage.staged_count || campaignCounts.queued!==0 || campaignCounts.processing!==0)fail('stage_inconsistent');
 }
 let initialReady=false,purposeMapping=null;
 if(action==='initial'&&runtimeStatus){
  if(stage||cert||read.one('read_staging_id_v1',[text(intent.id)],true)||read.one('read_staging_materialization_v1',[text(identity)],true)||read.one('read_schedule_validation_id_v1',[text(intent.id)],true)||read.one('read_attempts_intent_v1',[text(intent.id)],true)||read.one('read_attempts_campaign_v1',[text(intent.tenant),text(intent.campaign)],true)||read.one('read_jobs_campaign_v1',[text(intent.tenant),text(intent.campaign),text(intent.mode)],true)||read.one('read_queue_intent_counts_v1',[text(intent.id)],true))fail('initial_conflict');
  if(campaignCounts&&['total','queued','processing','staged'].some(name=>campaignCounts[name]!==0))fail('initial_counter_changed');
  purposeMapping=read.one('read_revision_purpose_v1',[text(intent.revision)],true);
  if(purposeMapping&&(purposeMapping.tenant!==intent.tenant||purposeMapping.campaign!==intent.campaign||purposeMapping.purpose_id!==checked.saved.window.purpose))fail('purpose_changed');
  // Old 0016/0017 purpose guards still consume the historical payload.
  // Reviewed identity profiles use A plus B's authenticated purpose instead.
  if(planned?.scopedStep==='initial'&&!identityParent){
   const revision=read.one('read_revisions_id_v1',[text(intent.revision)]);
   if(revision.tenant!==intent.tenant||revision.campaign!==intent.campaign||JSON.parse(revision.payload).window?.purpose!==checked.saved.window.purpose)fail('revision_changed');
  }
  initialReady=true;
 }
 let members;
 if(action==='compact-page')members=read.members(intent,compactValidation.page.next_cursor??undefined,SCHEDULE_BATCH_SIZE);
 else if(['initial','batch'].includes(action))members=read.members(intent,cert?.cursor??undefined,SCHEDULE_BATCH_SIZE);
 else if(action==='revalidate' && cert.validated_count<cert.target_count)members=read.members(intent,cert.cursor??undefined,SCHEDULE_BATCH_SIZE);
 if(action==='revalidate' && members && members.rows.length>cert.target_count-cert.validated_count)fail('validation_boundary_requires_reconciliation');
 if(members && (!members.rows.length || members.rows.length>SCHEDULE_BATCH_SIZE || ((stage?.staged_count??0)+members.rows.length>checked.review.counts.eligible && action!=='revalidate'&&action!=='compact-page'))) fail('audience_changed');
 if(action==='compact-page' && (compactValidation.page.validated_count+members.rows.length>compactValidation.projection.eligibleCount || ((compactValidation.page.validated_count+members.rows.length===compactValidation.projection.eligibleCount)!==members.complete)))fail('compact_members_incomplete');
 if(['initial','batch'].includes(action) && ((stage?.staged_count??0)+members.rows.length===checked.review.counts.eligible)!==members.complete)fail('audience_incomplete');
 if(planned?.preparing && ['initial','batch'].includes(action))planned.jobs=Object.freeze(members.rows.map(member=>Object.freeze({contact:member.contact,id:randomUUID(),token:randomBytes(32).toString('hex')})));
 if(planned?.jobs && (!['initial','batch'].includes(action) || planned.jobs.length!==members.rows.length || planned.jobs.some((job,index)=>job.contact!==members.rows[index].contact) || new Set(planned.jobs.map(job=>job.id)).size!==planned.jobs.length || new Set(planned.jobs.map(job=>job.token)).size!==planned.jobs.length))fail('decision_changed');
 const memberEpochs=[];
 if(members)for(const member of members.rows){
  const contact=read.one('read_contacts_scope_v1',[text(intent.tenant),text(member.contact)]);
  const epoch=read.one('read_epochs_scope_v1',[text(intent.tenant),text(member.contact),text(checked.saved.window.purpose),integer(1)]);
  memberEpochs.push(epoch);
  const suppression=read.one('read_suppressions_email_v1',[text(intent.tenant),text(member.email)],true);
  if(contact.email!==member.email || contact.name!==member.name || contact.status!=='subscribed' || contact.consent!==1 || suppression)fail('consent_changed');
  if(['initial','batch'].includes(action)){
   if(read.one('read_staged_members_v1',[text(intent.id),text(member.contact)],true) || read.one('read_jobs_identity_v1',[text(intent.campaign),text(member.contact),text(intent.mode)],true))fail('job_conflict');
   const job=planned?.jobs?.find(item=>item.contact===member.contact);
   if(job && (read.one('read_staged_job_v1',[text(job.id)],true) || read.one('read_jobs_id_v1',[text(job.id)],true) || read.one('read_jobs_token_v1',[text(job.token)],true) || read.one('read_job_consent_v1',[text(job.id)],true) || read.one('read_job_approval_v1',[text(job.id)],true)))fail('job_conflict');
  }
  if(action==='revalidate'){
   const bound=read.one('read_staged_members_v1',[text(intent.id),text(member.contact)]),job=read.one('read_jobs_id_v1',[text(bound.job)]);
   const consent=read.one('read_job_consent_v1',[text(bound.job)]),approval=read.one('read_job_approval_v1',[text(bound.job)]);
   if(consent.tenant!==intent.tenant || consent.contact!==member.contact || consent.epoch_id!==epoch.epoch_id || consent.purpose_id!==checked.saved.window.purpose || approval.tenant!==intent.tenant || approval.campaign!==intent.campaign || approval.revision!==intent.revision)fail('staged_consent_changed');
   if(bound.tenant!==intent.tenant || bound.epoch_id!==epoch.epoch_id || bound.purpose_id!==checked.saved.window.purpose || job.tenant!==intent.tenant || job.campaign!==intent.campaign || job.contact!==member.contact || job.email!==member.email || job.status!=='staged' || job.mode!==intent.mode || job.subject!==checked.saved.content.subject || job.sender!==JSON.stringify({name:checked.saved.content.senderName,address:checked.saved.content.senderEmail}) || job.reply_to!==checked.saved.content.replyTo || job.html!==renderEmail(checked.saved.content,{name:member.name},checked.saved.settings,`${args.appUrl}/u/${job.token}`))fail('staged_consent_changed');
  }
 }
 let publishReady=false,publishScope=null,publishState=null,publishControl=null;
 const publishControlProfile=action==='publish'&&profiledIdentity;
 if(planned&&!planned.preparing&&planned.publishControlProfile!==publishControlProfile)fail('publication_profile_changed');
 if(publishControlProfile){
  publishControl=read.one('read_queue_control_state_v1',[text(intent.tenant),text(intent.campaign)],true);
  if(publishControl&&(publishControl.tenant!==intent.tenant||publishControl.campaign!==intent.campaign||publishControl.status!=='draft'||!Number.isSafeInteger(publishControl.version)||publishControl.version<0||publishControl.version>=Number.MAX_SAFE_INTEGER))fail('publication_control_changed');
  if(planned&&!planned.preparing){
   const old=planned.publishControl;
   if((old===null)!==(publishControl===null)||(old&&['tenant','campaign','version','status'].some(key=>old[key]!==publishControl[key])))fail('publication_control_changed');
  }
 }
 if(action==='publish'&&runtimeStatus){
  if(read.one('read_publish_scope_v1',[integer(1)],true))fail('publication_scope');
  const globalStage=read.one('read_staging_id_v1',[text(intent.id)]),globalCert=read.one('read_schedule_validation_id_v1',[text(intent.id)]);
  if(globalStage.tenant!==intent.tenant||globalStage.materialization_id!==identity||globalCert.tenant!==intent.tenant||globalCert.materialization_id!==identity||cert.state!=='active'||cert.target_count!==stage.total||cert.cursor!==null||counts.queued!==0||counts.processing!==0||counts.pending_ses!==(intent.mode==='ses'?stage.total:0)||campaignCounts.staged!==stage.total||campaignCounts.queued!==0||campaignCounts.processing!==0)fail('publication_changed');
  const states=read.campaignStates(intent),active=states?.filter(row=>row.invalidated_at===null);
  // Larger or multiple active relations retain full audit; no truncated range
  // or unseen sidecar is treated as a singleton mutation proof.
  if(active?.length===1&&active[0].revision===intent.revision){
   const compactParent=read.one('read_compact_revision_global_v1',[text(intent.revision)]);
   publishState=active[0];
   if(compactParent.tenant!==intent.tenant||compactParent.campaign!==intent.campaign||publishState.approval_id!==compactParent.approval_id||publishState.invalidation_reason!==compactParent.invalidation_reason||publishState.campaign_status!=='draft')fail('publication_changed');
   read.tail(intent,stage.cursor);
   if(planned?.preparing)planned.publishNonce=randomUUID();
   if(!planned?.publishNonce)fail('publication_scope');
   publishScope={singleton:1,intent_id:intent.id,materialization_id:identity,global_root:read.roots.globalRoot,dependency_roots:roots,nonce:planned.publishNonce};publishReady=true;
  }
 }
 let stageScope=null;
 if(runtimeStatus && ['initial','batch'].includes(action)){
  if(planned?.preparing)planned.stageNonce=randomUUID();
  if(!planned?.stageNonce||!compactValidation.active)fail('stage_scope_unavailable');
  stageScope={singleton:1,intent_id:intent.id,materialization_id:identity,tenant:intent.tenant,campaign:intent.campaign,revision:intent.revision,phase:action,global_root:read.roots.globalRoot,dependency_roots:roots,validation_id:compactValidation.active.validation_id,nonce:planned.stageNonce};
 }
 return {read,intent,stage,cert,checked,roots,action,members,identity,compactValidation,counts,campaignCounts,quota,memberEpochs,stageScope,publishReady,publishScope,publishState,publishControlProfile,publishControl,initialReady,purposeMapping,identityParent,revisionIdentityProfile};
}
function actionIdentity(value){
 const fields=[value.compactValidation?.tip?.validation_id??null,value.compactValidation?.tip?.position??null,value.compactValidation?.active?.validation_id??null,value.cert?.round??0,value.cert?.validated_count??0,value.stage?.staged_count??0,value.cert?.cursor??null,scheduleValidationRootIdentity(value.roots)];
 if(value.revisionIdentityProfile==='0019')fields.push(['receipt-fixture-profile','0019']);
 if(value.publishControlProfile)fields.push(['queue-control-0018',value.publishControl===null?null:['tenant','campaign','version','status'].map(key=>value.publishControl[key])]);
 return scheduleStepAuthorityId(value.identity,'v2-'+value.action,JSON.stringify(fields));
}
export function prepareScheduleMaterializationV2(db,args,proof){
 const values=capturePlainData(args,argFields);if(Object.keys(values).length!==argFields.length)fail('invalid_arguments');
 const decision=Object.freeze({}),state={gateway:proof.gateway,args:Object.freeze(values),authorityId:null,consumed:false,jobs:null,preparing:true};
 decisions.set(decision,state);
 let current;
 try{current=readCurrent(db,values,{...proof,decision});}catch(error){decisions.delete(decision);throw error;}
 state.preparing=false;state.revisionIdentityProfile=current.revisionIdentityProfile;state.identityParent=current.identityParent;state.publishControlProfile=current.publishControlProfile;state.publishControl=current.publishControl===null?null:Object.freeze({...current.publishControl});const authorityId=actionIdentity(current);state.authorityId=authorityId;
 const receiptFixture=current.revisionIdentityProfile==='0019';
 state.scopedStep=current.checked.compact&&(
  ['compact-start','compact-page','compact-activate','certify','recertify','revalidate'].includes(current.action)||
  (current.action==='initial'&&current.initialReady&&current.stageScope&&(receiptFixture||supportsStageInitialSchemaV2(db)))||
  (current.action==='batch'&&current.stageScope&&(receiptFixture||supportsStageBatchWriteSchemaV2(db)))||
  (current.action==='publish'&&current.publishReady&&(receiptFixture||supportsSchedulePublishSchemaV2(db)))
 )?current.action:null;
 return Object.freeze({decision,authorityId,operationKind:current.action==='publish'?'schedule-publish':'schedule-stage',step:current.action,window:Object.freeze({startsAt:new Date(Math.max(Date.parse(current.intent.due_at),Date.parse(current.checked.saved.window.windowStart))).toISOString(),endsAt:current.checked.saved.window.windowEnd})});
}
export function inspectCompactScheduleWriteSetV2(db,decision,proof){
 const state=decisions.get(decision);if(!state || state.consumed || state.gateway!==proof.gateway)fail('decision_unavailable');
 const current=readCurrent(db,state.args,proof);
 if(!['compact-start','compact-page','compact-activate'].includes(current.action) || actionIdentity(current)!==state.authorityId)fail('decision_changed');
 return {step:current.action,changes:compactRevisionExpectedChanges(current,new Date(state.args.now).toISOString())};
}
export function resolveScopedScheduleWriteStepV2(decision,gateway){
 const state=decisions.get(decision);if(!state||state.gateway!==gateway)fail('decision_unavailable');return state.scopedStep;
}
export function inspectScopedScheduleWriteSetV2(db,decision,proof){
 const state=decisions.get(decision);if(!state||state.consumed||state.gateway!==proof.gateway||!state.scopedStep)fail('decision_unavailable');
 if(state.scopedStep.startsWith('compact-'))return inspectCompactScheduleWriteSetV2(db,decision,proof);
 const current=readCurrent(db,state.args,{...proof,decision});
 if(current.action!==state.scopedStep||actionIdentity(current)!==state.authorityId)fail('decision_changed');
 return {step:current.action,changes:current.action==='initial'?expectedStageInitialChangesV2(current,state.args,state.jobs):current.action==='batch'?expectedStageBatchChangesV2(current,state.args,state.jobs):current.action==='publish'?expectedSchedulePublishChangesV2(current,state.args):expectedScheduleCertificateChangesV2(current,state.args)};
}
// Diagnostic transition model; this returned object never grants authority.
// Only the original context/FD6 decision can select the reviewed 0016 fastpath.
export function inspectStageBatchWriteSetV2(db,decision,proof){
 const state=decisions.get(decision);if(!state||state.consumed||state.gateway!==proof.gateway)fail('decision_unavailable');
 const current=readCurrent(db,state.args,{...proof,decision});
 if(actionIdentity(current)!==state.authorityId)fail('decision_changed');
 return {step:'batch',complete:state.scopedStep==='batch',changes:expectedStageBatchChangesV2(current,state.args,state.jobs)};
}
export function takeStageBatchTransitionExpectationV2(decision,gateway){
 const state=decisions.get(decision);
 if(!state||state.gateway!==gateway||!state.consumed||!state.batchExpected||state.batchExpectationIssued||state.completed)fail('decision_unavailable');
 state.batchExpectationIssued=true;return state.batchExpected;
}
export function assertCompactScheduleWriteCompletedV2(decision,gateway,step){
 const state=decisions.get(decision);
 if(!state || state.gateway!==gateway || !state.consumed || state.completed!==step)fail('decision_unavailable');
 return true;
}
const certificateInsert=SCHEDULE_CERTIFICATE_SQL.insert;
const progress=SCHEDULE_CERTIFICATE_SQL.progress;
export function applyScheduleMaterializationV2(tx,decision,proof){
 const state=decisions.get(decision);if(!state || state.consumed || state.gateway!==proof.gateway)fail('decision_unavailable');
 const current=readCurrent(tx,state.args,{...proof,decision});if(actionIdentity(current)!==state.authorityId)fail('decision_changed');state.consumed=true;
 const {args}=state,{action,checked,intent,cert,roots,members}=current,stamp=new Date(args.now).toISOString();
 if(action.startsWith('compact-')){const result=applyCompactRevisionValidation(tx,current,stamp);state.completed=action;return result;}
 const insert=stage=>{if(tx.prepare(certificateInsert).run(intent.id,intent.tenant,intent.campaign,intent.revision,stage.materializationId??stage.materialization_id,args.generationId,roots,JSON.stringify(checked.saved.content),JSON.stringify(checked.saved.settings),checked.saved.window.purpose,checked.saved.window.windowStart,checked.saved.window.windowEnd,checked.review.counts.eligible,stage.count??stage.staged_count,stamp,stamp).changes!==1)fail('validation_changed');};
 if(action==='initial'||action==='batch'){
  if(state.scopedStep==='initial'){const result=applyProvedStageInitialV2(tx,current,args,state.jobs);state.completed=action;return result;}
  if(action==='batch'){state.batchExpected=expectedStageBatchChangesV2(current,args,state.jobs);armMainStageBatchTransition(proof.gateway,decision);}
  if(state.scopedStep==='batch'){const result=applyProvedStageBatchV2(tx,current,args,state.jobs);state.completed=action;return result;}
  if(current.stageScope){const s=current.stageScope;tx.prepare('INSERT INTO campaign_schedule_stage_scope VALUES(1,?,?,?,?,?,?,?,?,?,?)').run(s.intent_id,s.materialization_id,s.tenant,s.campaign,s.revision,s.phase,s.global_root,s.dependency_roots,s.validation_id,s.nonce);}
  const stage=stageValidatedScheduleBatch(tx,{...args,expectedCount:current.stage?.staged_count??0,expectedCursor:current.stage?.cursor??null},checked,members.rows,state.jobs);
  if(action==='initial')insert(stage);
  if(tx.prepare(progress).run('active',stage.count,stage.count,members.nextCursor,stamp,intent.id,cert?.round??0).changes!==1)fail('validation_changed');
  if(current.stageScope && tx.prepare('DELETE FROM campaign_schedule_stage_scope WHERE singleton=1 AND nonce=?').run(current.stageScope.nonce).changes!==1)fail('stage_scope_changed');
  state.completed=action;
  return {...stage,validationState:'active',step:action};
 }
 if(action==='certify'){insert(current.stage);state.completed=action;return {state:'building',step:action,validationState:'validating'};}
 if(action==='recertify'){
  if(tx.prepare(SCHEDULE_CERTIFICATE_SQL.recertify).run(roots,current.stage.staged_count,stamp,intent.id,cert.round).changes!==1)fail('validation_changed');
  state.completed=action;
  return {state:'building',step:action,validationState:'validating'};
 }
 if(action==='revalidate'){
  const count=cert.validated_count+(members?.rows.length??0),complete=count===cert.target_count;
  if(count>cert.target_count || (complete && count>0 && members.rows.at(-1).contact!==current.stage.cursor))fail('audience_changed');
  if(tx.prepare(progress).run(complete?'active':'validating',cert.target_count,count,members?.nextCursor??null,stamp,intent.id,cert.round).changes!==1)fail('validation_changed');
  state.completed=action;
  return {state:'building',step:action,validationState:complete?'active':'validating',validated:count};
 }
 if(action!=='publish')fail('invalid_step');
 if(state.scopedStep==='publish'){const result=applyProvedSchedulePublishV2(tx,current,args);state.completed=action;return result;}
 tx.prepare('INSERT INTO campaign_schedule_publish_scope VALUES(1,?,?,?,?,?)').run(intent.id,current.identity,current.read.roots.globalRoot,roots,randomUUID());
 const result=publishValidatedScheduleStage(tx,args,checked);
 if(tx.prepare('DELETE FROM campaign_schedule_publish_scope WHERE singleton=1 AND intent_id=?').run(intent.id).changes!==1)fail('publication_scope');
 return {...result,step:action};
}
