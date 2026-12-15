import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {loadMigrations} from '../server/migrations/runner.mjs';
import {compileStageBatchSchema} from '../scripts/compile-stage-batch-schema.mjs';
import {supportsStageBatchWriteSchemaV2} from '../server/intake/stage-batch-write-schema-v2.mjs';
import {createScheduleV2Fixture} from './helpers/schedule-materialization-v2-fixture.mjs';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './helpers/operational-main-v3-fixture.mjs';
import {executeOperationalScheduleTick} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {runOperationalCoordinatorRecovery} from '../server/intake/operational-coordinator-recovery.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../server/intake/operational-provider-diagnostics-channel.mjs';
const saved=Object.fromEntries(['NODE_ENV','POSTA_TEST_SLICE','AWS_LAMBDA_FUNCTION_NAME'].map(name=>[name,process.env[name]]));
test.after(()=>{for(const [name,value]of Object.entries(saved)){if(value===undefined)delete process.env[name];else process.env[name]=value;}});
test('batch schema pin is reproduced by production migrations and refuses the partial legacy fixture',async()=>{
 assert.equal(await compileStageBatchSchema(),readFileSync(new URL('../server/intake/stage-batch-schema-compiled.mjs',import.meta.url),'utf8'));
 const db=new DatabaseSync(':memory:');try{
  db.exec('PRAGMA recursive_triggers=ON; BEGIN');for(const migration of (await loadMigrations()).filter(row=>row.id<='0016'))migration.up(db);
  assert.equal(supportsStageBatchWriteSchemaV2(db),true);
  db.exec('CREATE TRIGGER unreviewed_job_observer AFTER INSERT ON jobs BEGIN SELECT 1; END');
  assert.equal(supportsStageBatchWriteSchemaV2(db),false);db.exec('ROLLBACK');
 }finally{db.close();}
 const f=createScheduleV2Fixture(1,{compact:true,runtimeStatus:true});try{assert.equal(supportsStageBatchWriteSchemaV2(f.db),false);}finally{f.close();}
});
test('full 0016 batch reproof, fixed writes, uncertain confirmation and recovery preserve one set of jobs',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,contacts:129});
 let context,session,diagnostics,recovery;const prepare=DatabaseSync.prototype.prepare;let audits=0;const reads=[];
 const reserves=()=>f.calls.filter(x=>x==='reserve').length;
 try{
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
  const tick=()=>executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config);
  const expectStep=async(step)=>{
   let result;
   try{result=await tick();}
   catch(cause){throw new Error(`0016 scheduler failed during ${step}`,{cause});}
   assert.equal(result.value?.step,step,`0016 scheduler result: ${result.state}`);
  };
  for(const step of ['compact-start','compact-page','compact-page','compact-activate','initial'])await expectStep(step);
  const before=reserves();
  DatabaseSync.prototype.prepare=function(sql){if(sql==='PRAGMA main.integrity_check(1)')audits++;if(sql.includes('FROM main."campaign_revisions" WHERE'))reads.push(reserves());return prepare.call(this,sql);};
  const beforeBatch=f.calls.length;
  f.holdConfirm();await assert.rejects(tick());DatabaseSync.prototype.prepare=prepare;
  assert.deepEqual(f.calls.slice(beforeBatch),['observeHead','reserve','observe','confirm','observe']);
  assert.equal(audits,0);assert.ok(reads.includes(before));assert.ok(reads.includes(before+1));
  assert.equal(reserves(),6);await assert.rejects(tick());assert.equal(reserves(),6);
  context=await f.load();assert.equal(context.status().recoveryRequired,true);recovery=createMainV3Supervisor(context,'recovery');f.releaseConfirm();
  assert.equal((await runOperationalCoordinatorRecovery(context,recovery)).reconciled,true);assert.equal(reserves(),6);
  context=await f.load();assert.equal(context.status().recoveryRequired,false);
  closeOperationalSupervisorSession(session);closeProviderDiagnosticsChannel(diagnostics.channel);session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
  DatabaseSync.prototype.prepare=function(sql){if(sql==='PRAGMA main.integrity_check(1)')audits++;return prepare.call(this,sql);};
  await expectStep('publish');DatabaseSync.prototype.prepare=prepare;assert.equal(audits,0);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{
   assert.equal(supportsStageBatchWriteSchemaV2(db),true);
   for(const table of ['jobs','campaign_schedule_staged_jobs','campaign_job_approvals','intake_job_consent','posta_visible_jobs'])assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,129);
   assert.equal(db.prepare('SELECT count(DISTINCT token) n FROM jobs').get().n,129);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_stage_scope').get().n,0);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,7);
   assert.equal(db.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses,129);
  }finally{db.close();}
 }finally{DatabaseSync.prototype.prepare=prepare;if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);if(session)closeOperationalSupervisorSession(session);if(recovery)closeOperationalSupervisorSession(recovery);context?.close();await f.close();}
});
