import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {loadMigrations} from '../server/migrations/runner.mjs';
import {compileStageInitialSchema} from '../scripts/compile-stage-initial-schema.mjs';
import {supportsStageInitialSchemaV2} from '../server/intake/stage-initial-schema-v2.mjs';
import {createScheduleV2Fixture} from './helpers/schedule-materialization-v2-fixture.mjs';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './helpers/operational-main-v3-fixture.mjs';
import {executeOperationalScheduleTick} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {runOperationalCoordinatorRecovery} from '../server/intake/operational-coordinator-recovery.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../server/intake/operational-provider-diagnostics-channel.mjs';
const saved=Object.fromEntries(['NODE_ENV','POSTA_TEST_SLICE','AWS_LAMBDA_FUNCTION_NAME'].map(name=>[name,process.env[name]]));
test.after(()=>{for(const [name,value]of Object.entries(saved)){if(value===undefined)delete process.env[name];else process.env[name]=value;}});
test('initial pins exact 0016 and 0017, rejecting extra writers and partial historical fixtures',async()=>{
 assert.equal(await compileStageInitialSchema(),readFileSync(new URL('../server/intake/stage-initial-schema-compiled.mjs',import.meta.url),'utf8'));
 const db=new DatabaseSync(':memory:');try{
  db.exec('PRAGMA recursive_triggers=ON; BEGIN');
  for(const migration of (await loadMigrations()).filter(row=>row.id<='0017')){migration.up(db);if(['0016','0017'].includes(migration.id))assert.equal(supportsStageInitialSchemaV2(db),true);}
  db.exec('CREATE TRIGGER extra_initial_observer AFTER INSERT ON intake_revision_purpose BEGIN SELECT 1; END');
  assert.equal(supportsStageInitialSchemaV2(db),false);db.exec('ROLLBACK');
 }finally{db.close();}
 const f=createScheduleV2Fixture(1,{compact:true,runtimeStatus:true});try{assert.equal(supportsStageInitialSchemaV2(f.db),false);}finally{f.close();}
});
for(const queueControls of [false,true])test(`initial ${queueControls?'0017':'0016'} proves parent before and after reserve without a full audit`,{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls,contacts:3});
 let context,session,diagnostics;const prepare=DatabaseSync.prototype.prepare;let audits=0;const reads=[];
 const reserves=()=>f.calls.filter(x=>x==='reserve').length;
 try{
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
  const tick=()=>executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config);
  for(const step of ['compact-start','compact-page','compact-activate'])assert.equal((await tick()).value.step,step);
  DatabaseSync.prototype.prepare=function(sql){if(sql==='PRAGMA main.integrity_check(1)')audits++;if(sql.includes('FROM main."campaign_revisions" WHERE'))reads.push(reserves());return prepare.call(this,sql);};
  const result=await tick();DatabaseSync.prototype.prepare=prepare;
  assert.equal(result.value.step,'initial');assert.equal(result.value.count,3);assert.equal(audits,0);assert.ok(reads.includes(3));assert.ok(reads.includes(4));
  assert.equal((await tick()).value.step,'publish');assert.equal(reserves(),5);await tick();assert.equal(reserves(),5);
  context.close();context=await f.load();assert.equal(context.status().recoveryRequired,false);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{
   for(const table of ['jobs','intake_job_consent','campaign_job_approvals','campaign_schedule_staged_jobs','posta_visible_jobs'])assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,3);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_auto_attempts').get().n,1);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_stage_scope').get().n,0);
   assert.equal(db.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses,3);
  }finally{db.close();}
 }finally{DatabaseSync.prototype.prepare=prepare;if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});
test('lost initial confirmation reconciles staged rows once and preserves invisible quota',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,contacts:3});
 let context,session,diagnostics,recovery;
 try{
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
  const tick=()=>executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config);
  for(let index=0;index<3;index++)await tick();f.holdConfirm();await assert.rejects(tick());await assert.rejects(tick());
  assert.equal(f.calls.filter(x=>x==='reserve').length,4);
  context=await f.load();assert.equal(context.status().recoveryRequired,true);recovery=createMainV3Supervisor(context,'recovery');f.releaseConfirm();
  assert.equal((await runOperationalCoordinatorRecovery(context,recovery)).reconciled,true);context=await f.load();assert.equal(context.status().recoveryRequired,false);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{
   assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,3);assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_auto_attempts').get().n,1);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);assert.equal(db.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses,0);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_stage_scope').get().n,0);assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,4);
  }finally{db.close();}
 }finally{if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);if(session)closeOperationalSupervisorSession(session);if(recovery)closeOperationalSupervisorSession(recovery);context?.close();await f.close();}
});
test('revoked supervisor during initial reproof after reservation prevents all initial writes',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,contacts:3});
 let context,session,diagnostics;const prepare=DatabaseSync.prototype.prepare;let revoked=false;
 try{
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
  const tick=()=>executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config);
  for(let index=0;index<3;index++)await tick();
  DatabaseSync.prototype.prepare=function(sql){if(!revoked&&f.calls.filter(x=>x==='reserve').length===4&&sql.includes('FROM main."campaign_revisions" WHERE')){revoked=true;closeOperationalSupervisorSession(session);}return prepare.call(this,sql);};
  await assert.rejects(tick());DatabaseSync.prototype.prepare=prepare;
  assert.equal(revoked,true);assert.equal(f.calls.filter(x=>x==='reserve').length,4);await assert.rejects(tick());assert.equal(f.calls.filter(x=>x==='reserve').length,4);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{
   for(const table of ['jobs','campaign_schedule_staging','campaign_schedule_auto_attempts','campaign_schedule_stage_scope'])assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,3);
  }finally{db.close();}
 }finally{DatabaseSync.prototype.prepare=prepare;if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});
