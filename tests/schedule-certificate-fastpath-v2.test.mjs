import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './helpers/operational-main-v3-fixture.mjs';
import {executeOperationalScheduleTick,executeOperationalMainOperation} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../server/intake/operational-provider-diagnostics-channel.mjs';
import {createScheduleV2Fixture} from './helpers/schedule-materialization-v2-fixture.mjs';
import {assertCompactCapturedChangesV2} from '../server/intake/compact-revision-validation.mjs';
import {stageScheduleBatch} from '../server/campaign-schedule-staging.mjs';
import {captureMainCheckpointV2ReadRoots,computeMainCheckpointV2Gateway,beginMainCheckpointV2Mutation,finishMainCheckpointV2Mutation,verifyMainCheckpointV2GatewayReadSet} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {prepareScheduleMaterializationV2,inspectScopedScheduleWriteSetV2,applyScheduleMaterializationV2} from '../server/intake/schedule-materialization-v2.mjs';
const environment={NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE,AWS_LAMBDA_FUNCTION_NAME:process.env.AWS_LAMBDA_FUNCTION_NAME};
test.after(()=>{for(const [key,value]of Object.entries(environment)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});

test('supervised recertify/revalidate use exact certificate proofs while consent and publication retain full audit',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({staging:true,compact:true});let context,session,channel;const prepare=DatabaseSync.prototype.prepare;let audits=0;
 try{
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);const diagnostics=createMainV3Diagnostics(context);channel=diagnostics.channel;
  for(const step of ['compact-start','compact-page','compact-activate','initial'])assert.equal((await executeOperationalScheduleTick(context,session,channel,diagnostics.config)).value.step,step);
  DatabaseSync.prototype.prepare=function(sql){if(sql==='PRAGMA main.integrity_check(1)')audits++;return prepare.call(this,sql);};
  closeOperationalSupervisorSession(session);session=createMainV3Supervisor(context,'normal',false);
  assert.equal((await executeOperationalMainOperation(context,session,'consent-grant',{contact:'c',purpose:'another-purpose',actor:'actor',evidence:'synthetic unrelated purpose'})).confirmed,true);assert.ok(audits>=4);
  closeOperationalSupervisorSession(session);session=createMainV3Supervisor(context,'normal',true);
  for(const step of ['compact-start','compact-page','compact-activate','recertify','revalidate']){
   const before=audits;assert.equal((await executeOperationalScheduleTick(context,session,channel,diagnostics.config)).value.step,step);assert.equal(audits-before,0);
  }
  const before=audits;assert.equal((await executeOperationalScheduleTick(context,session,channel,diagnostics.config)).value.step,'publish');assert.ok(audits-before>=4);
  context.close();context=await f.load();assert.equal(context.status().headPosition,'11');
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,3);assert.equal(db.prepare('SELECT round FROM campaign_schedule_validations').get().round,1);}finally{db.close();}
 }finally{DatabaseSync.prototype.prepare=prepare;if(channel)closeProviderDiagnosticsChannel(channel);if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});

test('certify proves the globally absent certificate for an existing stage and rebuild agrees after insertion',()=>{
 const f=createScheduleV2Fixture(2,{compact:true});
 try{
  for(let index=0;index<3;index++)f.step();
  f.mutate(()=>stageScheduleBatch(f.db,{...f.args,expectedCursor:null,expectedCount:0}));
  f.db.exec('BEGIN');const root=computeMainCheckpointV2Gateway(f.gateway).commitment,proof={gateway:f.gateway,receipt:captureMainCheckpointV2ReadRoots(f.gateway,{expectedGlobalRoot:root})};
  const plan=prepareScheduleMaterializationV2(f.db,f.args,proof);assert.equal(plan.step,'certify');
  const readset=inspectScopedScheduleWriteSetV2(f.db,plan.decision,proof);assert.equal(readset.step,'certify');assert.equal(readset.changes.length,1);
  assert.throws(()=>inspectScopedScheduleWriteSetV2(f.db,{},proof));
  assert.throws(()=>assertCompactCapturedChangesV2([],readset.changes));
  assert.throws(()=>assertCompactCapturedChangesV2([...readset.changes,...readset.changes],readset.changes));
  assert.throws(()=>assertCompactCapturedChangesV2([{...readset.changes[0],kind:'delete'}],readset.changes));
  beginMainCheckpointV2Mutation(f.gateway,root);assert.equal(applyScheduleMaterializationV2(f.db,plan.decision,proof).step,'certify');
  assert.throws(()=>applyScheduleMaterializationV2(f.db,plan.decision,proof));
  const next=finishMainCheckpointV2Mutation(f.gateway).commitment;assert.equal(verifyMainCheckpointV2GatewayReadSet(f.gateway).commitment,next);f.db.exec('COMMIT');
  assert.equal(f.db.prepare('SELECT state FROM campaign_schedule_validations').get().state,'validating');
 }finally{if(f.db.isTransaction)f.db.exec('ROLLBACK');f.close();}
});
