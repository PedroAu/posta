import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './helpers/operational-main-v3-fixture.mjs';
import {createOperationalApplication} from '../server/operational-application.mjs';
import {runOperationalDomainRequests} from '../server/intake/operational-domain-coordinator.mjs';
import {executeOperationalScheduleTick} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../server/intake/operational-provider-diagnostics-channel.mjs';
import {domainChannelPair} from './helpers/domain-channel-pair.mjs';
import {campaignReport} from '../server/campaign-report.mjs';
const saved={NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE,AWS_LAMBDA_FUNCTION_NAME:process.env.AWS_LAMBDA_FUNCTION_NAME};
test.after(()=>{for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
async function serve(context,supervisor){
 const pair=domainChannelPair(),loop=runOperationalDomainRequests(pair.coordinator,context,supervisor).catch(()=>{});
 const server=createOperationalApplication({channel:pair.application,appUrl:'https://posta.example.invalid'}).listen(0,'127.0.0.1');await once(server,'listening');
 return {async request(path,cookie='posta_session=fixture-session'){const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{headers:{cookie,Connection:'close'}});return {status:response.status,body:await response.json()};},async close(){pair.close();await loop;server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}};
}
test('normal HTTP report crosses FD7 and preserves legacy aggregate contract without recipient data',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,contacts:2});let context,supervisor,diagnostics,app;
 try{
  context=await f.load();supervisor=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
  app=await serve(context,supervisor);
  const path='/api/campaigns/campaign/report';
  assert.equal((await app.request(path,'')).status,401);assert.equal((await app.request(path,'posta_session=unknown')).status,401);
  assert.equal((await app.request('/api/campaigns/missing/report')).status,404);
  assert.equal((await app.request(path)).body.actual.total,0);
  for(const step of ['compact-start','compact-page','compact-activate','initial','publish'])assert.equal((await executeOperationalScheduleTick(context,supervisor,diagnostics.channel,diagnostics.config)).value.step,step);
  const response=await app.request(path);assert.equal(response.status,200);assert.equal(response.body.actual.queued,2);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{const legacy=campaignReport(db,{tenant:'tenant',campaign:'campaign'});assert.deepEqual({...response.body,capturedAt:null},{...legacy,capturedAt:null});}finally{db.close();}
  assert.doesNotMatch(JSON.stringify(response.body),/person@|fixture-session|Texto|actor|provider-1/);
  assert.equal(f.calls.filter(x=>x==='reserve').length,5);
 }finally{await app?.close();if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);if(supervisor)closeOperationalSupervisorSession(supervisor);context?.close();await f.close();}
});
test('report refuses a supervisor revoked while observing the remote head',{skip:process.platform!=='linux'},async()=>{
 let revoke=false,supervisor;const f=await createMainV3Fixture({staging:true,beforeObserveHead(){if(revoke)closeOperationalSupervisorSession(supervisor);}});let context,app;
 try{context=await f.load();supervisor=createMainV3Supervisor(context);app=await serve(context,supervisor);revoke=true;assert.equal((await app.request('/api/campaigns/campaign/report')).status,503);assert.equal(f.calls.filter(x=>x==='reserve').length,0);}
 finally{await app?.close();if(supervisor)closeOperationalSupervisorSession(supervisor);context?.close();await f.close();}
});
