import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createMainV3Fixture,createMainV3Supervisor} from './helpers/operational-main-v3-fixture.mjs';
import {executeOperationalQueueRequest} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
const saved=Object.fromEntries(['NODE_ENV','POSTA_TEST_SLICE','AWS_LAMBDA_FUNCTION_NAME'].map(name=>[name,process.env[name]]));test.after(()=>{for(const [name,value]of Object.entries(saved)){if(value===undefined)delete process.env[name];else process.env[name]=value;}});
const request=()=>({operation:'queue.control',operationId:randomUUID(),session:'fixture-session',payload:{campaign:'campaign',action:'resume',confirmName:'Curso',expectedVersion:null}});
const options={staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,queueLocal:true,contacts:1};
for(const profile of ['0017','0018','0019'])test(`${profile} ${profile==='0017'?'full audit':'proof'} returns completed replay without another reserve or journal`,{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({...options,revisionIdentity:profile!=='0017',revisionReceipts:profile==='0019'});let context,session;const prepare=DatabaseSync.prototype.prepare;let audits=0,reads=0;
 try{context=await f.load();session=createMainV3Supervisor(context);const r=request(),execute=()=>executeOperationalQueueRequest(context,session,r);const expected=await execute();const head=context.status().headPosition,reserves=f.calls.filter(x=>x==='reserve').length;
  assert.equal(reserves,1,'first mutation reserves exactly once');
  DatabaseSync.prototype.prepare=function(sql){if(sql==='PRAGMA main.integrity_check(1)')audits++;if(sql.includes('FROM main."campaign_queue_control_operations" WHERE'))reads++;return prepare.call(this,sql);};
  assert.deepEqual(await execute(),expected);DatabaseSync.prototype.prepare=prepare;
  if(profile!=='0017'){assert.equal(audits,0);assert.ok(reads>=2);}else assert.ok(audits>=2);
  assert.equal(context.status().headPosition,head);assert.equal(f.calls.filter(x=>x==='reserve').length,reserves);
  await assert.rejects(executeOperationalQueueRequest(context,session,{...r,payload:{...r.payload,expectedVersion:123}}),error=>error.status===409);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{assert.equal(db.prepare('SELECT count(*) n FROM campaign_queue_control_operations').get().n,1);assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,1);assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,0);}finally{db.close();}
 }finally{DatabaseSync.prototype.prepare=prepare;if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});
for(const profile of ['0018','0019'])test(`${profile} replay cannot return after supervisor revocation while observeHead is pending`,{skip:process.platform!=='linux'},async()=>{
 let armed=false,notifyObserved,releaseObservation;const observed=new Promise(resolve=>{notifyObserved=resolve;}),released=new Promise(resolve=>{releaseObservation=resolve;});
 const f=await createMainV3Fixture({...options,revisionIdentity:true,revisionReceipts:profile==='0019',beforeObserveHead:async()=>{if(armed){notifyObserved();await released;}}});let context,session;
 try{context=await f.load();session=createMainV3Supervisor(context);const r=request(),expected=await executeOperationalQueueRequest(context,session,r);assert.equal(expected.status,'queued');const head=context.status().headPosition,reserves=f.calls.filter(x=>x==='reserve').length;armed=true;
  const settled=Promise.allSettled([executeOperationalQueueRequest(context,session,r)]);await observed;closeOperationalSupervisorSession(session);releaseObservation();assert.equal((await settled)[0].status,'rejected');
  assert.equal(context.status().headPosition,head);assert.equal(f.calls.filter(x=>x==='reserve').length,reserves);await assert.rejects(executeOperationalQueueRequest(context,session,r));
 }finally{releaseObservation();if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});
