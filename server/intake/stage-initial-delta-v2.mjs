// Pure transition oracle for the fixed initial writer and its reviewed SQL
// triggers. Proved absence remains distinct from an existing zero counter.
import {canonicalRowV2} from './authenticated-row-multiset-v2.mjs';
import {renderEmail} from '../domain-content.mjs';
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
 campaign_schedule_auto_attempts:['intent_id','tenant','campaign','created_at'],
 intake_revision_purpose:['revision','tenant','campaign','purpose_id'],
};
const fail=()=>{throw new Error('Initial delta unavailable.');};
function cell(value){if(value===null)return {type:'null',value:null};if(typeof value==='string')return {type:'text',value:Buffer.from(value)};if(Number.isSafeInteger(value))return {type:'integer',value:Buffer.from(String(value))};fail();}
function increment(value,delta){if(!Number.isSafeInteger(value)||value<0||!Number.isSafeInteger(value+delta)||value+delta<0)fail();return value+delta;}
export function expectedStageInitialChangesV2(current,args,jobs){
 const {intent,checked,members,memberEpochs,quota}=current;
 if(current.action!=='initial'||!current.initialReady||current.stage||current.cert||!current.stageScope||!jobs||jobs.length!==members.rows.length||!jobs.length||jobs.length>128)fail();
 const stamp=new Date(args.now).toISOString(),total=checked.review.counts.eligible,purpose=checked.saved.window.purpose,events=[];
 if(!Number.isSafeInteger(total)||total<jobs.length)fail();
 const add=(table,kind,row)=>events.push({table,kind,row:canonicalRowV2(columns[table].map(name=>cell(row[name])))});
 const change=(table,old,next)=>{add(table,'delete',old);add(table,'insert',next);};
 const unchangedQuota=()=>change('campaign_queue_quota',quota,quota);
 let count={intent_id:intent.id,total:0,matching_mode:0,fully_bound:0,staged:0,queued:0,processing:0,pending_ses:0,visible:0};
 let campaign=current.campaignCounts?{...current.campaignCounts}:null;
 const changeCount=next=>{change('campaign_queue_intent_counts',count,next);count=next;unchangedQuota();};
 const stage={intent_id:intent.id,materialization_id:current.identity,tenant:intent.tenant,campaign:intent.campaign,revision:intent.revision,authority_generation:args.generationId,actor:intent.actor,state:'building',total,staged_count:0,cursor:null,reason:null,created_at:stamp,updated_at:stamp};
 add('campaign_schedule_stage_scope','insert',current.stageScope);
 add('campaign_schedule_staging','insert',stage);
 add('campaign_queue_intent_counts','insert',count);unchangedQuota();changeCount({...count});
 add('campaign_schedule_auto_attempts','insert',{intent_id:intent.id,tenant:intent.tenant,campaign:intent.campaign,created_at:stamp});
 if(!current.purposeMapping)add('intake_revision_purpose','insert',{revision:intent.revision,tenant:intent.tenant,campaign:intent.campaign,purpose_id:purpose});
 for(let index=0;index<jobs.length;index++){
  const plan=jobs[index],member=members.rows[index],epoch=memberEpochs[index];
  if(plan.contact!==member.contact||!epoch||epoch.current!==1||epoch.contact!==member.contact||epoch.tenant!==intent.tenant||epoch.purpose_id!==purpose)fail();
  add('campaign_schedule_staged_jobs','insert',{job:plan.id,intent_id:intent.id,tenant:intent.tenant,contact:member.contact,epoch_id:epoch.epoch_id,purpose_id:purpose});
  add('jobs','insert',{id:plan.id,tenant:intent.tenant,campaign:intent.campaign,contact:member.contact,email:member.email,status:'staged',mode:intent.mode,html:renderEmail(checked.saved.content,{name:member.name},checked.saved.settings,`${args.appUrl}/u/${plan.token}`),subject:checked.saved.content.subject,sender:JSON.stringify({name:checked.saved.content.senderName,address:checked.saved.content.senderEmail}),reply_to:checked.saved.content.replyTo,token:plan.token,provider_id:null,error:null,created:stamp});
  if(!campaign){campaign={tenant:intent.tenant,campaign:intent.campaign,mode:intent.mode,total:0,queued:0,processing:0,staged:0};add('campaign_queue_campaign_counts','insert',campaign);}
  const nextCampaign={...campaign,total:increment(campaign.total,1),staged:increment(campaign.staged,1)};change('campaign_queue_campaign_counts',campaign,nextCampaign);campaign=nextCampaign;unchangedQuota();
  changeCount({...count,total:increment(count.total,1),matching_mode:increment(count.matching_mode,1),staged:increment(count.staged,1),pending_ses:increment(count.pending_ses,intent.mode==='ses'?1:0)});
  add('intake_job_consent','insert',{job:plan.id,tenant:intent.tenant,contact:member.contact,epoch_id:epoch.epoch_id,purpose_id:purpose,created:stamp});
  add('campaign_job_approvals','insert',{job:plan.id,tenant:intent.tenant,campaign:intent.campaign,revision:intent.revision});
  changeCount({...count,fully_bound:increment(count.fully_bound,1)});
 }
 change('campaign_schedule_staging',stage,{...stage,staged_count:jobs.length,cursor:members.rows.at(-1).contact});changeCount({...count});
 const cert={intent_id:intent.id,tenant:intent.tenant,campaign:intent.campaign,revision:intent.revision,materialization_id:current.identity,authority_generation:args.generationId,dependency_roots:current.roots,content_json:JSON.stringify(checked.saved.content),settings_json:JSON.stringify(checked.saved.settings),purpose_id:purpose,window_start:checked.saved.window.windowStart,window_end:checked.saved.window.windowEnd,eligible_count:total,round:0,state:'validating',target_count:jobs.length,validated_count:0,cursor:null,created_at:stamp,updated_at:stamp};
 add('campaign_schedule_validations','insert',cert);change('campaign_schedule_validations',cert,{...cert,state:'active',validated_count:jobs.length,cursor:members.nextCursor});
 add('campaign_schedule_stage_scope','delete',current.stageScope);
 return events;
}
