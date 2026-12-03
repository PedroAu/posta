import {canonicalRowV2} from './authenticated-row-multiset-v2.mjs';
const columns=['intent_id','tenant','campaign','revision','materialization_id','authority_generation','dependency_roots','content_json','settings_json','purpose_id','window_start','window_end','eligible_count','round','state','target_count','validated_count','cursor','created_at','updated_at'];
export const SCHEDULE_CERTIFICATE_SQL=Object.freeze({
 insert:"INSERT INTO campaign_schedule_validations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,'validating',?,0,NULL,?,?)",
 progress:'UPDATE campaign_schedule_validations SET state=?,target_count=?,validated_count=?,cursor=?,updated_at=? WHERE intent_id=? AND round=?',
 recertify:"UPDATE campaign_schedule_validations SET dependency_roots=?,round=round+1,state='validating',target_count=?,validated_count=0,cursor=NULL,updated_at=? WHERE intent_id=? AND round=?",
});
const fail=()=>{throw new Error('Certificate delta unavailable.');};
const encode=row=>canonicalRowV2(columns.map(name=>{
 const value=row[name];if(value===null)return {type:'null',value:null};
 if(typeof value==='string')return {type:'text',value:Buffer.from(value)};
 if(Number.isSafeInteger(value)&&value>=0)return {type:'integer',value:Buffer.from(String(value))};fail();
}));
export function expectedScheduleCertificateChangesV2(current,args){
 const {action,intent,stage,cert,checked,roots,members}=current,stamp=new Date(args.now).toISOString();let next;
 if(!checked.compact||!stage||stage.state!=='building')fail();
 if(action==='certify'){
  if(cert)fail();next={intent_id:intent.id,tenant:intent.tenant,campaign:intent.campaign,revision:intent.revision,materialization_id:stage.materialization_id,authority_generation:args.generationId,dependency_roots:roots,content_json:JSON.stringify(checked.saved.content),settings_json:JSON.stringify(checked.saved.settings),purpose_id:checked.saved.window.purpose,window_start:checked.saved.window.windowStart,window_end:checked.saved.window.windowEnd,eligible_count:stage.total,round:0,state:'validating',target_count:stage.staged_count,validated_count:0,cursor:null,created_at:stamp,updated_at:stamp};
 }else if(action==='recertify'){
  if(!cert||!Number.isSafeInteger(cert.round+1))fail();next={...cert,dependency_roots:roots,round:cert.round+1,state:'validating',target_count:stage.staged_count,validated_count:0,cursor:null,updated_at:stamp};
 }else if(action==='revalidate'){
  if(!cert||cert.state!=='validating'||cert.target_count!==stage.staged_count)fail();const count=cert.validated_count+(members?.rows.length??0);
  if(!Number.isSafeInteger(count)||count>cert.target_count||(count===cert.target_count&&count>0&&members.rows.at(-1).contact!==stage.cursor))fail();
  next={...cert,state:count===cert.target_count?'active':'validating',validated_count:count,cursor:members?.nextCursor??null,updated_at:stamp};
 }else fail();
 const events=[];if(cert)events.push({table:'campaign_schedule_validations',kind:'delete',row:encode(cert)});
 events.push({table:'campaign_schedule_validations',kind:'insert',row:encode(next)});return events;
}
