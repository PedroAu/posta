import {renderEmail} from '../domain-content.mjs';
import {STAGE_BATCH_WRITE_SQL} from './stage-batch-write-v2.mjs';
import {SCHEDULE_CERTIFICATE_SQL} from './schedule-certificate-delta-v2.mjs';
export const STAGE_INITIAL_WRITE_SQL=Object.freeze({
 ...STAGE_BATCH_WRITE_SQL,
 createHeader:"INSERT INTO campaign_schedule_staging(intent_id,materialization_id,tenant,campaign,revision,authority_generation,actor,state,total,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'building',?,?,?)",
 attempt:'INSERT INTO campaign_schedule_auto_attempts VALUES(?,?,?,?)',
 purpose:'INSERT INTO intake_revision_purpose VALUES(?,?,?,?)',
 certificate:SCHEDULE_CERTIFICATE_SQL.insert,
});
const fail=()=>{throw new Error('Initial stage unavailable.');};
export function applyProvedStageInitialV2(tx,current,args,jobs){
 const {intent,checked,members,memberEpochs,stageScope:s}=current,sql=STAGE_INITIAL_WRITE_SQL;
 if(current.action!=='initial'||!current.initialReady||current.stage||current.cert||!s||!jobs||!members?.rows.length||jobs.length!==members.rows.length)fail();
 const run=(statement,...values)=>{if(tx.prepare(statement).run(...values).changes!==1)fail();};
 const stamp=new Date(args.now).toISOString(),purpose=checked.saved.window.purpose,total=checked.review.counts.eligible;
 run(sql.scope,s.intent_id,s.materialization_id,s.tenant,s.campaign,s.revision,s.phase,s.global_root,s.dependency_roots,s.validation_id,s.nonce);
 run(sql.createHeader,intent.id,current.identity,intent.tenant,intent.campaign,intent.revision,args.generationId,intent.actor,total,stamp,stamp);
 run(sql.attempt,intent.id,intent.tenant,intent.campaign,stamp);
 if(!current.purposeMapping)run(sql.purpose,intent.revision,intent.tenant,intent.campaign,purpose);
 for(let index=0;index<jobs.length;index++){
  const job=jobs[index],member=members.rows[index],epoch=memberEpochs[index];
  if(job.contact!==member.contact||!epoch)fail();
  run(sql.stagedMember,job.id,intent.id,intent.tenant,member.contact,epoch.epoch_id,purpose);
  run(sql.job,job.id,intent.tenant,intent.campaign,member.contact,member.email,intent.mode,renderEmail(checked.saved.content,{name:member.name},checked.saved.settings,`${args.appUrl}/u/${job.token}`),checked.saved.content.subject,JSON.stringify({name:checked.saved.content.senderName,address:checked.saved.content.senderEmail}),checked.saved.content.replyTo,job.token,stamp);
  run(sql.consent,job.id,intent.tenant,member.contact,epoch.epoch_id,purpose,stamp);
  run(sql.approval,job.id,intent.tenant,intent.campaign,intent.revision);
 }
 const count=jobs.length,cursor=members.rows.at(-1).contact;
 run(sql.header,count,cursor,stamp,intent.id,0);
 run(sql.certificate,intent.id,intent.tenant,intent.campaign,intent.revision,current.identity,args.generationId,current.roots,JSON.stringify(checked.saved.content),JSON.stringify(checked.saved.settings),purpose,checked.saved.window.windowStart,checked.saved.window.windowEnd,total,count,stamp,stamp);
 run(sql.progress,'active',count,count,members.nextCursor,stamp,intent.id,0);
 run(sql.close,s.nonce);
 return {materializationId:current.identity,state:'building',count,total,cursor,reason:null,updatedAt:stamp,generationId:args.generationId,validationState:'active',step:'initial'};
}
