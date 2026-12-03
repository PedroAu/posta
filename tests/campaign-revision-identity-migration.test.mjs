import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {loadMigrations} from '../server/migrations/runner.mjs';
import migration from '../server/migrations/0018-campaign-revision-identity.mjs';
import {compileRevisionIdentitySchema} from '../scripts/compile-revision-identity-schema.mjs';
import {auditCampaignRevisionIdentities} from '../server/campaign-revision-identity-audit.mjs';
import {populateOperationalScheduleFixture} from './helpers/operational-schedule-seed.mjs';
import {backfillCampaignRevisionCompactOffline} from '../server/campaign-revision-compact-offline.mjs';
import {rebuildCampaignRevisionCompactProjection} from '../server/campaign-revision-compact.mjs';
import {operationalScheduleOperations,operationalScheduleStore} from '../server/intake/operational-schedule-domain.mjs';
import {computeMainCommitment} from '../server/intake/main-checkpoint.mjs';
import {prepareMainCheckpointV2Migration,openMainCheckpointV2Gateway,closeMainCheckpointV2Gateway,beginMainCheckpointV2Mutation,finishMainCheckpointV2Mutation,verifyMainCheckpointV2GatewayReadSet,computeMainCheckpointV2Gateway,captureMainCheckpointV2ReadRoots} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {prepareScheduleMaterializationV2,applyScheduleMaterializationV2,resolveScopedScheduleWriteStepV2} from '../server/intake/schedule-materialization-v2.mjs';

