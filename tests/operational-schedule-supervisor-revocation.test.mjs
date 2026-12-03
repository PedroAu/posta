import test from 'node:test';
import assert from 'node:assert/strict';
import {createMainV3Fixture,createMainV3Supervisor} from './helpers/operational-main-v3-fixture.mjs';
import {executeOperationalScheduleRequest} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
const saved={NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE,AWS_LAMBDA_FUNCTION_NAME:process.env.AWS_LAMBDA_FUNCTION_NAME};
test.after(()=>{for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
const operationId='11111111-1111-4111-8111-111111111111';
const request=()=>({operation:'schedule.inspect',operationId,session:'fixture-session',payload:{campaign:'campaign'}});
for(const cached of [false,true])test(`schedule inspection refuses supervisor revoked during head observation (cached=${cached})`,{skip:process.platform!=='linux'},async()=>{
 let revoke=false,revoked=false,session;const f=await createMainV3Fixture({staging:true,scheduleOperationId:operationId,beforeObserveHead(){if(revoke){revoked=true;closeOperationalSupervisorSession(session);}}});let context;
 try{
  context=await f.load();session=createMainV3Supervisor(context);
  if(cached)await executeOperationalScheduleRequest(context,session,request());
  revoke=true;await assert.rejects(executeOperationalScheduleRequest(context,session,request()),error=>error.status!==404);assert.equal(revoked,true);
  assert.equal(f.calls.filter(x=>x==='reserve').length,0);
 }finally{if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});
test('schedule read requires an original normal supervisor capability, including cache-hit responses',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({staging:true,scheduleOperationId:operationId});let context,session,recovery;
 try{
  context=await f.load();session=createMainV3Supervisor(context);recovery=createMainV3Supervisor(context,'recovery');
  for(const value of [{},Object.freeze({mode:'normal'}),recovery])await assert.rejects(executeOperationalScheduleRequest(context,value,request()));
  await executeOperationalScheduleRequest(context,session,request());closeOperationalSupervisorSession(session);
  await assert.rejects(executeOperationalScheduleRequest(context,session,request()));assert.equal(f.calls.filter(x=>x==='reserve').length,0);
 }finally{if(session)closeOperationalSupervisorSession(session);if(recovery)closeOperationalSupervisorSession(recovery);context?.close();await f.close();}
});
