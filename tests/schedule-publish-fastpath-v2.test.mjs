import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {compileSchedulePublishSchema} from '../scripts/compile-schedule-publish-schema.mjs';
import {loadMigrations} from '../server/migrations/runner.mjs';
import {supportsSchedulePublishSchemaV2} from '../server/intake/schedule-publish-schema-v2.mjs';
import {createScheduleV2Fixture} from './helpers/schedule-materialization-v2-fixture.mjs';
import {computeMainCheckpointV2Gateway,proveMainCheckpointV2RevisionTail} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './helpers/operational-main-v3-fixture.mjs';
import {executeOperationalScheduleTick} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {runOperationalCoordinatorRecovery} from '../server/intake/operational-coordinator-recovery.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../server/intake/operational-provider-diagnostics-channel.mjs';
const saved=Object.fromEntries(['NODE_ENV','POSTA_TEST_SLICE','AWS_LAMBDA_FUNCTION_NAME'].map(name=>[name,process.env[name]]));
test.after(()=>{for(const [name,value]of Object.entries(saved)){if(value===undefined)delete process.env[name];else process.env[name]=value;}});
test('publication pin is compiled from the real schema; terminal member proof rejects absent or nonterminal keys',async()=>{
 assert.equal(await compileSchedulePublishSchema(),readFileSync(new URL('../server/intake/schedule-publish-schema-compiled.mjs',import.meta.url),'utf8'));
 const schema=new DatabaseSync(':memory:');try{
  schema.exec('PRAGMA recursive_triggers=ON; BEGIN');for(const migration of (await loadMigrations()).filter(row=>row.id<='0016'))migration.up(schema);
  assert.equal(supportsSchedulePublishSchemaV2(schema),true);
  schema.exec('CREATE TRIGGER extra_publication_observer AFTER INSERT ON campaign_runtime_status BEGIN SELECT 1; END');
  assert.equal(supportsSchedulePublishSchemaV2(schema),false);schema.exec('ROLLBACK');
 }finally{schema.close();}
 const f=createScheduleV2Fixture(3,{compact:true,runtimeStatus:true});try{
  assert.equal(supportsSchedulePublishSchemaV2(f.db),false);
  f.db.exec('BEGIN');const expectedGlobalRoot=computeMainCheckpointV2Gateway(f.gateway).commitment,revision=f.db.prepare('SELECT revision FROM campaign_schedule_intents').get().revision;
  const prove=contact=>proveMainCheckpointV2RevisionTail(f.gateway,{expectedGlobalRoot,tenant:'tenant',revision,contact});
  assert.equal(prove('c2'),true);assert.throws(()=>prove('c'));assert.throws(()=>prove('missing'));f.db.exec('ROLLBACK');
 }finally{if(f.db.isTransaction)f.db.exec('ROLLBACK');f.close();}
});
test('reviewed publication proves after reserve and recovers one marker without a global scan',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,contacts:3});
 let context,session,diagnostics,recovery;const prepare=DatabaseSync.prototype.prepare;let audits=0;const reads=[];
 const reserves=()=>f.calls.filter(x=>x==='reserve').length;
 try{
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
  const tick=()=>executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config);
  for(const step of ['compact-start','compact-page','compact-activate','initial'])assert.equal((await tick()).value.step,step);
  DatabaseSync.prototype.prepare=function(sql){if(sql==='PRAGMA main.integrity_check(1)')audits++;if(sql.includes('FROM main."campaign_revision_compact_state" WHERE'))reads.push(reserves());return prepare.call(this,sql);};
  f.holdConfirm();await assert.rejects(tick());DatabaseSync.prototype.prepare=prepare;
  assert.equal(audits,0);assert.ok(reads.includes(4));assert.ok(reads.includes(5));assert.equal(reserves(),5);
  await assert.rejects(tick());assert.equal(reserves(),5);
  context=await f.load();assert.equal(context.status().recoveryRequired,true);recovery=createMainV3Supervisor(context,'recovery');f.releaseConfirm();
  assert.equal((await runOperationalCoordinatorRecovery(context,recovery)).reconciled,true);assert.equal(reserves(),5);
  context=await f.load();assert.equal(context.status().recoveryRequired,false);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{
   for(const table of ['campaign_runtime_status','campaign_schedule_materializations'])assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,1);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_publish_scope').get().n,0);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,3);
   assert.equal(db.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses,3);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,5);
  }finally{db.close();}
 }finally{DatabaseSync.prototype.prepare=prepare;if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);if(session)closeOperationalSupervisorSession(session);if(recovery)closeOperationalSupervisorSession(recovery);context?.close();await f.close();}
});

test('normal publication consumes the confirmed result under its original publication scope',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,contacts:3});
 let context,session,diagnostics;const prepare=DatabaseSync.prototype.prepare;let audits=0;
 try{
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
  const tick=()=>executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config);
  for(const step of ['compact-start','compact-page','compact-activate','initial'])assert.equal((await tick()).value.step,step);
  DatabaseSync.prototype.prepare=function(sql){if(sql==='PRAGMA main.integrity_check(1)')audits++;return prepare.call(this,sql);};
  const result=await tick();DatabaseSync.prototype.prepare=prepare;
  assert.equal(result.state,'schedule-publish');assert.equal(result.value.step,'publish');assert.equal(result.value.queued,3);assert.equal(audits,0);
  const reserves=f.calls.filter(x=>x==='reserve').length;await tick();assert.equal(f.calls.filter(x=>x==='reserve').length,reserves);
  context.close();context=await f.load();assert.equal(context.status().recoveryRequired,false);
 }finally{DatabaseSync.prototype.prepare=prepare;if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});
