// Pure model of the fixed batch statements and their reviewed counter effects.
// Inputs must come from a complete private readset; this model grants no scope.
import {canonicalRowV2} from './authenticated-row-multiset-v2.mjs';
import {renderEmail} from '../domain-content.mjs';
const fail=()=>{throw new Error('Stage batch delta unavailable.');};
const columns={
 campaign_schedule_stage_scope:['singleton','intent_id','materialization_id','tenant','campaign','revision','phase','global_root','dependency_roots','validation_id','nonce'],
 campaign_schedule_staged_jobs:['job','intent_id','tenant','contact','epoch_id','purpose_id'],
 jobs:['id','tenant','campaign','contact','email','status','mode','html','subject','sender','reply_to','token','provider_id','error','created'],
 campaign_queue_campaign_counts:['tenant','campaign','mode','total','queued','processing','staged'],
 campaign_queue_quota:['scope','pending_ses'],
 campaign_queue_intent_counts:['intent_id','total','matching_mode','fully_bound','staged','queued','processing','pending_ses','visible'],
 intake_job_consent:['job','tenant','contact','epoch_id','purpose_id','created'],
 campaign_job_approvals:['job','tenant','campaign','revision'],
 campaign_schedule_staging:['intent_id','materialization_id','tenant','campaign','revision','authority_generation','actor','state','total','staged_count','cursor','reason','created_at','updated_at'],
 campaign_schedule_validations:['intent_id','tenant','campaign','revision','materialization_id','authority_generation','dependency_roots','content_json','settings_json','purpose_id','window_start','window_end','eligible_count','round','state','target_count','validated_count','cursor','created_at','updated_at'],
};
function cell(value){
 if(value===null)return {type:'null',value:null};
 if(typeof value==='string')return {type:'text',value:Buffer.from(value)};
 if(typeof value==='number'&&Number.isSafeInteger(value))return {type:'integer',value:Buffer.from(String(value))};
 fail();
}
function increment(value,delta){if(!Number.isSafeInteger(value)||value<0||!Number.isSafeInteger(value+delta)||value+delta<0)fail();return value+delta;}
export function expectedStageBatchChangesV2(current,args,jobs){
 const {intent,stage,cert,counts,campaignCounts,quota,checked,members,memberEpochs}=current;
 if(current.action!=='batch'||!stage||!cert||!counts||!campaignCounts||!quota||counts.visible!==0||stage.state!=='building'||cert.state!=='active'||!jobs||jobs.length!==members.rows.length||!jobs.length||jobs.length>128)fail();
 const events=[],stamp=new Date(args.now).toISOString();let campaign={...campaignCounts},count={...counts};
 const add=(table,kind,row)=>events.push({table,kind,row:canonicalRowV2(columns[table].map(name=>cell(row[name])))});
 const change=(table,old,next)=>{add(table,'delete',old);add(table,'insert',next);};
 const unchangedQuota=()=>change('campaign_queue_quota',quota,quota);
 const changeCount=next=>{change('campaign_queue_intent_counts',count,next);count=next;unchangedQuota();};
 if(current.stageScope)add('campaign_schedule_stage_scope','insert',current.stageScope);
 for(let index=0;index<jobs.length;index++){
  const plan=jobs[index],member=members.rows[index],epoch=memberEpochs[index],purpose=checked.saved.window.purpose;
  if(plan.contact!==member.contact||!epoch||epoch.current!==1||epoch.contact!==member.contact||epoch.tenant!==intent.tenant||epoch.purpose_id!==purpose)fail();
  add('campaign_schedule_staged_jobs','insert',{job:plan.id,intent_id:intent.id,tenant:intent.tenant,contact:member.contact,epoch_id:epoch.epoch_id,purpose_id:purpose});
  add('jobs','insert',{id:plan.id,tenant:intent.tenant,campaign:intent.campaign,contact:member.contact,email:member.email,status:'staged',mode:intent.mode,html:renderEmail(checked.saved.content,{name:member.name},checked.saved.settings,`${args.appUrl}/u/${plan.token}`),subject:checked.saved.content.subject,sender:JSON.stringify({name:checked.saved.content.senderName,address:checked.saved.content.senderEmail}),reply_to:checked.saved.content.replyTo,token:plan.token,provider_id:null,error:null,created:stamp});
  const nextCampaign={...campaign,total:increment(campaign.total,1),staged:increment(campaign.staged,1)};
  change('campaign_queue_campaign_counts',campaign,nextCampaign);campaign=nextCampaign;unchangedQuota();
  changeCount({...count,total:increment(count.total,1),matching_mode:increment(count.matching_mode,1),staged:increment(count.staged,1),pending_ses:increment(count.pending_ses,intent.mode==='ses'?1:0)});
  add('intake_job_consent','insert',{job:plan.id,tenant:intent.tenant,contact:member.contact,epoch_id:epoch.epoch_id,purpose_id:purpose,created:stamp});
  add('campaign_job_approvals','insert',{job:plan.id,tenant:intent.tenant,campaign:intent.campaign,revision:intent.revision});
  changeCount({...count,fully_bound:increment(count.fully_bound,1)});
 }
 const size=increment(stage.staged_count,jobs.length);if(size>stage.total)fail();
 change('campaign_schedule_staging',stage,{...stage,staged_count:size,cursor:members.rows.at(-1).contact,updated_at:stamp});
 changeCount({...count,visible:0});
 change('campaign_schedule_validations',cert,{...cert,state:'active',target_count:size,validated_count:size,cursor:members.nextCursor,updated_at:stamp});
 if(current.stageScope)add('campaign_schedule_stage_scope','delete',current.stageScope);
 return events;
}
