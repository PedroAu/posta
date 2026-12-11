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
for(const profile of ['0017','0018','0019'])test(`${profile} ${profile==='0017'?'full audit':'proof'} returns result chunks without another reserve or journal`,{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({...options,revisionIdentity:profile!=='0017',revisionReceipts:profile==='0019'});let context,session;const prepare=DatabaseSync.prototype.prepare;let audits=0,reads=0;
 try{context=await f.load();session=createMainV3Supervisor(context);const r=request(),execute=()=>executeOperationalQueueRequest(context,session,r);const metadata=await execute();const chunk={operation:'queue.result',operationId:r.operationId,session:r.session,payload:{campaign:'campaign',digest:metadata.digest,offset:0}};const expected=await executeOperationalQueueRequest(context,session,chunk);const head=context.status().headPosition,reserves=f.calls.filter(x=>x==='reserve').length;
  assert.equal(reserves,1,'first mutation reserves exactly once');
  DatabaseSync.prototype.prepare=function(sql){if(sql==='PRAGMA main.integrity_check(1)')audits++;if(sql.includes('FROM main."campaign_queue_control_operations" WHERE'))reads++;return prepare.call(this,sql);};
  assert.deepEqual(await executeOperationalQueueRequest(context,session,chunk),expected);DatabaseSync.prototype.prepare=prepare;
  if(profile!=='0017'){assert.equal(audits,0);assert.ok(reads>=2);}else assert.ok(audits>=2);
  assert.equal(context.status().headPosition,head);assert.equal(f.calls.filter(x=>x==='reserve').length,reserves);
  await assert.rejects(executeOperationalQueueRequest(context,session,{...r,payload:{...r.payload,expectedVersion:123}}),error=>error.status===409);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{assert.equal(db.prepare('SELECT count(*) n FROM campaign_queue_control_operations').get().n,1);assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,1);assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,0);}finally{db.close();}
 }finally{DatabaseSync.prototype.prepare=prepare;if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});
