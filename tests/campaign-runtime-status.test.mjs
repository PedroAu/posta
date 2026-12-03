import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {loadMigrations} from '../server/migrations/runner.mjs';
import migration from '../server/migrations/0016-campaign-runtime-status.mjs';
import {createScheduleV2Fixture} from './helpers/schedule-materialization-v2-fixture.mjs';
import {effectiveCampaign,effectiveCampaignStatusSQL,saveCampaignRuntimeStatus,CAMPAIGN_RUNTIME_SQL} from '../server/campaign-runtime-status.mjs';
const atomic=(db,fn)=>{db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
const base=db=>JSON.parse(db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data);
const current=db=>effectiveCampaign(db,'tenant','campaign',base(db));
function publish(f){for(let i=0;i<8;i++){const step=f.step();if(step.step==='publish')return step;}assert.fail('publication did not complete');}

test('0016 preserves preexisting data and migrations, requires a transaction, and rolls back DDL',async()=>{
 const db=new DatabaseSync(':memory:');try{
  db.exec('PRAGMA recursive_triggers=ON');
  for(const item of (await loadMigrations()).filter(item=>item.id<'0016'))atomic(db,()=>item.up(db));
  db.exec("INSERT INTO tenants VALUES('tenant','Tenant',0,'{}'); INSERT INTO entities VALUES('legacy','tenant','campaigns','{\"status\":\"paused\",\"custom\":null}','created')");
  const before=db.prepare('SELECT * FROM entities').all();migration.preflight(db);assert.throws(()=>migration.up(db),/Transação/);
  db.exec('BEGIN');migration.up(db);migration.validateSchema(db);db.exec('ROLLBACK');
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='campaign_runtime_status'").get(),undefined);
  atomic(db,()=>migration.up(db));migration.validateSchema(db);assert.deepEqual(db.prepare('SELECT * FROM entities').all(),before);
  assert.deepEqual(effectiveCampaign(db,'tenant','legacy',JSON.parse(before[0].data)),{status:'paused',custom:null});
  assert.equal(db.prepare('SELECT count(*) n FROM campaign_runtime_status').get().n,0);
 }finally{db.close();}
});
test('compact publication preserves editorial bytes and exposes operational state only with its marker',()=>{
 const f=createScheduleV2Fixture(2,{compact:true,runtimeStatus:true});try{
  const original=f.db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data;
  assert.equal(publish(f).queued,2);
  assert.equal(f.db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data,original);
  assert.deepEqual(effectiveCampaign(f.db,'tenant','campaign',{...base(f.db),custom:null,untouched:'legacy',pauseReason:'legacy'}).custom,null);
  assert.equal(effectiveCampaign(f.db,'tenant','campaign',{...base(f.db),pauseReason:'legacy'}).pauseReason,'legacy');
  assert.equal(base(f.db).status,'draft');assert.equal(current(f.db).status,'queued');assert.equal(current(f.db).approvalRevision,f.intent.revision);
  assert.equal(f.db.prepare(`SELECT (${effectiveCampaignStatusSQL(f.db)}) status FROM entities c WHERE c.id='campaign'`).get().status,'queued');
  assert.equal(f.db.prepare('SELECT campaign_status FROM campaign_revision_compact_state').get().campaign_status,'queued');
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_stage_scope').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_publish_scope').get().n,0);
  const queued=current(f.db),initial=f.db.prepare(CAMPAIGN_RUNTIME_SQL.read).get('tenant','campaign');
  f.mutate(()=>assert.equal(saveCampaignRuntimeStatus(f.db,'tenant','campaign',queued,{...queued,status:'paused',pauseReason:null,queueRevision:1}),true));
  const paused=current(f.db);assert.equal(paused.pauseReason,null);assert.equal(paused.status,'paused');
  assert.equal(f.db.prepare(CAMPAIGN_RUNTIME_SQL.read).get('tenant','campaign').version,initial.version+1);
  f.mutate(()=>assert.equal(f.db.prepare(CAMPAIGN_RUNTIME_SQL.update).run('queued',null,'{}','stale','tenant','campaign',initial.revision,initial.materialization_id,initial.version).changes,0));
  assert.equal(current(f.db).status,'paused');
  f.mutate(()=>saveCampaignRuntimeStatus(f.db,'tenant','campaign',paused,{...paused,status:'queued',pauseReason:'',queueRevision:2}));
  assert.equal(current(f.db).queueRevision,2);assert.equal(f.db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data,original);
 }finally{f.close();}
});
test('sidecar rejects semantic editing, replacement, cross-tenant identity and a missing marker',()=>{
 for(const kind of ['semantic','replace','cross-tenant','marker']){
  const f=createScheduleV2Fixture(1,{compact:true,runtimeStatus:true});try{
   publish(f);const campaign=current(f.db);
   if(kind==='semantic')assert.throws(()=>f.mutate(()=>saveCampaignRuntimeStatus(f.db,'tenant','campaign',campaign,{...campaign,name:'Changed'})),/reconciliação/);
   if(kind==='replace')assert.throws(()=>f.mutate(()=>f.db.exec("INSERT OR REPLACE INTO entities SELECT * FROM entities WHERE id='campaign'")),/Duplique/);
   if(kind==='cross-tenant')assert.throws(()=>f.mutate(()=>f.db.exec("UPDATE campaign_runtime_status SET tenant='other',version=version+1")),/imutável/);
   if(kind==='marker'){
    // Isolated read facade suppresses the marker observation; no production
    // schema/capture is bypassed or changed by this negative reader test.
    const facade={prepare(sql){return sql===CAMPAIGN_RUNTIME_SQL.published?{get(){return undefined;}}:f.db.prepare(sql);}};
    assert.throws(()=>effectiveCampaign(facade,'tenant','campaign',base(f.db)),/reconciliação/);
   }
   assert.equal(current(f.db).name,campaign.name);assert.equal(current(f.db).status,'queued');
  }finally{f.close();}
 }
});
test('normal controllers, approval checks and worker consume effective campaign state',()=>{
 for(const path of ['server/db.mjs','server/campaign-approvals-engine.mjs','server/intake/operational-schedule-domain.mjs'])assert.match(readFileSync(path,'utf8'),/effectiveCampaign\(/,path);
 const app=readFileSync('server/app-core.mjs','utf8');assert.match(app,/effectiveCampaignStatusSQL\(db\)/);assert.doesNotMatch(app,/json_extract\(c\.data,'\$\.status'\)/);
 assert.match(readFileSync('server/campaign-runtime-status-schema.mjs','utf8'),/ELSE \(\$\{trigger/);
});

test('0016 second batch includes its private scope in the exact delta model',()=>{
 const f=createScheduleV2Fixture(129,{compact:true,runtimeStatus:true});try{
  const steps=[];for(let n=0;n<9;n++){const value=f.step();steps.push(value.step);if(value.step==='publish')break;}
  assert.deepEqual(steps,['compact-start','compact-page','compact-page','compact-activate','initial','batch','publish']);
  assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,129);
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_stage_scope').get().n,0);assert.equal(base(f.db).status,'draft');
 }finally{f.close();}
});

test('independent WAL reader never sees intermediate sidecar publication and rollback restores invisibility',()=>{
 for(const rollback of [false,true]){
  const directory=mkdtempSync(join(tmpdir(),'posta-runtime-wal-'));
  const f=createScheduleV2Fixture(1,{compact:true,runtimeStatus:true,path:join(directory,'main.sqlite')});
  let observer;const original=f.db.prepare.bind(f.db);
  try{
   for(const step of ['compact-start','compact-page','compact-activate','initial'])assert.equal(f.step().step,step);
   observer=new DatabaseSync(join(directory,'main.sqlite'),{readOnly:true});
   let checked=false;
   f.db.prepare=sql=>{
    const statement=original(sql);
    if(sql===CAMPAIGN_RUNTIME_SQL.insert)return {run(...args){const value=statement.run(...args);checked=true;
     assert.equal(observer.prepare('SELECT count(*) n FROM campaign_runtime_status').get().n,0);
     assert.equal(observer.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
     assert.equal(current(observer).status,'draft');return value;
    }};
    if(rollback&&sql==='INSERT INTO campaign_schedule_materializations VALUES(?,?,?,?,?,?,?)')return {run(...args){statement.run(...args);throw new Error('fixture rollback after marker');}};
    return statement;
   };
   if(rollback)assert.throws(()=>f.step(),/fixture rollback/);else assert.equal(f.step().step,'publish');
   assert.equal(checked,true);assert.equal(observer.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,rollback?0:1);
   assert.equal(current(observer).status,rollback?'draft':'queued');
   assert.equal(observer.prepare('SELECT count(*) n FROM campaign_runtime_status').get().n,rollback?0:1);
  }finally{f.db.prepare=original;observer?.close();f.close();rmSync(directory,{recursive:true,force:true});}
 }
});

test('a forged stage scope cannot substitute another intent or compact validation',()=>{
 const f=createScheduleV2Fixture(1,{compact:true,runtimeStatus:true});try{
  for(const step of ['compact-start','compact-page','compact-activate'])assert.equal(f.step().step,step);
  const active=f.db.prepare('SELECT validation_id FROM campaign_revision_validation_active').get();
  assert.throws(()=>f.mutate(()=>{
   f.db.prepare('INSERT INTO campaign_schedule_stage_scope VALUES(1,?,?,?,?,?,?,?,?,?,?)').run(f.intent.id,'wrong-materialization','tenant','campaign',f.intent.revision,'initial','a'.repeat(64),'{}',active.validation_id,'11111111-1111-4111-8111-111111111111');
   f.db.prepare("INSERT INTO campaign_schedule_staging(intent_id,materialization_id,tenant,campaign,revision,authority_generation,actor,state,total,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'building',?,?,?)").run(f.intent.id,'materialization','tenant','campaign',f.intent.revision,'generation','actor',1,new Date().toISOString(),new Date().toISOString());
  }),/Preparação indisponível/);
  assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n,0);assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_stage_scope').get().n,0);
 }finally{f.close();}
});
