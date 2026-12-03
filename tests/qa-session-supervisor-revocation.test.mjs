import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createMainV3Fixture,createMainV3Supervisor} from './helpers/operational-main-v3-fixture.mjs';
import {assertOperationalMainCoordinatorContext,executeOperationalAuthRequest} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {closeOperationalSupervisorSession,createOperationalSupervisorSessionFixture} from '../server/intake/operational-supervisor-scope.mjs';

for(const operation of ['auth.inspect','auth.login','auth.logout']) test(`${operation} recusa o resultado se o supervisor for revogado durante observeHead`, {skip:process.platform!=='linux'}, async () => {
  let armed=false;
  let notifyObserved;
  let releaseObservation;
  const observed=new Promise(resolve=>{notifyObserved=resolve;});
  const released=new Promise(resolve=>{releaseObservation=resolve;});
  const f=await createMainV3Fixture({auth:true,contacts:1,beforeObserveHead:async()=>{
    if(armed){notifyObserved();await released;}
  }});
  let context,supervisor;
  try {
    context=await f.load();
    supervisor=createMainV3Supervisor(context);
    armed=true;
    const payload=operation==='auth.login'?{email:'owner@example.invalid',password:'senha-sintetica-de-teste'}:{};
    const query=executeOperationalAuthRequest(context,supervisor,{operation,operationId:randomUUID(),session:'fixture-session',payload});
    const settled=Promise.allSettled([query]);
    await observed;
    closeOperationalSupervisorSession(supervisor);
    releaseObservation();
    const [result]=await settled;
    assert.equal(result.status,'rejected','consulta não deve devolver dados após revogação');
    assert.equal(f.calls.filter(value=>value==='reserve').length,0);
  } finally {
    releaseObservation();
    if(supervisor)closeOperationalSupervisorSession(supervisor);
    context?.close();
    await f.close();
  }
});

test('EOF do canal durante a consulta impede resposta e permanece encerrado', {skip:process.platform!=='linux'}, async () => {
  let armed=false,failed=false,notifyObserved,releaseObservation;
  const observed=new Promise(resolve=>{notifyObserved=resolve;});
  const released=new Promise(resolve=>{releaseObservation=resolve;});
  const f=await createMainV3Fixture({auth:true,contacts:1,beforeObserveHead:async()=>{
    if(armed){notifyObserved();await released;}
  }});
  let context,supervisor;
  try {
    context=await f.load();
    const main=assertOperationalMainCoordinatorContext(context);
    const identity={localGeneration:'22222222-2222-4222-8222-222222222222',bootId:'11111111-1111-4111-8111-111111111111',supervisorInvocationId:'2'.repeat(32),coordinatorInvocationId:'1'.repeat(32),releaseSha256:'4'.repeat(64),...Object.fromEntries(['installationId','generationId','epochId','storeId','mainDev','mainIno'].map(name=>[name,main[name]]))};
    const canonical=value=>value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
    supervisor=createOperationalSupervisorSessionFixture({invocationId:identity.coordinatorInvocationId,bootId:identity.bootId,close(){},poll(){if(failed)throw new Error('synthetic EOF');},async exchange(request){return Buffer.from(JSON.stringify(canonical({...request,mode:'normal',recoveryRequestSha256:null,identity}))+'\n');}});
    armed=true;
    const request={operation:'auth.inspect',operationId:randomUUID(),session:'fixture-session',payload:{}};
    const query=Promise.allSettled([executeOperationalAuthRequest(context,supervisor,request)]);
    await observed;
    failed=true;
    releaseObservation();
    assert.equal((await query)[0].status,'rejected');
    failed=false;
    await assert.rejects(executeOperationalAuthRequest(context,supervisor,request));
    assert.equal(f.calls.filter(value=>value==='reserve').length,0);
  } finally {
    releaseObservation();
    if(supervisor)closeOperationalSupervisorSession(supervisor);
    context?.close();
    await f.close();
  }
});

test('fallback por catálogo parcial recusa EOF após auditoria integral', {skip:process.platform!=='linux'}, async () => {
  const f=await createMainV3Fixture({staging:true,sessionView:true,contacts:1});
  let context,supervisor,polls=0,failAt=Infinity;
  try {
    const source=new DatabaseSync(f.sourcePath,{readOnly:true});
    try {assert.equal(source.prepare("SELECT type FROM sqlite_schema WHERE name='sessions'").get().type,'view');}
    finally {source.close();}
    context=await f.load();
    const main=assertOperationalMainCoordinatorContext(context);
    const identity={localGeneration:'22222222-2222-4222-8222-222222222222',bootId:'11111111-1111-4111-8111-111111111111',supervisorInvocationId:'2'.repeat(32),coordinatorInvocationId:'1'.repeat(32),releaseSha256:'4'.repeat(64),...Object.fromEntries(['installationId','generationId','epochId','storeId','mainDev','mainIno'].map(name=>[name,main[name]]))};
    const canonical=value=>value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
    supervisor=createOperationalSupervisorSessionFixture({invocationId:identity.coordinatorInvocationId,bootId:identity.bootId,close(){},poll(){polls++;if(polls===failAt)throw new Error('synthetic EOF');},async exchange(request){return Buffer.from(JSON.stringify(canonical({...request,mode:'normal',recoveryRequestSha256:null,identity}))+'\n');}});
    const request={operation:'auth.inspect',operationId:randomUUID(),session:'fixture-session',payload:{}};
    const result=await executeOperationalAuthRequest(context,supervisor,request);
    assert.equal(result.user.id,'actor');
    assert.equal(polls,16,'catálogo parcial deve executar validação adicional do fallback');
    failAt=polls+12;
    await assert.rejects(executeOperationalAuthRequest(context,supervisor,request));
    assert.equal(polls,failAt,'EOF deve ocorrer no primeiro poll após auditoria integral');
    assert.equal(f.calls.filter(value=>value==='reserve').length,0);
  } finally {
    if(supervisor)closeOperationalSupervisorSession(supervisor);
    context?.close();
    await f.close();
  }
});