for(const profile of ['0018','0019'])test(`${profile} result cannot return after supervisor revocation while observeHead is pending`,{skip:process.platform!=='linux'},async()=>{
 let armed=false,notifyObserved,releaseObservation;const observed=new Promise(resolve=>{notifyObserved=resolve;}),released=new Promise(resolve=>{releaseObservation=resolve;});
 const f=await createMainV3Fixture({...options,revisionIdentity:true,revisionReceipts:profile==='0019',beforeObserveHead:async()=>{if(armed){notifyObserved();await released;}}});let context,session;
 try{context=await f.load();session=createMainV3Supervisor(context);const r=request(),expected=await executeOperationalQueueRequest(context,session,r);assert.equal(expected.status,'queued');const head=context.status().headPosition,reserves=f.calls.filter(x=>x==='reserve').length;armed=true;
  const chunk={operation:'queue.result',operationId:r.operationId,session:r.session,payload:{campaign:'campaign',digest:expected.digest,offset:0}};const settled=Promise.allSettled([executeOperationalQueueRequest(context,session,chunk)]);await observed;closeOperationalSupervisorSession(session);releaseObservation();assert.equal((await settled)[0].status,'rejected');
  assert.equal(context.status().headPosition,head);assert.equal(f.calls.filter(x=>x==='reserve').length,reserves);await assert.rejects(executeOperationalQueueRequest(context,session,r));
 }finally{releaseObservation();if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});

for(const profile of ['0018','0019'])test(`${profile} HTTP/FD7 returns identical campaign bytes on UUID retry without global audits in replay or chunks`,{skip:process.platform!=='linux'},async()=>{
 const {once}=await import('node:events'),{domainChannelPair}=await import('./helpers/domain-channel-pair.mjs');
 const {createOperationalApplication}=await import('../server/operational-application.mjs'),{runOperationalDomainRequests}=await import('../server/intake/operational-domain-coordinator.mjs');
 const payload='é😀'.repeat(1100);
 const f=await createMainV3Fixture({...options,revisionIdentity:true,revisionReceipts:profile==='0019',beforeSeal(db){
  db.prepare("UPDATE entities SET data=json_set(data,'$.description',?) WHERE tenant='tenant' AND id='campaign'").run(payload);
 }});let context,session,pair,server,loop;const prepare=DatabaseSync.prototype.prepare;let audits=0;
 try{
  context=await f.load();session=createMainV3Supervisor(context);pair=domainChannelPair();loop=runOperationalDomainRequests(pair.coordinator,context,session).catch(()=>{});
  server=createOperationalApplication({channel:pair.application,appUrl:'https://posta.example.invalid'}).listen(0,'127.0.0.1');await once(server,'listening');
  const id=randomUUID(),post=()=>fetch(`http://127.0.0.1:${server.address().port}/api/campaigns/campaign/resume`,{method:'POST',headers:{Connection:'close',cookie:'posta_session=fixture-session','Content-Type':'application/json','X-Posta-Request':'1','X-Posta-Operation-Id':id},body:JSON.stringify({confirmName:'Curso'})});
  const first=await post();assert.equal(first.status,200);const bytes=await first.text(),head=context.status().headPosition,reserves=f.calls.filter(x=>x==='reserve').length;
  assert.ok(Buffer.byteLength(bytes)>4096);assert.equal(JSON.parse(bytes).description,payload);assert.equal(reserves,1);
  const observations=f.calls.filter(x=>x==='observeHead').length;
  DatabaseSync.prototype.prepare=function(sql){if(sql==='PRAGMA main.integrity_check(1)')audits++;return prepare.call(this,sql);};
  const retry=await post();assert.equal(retry.status,200);assert.equal(await retry.text(),bytes);assert.equal(audits,0);assert.equal(context.status().headPosition,head);assert.equal(f.calls.filter(x=>x==='reserve').length,reserves);assert.equal(JSON.parse(bytes).status,'queued');assert.equal(JSON.parse(bytes).sendMode,'local');
  assert.equal(f.calls.filter(x=>x==='observeHead').length-observations,1+Math.ceil(Buffer.byteLength(bytes)/2048));
 }finally{DatabaseSync.prototype.prepare=prepare;pair?.close();await loop;server?.closeAllConnections();if(server)await new Promise(resolve=>server.close(resolve));if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});

test('0018 result expires during observe, refuses concurrent reads and permits a later authorized retry without writes',{skip:process.platform!=='linux'},async()=>{
 let armed=false,signal,release;const observed=new Promise(resolve=>{signal=resolve;}),released=new Promise(resolve=>{release=resolve;});
 const f=await createMainV3Fixture({...options,revisionIdentity:true,beforeObserveHead:async()=>{if(armed){armed=false;signal();await released;}}});let context,session;const now=Date.now;
 try{
  context=await f.load();session=createMainV3Supervisor(context);const r=request(),metadata=await executeOperationalQueueRequest(context,session,r),chunk={operation:'queue.result',operationId:r.operationId,session:r.session,payload:{campaign:'campaign',digest:metadata.digest,offset:0}};
  const execute=()=>executeOperationalQueueRequest(context,session,chunk),expected=await execute(),head=context.status().headPosition,reserves=f.calls.filter(x=>x==='reserve').length;
  const db=new DatabaseSync(f.mainPath,{readOnly:true});let expires;try{expires=db.prepare('SELECT expires FROM sessions WHERE token=?').get(r.session).expires;}finally{db.close();}
  armed=true;const pending=Promise.allSettled([execute()]);await observed;await assert.rejects(execute(),error=>error.status===503);Date.now=()=>expires+1;release();const [result]=await pending;Date.now=now;
  assert.equal(result.status,'rejected');assert.equal(result.reason.status,401);assert.deepEqual(await execute(),expected);assert.equal(context.status().headPosition,head);assert.equal(f.calls.filter(x=>x==='reserve').length,reserves);
 }finally{Date.now=now;release();if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});

test('0019 queue replay and result fail closed on receipt drift across the observation gap', {skip: process.platform !== 'linux'}, async () => {
  const {domainChannelPair}=await import('./helpers/domain-channel-pair.mjs');
  const {runOperationalDomainRequests}=await import('../server/intake/operational-domain-coordinator.mjs');
  const {requestOperationalDomainOperation}=await import('../server/intake/operational-domain-channel.mjs');
  let f, altered = false, armed = false, id;
  function changeBytes(delta) {
    const db = new DatabaseSync(f.mainPath);
    try {
      db.exec('BEGIN');
      const triggers = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='campaign_queue_control_operations'").all();
      for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
      db.prepare('UPDATE campaign_queue_control_operations SET result_bytes=result_bytes+? WHERE operation_id=?').run(delta,id);
      for (const trigger of triggers) db.exec(trigger.sql);
      db.exec('COMMIT');
    } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
  }
  f = await createMainV3Fixture({...options,revisionIdentity:true,revisionReceipts:true,
    beforeObserveHead(){if(armed){changeBytes(1);altered=true;armed=false;}},
  });
  let context,session;
  try {
    context=await f.load();session=createMainV3Supervisor(context);
    const control=request();id=control.operationId;
    const result=await executeOperationalQueueRequest(context,session,control);
    const chunk={operation:'queue.result',operationId:id,session:control.session,payload:{campaign:'campaign',digest:result.digest,offset:0}};
    const head=context.status().headPosition;
    assert.equal(f.calls.filter(call=>call==='reserve').length,1);
    for (const input of [control,chunk]) {
      const start=f.calls.length;
      const pair=domainChannelPair(),loop=runOperationalDomainRequests(pair.coordinator,context,session).catch(()=>{});
      try {
        armed=true;
        const response=await requestOperationalDomainOperation(pair.application,input);
        assert.deepEqual(response,{status:503,result:{error:'Operação indisponível.'}});
      } finally { pair.close(); await loop; }
      assert.equal(altered,true);
      changeBytes(-1);altered=false;
      assert.deepEqual(f.calls.slice(start),['observeHead']);
      assert.equal(context.status().headPosition,head);
    }
    assert.deepEqual(await executeOperationalQueueRequest(context,session,control),result);
    const db=new DatabaseSync(f.mainPath,{readOnly:true});
    try {
      assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,1);
      assert.equal(db.prepare('SELECT count(*) n FROM campaign_queue_control_operations').get().n,1);
      assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,0);
    } finally {db.close();}
  } finally {
    if(altered)changeBytes(-1);
    if(session)closeOperationalSupervisorSession(session);
    context?.close();await f.close();
  }
});
