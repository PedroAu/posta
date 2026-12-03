import {canonicalRowV2} from './authenticated-row-multiset-v2.mjs';
import {CAMPAIGN_RUNTIME_SQL} from '../campaign-runtime-status.mjs';
export const SCHEDULE_PUBLISH_WRITE_SQL=Object.freeze({
 scope:'INSERT INTO campaign_schedule_publish_scope VALUES(1,?,?,?,?,?)',
 header:"UPDATE campaign_schedule_staging SET state='published',updated_at=? WHERE intent_id=? AND state='building' AND staged_count=total",
 runtime:CAMPAIGN_RUNTIME_SQL.insert,
 marker:'INSERT INTO campaign_schedule_materializations VALUES(?,?,?,?,?,?,?)',
 close:'DELETE FROM campaign_schedule_publish_scope WHERE singleton=1 AND intent_id=?',
});
const columns={
 campaign_queue_control_state:['tenant','campaign','version','status'],
 campaign_schedule_publish_scope:['singleton','intent_id','materialization_id','global_root','dependency_roots','nonce'],
 campaign_schedule_staging:['intent_id','materialization_id','tenant','campaign','revision','authority_generation','actor','state','total','staged_count','cursor','reason','created_at','updated_at'],
 campaign_queue_intent_counts:['intent_id','total','matching_mode','fully_bound','staged','queued','processing','pending_ses','visible'],
 campaign_queue_quota:['scope','pending_ses'],
 campaign_runtime_status:['tenant','campaign','revision','materialization_id','authority_generation','version','status','scheduled_at','send_mode','approval_revision','base_version_hash','overrides_json','updated_at'],
 campaign_revision_compact_state:['revision','tenant','campaign','approval_id','campaign_status','invalidated_at','invalidation_reason'],
 campaign_schedule_materializations:['intent_id','tenant','campaign','revision','mode','job_count','created_at'],
};
const fail=()=>{throw new Error('Publication delta unavailable.');};
export function expectedSchedulePublishChangesV2(current,args){
 const {intent,stage,counts,quota,publishScope,publishState,checked}=current;
 if(current.action!=='publish'||!current.publishReady||!publishScope||!publishState||counts.visible!==0)fail();
 const pending=quota.pending_ses+counts.pending_ses;
 if(!Number.isSafeInteger(pending)||pending<0)fail();
 const stamp=new Date(args.now).toISOString(),changes=[];
 const add=(table,kind,row)=>changes.push({table,kind,row:canonicalRowV2(columns[table].map(name=>{
  const value=row[name];if(value===null)return{type:'null',value:null};if(typeof value==='string')return{type:'text',value:Buffer.from(value)};if(Number.isSafeInteger(value)&&value>=0)return{type:'integer',value:Buffer.from(String(value))};fail();
 }))});
 const change=(table,old,next)=>{add(table,'delete',old);add(table,'insert',next);};
 add('campaign_schedule_publish_scope','insert',publishScope);
 change('campaign_schedule_staging',stage,{...stage,state:'published',updated_at:stamp});
 change('campaign_queue_intent_counts',counts,counts);change('campaign_queue_quota',quota,quota);
 add('campaign_runtime_status','insert',{tenant:intent.tenant,campaign:intent.campaign,revision:intent.revision,materialization_id:current.identity,authority_generation:args.generationId,version:0,status:'queued',scheduled_at:null,send_mode:intent.mode,approval_revision:intent.revision,base_version_hash:checked.runtimeStatus.versionHash,overrides_json:'{}',updated_at:stamp});
 if(current.publishControlProfile){
  const old=current.publishControl;
  if(old&&(old.tenant!==intent.tenant||old.campaign!==intent.campaign||old.status!=='draft'||!Number.isSafeInteger(old.version)||old.version<0||old.version>=Number.MAX_SAFE_INTEGER))fail();
  const next={tenant:intent.tenant,campaign:intent.campaign,version:old?old.version+1:0,status:'queued'};
  if(old)change('campaign_queue_control_state',old,next);else add('campaign_queue_control_state','insert',next);
 }
 change('campaign_revision_compact_state',publishState,{...publishState,campaign_status:'queued'});
 add('campaign_schedule_materializations','insert',{intent_id:intent.id,tenant:intent.tenant,campaign:intent.campaign,revision:intent.revision,mode:intent.mode,job_count:stage.total,created_at:stamp});
 change('campaign_queue_intent_counts',counts,{...counts,visible:1});change('campaign_queue_quota',quota,{...quota,pending_ses:pending});
 add('campaign_schedule_publish_scope','delete',publishScope);return changes;
}
export function applyProvedSchedulePublishV2(tx,current,args){
 if(!current.publishReady||!current.publishScope)fail();
 const {intent,stage,publishScope:s,checked}=current,stamp=new Date(args.now).toISOString(),sql=SCHEDULE_PUBLISH_WRITE_SQL;
 const run=(statement,...values)=>{if(tx.prepare(statement).run(...values).changes!==1)fail();};
 run(sql.scope,s.intent_id,s.materialization_id,s.global_root,s.dependency_roots,s.nonce);
 run(sql.header,stamp,intent.id);
 run(sql.runtime,intent.tenant,intent.campaign,intent.revision,current.identity,args.generationId,intent.mode,intent.revision,checked.runtimeStatus.versionHash,stamp);
 run(sql.marker,intent.id,intent.tenant,intent.campaign,intent.revision,intent.mode,stage.total,stamp);
 run(sql.close,intent.id);
 return {state:'published',intentId:intent.id,queued:stage.total,materializationId:current.identity,step:'publish'};
}
