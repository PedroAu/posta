import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {SCHEDULE_CONTROL_PROBES} from './helpers/schedule-benchmark-probes.mjs';
import {createMainV3Fixture,createMainV3Supervisor} from './helpers/operational-main-v3-fixture.mjs';
import {createOperationalApplication} from '../server/operational-application.mjs';
import {runOperationalDomainRequests} from '../server/intake/operational-domain-coordinator.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {domainChannelPair} from './helpers/domain-channel-pair.mjs';
const saved=Object.fromEntries(['NODE_ENV','POSTA_TEST_SLICE','AWS_LAMBDA_FUNCTION_NAME'].map(name=>[name,process.env[name]]));
test.after(()=>{for(const [name,value]of Object.entries(saved)){if(value===undefined)delete process.env[name];else process.env[name]=value;}});
test('benchmark report and separate no-op POST controls use real HTTP/FD7 and preserve the scheduled campaign',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,probeCampaigns:true,contacts:3});
 let context,session,pair,loop,server;
 const read=fn=>{const db=new DatabaseSync(f.mainPath,{readOnly:true});try{return fn(db);}finally{db.close();}};
 try{
  const before=read(db=>db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data);
  context=await f.load();session=createMainV3Supervisor(context);pair=domainChannelPair();
  // Deliberately no provider diagnostics: no automatic scheduling or provider
  // call, but the real control queue and its bounded cancellation cleanup run.
  loop=runOperationalDomainRequests(pair.coordinator,context,session).catch(()=>{});
  server=createOperationalApplication({channel:pair.application,appUrl:'https://posta.example.invalid'}).listen(0,'127.0.0.1');await once(server,'listening');
  const request=async(path,probe)=>{
   const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method:probe?'POST':'GET',headers:{cookie:'posta_session=fixture-session','x-posta-request':'1',origin:'https://posta.example.invalid',...(probe?{'content-type':'application/json','x-posta-operation-id':probe.operationId}:{})},...(probe?{body:JSON.stringify(probe.action==='pause'?{}:{confirmName:probe.name})}:{})});
   return {status:response.status,body:await response.json()};
  };
  const report=await request('/api/campaigns/campaign/report');assert.equal(report.status,200);assert.equal(report.body.actual.total,0);
  for(const probe of SCHEDULE_CONTROL_PROBES){
   const path=`/api/campaigns/${probe.campaign}/${probe.action}`,result=await request(path,probe);assert.equal(result.status,200);assert.equal(result.body.status,probe.status);
   assert.deepEqual(await request(path,probe),result);
  }
  read(db=>{
   assert.equal(db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data,before);
   assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,0);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_staging').get().n,0);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_queue_control_operations').get().n,3);
  });
  const commits=f.confirmedOperationCounts();assert.equal(commits.schedule,0);assert.ok(commits.other>=3&&commits.other<=4);assert.equal(String(commits.total),context.status().headPosition);
 }finally{pair?.close();await loop;if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});
