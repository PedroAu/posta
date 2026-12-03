import assert from 'node:assert/strict';
import test from 'node:test';
import {createMainV3Fixture,createMainV3Supervisor} from './helpers/operational-main-v3-fixture.mjs';
import {assertOperationalMainCoordinatorContext} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {assertOperationalSupervisorSession,resolveOperationalSupervisorMode,createOperationalSupervisorSessionFixture,closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
const linux=process.platform==='linux';
test('synchronous supervisor read guard rejects fake/unresolved/recovery/foreign-context and closed capabilities',{skip:!linux},async()=>{
 const f=await createMainV3Fixture();let context;const sessions=[];
 try{context=await f.load();assert.throws(()=>assertOperationalSupervisorSession({},context));
 const unresolved=createMainV3Supervisor(context);sessions.push(unresolved);assert.throws(()=>assertOperationalSupervisorSession(unresolved,context));await assert.rejects(resolveOperationalSupervisorMode(unresolved,context));
 const live=createMainV3Supervisor(context);sessions.push(live);await resolveOperationalSupervisorMode(live,context);assert.equal(assertOperationalSupervisorSession(live,context),true);assert.throws(()=>assertOperationalSupervisorSession(live,Object.freeze({...context})));assert.throws(()=>assertOperationalSupervisorSession(live,context));
 const recovery=createMainV3Supervisor(context,'recovery');sessions.push(recovery);await resolveOperationalSupervisorMode(recovery,context);assert.equal(assertOperationalSupervisorSession(recovery,context,'recovery'),true);assert.throws(()=>assertOperationalSupervisorSession(recovery,context));
 const closed=createMainV3Supervisor(context);sessions.push(closed);await resolveOperationalSupervisorMode(closed,context);closeOperationalSupervisorSession(closed);assert.throws(()=>assertOperationalSupervisorSession(closed,context));assert.equal(f.calls.filter(method=>method==='reserve').length,0);
 }finally{for(const session of sessions)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});
test('synchronous supervisor read guard polls EOF and latches failure without accepting a serialized mode',{skip:!linux},async()=>{
 const f=await createMainV3Fixture();let context,session,failed=false,closes=0;
 try{context=await f.load();const main=assertOperationalMainCoordinatorContext(context),identity={localGeneration:'22222222-2222-4222-8222-222222222222',bootId:'11111111-1111-4111-8111-111111111111',supervisorInvocationId:'2'.repeat(32),coordinatorInvocationId:'1'.repeat(32),releaseSha256:'4'.repeat(64),...Object.fromEntries(['installationId','generationId','epochId','storeId','mainDev','mainIno'].map(name=>[name,main[name]]))};
 const canonical=value=>value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
 session=createOperationalSupervisorSessionFixture({invocationId:identity.coordinatorInvocationId,bootId:identity.bootId,poll(){if(failed)throw new Error('synthetic EOF');},close(){closes++;},async exchange(request){return Buffer.from(JSON.stringify(canonical({...request,mode:'normal',recoveryRequestSha256:null,identity}))+'\n');}});
 const mode=await resolveOperationalSupervisorMode(session,context);assert.throws(()=>assertOperationalSupervisorSession(mode,context));assert.equal(assertOperationalSupervisorSession(session,context),true);failed=true;assert.throws(()=>assertOperationalSupervisorSession(session,context));failed=false;assert.throws(()=>assertOperationalSupervisorSession(session,context));assert.equal(closes,1);assert.equal(f.calls.filter(method=>method==='reserve').length,0);
 }finally{if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});
