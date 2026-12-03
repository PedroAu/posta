import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './helpers/operational-main-v3-fixture.mjs';
import {executeOperationalScheduleTick,executeOperationalQueueRequest,executeOperationalQueueCleanupTick} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../server/intake/operational-provider-diagnostics-channel.mjs';
import {runOperationalCoordinatorRecovery} from '../server/intake/operational-coordinator-recovery.mjs';
const saved={NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE,AWS_LAMBDA_FUNCTION_NAME:process.env.AWS_LAMBDA_FUNCTION_NAME};
test.after(()=>{for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
function control(action,operationId=randomUUID(),extra={}){return {operation:'queue.control',operationId,session:'fixture-session',payload:{campaign:'campaign',action,confirmName:action==='pause'?null:'Campanha real',expectedVersion:null,...extra}};}
async function setup(){
 const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,contacts:2});
 const context=await f.load(),supervisor=createMainV3Supervisor(context,'normal',true),diagnostics=createMainV3Diagnostics(context);
 for(const step of ['compact-start','compact-page','compact-activate','initial','publish'])assert.equal((await executeOperationalScheduleTick(context,supervisor,diagnostics.channel,diagnostics.config)).value.step,step);
 const db=new DatabaseSync(f.mainPath,{readOnly:true});let name;try{name=JSON.parse(db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data).name;}finally{db.close();}
 return {f,context,supervisor,diagnostics,name};
}
test('queue controls commit UUID/version and historical chunks, resume gates, immediate cancel and bounded cleanup',{skip:process.platform!=='linux'},async()=>{
 const x=await setup();const {f,context,supervisor,diagnostics,name}=x;
 const execute=request=>executeOperationalQueueRequest(context,supervisor,request,diagnostics);
 try{
  const request=control('pause'),paused=await execute(request);assert.equal(paused.status,'paused');
  const reserves=f.calls.filter(c=>c==='reserve').length;
  assert.deepEqual(await execute(request),paused);assert.equal(f.calls.filter(c=>c==='reserve').length,reserves);
  await assert.rejects(execute({...request,payload:{...request.payload,action:'cancel',confirmName:name}}),e=>e.status===409);
  await assert.rejects(execute(control('resume',randomUUID(),{confirmName:name,expectedVersion:paused.version-1})),e=>e.status===409);
  await assert.rejects(executeOperationalQueueRequest(context,supervisor,control('resume',randomUUID(),{confirmName:name})),e=>e.status===503);
  const resumed=await execute(control('resume',randomUUID(),{confirmName:name,expectedVersion:paused.version}));assert.equal(resumed.status,'queued');assert.ok(resumed.version>paused.version);
  // A retry returns the original pause result, even after later state changes.
  assert.deepEqual(await execute(request),paused);
  let offset=0;const chunks=[];
  do{const page=await execute({operation:'queue.result',operationId:request.operationId,session:request.session,payload:{campaign:'campaign',digest:paused.digest,offset}});chunks.push(Buffer.from(page.chunk,'base64'));offset=page.nextOffset;}while(offset!==null);
  const bytes=Buffer.concat(chunks);assert.equal(createHash('sha256').update(bytes).digest('hex'),paused.digest);assert.equal(JSON.parse(bytes).status,'paused');
  const cancelled=await execute(control('cancel',randomUUID(),{confirmName:name}));assert.equal(cancelled.cleanupPending,true);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{assert.equal(db.prepare("SELECT count(*) n FROM posta_visible_jobs WHERE status='cancelled'").get().n,2);assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE status='staged'").get().n,2);}finally{db.close();}
  const cleaned=await executeOperationalQueueCleanupTick(context,supervisor);assert.equal(cleaned.value.cleanupPending,false);
  assert.equal((await executeOperationalQueueCleanupTick(context,supervisor)).state,'idle');
 }finally{closeProviderDiagnosticsChannel(diagnostics.channel);closeOperationalSupervisorSession(supervisor);context.close();await f.close();}
});
test('lost queue confirmation reconciles one durable result without repeating state change',{skip:process.platform!=='linux'},async()=>{
 const x=await setup();let {context,supervisor}=x;const {f,diagnostics}=x;let recovery;
 try{
  const request=control('pause');f.holdConfirm();await assert.rejects(executeOperationalQueueRequest(context,supervisor,request));
  const reserves=f.calls.filter(c=>c==='reserve').length;
  context=await f.load();recovery=createMainV3Supervisor(context,'recovery');f.releaseConfirm();assert.equal((await runOperationalCoordinatorRecovery(context,recovery)).reconciled,true);
  context=await f.load();closeOperationalSupervisorSession(supervisor);supervisor=createMainV3Supervisor(context);
  assert.equal((await executeOperationalQueueRequest(context,supervisor,request)).status,'paused');assert.equal(f.calls.filter(c=>c==='reserve').length,reserves);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{assert.equal(db.prepare('SELECT count(*) n FROM campaign_queue_control_operations').get().n,1);}finally{db.close();}
 }finally{if(recovery)closeOperationalSupervisorSession(recovery);closeProviderDiagnosticsChannel(diagnostics.channel);closeOperationalSupervisorSession(supervisor);context?.close();await f.close();}
});

test('normal HTTP controls preserve campaign response and UUID retry through FD7',{skip:process.platform!=='linux'},async()=>{
 const {once}=await import('node:events');const {domainChannelPair}=await import('./helpers/domain-channel-pair.mjs');
 const {createOperationalApplication}=await import('../server/operational-application.mjs');const {runOperationalDomainRequests}=await import('../server/intake/operational-domain-coordinator.mjs');
 const {f,context,supervisor,diagnostics,name}=await setup(),pair=domainChannelPair();
 const loop=runOperationalDomainRequests(pair.coordinator,context,supervisor,diagnostics).catch(()=>{});
 const server=createOperationalApplication({channel:pair.application,appUrl:'https://posta.example.invalid'}).listen(0,'127.0.0.1');await once(server,'listening');
 const post=async(action,id,body={},cookie='posta_session=fixture-session')=>{
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api/campaigns/campaign/${action}`,{method:'POST',headers:{Connection:'close',cookie,'Content-Type':'application/json','X-Posta-Request':'1','X-Posta-Operation-Id':id},body:JSON.stringify(body)});
  return {status:response.status,body:await response.json(),version:response.headers.get('X-Posta-Queue-Version')};
 };
 try{
  assert.equal((await post('pause',randomUUID(),{},'')).status,401);
  const id=randomUUID(),paused=await post('pause',id);assert.equal(paused.status,200);assert.equal(paused.body.name,name);assert.equal(paused.body.status,'paused');assert.ok(paused.body.blocks);assert.equal(paused.body.digest,undefined);
  assert.deepEqual((await post('pause',id)).body,paused.body);
  const resumed=await post('resume',randomUUID(),{confirmName:name,expectedVersion:Number(paused.version)});assert.equal(resumed.status,200);assert.equal(resumed.body.status,'queued');
  assert.deepEqual((await post('pause',id)).body,paused.body);
  const cancelled=await post('cancel',randomUUID(),{confirmName:name});assert.equal(cancelled.status,200);assert.equal(cancelled.body.status,'cancelled');assert.equal(cancelled.body.scheduledAt,null);
 }finally{pair.close();await loop;server.closeAllConnections();await new Promise(resolve=>server.close(resolve));closeProviderDiagnosticsChannel(diagnostics.channel);closeOperationalSupervisorSession(supervisor);context.close();await f.close();}
});


test('legacy local simulation resumes through HTTP/FD7 without granting a real provider gate',{skip:process.platform!=='linux'},async()=>{
 const {once}=await import('node:events'),{domainChannelPair}=await import('./helpers/domain-channel-pair.mjs');
 const {createOperationalApplication}=await import('../server/operational-application.mjs'),{runOperationalDomainRequests}=await import('../server/intake/operational-domain-coordinator.mjs');
 const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,queueLocal:true,contacts:1});
 let context,session,pair,server,loop;
 try{
  context=await f.load();session=createMainV3Supervisor(context);pair=domainChannelPair();loop=runOperationalDomainRequests(pair.coordinator,context,session).catch(()=>{});
  server=createOperationalApplication({channel:pair.application,appUrl:'https://posta.example.invalid'}).listen(0,'127.0.0.1');await once(server,'listening');
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api/campaigns/campaign/resume`,{method:'POST',headers:{Connection:'close',cookie:'posta_session=fixture-session','Content-Type':'application/json','X-Posta-Request':'1','X-Posta-Operation-Id':randomUUID()},body:JSON.stringify({confirmName:'Curso'})});
  assert.equal(response.status,200);const result=await response.json();assert.equal(result.sendMode,'local');assert.equal(result.status,'queued');assert.equal(f.calls.filter(x=>x==='reserve').length,1);
 }finally{pair?.close();await loop;server?.closeAllConnections();if(server)await new Promise(resolve=>server.close(resolve));if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});
