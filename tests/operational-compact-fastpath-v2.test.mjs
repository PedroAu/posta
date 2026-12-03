import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './helpers/operational-main-v3-fixture.mjs';
import {executeOperationalScheduleTick} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../server/intake/operational-provider-diagnostics-channel.mjs';
import {createScheduleV2Fixture} from './helpers/schedule-materialization-v2-fixture.mjs';
import {proveMainCompactWriteReadSet,consumeMainCompactReadProof,beginMainCompactMutation,finishMainCompactMutation,consumeMainCompactConclusion} from '../server/intake/main-checkpoint-v2-gateway.mjs';
const originalEnv={NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE,AWS_LAMBDA_FUNCTION_NAME:process.env.AWS_LAMBDA_FUNCTION_NAME};
test.after(()=>{for(const [key,value]of Object.entries(originalEnv)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});

test('only the supervised compact trio avoids physical rebuild; staging/publication and reopen retain full audits',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({staging:true,compact:true});let context,session,channel;
 const original=DatabaseSync.prototype.prepare;let audits=0;
 try{
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);
  const diagnostics=createMainV3Diagnostics(context);channel=diagnostics.channel;
  DatabaseSync.prototype.prepare=function(sql){if(sql==='PRAGMA main.integrity_check(1)')audits++;return original.call(this,sql);};
  for(const step of ['compact-start','compact-page','compact-activate']){
   const before=audits,result=await executeOperationalScheduleTick(context,session,channel,diagnostics.config);
   assert.equal(result.value.step,step);assert.equal(audits-before,0);
  }
  for(const step of ['initial','publish']){
   const before=audits,result=await executeOperationalScheduleTick(context,session,channel,diagnostics.config);
   assert.equal(result.value.step,step);assert.ok(audits-before>=4);
  }
  const before=audits;context.close();context=await f.load();
  assert.ok(audits>before);assert.equal(context.status().headPosition,'5');
  const db=new DatabaseSync(f.mainPath,{readOnly:true});
  try{assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,3);assert.equal(db.prepare('SELECT count(*) n FROM campaign_revision_validations').get().n,1);assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,5);}finally{db.close();}
 }finally{DatabaseSync.prototype.prepare=original;if(channel)closeProviderDiagnosticsChannel(channel);if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});

test('public data cannot issue, begin, finish, consume or replay a compact capability',()=>{
 const f=createScheduleV2Fixture(2,{compact:true});
 try{
  f.db.exec('BEGIN');
  assert.throws(()=>proveMainCompactWriteReadSet(f.gateway,{}, {},{},{}));
  assert.throws(()=>consumeMainCompactReadProof(f.gateway,{}));
  assert.throws(()=>beginMainCompactMutation(f.gateway,{}));
  assert.throws(()=>finishMainCompactMutation(f.gateway,{}));
  assert.throws(()=>consumeMainCompactConclusion(f.gateway,{},{}));
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_revision_validations').get().n,0);
 }finally{if(f.db.isTransaction)f.db.exec('ROLLBACK');f.close();}
});
