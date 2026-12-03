import test from 'node:test';
import assert from 'node:assert/strict';
import {createScheduleV2Fixture} from './helpers/schedule-materialization-v2-fixture.mjs';
import {computeMainCheckpointV2Gateway,captureMainCheckpointV2ReadRoots,beginMainCheckpointV2Mutation,finishMainCheckpointV2Mutation,verifyMainCheckpointV2GatewayReadSet,pageMainCheckpointV2ReadSet} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {prepareScheduleMaterializationV2,inspectStageBatchWriteSetV2,applyScheduleMaterializationV2} from '../server/intake/schedule-materialization-v2.mjs';
import {assertCompactCapturedChangesV2} from '../server/intake/compact-revision-validation.mjs';
import {decodeMainCaptureImageV2} from '../server/intake/main-checkpoint-v2-capture-codec.mjs';
const text=value=>({type:'text',value:Buffer.from(value)});

test('batch private identities survive prepare/apply and normal trigger events match the independent counter model',()=>{
 const f=createScheduleV2Fixture(130,{compact:true});const prepare=f.db.prepare.bind(f.db);let recording=false;const observed=[];
 try{
  for(const step of ['compact-start','compact-page','compact-page','compact-activate','initial'])assert.equal(f.step().step,step);
  const sizes=new Map(prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(({name})=>[name,prepare(`PRAGMA table_xinfo("${name}")`).all().length]));
  // Observe only the ordinary consume stream. No ledger/capture writes or
  // function overrides are made; secret row bytes are never printed.
  f.db.prepare=sql=>{
   const statement=prepare(sql);
   if(!recording||sql!=='SELECT * FROM posta_main_v2_changes ORDER BY seq')return statement;
   return {iterate:function*(){for(const row of statement.iterate()){observed.push({table:row.table_name,kind:row.kind,row:decodeMainCaptureImageV2(row.row_image,sizes.get(row.table_name),100000000)});yield row;}}};
  };
  f.db.exec('BEGIN');const root=computeMainCheckpointV2Gateway(f.gateway).commitment,proof={gateway:f.gateway,receipt:captureMainCheckpointV2ReadRoots(f.gateway,{expectedGlobalRoot:root})};
  const plan=prepareScheduleMaterializationV2(f.db,f.args,proof);assert.equal(plan.step,'batch');assert.deepEqual(Object.keys(plan.decision),[]);
  const expected=inspectStageBatchWriteSetV2(f.db,plan.decision,proof);assert.equal(expected.complete,false);assert.equal(expected.changes.length,40);
  recording=true;beginMainCheckpointV2Mutation(f.gateway,root);
  const result=applyScheduleMaterializationV2(f.db,plan.decision,proof),next=finishMainCheckpointV2Mutation(f.gateway).commitment;
  recording=false;assert.equal(result.count,130);assert.equal(assertCompactCapturedChangesV2(observed,expected.changes),true);
  assert.equal(verifyMainCheckpointV2GatewayReadSet(f.gateway).commitment,next);
  assert.throws(()=>applyScheduleMaterializationV2(f.db,plan.decision,proof));
  f.db.exec('COMMIT');
  assert.equal(prepare('SELECT fully_bound FROM campaign_queue_intent_counts').get().fully_bound,130);
  assert.equal(prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses,0);
  assert.equal(prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
 }finally{f.db.prepare=prepare;if(f.db.isTransaction)f.db.exec('ROLLBACK');f.close();}
});

test('new equality indexes prove job token, cross-tenant unique key and both bindings with complete cardinality',()=>{
 const f=createScheduleV2Fixture(1,{compact:true});
 try{
  for(let index=0;index<4;index++)f.step();
  f.db.exec('BEGIN');const root=computeMainCheckpointV2Gateway(f.gateway).commitment,job=f.db.prepare('SELECT * FROM jobs').get();
  for(const [indexId,cells]of [['read_jobs_token_v1',[text(job.token)]],['read_jobs_identity_v1',[text(job.campaign),text(job.contact),text(job.mode)]],['read_job_consent_v1',[text(job.id)]],['read_job_approval_v1',[text(job.id)]]]){
   const page=pageMainCheckpointV2ReadSet(f.gateway,{expectedGlobalRoot:root,indexId,cells,limit:2});assert.equal(page.complete,true);assert.equal(page.cardinality,1);
  }
  const absent=pageMainCheckpointV2ReadSet(f.gateway,{expectedGlobalRoot:root,indexId:'read_jobs_token_v1',cells:[text('unissued-token')],limit:2});assert.equal(absent.complete,true);assert.equal(absent.cardinality,0);
 }finally{if(f.db.isTransaction)f.db.exec('ROLLBACK');f.close();}
});
