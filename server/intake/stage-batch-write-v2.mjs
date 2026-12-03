// Fixed writes only. The private domain supplies rows proved under the same
// transaction; every resulting OLD/NEW is checked by the gateway delta oracle.
import {renderEmail} from '../domain-content.mjs';
import {SCHEDULE_CERTIFICATE_SQL} from './schedule-certificate-delta-v2.mjs';
export const STAGE_BATCH_WRITE_SQL=Object.freeze({
 scope:'INSERT INTO campaign_schedule_stage_scope VALUES(1,?,?,?,?,?,?,?,?,?,?)',
 stagedMember:'INSERT INTO campaign_schedule_staged_jobs VALUES(?,?,?,?,?,?)',
 job:"INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,'staged',?,?,?,?,?,?,?)",
 consent:'INSERT INTO intake_job_consent VALUES(?,?,?,?,?,?)',
 approval:'INSERT INTO campaign_job_approvals VALUES(?,?,?,?)',
 header:"UPDATE campaign_schedule_staging SET staged_count=staged_count+?,cursor=?,updated_at=? WHERE intent_id=? AND state='building' AND staged_count=?",
 progress:SCHEDULE_CERTIFICATE_SQL.progress,
 close:'DELETE FROM campaign_schedule_stage_scope WHERE singleton=1 AND nonce=?',
});
export function applyProvedStageBatchV2(tx,current,args,jobs){
 const {intent,stage,cert,checked,members,memberEpochs,stageScope:s}=current,sql=STAGE_BATCH_WRITE_SQL;
 if(current.action!=='batch'||!s||!jobs||!members?.rows.length||jobs.length!==members.rows.length)throw new Error('Stage batch unavailable.');
 const run=(statement,...values)=>{if(tx.prepare(statement).run(...values).changes!==1)throw new Error('Stage batch changed.');};
 const stamp=new Date(args.now).toISOString(),purpose=checked.saved.window.purpose;
 run(sql.scope,s.intent_id,s.materialization_id,s.tenant,s.campaign,s.revision,s.phase,s.global_root,s.dependency_roots,s.validation_id,s.nonce);
 for(let index=0;index<jobs.length;index++){
  const job=jobs[index],member=members.rows[index],epoch=memberEpochs[index];
  if(job.contact!==member.contact||!epoch)throw new Error('Stage batch changed.');
  run(sql.stagedMember,job.id,intent.id,intent.tenant,member.contact,epoch.epoch_id,purpose);
  run(sql.job,job.id,intent.tenant,intent.campaign,member.contact,member.email,intent.mode,renderEmail(checked.saved.content,{name:member.name},checked.saved.settings,`${args.appUrl}/u/${job.token}`),checked.saved.content.subject,JSON.stringify({name:checked.saved.content.senderName,address:checked.saved.content.senderEmail}),checked.saved.content.replyTo,job.token,stamp);
  run(sql.consent,job.id,intent.tenant,member.contact,epoch.epoch_id,purpose,stamp);
  run(sql.approval,job.id,intent.tenant,intent.campaign,intent.revision);
 }
 const cursor=members.rows.at(-1).contact,count=stage.staged_count+jobs.length;
 run(sql.header,jobs.length,cursor,stamp,intent.id,stage.staged_count);
 run(sql.progress,'active',count,count,members.nextCursor,stamp,intent.id,cert.round);
 run(sql.close,s.nonce);
 return {materializationId:stage.materialization_id,state:'building',count,total:stage.total,cursor,reason:stage.reason,updatedAt:stamp,generationId:stage.authority_generation,validationState:'active',step:'batch'};
}
