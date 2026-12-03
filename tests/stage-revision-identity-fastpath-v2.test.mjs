import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {loadMigrations} from '../server/migrations/runner.mjs';
import {supportsStageRevisionIdentitySchemaV2} from '../server/intake/stage-revision-identity-schema-v2.mjs';
import {supportsStageInitialSchemaV2} from '../server/intake/stage-initial-schema-v2.mjs';
import {supportsStageBatchWriteSchemaV2} from '../server/intake/stage-batch-write-schema-v2.mjs';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './helpers/operational-main-v3-fixture.mjs';
import {executeOperationalScheduleTick} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {runOperationalCoordinatorRecovery} from '../server/intake/operational-coordinator-recovery.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../server/intake/operational-provider-diagnostics-channel.mjs';
const saved=Object.fromEntries(['NODE_ENV','POSTA_TEST_SLICE','AWS_LAMBDA_FUNCTION_NAME'].map(name=>[name,process.env[name]]));
test.after(()=>{for(const [name,value]of Object.entries(saved)){if(value===undefined)delete process.env[name];else process.env[name]=value;}});
const fixtureOptions={staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,revisionIdentity:true};

test('0018 profile pins the complete business catalogue and preserves independently reviewed old profiles',async()=>{
 const db=new DatabaseSync(':memory:');try{
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; BEGIN');
  for(const migration of(await loadMigrations()).filter(row=>row.id<='0018')){
   migration.up(db);
   if(migration.id==='0016'){assert.equal(supportsStageInitialSchemaV2(db),true);assert.equal(supportsStageBatchWriteSchemaV2(db),true);}
   if(migration.id==='0017'){assert.equal(supportsStageInitialSchemaV2(db),true);assert.equal(supportsStageBatchWriteSchemaV2(db),false);}
  }
  assert.equal(supportsStageRevisionIdentitySchemaV2(db),true);assert.equal(supportsStageInitialSchemaV2(db),true);assert.equal(supportsStageBatchWriteSchemaV2(db),true);
  db.exec('SAVEPOINT drift; CREATE TRIGGER extra_parent_observer AFTER INSERT ON campaign_job_approvals BEGIN SELECT payload FROM campaign_revisions WHERE id=NEW.revision; END');
  assert.equal(supportsStageRevisionIdentitySchemaV2(db),false);assert.equal(supportsStageInitialSchemaV2(db),false);assert.equal(supportsStageBatchWriteSchemaV2(db),false);db.exec('ROLLBACK TO drift; RELEASE drift');
  db.exec('CREATE TABLE unknown_table(id TEXT)');assert.equal(supportsStageRevisionIdentitySchemaV2(db),false);
 }finally{db.close();}
});

test('0018 initial reads A before and after reserve without issuing a historical row query or full audit',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({...fixtureOptions,contacts:3});let context,session,diagnostics;
 const prepare=DatabaseSync.prototype.prepare,reads=[];let audits=0;
 try{
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
  const tick=()=>executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config);
  for(const step of ['compact-start','compact-page','compact-activate'])assert.equal((await tick()).value.step,step);
  DatabaseSync.prototype.prepare=function(sql){if(sql==='PRAGMA main.integrity_check(1)')audits++;if(sql.includes('FROM main."campaign_revision_identity" WHERE'))reads.push(f.calls.filter(x=>x==='reserve').length);assert.ok(!sql.includes('FROM main."campaign_revisions" WHERE'),'historical row must not be queried by initial0018');return prepare.call(this,sql);};
  const result=await tick();DatabaseSync.prototype.prepare=prepare;
  assert.equal(result.value.step,'initial');assert.equal(result.value.count,3);assert.equal(audits,0);assert.ok(reads.includes(3));assert.ok(reads.includes(4));
  assert.equal((await tick()).value.step,'publish');context.close();context=await f.load();assert.equal(context.status().recoveryRequired,false);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,3);assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_auto_attempts').get().n,1);}finally{db.close();}
 }finally{DatabaseSync.prototype.prepare=prepare;if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});

test('0018 lost initial confirmation requires recovery and leaves exactly one invisible batch',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({...fixtureOptions,contacts:3});let context,session,diagnostics,recovery;
 try{
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
  const tick=()=>executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config);
  for(let index=0;index<3;index++)await tick();f.holdConfirm();await assert.rejects(tick());await assert.rejects(tick());assert.equal(f.calls.filter(x=>x==='reserve').length,4);
  context=await f.load();assert.equal(context.status().recoveryRequired,true);recovery=createMainV3Supervisor(context,'recovery');f.releaseConfirm();
  assert.equal((await runOperationalCoordinatorRecovery(context,recovery)).reconciled,true);context=await f.load();assert.equal(context.status().recoveryRequired,false);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{
   assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,3);assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_auto_attempts').get().n,1);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);assert.equal(db.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses,0);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_stage_scope').get().n,0);
  }finally{db.close();}
 }finally{if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);if(session)closeOperationalSupervisorSession(session);if(recovery)closeOperationalSupervisorSession(recovery);context?.close();await f.close();}
});

test('0018 supervisor revocation during A reproof after reserve prevents all initial writes',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({...fixtureOptions,contacts:1});let context,session,diagnostics,revoked=false;const prepare=DatabaseSync.prototype.prepare;
 try{
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
  const tick=()=>executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config);for(let index=0;index<3;index++)await tick();
  DatabaseSync.prototype.prepare=function(sql){if(!revoked&&f.calls.filter(x=>x==='reserve').length===4&&sql.includes('FROM main."campaign_revision_identity" WHERE')){revoked=true;closeOperationalSupervisorSession(session);}return prepare.call(this,sql);};
  await assert.rejects(tick());DatabaseSync.prototype.prepare=prepare;assert.equal(revoked,true);await assert.rejects(tick());assert.equal(f.calls.filter(x=>x==='reserve').length,4);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{for(const table of ['jobs','campaign_schedule_staging','campaign_schedule_auto_attempts','campaign_schedule_stage_scope'])assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0);}finally{db.close();}
 }finally{DatabaseSync.prototype.prepare=prepare;if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});