async function source(){const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF; BEGIN');for(const item of(await loadMigrations()).filter(row=>row.id<='0017'))item.up(db);db.exec('COMMIT');return db;}
const historical=db=>db.prepare('SELECT typeof(id) t,hex(CAST(id AS BLOB)) i,typeof(tenant) tt,hex(CAST(tenant AS BLOB)) tenant,hex(CAST(campaign AS BLOB)) campaign,hex(CAST(payload AS BLOB)) payload FROM campaign_revisions ORDER BY t,i,tt,tenant,campaign,payload').all();
function appendRevision(db,id,tenant='legacy\0tenant',campaign='legacy\0campaign'){
 db.prepare('INSERT INTO campaign_revisions(id,tenant,campaign,created_by,created_at,version_hash,audience_hash,payload,window_start,window_end) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,tenant,campaign,'old','old','v','a','{"window":{},"audience":{"eligible":[]}}','old','old');
}

test('0018 preserves typed identity bags, nullable duplicate PKs and rollback; no purpose is fabricated',async()=>{
 assert.equal(await compileRevisionIdentitySchema(),readFileSync(new URL('../server/campaign-revision-identity-schema-compiled.mjs',import.meta.url),'utf8'));
 const db=await source();try{
  appendRevision(db,null);appendRevision(db,null);appendRevision(db,Buffer.from([0xff,0,0xc3]),Buffer.from([0xfe,0]));appendRevision(db,'revisão\0x');
  const before=historical(db);db.exec('BEGIN');migration.up(db);migration.validateSchema(db);
  assert.deepEqual(historical(db),before);assert.equal(auditCampaignRevisionIdentities(db).rows,4);
  assert.equal(db.prepare('SELECT count(*) n FROM campaign_revision_identity WHERE id IS NULL').get().n,2);
  assert.equal(db.prepare('SELECT count(*) n FROM intake_revision_purpose').get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_temp_schema WHERE name='posta_revision_identity_bindings'").get().n,0);
  db.exec('ROLLBACK');assert.deepEqual(historical(db),before);assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='campaign_revision_identity'").get(),undefined);
  db.exec('BEGIN');migration.up(db);db.exec('COMMIT; BEGIN');appendRevision(db,null);appendRevision(db,'next');
  assert.equal(auditCampaignRevisionIdentities(db).rows,6);
  assert.throws(()=>db.prepare('INSERT OR REPLACE INTO campaign_revision_identity VALUES(?,?,?)').run('next','legacy\0tenant','legacy\0campaign'),/imutável/);
  assert.throws(()=>db.exec('DELETE FROM campaign_revision_identity'),/persistente/);
  db.exec('ROLLBACK');
 }finally{if(db.isTransaction)db.exec('ROLLBACK');db.close();}
});

test('0018 copies existing approval bindings unchanged and retains legacy membership and FK enforcement',async()=>{
 const db=await source();try{
  const seed=populateOperationalScheduleFixture(db,{contacts:3});
  const job=(id,index)=>db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,'tenant','campaign',?,?,'queued','ses','','','','',?,'old')").run(id,index?'c'+index:'c',index?`person${index}@example.invalid`:'person@example.invalid','token-'+id);
  job('old-job',0);db.prepare('INSERT INTO campaign_job_approvals VALUES(?,?,?,?)').run('old-job','tenant','campaign',seed.request.revision);
  const old=db.prepare('SELECT * FROM campaign_job_approvals').all(),triggers=db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='campaign_job_approvals' ORDER BY name").all();
  db.exec('BEGIN');migration.up(db);
  assert.deepEqual(db.prepare('SELECT * FROM campaign_job_approvals').all(),old);
  assert.deepEqual(db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='campaign_job_approvals' ORDER BY name").all(),triggers);
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined);
  assert.ok(db.prepare('PRAGMA foreign_key_list(campaign_job_approvals)').all().some(row=>row.from==='revision'&&row.table==='campaign_revision_identity'));
  job('new-job',1);db.prepare('INSERT INTO campaign_job_approvals VALUES(?,?,?,?)').run('new-job','tenant','campaign',seed.request.revision);
  job('bad-job',2);assert.throws(()=>db.prepare('INSERT INTO campaign_job_approvals VALUES(?,?,?,?)').run('bad-job','other','campaign',seed.request.revision));
  assert.equal(auditCampaignRevisionIdentities(db).rows,1);db.exec('ROLLBACK');
 }finally{if(db.isTransaction)db.exec('ROLLBACK');db.close();}
});

// These fixtures exercise SQL guard semantics only. Synthetic root strings do
// not issue a gateway receipt or authorize an operational materialization.
async function purposeFixture({compact=true}={}){
 const db=await source(),now=Date.now(),seed=populateOperationalScheduleFixture(db,{contacts:1,now});
 db.exec('BEGIN');if(compact)backfillCampaignRevisionCompactOffline(db,{now});migration.up(db);db.exec('COMMIT');
 const intent=operationalScheduleOperations.createRealScheduleIntent(operationalScheduleStore(db),{tenant:'tenant',actor:'actor',campaign:'campaign',...seed.request,now});
 return {db,seed,intent,now,close(){if(db.isTransaction)db.exec('ROLLBACK');db.close();}};
}
function addScope(f,{phase='initial',purpose='Cursos'}={}){
 const {db,seed,intent}=f,revision=seed.request.revision,compact=db.prepare('SELECT * FROM campaign_revision_compact WHERE revision=?').get(revision),stamp=new Date(f.now).toISOString();
 if(compact){
  db.prepare('INSERT INTO campaign_revision_validations VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('validation',revision,'tenant','campaign',compact.projection_sha256,'{}','a'.repeat(64),'b'.repeat(64),1,null,stamp);
  db.prepare('INSERT INTO campaign_revision_validation_pages VALUES(?,0,0,NULL,0,?)').run('validation',stamp);
  db.prepare('INSERT INTO campaign_revision_validation_pages VALUES(?,1,1,NULL,1,?)').run('validation',stamp);
  db.prepare('INSERT INTO campaign_revision_validation_tip VALUES(?,?,1)').run(revision,'validation');
  db.prepare('INSERT INTO campaign_revision_validation_active VALUES(?,?,1)').run(revision,'validation');
 }
 db.prepare('INSERT INTO campaign_schedule_stage_scope VALUES(1,?,?,?,?,?,?,?,?,?,?)').run(intent.id,'materialization','tenant','campaign',revision,phase,'a'.repeat(64),'{}','validation','1'.repeat(36));
 if(compact&&phase==='initial')db.prepare("INSERT INTO campaign_schedule_staging(intent_id,materialization_id,tenant,campaign,revision,authority_generation,actor,state,total,created_at,updated_at) VALUES(?,?,'tenant','campaign',?,'generation','actor','building',1,?,?)").run(intent.id,'materialization',revision,stamp,stamp);
 return ()=>db.prepare('INSERT INTO intake_revision_purpose VALUES(?,?,?,?)').run(revision,'tenant','campaign',purpose);
}
test('purpose compact branch requires valid B/active scope; missing B never falls back to valid legacy payload',async()=>{
 const f=await purposeFixture();try{
  f.db.exec('BEGIN');const write=addScope(f);assert.equal(write().changes,1);f.db.exec('ROLLBACK; BEGIN');
  const wrong=addScope(f,{purpose:'Other'});assert.throws(wrong,/Finalidade/);f.db.exec('ROLLBACK; BEGIN');
  const phase=addScope(f,{phase:'batch'});assert.throws(phase,/Finalidade/);f.db.exec('ROLLBACK; BEGIN');
  const invalidate=addScope(f);f.db.prepare("UPDATE campaign_approvals SET invalidated_at=?,invalidation_reason='revoked' WHERE revision=?").run(new Date(f.now).toISOString(),f.seed.request.revision);assert.throws(invalidate,/Finalidade/);f.db.exec('ROLLBACK');
 }finally{f.close();}
 const missing=await purposeFixture({compact:false});try{
  missing.db.exec('BEGIN');const write=addScope(missing);assert.throws(write,/Finalidade/);
  missing.db.exec('DELETE FROM campaign_schedule_stage_scope');assert.equal(write().changes,1);
  assert.equal(missing.db.prepare('SELECT count(*) n FROM campaign_revision_compact').get().n,0);
 }finally{missing.close();}
});

test('isolated SQL purpose branch uses B while the historical audit rejects a divergent payload',async()=>{
 const f=await purposeFixture();try{
  // Deliberately inconsistent, contained SQL-only fixture. No gateway, source
  // receipt, authority or capture is installed; this is not admissible state.
  const changeHistory=()=>{
   const guard=f.db.prepare("SELECT sql FROM sqlite_schema WHERE name='approval_revision_immutable'").get().sql;
   f.db.exec('DROP TRIGGER approval_revision_immutable');
   f.db.prepare("UPDATE campaign_revisions SET payload=json_set(payload,'$.window.purpose','HistoricalOther') WHERE id=?").run(f.seed.request.revision);
   f.db.exec(guard);
  };
  f.db.exec('BEGIN');changeHistory();const write=addScope(f);assert.equal(write().changes,1);
  assert.throws(()=>rebuildCampaignRevisionCompactProjection(f.db,{tenant:'tenant',campaign:'campaign',revision:f.seed.request.revision,now:f.now}));
  f.db.exec('ROLLBACK; BEGIN');changeHistory();
  assert.throws(()=>f.db.prepare('INSERT INTO intake_revision_purpose VALUES(?,?,?,?)').run(f.seed.request.revision,'tenant','campaign','Cursos'),/Finalidade/);
  assert.equal(f.db.prepare('INSERT INTO intake_revision_purpose VALUES(?,?,?,?)').run(f.seed.request.revision,'tenant','campaign','HistoricalOther').changes,1);
  f.db.exec('ROLLBACK');
 }finally{f.close();}
});

test('0018 rejects source drift before copying any identity',async()=>{
 const db=await source();try{
  db.exec("CREATE TRIGGER extra_revision_observer AFTER INSERT ON campaign_revisions BEGIN SELECT 1; END; BEGIN");
  assert.throws(()=>migration.up(db),/Schema incompatível/);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='campaign_revision_identity'").get(),undefined);
 }finally{if(db.isTransaction)db.exec('ROLLBACK');db.close();}
});

test('identity population participates in V2 capture, rollback, independent rebuild and reopen',async()=>{
 const db=await source();let gateway;try{
  appendRevision(db,null);appendRevision(db,null);db.exec('BEGIN');migration.up(db);
  const sourceOptions={db,installationId:'installation',storeId:'main',generationId:'old',epochId:'epoch',policyVersion:'policy',integrityKey:Buffer.alloc(32,8),maxRows:100000,maxBytes:100000000,assertFence:()=>true};
  const target={...sourceOptions,generationId:'generation'},built=prepareMainCheckpointV2Migration({source:sourceOptions,target,expectedSourceCommitment:computeMainCommitment(sourceOptions).commitment});
  gateway=openMainCheckpointV2Gateway({...target,expectedRoot:built.root});db.exec('COMMIT; BEGIN');
  beginMainCheckpointV2Mutation(gateway,built.root);appendRevision(db,'new-revision');
  const changed=finishMainCheckpointV2Mutation(gateway).commitment;
  assert.notEqual(changed,built.root);assert.equal(verifyMainCheckpointV2GatewayReadSet(gateway).commitment,changed);assert.equal(auditCampaignRevisionIdentities(db).rows,3);
  db.exec('ROLLBACK; BEGIN');assert.equal(computeMainCheckpointV2Gateway(gateway).commitment,built.root);assert.equal(auditCampaignRevisionIdentities(db).rows,2);
  closeMainCheckpointV2Gateway(gateway);gateway=openMainCheckpointV2Gateway({...target,expectedRoot:built.root});
  assert.equal(verifyMainCheckpointV2GatewayReadSet(gateway).commitment,built.root);db.exec('ROLLBACK');
 }finally{if(db.isTransaction)db.exec('ROLLBACK');if(gateway)closeMainCheckpointV2Gateway(gateway);db.close();}
});

test('0018 reaches publication with reviewed initial and unchanged publication fallback',async()=>{
 const f=await purposeFixture();let gateway;try{
  const {db}=f,before=historical(db),args={tenant:'tenant',intentId:f.intent.id,installationId:'installation',generationId:'generation',ownerEmail:'owner@example.invalid',now:Date.parse(f.seed.request.dueAt)+1,ready:true,sendEnabled:true,providerMode:'ses',appUrl:'https://posta.example.invalid',sender:'owner@example.invalid',remaining:10000};
  const sourceOptions={db,installationId:'installation',storeId:'main',generationId:'old',epochId:'epoch',policyVersion:'policy',integrityKey:Buffer.alloc(32,8),maxRows:100000,maxBytes:100000000,assertFence:()=>true},target={...sourceOptions,generationId:'generation'};
  db.exec('BEGIN');const built=prepareMainCheckpointV2Migration({source:sourceOptions,target,expectedSourceCommitment:computeMainCommitment(sourceOptions).commitment});
  gateway=openMainCheckpointV2Gateway({...target,expectedRoot:built.root});db.exec('COMMIT');let root=built.root;
  for(const step of ['compact-start','compact-page','compact-activate','initial','publish']){
   db.exec('BEGIN');verifyMainCheckpointV2GatewayReadSet(gateway);
   const proof={gateway,receipt:captureMainCheckpointV2ReadRoots(gateway,{expectedGlobalRoot:root})},plan=prepareScheduleMaterializationV2(db,args,proof);
   assert.equal(plan.step,step);if(['initial','publish'].includes(step))assert.equal(resolveScopedScheduleWriteStepV2(plan.decision,gateway),step==='initial'?'initial':null);
   beginMainCheckpointV2Mutation(gateway,root);assert.equal(applyScheduleMaterializationV2(db,plan.decision,proof).step,step);
   root=finishMainCheckpointV2Mutation(gateway).commitment;assert.equal(verifyMainCheckpointV2GatewayReadSet(gateway).commitment,root);db.exec('COMMIT');
  }
  assert.deepEqual(historical(db),before);assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_stage_scope').get().n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_publish_scope').get().n,0);
  db.exec('BEGIN');closeMainCheckpointV2Gateway(gateway);gateway=openMainCheckpointV2Gateway({...target,expectedRoot:root});assert.equal(auditCampaignRevisionIdentities(db).rows,1);db.exec('ROLLBACK');
 }finally{if(f.db.isTransaction)f.db.exec('ROLLBACK');if(gateway)closeMainCheckpointV2Gateway(gateway);f.close();}
});
