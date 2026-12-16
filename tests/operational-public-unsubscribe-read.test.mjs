import test from 'node:test';import assert from 'node:assert/strict';import {once} from 'node:events';import {DatabaseSync} from 'node:sqlite';import {randomUUID} from 'node:crypto';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './helpers/operational-main-v3-fixture.mjs';
import {createOperationalApplication} from '../server/operational-application.mjs';
import {runOperationalDomainRequests} from '../server/intake/operational-domain-coordinator.mjs';
import {executeOperationalScheduleTick} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../server/intake/operational-provider-diagnostics-channel.mjs';
import {domainChannelPair} from './helpers/domain-channel-pair.mjs';
import {capturePublicTokenLookup,inspectPublicTokenInSnapshot} from '../server/intake/operational-public-token-domain.mjs';
const saved={NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE,AWS_LAMBDA_FUNCTION_NAME:process.env.AWS_LAMBDA_FUNCTION_NAME};
test.after(()=>{for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
test('normal GET token lookup authenticates main snapshot; manual and one-click syntax never imply durable acceptance',{skip:process.platform!=='linux'},async()=>{
 let revoke=false,session;const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,revisionIdentity:true,contacts:1,beforeObserveHead(){if(revoke)closeOperationalSupervisorSession(session);}});let context,diagnostics,pair,server,loop;
 try{
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
  for(const step of ['compact-start','compact-page','compact-activate','initial','publish'])assert.equal((await executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config)).value.step,step);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});let token;try{token=db.prepare('SELECT token FROM jobs').get().token;}finally{db.close();}
  const reserves=f.calls.filter(x=>x==='reserve').length;pair=domainChannelPair();loop=runOperationalDomainRequests(pair.coordinator,context,session).catch(()=>{});
  server=createOperationalApplication({channel:pair.application,appUrl:'https://posta.example.invalid'}).listen(0,'127.0.0.1');await once(server,'listening');
  const url=`http://127.0.0.1:${server.address().port}/u/${encodeURIComponent(token)}`;
  const response=await fetch(url,{headers:{Connection:'close'}});assert.equal(response.status,200);const body=await response.text();assert.match(body,/form method="post"/);assert.doesNotMatch(body,new RegExp(token));assert.doesNotMatch(body,/person@/);assert.equal(response.headers.get('Referrer-Policy'),'no-referrer');
  assert.equal((await fetch(url+'-unknown',{headers:{Connection:'close'}})).status,404);
  const retry = await fetch(url,{method:'POST',headers:{Connection:'close'}});
  assert.equal(retry.status,503);
  assert.equal(retry.headers.get('cache-control'),'no-store');
  assert.equal(retry.headers.get('referrer-policy'),'no-referrer');
  const html = await retry.text();
  assert.match(html, /Descadastro não confirmado/);
  assert.match(html, /<form method="post"><button type="submit">Tentar novamente<\/button><\/form>/);
  assert.equal(html.includes(token),false);
  assert.doesNotMatch(html,/person@|<script|http-equiv|action=|onsubmit/i);
  assert.equal((await fetch(url,{method:'POST',headers:{Connection:'close','Content-Type':'application/json'},body:'{}'})).status,400);
  const automated = await fetch(url+'/one-click',{method:'POST',headers:{Connection:'close','Content-Type':'application/x-www-form-urlencoded'},body:'List-Unsubscribe=One-Click'});
  assert.equal(automated.status,503);
  assert.doesNotMatch(await automated.text(), /<form|<button/);
  assert.equal((await fetch(url+'/one-click',{method:'POST',headers:{Connection:'close','Content-Type':'application/x-www-form-urlencoded'},body:'wrong=One-Click'})).status,400);
  assert.equal(f.calls.filter(x=>x==='reserve').length,reserves);
  revoke=true;assert.equal((await fetch(url,{headers:{Connection:'close'}})).status,503);
 }finally{pair?.close();await loop;server?.closeAllConnections();if(server)await new Promise(resolve=>server.close(resolve));if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});
test('token lookup refuses ambiguous/non-text identities and never crosses tenant or simulation modes',()=>{
 const db=new DatabaseSync(':memory:');try{
  db.exec('CREATE TABLE jobs(id,tenant,token,mode); BEGIN');
  const request=capturePublicTokenLookup({operation:'intake.unsubscribe.inspect',operationId:randomUUID(),session:'',payload:{token:'legacy-token'}}),anchor={tenantId:'tenant'};
  assert.equal(inspectPublicTokenInSnapshot(db,anchor,request).found,false);
  db.prepare('INSERT INTO jobs VALUES(?,?,?,?)').run('job','other','legacy-token','ses');assert.equal(inspectPublicTokenInSnapshot(db,anchor,request).found,false);
  db.exec("UPDATE jobs SET tenant='tenant',mode='local'");assert.equal(inspectPublicTokenInSnapshot(db,anchor,request).found,false);
  db.exec("UPDATE jobs SET mode='ses'");assert.equal(inspectPublicTokenInSnapshot(db,anchor,request).found,true);
  db.exec('INSERT INTO jobs SELECT * FROM jobs');assert.throws(()=>inspectPublicTokenInSnapshot(db,anchor,request),e=>e.status===503);
  assert.throws(()=>capturePublicTokenLookup({...request,session:'owner-session'}),e=>e.status===400);
 }finally{db.close();}
});
