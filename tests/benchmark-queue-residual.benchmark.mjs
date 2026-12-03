import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import inspector from 'node:inspector';
import {writeFileSync} from 'node:fs';
const profiler=new inspector.Session();profiler.connect();
const profile=(method,params={})=>new Promise((resolve,reject)=>profiler.post(method,params,(error,result)=>error?reject(error):resolve(result)));
await profile('Profiler.enable');
import {createMainV3Fixture,createMainV3Supervisor} from './helpers/operational-main-v3-fixture.mjs';
import {createOperationalApplication} from '../server/operational-application.mjs';
import {runOperationalDomainRequests} from '../server/intake/operational-domain-coordinator.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {domainChannelPair} from './helpers/domain-channel-pair.mjs';
test('representative queue HTTP residual', {timeout:600000},async()=>{
 for(const audience of [Number(process.env.BENCH_AUDIENCE || 1000)]){
  const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,queueLocal:true,revisionIdentity:true,contacts:1,benchmarkAudience:audience});let context,session,pair,server,loop;
  try{context=await f.load();session=createMainV3Supervisor(context);pair=domainChannelPair();loop=runOperationalDomainRequests(pair.coordinator,context,session).catch(()=>{});server=createOperationalApplication({channel:pair.application,appUrl:'https://posta.example.invalid'}).listen(0,'127.0.0.1');await once(server,'listening');
   const base=`http://127.0.0.1:${server.address().port}`,id=randomUUID(),headers={cookie:'posta_session=fixture-session','Content-Type':'application/json','X-Posta-Request':'1','X-Posta-Operation-Id':id};
   let iteration=0; const measure=async(path,init)=>{await profile('Profiler.start');const start=performance.now(),r=await fetch(base+path,init),body=await r.text(),ms=Math.round(performance.now()-start);const captured=await profile('Profiler.stop');writeFileSync(`/tmp/queue-profile-${audience}-${++iteration}.json`,JSON.stringify(captured.profile));assert.equal(r.status,200,body);return {ms,bytes:Buffer.byteLength(body)};};
   const first=await measure('/api/campaigns/campaign/resume',{method:'POST',headers,body:JSON.stringify({confirmName:'Curso'})});
   const replay=await measure('/api/campaigns/campaign/resume',{method:'POST',headers,body:JSON.stringify({confirmName:'Curso'})});
   const report=await measure('/api/campaigns/campaign/report',{headers:{cookie:'posta_session=fixture-session'}});
   console.log(JSON.stringify({audience,first,replay,report}));
  }finally{pair?.close();await loop;server?.closeAllConnections();if(server)await new Promise(resolve=>server.close(resolve));if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
 }
});
