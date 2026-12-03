// The entity remains the immutable editorial source after compact publication.
// This module only merges the fixed operational projection; it never authorizes
// a scheduler or supplies authenticated roots to a checkpoint decision.
export const CAMPAIGN_RUNTIME_SQL=Object.freeze({
 available:"SELECT 1 FROM sqlite_schema WHERE type='table' AND name='campaign_runtime_status'",
 read:'SELECT * FROM campaign_runtime_status WHERE tenant=? AND campaign=?',
 published:"SELECT 1 FROM campaign_schedule_staging h JOIN campaign_schedule_materializations m ON m.intent_id=h.intent_id JOIN campaign_schedule_intents i ON i.id=h.intent_id WHERE h.materialization_id=? AND h.tenant=? AND h.campaign=? AND h.revision=? AND h.authority_generation=? AND h.state='published' AND h.staged_count=h.total AND m.tenant=h.tenant AND m.campaign=h.campaign AND m.revision=h.revision AND m.job_count=h.total AND m.mode=i.mode",
 insert:"INSERT INTO campaign_runtime_status(tenant,campaign,revision,materialization_id,authority_generation,version,status,scheduled_at,send_mode,approval_revision,base_version_hash,overrides_json,updated_at) VALUES(?,?,?,?,?,0,'queued',NULL,?,?,?,'{}',?)",
 update:'UPDATE campaign_runtime_status SET version=version+1,status=?,scheduled_at=?,overrides_json=?,updated_at=? WHERE tenant=? AND campaign=? AND revision=? AND materialization_id=? AND version=?',
});
const operational=new Set(['id','created','status','scheduledAt','sendMode','approvalRevision','queueRevision','queueUpdatedAt','queueUpdatedBy','pauseReason','error','sentAt']);
const extras=['queueRevision','queueUpdatedAt','queueUpdatedBy','pauseReason','error','sentAt'];
const unavailable=()=>{throw Object.assign(new Error('Estado operacional da campanha exige reconciliação.'),{status:409});};
export function campaignRuntimeStatusAvailable(db){return !!db.prepare(CAMPAIGN_RUNTIME_SQL.available).get();}
export function readCampaignRuntimeStatus(db,tenant,campaign){
 if(!campaignRuntimeStatusAvailable(db))return null;
 const row=db.prepare(CAMPAIGN_RUNTIME_SQL.read).get(tenant,campaign);
 if(row&&!db.prepare(CAMPAIGN_RUNTIME_SQL.published).get(row.materialization_id,tenant,campaign,row.revision,row.authority_generation))unavailable();
 return row??null;
}
export function effectiveCampaign(db,tenant,campaign,data){
 const row=readCampaignRuntimeStatus(db,tenant,campaign);
 return mergeCampaignRuntimeStatus(data,row);
}
// Pure merge shared by full-audit and authenticated readset consumers.
// The caller proves the sidecar's published lineage before supplying it.
export function mergeCampaignRuntimeStatus(data,row){
 if(!row)return data;
 return {...data,...JSON.parse(row.overrides_json),status:row.status,scheduledAt:row.scheduled_at,sendMode:row.send_mode,approvalRevision:row.approval_revision};
}

function editorial(value){return Object.fromEntries(Object.entries(value).filter(([key])=>!operational.has(key)));}
// The legacy controller supplies a complete campaign. Compare the editorial
// object before accepting a control update, but never rewrite that large row.
// This is outside the bounded scheduler path; its private publisher uses the
// fixed INSERT above with a previously authenticated compact decision.
export function saveCampaignRuntimeStatus(db,tenant,campaign,prior,data){
 const row=readCampaignRuntimeStatus(db,tenant,campaign);if(!row)return false;
 if(JSON.stringify(editorial(prior))!==JSON.stringify(editorial(data))||data.sendMode!==row.send_mode||data.approvalRevision!==row.approval_revision)unavailable();
 const overrides={...JSON.parse(row.overrides_json),...Object.fromEntries(extras.filter(key=>Object.hasOwn(data,key)).map(key=>[key,data[key]]))};
 const result=db.prepare(CAMPAIGN_RUNTIME_SQL.update).run(data.status,data.scheduledAt??null,JSON.stringify(overrides),new Date().toISOString(),tenant,campaign,row.revision,row.materialization_id,row.version);
 if(result.changes!==1)unavailable();return true;
}
// Fixed SQL, not an arbitrary expression supplied by a request. An orphaned
// sidecar does not fall back to the editorial draft and cannot enter a worker.
export function effectiveCampaignStatusSQL(db){
 return campaignRuntimeStatusAvailable(db)?"CASE WHEN EXISTS(SELECT 1 FROM campaign_runtime_status r WHERE r.tenant=c.tenant AND r.campaign=c.id) THEN (SELECT r.status FROM campaign_runtime_status r JOIN campaign_schedule_staging h ON h.materialization_id=r.materialization_id AND h.tenant=r.tenant AND h.campaign=r.campaign AND h.revision=r.revision AND h.authority_generation=r.authority_generation JOIN campaign_schedule_materializations m ON m.intent_id=h.intent_id AND m.tenant=h.tenant AND m.campaign=h.campaign AND m.revision=h.revision AND m.job_count=h.total WHERE r.tenant=c.tenant AND r.campaign=c.id AND h.state='published') ELSE json_extract(c.data,'$.status') END":"json_extract(c.data,'$.status')";
}
