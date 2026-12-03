import {CAMPAIGN_RUNTIME_SQL} from './campaign-runtime-status.mjs';
// Domain-only synchronous steps. The production coordinator must supply its
// private transaction capability and authenticated clock/provider/read set.
// This module never owns a transaction, sleeps, calls a provider or retries.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { renderEmail } from './domain-content.mjs';
import { createCampaignApprovalOperations } from './campaign-approvals-engine.mjs';
import { parseStoredCampaign } from './campaign-content-contract.mjs';
import { operationalScheduleStore, operationalScheduleOperations } from './intake/operational-schedule-domain.mjs';
import { maintenanceActive } from './maintenance.mjs';

const failure = reason => Object.assign(new Error('Materialização indisponível.'),{status:409,reason});
const approval = createCampaignApprovalOperations(parseStoredCampaign);
const hash = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
export const SCHEDULE_BATCH_SIZE = 128;
export const SCHEDULE_MEMBERS_PAGE_SQL = "SELECT contact,email,name FROM campaign_revision_members WHERE revision=? AND (? IS NULL OR CAST(contact AS BLOB)>CAST(? AS BLOB)) ORDER BY CAST(contact AS BLOB) LIMIT ?";
export function scheduleMaterializationIdentity(installationId,tenant,intent,revision,generationId) {
  return hash(['posta/schedule-materialization/v1',installationId,tenant,intent,revision,generationId]);
}
export function scheduleStepAuthorityId(materializationId,kind,cursor) {
  return hash(['posta/schedule-materialization-step/v1',materializationId,kind,cursor]);
}
function transaction(db) {if(db?.isTransaction!==true)throw failure('transaction_unavailable');}
function resolveIntent(db,tenant,intentId) {
  const intent=db.prepare('SELECT * FROM campaign_schedule_intents WHERE tenant=? AND id=?').get(tenant,intentId);
  if(!intent)throw failure('intent_unavailable');
  operationalScheduleOperations.requireConsistentScheduleAudit(db,intent);
  if(db.prepare("SELECT 1 FROM campaign_schedule_audit WHERE intent_id=? AND action='cancel'").get(intent.id))throw failure('cancelled');
  return intent;
}
function validate(store,args) {
  const {db}=store;transaction(db);
  const intent=resolveIntent(db,args.tenant,args.intentId);
  if(maintenanceActive(db))throw failure('maintenance');
  const person=db.prepare('SELECT email FROM users WHERE id=? AND tenant=?').get(intent.actor,intent.tenant);
  const tenant=db.prepare('SELECT demo FROM tenants WHERE id=?').get(intent.tenant);
  if(!person || tenant?.demo!==0 || person.email.toLowerCase()!==args.ownerEmail)throw failure('actor_unavailable');
  if(!Number.isSafeInteger(args.now) || args.now<Date.parse(intent.due_at))throw failure('not_due');
  if(args.providerMode!==intent.mode || args.ready!==true || args.sendEnabled!==true || typeof args.appUrl!=='string' || !args.appUrl.startsWith('https://'))throw failure('provider_unavailable');
  const campaign=store.get(intent.tenant,'campaigns',intent.campaign);
  if(campaign?.status!=='draft')throw failure('campaign_changed');
  const review=approval.requireCampaignApproval(store,{tenant:intent.tenant,campaign:intent.campaign,revision:intent.revision,now:args.now});
  const revision=db.prepare('SELECT payload FROM campaign_revisions WHERE id=? AND tenant=? AND campaign=?').get(intent.revision,intent.tenant,intent.campaign);
  const saved=JSON.parse(revision.payload);
  if(typeof saved.window.purpose!=='string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(saved.window.purpose))throw failure('purpose_unavailable');
  if(saved.content.senderEmail!==args.sender)throw failure('sender_changed');
  const queued=db.prepare("SELECT count(*) n FROM posta_visible_jobs WHERE mode='ses' AND status IN ('queued','processing')").get().n;
  if(!Number.isSafeInteger(args.remaining) || args.remaining<review.counts.eligible+queued)throw failure('quota_unavailable');
  return {intent,campaign,review,saved};
}
// Read-only preflight uses the same authorization as the synchronous mutation.
export function inspectScheduleMaterialization(db,args) {
  const {intent,saved}=validate(operationalScheduleStore(db),args);
  return Object.freeze({intentId:intent.id,revision:intent.revision,startsAt:new Date(Math.max(Date.parse(intent.due_at),Date.parse(saved.window.windowStart))).toISOString(),endsAt:saved.window.windowEnd});
}
export function inspectScheduleStage(db,{tenant,intentId}) {
  const row=db.prepare('SELECT * FROM campaign_schedule_staging WHERE tenant=? AND intent_id=?').get(tenant,intentId);
  return row ? {materializationId:row.materialization_id,state:row.state,count:row.staged_count,total:row.total,cursor:row.cursor,reason:row.reason,updatedAt:row.updated_at,generationId:row.authority_generation} : null;
}
export function inspectScheduleMaterializationBaseline(db,args) {
  return validate(operationalScheduleStore(db),args);
}
export function stageScheduleBatch(db,args) {
  return stageValidatedScheduleBatch(db,args,validate(operationalScheduleStore(db),args));
}
// Internal synchronous core. Operational callers obtain the validation and
// page from the private authenticated V2 reader before selecting this helper.
export function stageValidatedScheduleBatch(db,args,{intent,review,saved},authenticatedMembers,plannedJobs) {
  transaction(db);
  let stage=db.prepare('SELECT * FROM campaign_schedule_staging WHERE tenant=? AND intent_id=?').get(args.tenant,args.intentId);
  if(stage && stage.state!=='building')throw failure('stage_terminal');
  if(stage && (stage.revision!==intent.revision || stage.actor!==intent.actor || stage.campaign!==intent.campaign || stage.authority_generation!==args.generationId || stage.materialization_id!==scheduleMaterializationIdentity(args.installationId,intent.tenant,intent.id,intent.revision,args.generationId)))throw failure('stage_changed');
  if(db.prepare('SELECT 1 FROM campaign_schedule_materializations WHERE intent_id=?').get(intent.id))throw failure('already_materialized');
  const recorded=db.prepare('SELECT * FROM campaign_schedule_auto_attempts WHERE intent_id=?').get(intent.id);
  if(recorded && (!stage || recorded.tenant!==stage.tenant || recorded.campaign!==stage.campaign))throw failure('reconciliation_required');
  const stamp=new Date(args.now).toISOString();
  if(!stage) {
    if(db.prepare('SELECT 1 FROM campaign_schedule_auto_attempts WHERE tenant=? AND campaign=? LIMIT 1').get(intent.tenant,intent.campaign) || db.prepare('SELECT 1 FROM jobs WHERE tenant=? AND campaign=? AND mode=? LIMIT 1').get(intent.tenant,intent.campaign,intent.mode))throw failure('reconciliation_required');
    const identity=scheduleMaterializationIdentity(args.installationId,intent.tenant,intent.id,intent.revision,args.generationId);
    db.prepare("INSERT INTO campaign_schedule_staging(intent_id,materialization_id,tenant,campaign,revision,authority_generation,actor,state,total,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'building',?,?,?)").run(intent.id,identity,intent.tenant,intent.campaign,intent.revision,args.generationId,intent.actor,review.counts.eligible,stamp,stamp);
    db.prepare('INSERT INTO campaign_schedule_auto_attempts VALUES(?,?,?,?)').run(intent.id,intent.tenant,intent.campaign,stamp);
    stage=db.prepare('SELECT * FROM campaign_schedule_staging WHERE tenant=? AND intent_id=?').get(args.tenant,args.intentId);
  }
  if(stage.cursor!==args.expectedCursor || stage.staged_count!==args.expectedCount)throw failure('stage_changed');
  const members=authenticatedMembers ?? db.prepare(SCHEDULE_MEMBERS_PAGE_SQL).all(intent.revision,stage.cursor,stage.cursor,SCHEDULE_BATCH_SIZE);
  if(!members.length || stage.staged_count+members.length>stage.total)throw failure('audience_changed');
  if(plannedJobs && (plannedJobs.length!==members.length || plannedJobs.some((job,index)=>job.contact!==members[index].contact || typeof job.id!=='string' || !/^[0-9a-f-]{36}$/.test(job.id) || typeof job.token!=='string' || !/^[0-9a-f]{64}$/.test(job.token)) || new Set(plannedJobs.map(job=>job.id)).size!==members.length || new Set(plannedJobs.map(job=>job.token)).size!==members.length))throw failure('job_plan_changed');
  const purpose=saved.window.purpose;
  const mapped=db.prepare('SELECT tenant,campaign,purpose_id FROM intake_revision_purpose WHERE revision=?').get(intent.revision);
  if(mapped && (mapped.tenant!==intent.tenant || mapped.campaign!==intent.campaign || mapped.purpose_id!==purpose))throw failure('purpose_changed');
  if(!mapped)db.prepare('INSERT INTO intake_revision_purpose VALUES(?,?,?,?)').run(intent.revision,intent.tenant,intent.campaign,purpose);
  for(const member of members) {
    const contact=db.prepare('SELECT email,name,status,consent FROM contacts WHERE tenant=? AND id=?').get(intent.tenant,member.contact);
    const epoch=db.prepare('SELECT epoch_id FROM intake_subscription_epochs WHERE tenant=? AND contact=? AND purpose_id=? AND current=1').get(intent.tenant,member.contact,purpose);
    if(!contact || contact.email!==member.email || contact.name!==member.name || contact.status!=='subscribed' || contact.consent!==1 || !epoch || db.prepare('SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE').get(intent.tenant,member.email))throw failure('consent_changed');
    const planned=plannedJobs?.find(item=>item.contact===member.contact);
    const job=planned?.id??randomUUID(),token=planned?.token??randomBytes(32).toString('hex');
    db.prepare('INSERT INTO campaign_schedule_staged_jobs VALUES(?,?,?,?,?,?)').run(job,intent.id,intent.tenant,member.contact,epoch.epoch_id,purpose);
    db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,'staged',?,?,?,?,?,?,?)").run(job,intent.tenant,intent.campaign,member.contact,member.email,intent.mode,renderEmail(saved.content,{name:member.name},saved.settings,`${args.appUrl}/u/${token}`),saved.content.subject,JSON.stringify({name:saved.content.senderName,address:saved.content.senderEmail}),saved.content.replyTo,token,stamp);
    db.prepare('INSERT INTO intake_job_consent VALUES(?,?,?,?,?,?)').run(job,intent.tenant,member.contact,epoch.epoch_id,purpose,stamp);
    db.prepare('INSERT INTO campaign_job_approvals VALUES(?,?,?,?)').run(job,intent.tenant,intent.campaign,intent.revision);
  }
  const cursor=members.at(-1).contact;
  if(db.prepare("UPDATE campaign_schedule_staging SET staged_count=staged_count+?,cursor=?,updated_at=? WHERE intent_id=? AND state='building' AND staged_count=?").run(members.length,cursor,stamp,intent.id,stage.staged_count).changes!==1)throw failure('stage_changed');
  return inspectScheduleStage(db,args);
}
export function publishScheduleStage(db,args) {
  transaction(db);
  const checked=validate(operationalScheduleStore(db),args);
  assertSchedulePublishHeader(db,args,checked);
  assertLegacyStagedConsent(db,args.intentId);
  return publishValidatedScheduleStage(db,args,checked);
}
export function assertSchedulePublishHeader(db,args,{intent,review}) {
  const stage=db.prepare('SELECT * FROM campaign_schedule_staging WHERE tenant=? AND intent_id=?').get(args.tenant,args.intentId);
  if(!stage || stage.state!=='building' || stage.staged_count!==stage.total || stage.total!==review.counts.eligible || stage.revision!==intent.revision || stage.campaign!==intent.campaign || stage.authority_generation!==args.generationId || stage.materialization_id!==scheduleMaterializationIdentity(args.installationId,intent.tenant,intent.id,intent.revision,args.generationId))throw failure('stage_incomplete');
  return stage;
}
function assertLegacyStagedConsent(db,intentId) {
  const invalid=db.prepare("SELECT 1 FROM campaign_schedule_staged_jobs b LEFT JOIN jobs j ON j.id=b.job LEFT JOIN intake_subscription_epochs e ON e.tenant=b.tenant AND e.contact=b.contact AND e.epoch_id=b.epoch_id AND e.purpose_id=b.purpose_id LEFT JOIN contacts c ON c.tenant=b.tenant AND c.id=b.contact WHERE b.intent_id=? AND (j.id IS NULL OR j.tenant!=b.tenant OR j.contact!=b.contact OR j.status!='staged' OR j.email!=c.email OR c.status!='subscribed' OR c.consent!=1 OR e.current IS NOT 1 OR EXISTS(SELECT 1 FROM suppressions s WHERE s.tenant=b.tenant AND s.email=j.email COLLATE NOCASE)) LIMIT 1").get(intentId);
  if(invalid)throw failure('consent_changed');
}
export function publishValidatedScheduleStage(db,args,checked) {
  transaction(db);
  const {intent,campaign}=checked;
  const stage=assertSchedulePublishHeader(db,args,checked);
  const stamp=new Date(args.now).toISOString();
  if(db.prepare("UPDATE campaign_schedule_staging SET state='published',updated_at=? WHERE intent_id=? AND state='building' AND staged_count=total").run(stamp,intent.id).changes!==1)throw failure('stage_changed');
  if(checked.runtimeStatus){if(db.prepare(CAMPAIGN_RUNTIME_SQL.insert).run(intent.tenant,intent.campaign,intent.revision,stage.materialization_id,args.generationId,intent.mode,intent.revision,checked.runtimeStatus.versionHash,stamp).changes!==1)throw failure('runtime_status_changed');}
  else if(checked.compact) db.prepare("UPDATE entities SET data=json_set(data,'$.status','queued','$.scheduledAt',NULL,'$.sendMode',?,'$.approvalRevision',?) WHERE id=? AND tenant=? AND kind='campaigns'").run(intent.mode,intent.revision,intent.campaign,intent.tenant);
  else db.prepare("UPDATE entities SET data=? WHERE id=? AND tenant=? AND kind='campaigns'").run(JSON.stringify({...campaign,status:'queued',scheduledAt:null,sendMode:intent.mode,approvalRevision:intent.revision}),intent.campaign,intent.tenant);
  db.prepare('INSERT INTO campaign_schedule_materializations VALUES(?,?,?,?,?,?,?)').run(intent.id,intent.tenant,intent.campaign,intent.revision,intent.mode,stage.total,stamp);
  return {state:'published',intentId:intent.id,queued:stage.total,materializationId:stage.materialization_id};
}
export function blockScheduleStage(db,{tenant,intentId,reason,now}) {
  transaction(db);
  if(typeof reason!=='string' || !/^[a-z_]{1,64}$/.test(reason) || !Number.isSafeInteger(now))throw failure('invalid_reason');
  db.prepare("UPDATE campaign_schedule_staging SET state='blocked',reason=?,updated_at=? WHERE tenant=? AND intent_id=? AND state='building'").run(reason,new Date(now).toISOString(),tenant,intentId);
  return inspectScheduleStage(db,{tenant,intentId});
}
