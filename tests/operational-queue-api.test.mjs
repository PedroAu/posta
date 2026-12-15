import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './helpers/operational-main-v3-fixture.mjs';
import {createOperationalApplication} from '../server/operational-application.mjs';
import {runOperationalDomainRequests} from '../server/intake/operational-domain-coordinator.mjs';
import {runOperationalDomainRequestLoop} from '../server/intake/operational-domain-channel.mjs';
import {executeOperationalScheduleTick} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../server/intake/operational-provider-diagnostics-channel.mjs';
import {domainChannelPair} from './helpers/domain-channel-pair.mjs';
import {campaignReport} from '../server/campaign-report.mjs';
import {randomUUID} from 'node:crypto';
const saved={NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE,AWS_LAMBDA_FUNCTION_NAME:process.env.AWS_LAMBDA_FUNCTION_NAME};
test.after(()=>{for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
async function serve(context,supervisor){
 const pair=domainChannelPair(),loop=runOperationalDomainRequests(pair.coordinator,context,supervisor).catch(()=>{});
 const server=createOperationalApplication({channel:pair.application,appUrl:'https://posta.example.invalid'}).listen(0,'127.0.0.1');await once(server,'listening');
 return {async request(path,cookie='posta_session=fixture-session'){const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{headers:{cookie,Connection:'close'}});return {status:response.status,body:await response.json()};},async close(){pair.close();await loop;server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}};
}

test('operational HTTP leaves campaign approval and manual sending closed before calling MAIN', async (t) => {
  const previous = {NODE_ENV: process.env.NODE_ENV, POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE};
  process.env.NODE_ENV = 'development';
  process.env.POSTA_TEST_SLICE = '1';
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const pair = domainChannelPair();
  const operations = [];
  const owner = { id: 'owner', name: 'Owner', email: 'owner@example.invalid', tenant: 'tenant', demo: false, workspace: 'Fixture' };
  const loop = runOperationalDomainRequestLoop(pair.coordinator, ({ operation }) => {
    operations.push(operation);
    return { user: owner, demoAvailable: false, registrationAvailable: false };
  }).catch(() => {});
  const origin = 'https://posta.example.invalid';
  const server = createOperationalApplication({ channel: pair.application, appUrl: origin }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = { origin, cookie: `posta_session=${'a'.repeat(64)}`, 'content-type': 'application/json' };
    const campaign = '/api/campaigns/campaign';
    const revisions = `${campaign}/revisions`;
    const cases = [
      ['POST', revisions, { purpose: 'Marketing', windowStart: '2030-01-01T10:00:00Z', windowEnd: '2030-01-01T11:00:00Z' }],
      ['GET', `${revisions}/revision`],
      ['POST', `${revisions}/revision/approve`, {}],
      ['POST', `${campaign}/send`, { confirmName: 'Curso' }],
    ];
    for (const [method, path, body] of cases) {
      const response = await fetch(`${base}${path}`, { method, headers, body: JSON.stringify(body) });
      assert.equal(response.status, 503, `${method} ${path}`);
      assert.deepEqual(await response.json(), { error: 'Operação indisponível.' });
    }
    assert.deepEqual(operations, []);

    const technical = await fetch(`${base}${campaign}/send-test`, {
      method:'POST',headers,body:JSON.stringify({confirmName:'Curso',email:owner.email}),
    });
    // An unrelated successful domain reply cannot be reported as a test receipt.
    assert.equal(technical.status,503);
    assert.deepEqual(operations,['campaign.owner-test']);
    const session = await fetch(`${base}/api/session`, { headers });
    assert.equal(session.status, 200);
    assert.deepEqual((await session.json()).user, owner);
    assert.deepEqual(operations, ['campaign.owner-test','auth.inspect']);
  } finally {
    pair.close();
    await loop;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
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

test('HTTP feedback stays closed and report, pause and resume retain their FD7 behavior',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,queueLocal:true,revisionIdentity:true,contacts:1});
 let context,supervisor,pair,loop,server;
 try {
  context=await f.load();supervisor=createMainV3Supervisor(context);pair=domainChannelPair();
  loop=runOperationalDomainRequests(pair.coordinator,context,supervisor).catch(()=>{});
  server=createOperationalApplication({channel:pair.application,appUrl:'https://posta.example.invalid'}).listen(0,'127.0.0.1');await once(server,'listening');
  const base=`http://127.0.0.1:${server.address().port}`, headers={cookie:'posta_session=fixture-session',Connection:'close','X-Posta-Request':'1'};
  const feedback=await fetch(`${base}/api/webhooks/ses`,{method:'POST',headers:{...headers,'content-type':'application/json'},body:'{}'});
  assert.equal(feedback.status,503);
  const report=await fetch(`${base}/api/campaigns/campaign/report`,{headers});assert.equal(report.status,200);assert.equal((await report.json()).actual.total,0);
  const control=async(action,body)=>fetch(`${base}/api/campaigns/campaign/${action}`,{method:'POST',headers:{...headers,origin:'https://posta.example.invalid','content-type':'application/json','X-Posta-Operation-Id':randomUUID()},body:JSON.stringify(body)});
  assert.equal((await control('pause',{})).status,200);
  assert.equal((await control('resume',{confirmName:'Curso'})).status,200);
 } finally {pair?.close();await loop;server?.closeAllConnections();if(server)await new Promise(resolve=>server.close(resolve));if(supervisor)closeOperationalSupervisorSession(supervisor);context?.close();await f.close();}
});
