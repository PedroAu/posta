import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {once} from 'node:events';
import {createMainV3Fixture,createMainV3Supervisor} from './helpers/operational-main-v3-fixture.mjs';
import {domainChannelPair} from './helpers/domain-channel-pair.mjs';
import {createOperationalApplication} from '../server/operational-application.mjs';
import {runOperationalDomainRequests} from '../server/intake/operational-domain-coordinator.mjs';
import {runOperationalCoordinatorRecovery} from '../server/intake/operational-coordinator-recovery.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
const linux=process.platform==='linux';
const login={email:'owner@example.invalid',password:'senha-sintetica-de-teste'};
const saved={NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE,AWS_LAMBDA_FUNCTION_NAME:process.env.AWS_LAMBDA_FUNCTION_NAME};
test.after(()=>{for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
async function application(f){
 const context=await f.load(),supervisor=createMainV3Supervisor(context),pair=domainChannelPair();
 const loop=runOperationalDomainRequests(pair.coordinator,context,supervisor).catch(()=>{});
 const server=createOperationalApplication({channel:pair.application,appUrl:'https://posta.example.invalid'}).listen(0,'127.0.0.1');await once(server,'listening');
 const base=`http://127.0.0.1:${server.address().port}`;
 return {context,async request(path,{body,cookie,id=randomUUID(),headers={}}={}){const response=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json','X-Posta-Request':'1','X-Posta-Operation-Id':id,...(cookie?{Cookie:cookie}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});return{status:response.status,body:await response.json(),cookie:response.headers.get('set-cookie'),id:response.headers.get('x-posta-operation-id')};},async close(){pair.close();await loop;await new Promise(resolve=>server.close(resolve));closeOperationalSupervisorSession(supervisor);context.close();}};
}
function rows(f,sql){const db=new DatabaseSync(f.mainPath,{readOnly:true});try{return db.prepare(sql).all();}finally{db.close();}}
const cookie=value=>value.split(';')[0];
test('operational HTTP auth uses private FD7, serializes retries, preserves legacy sessions and revocation tombstones',{skip:!linux},async()=>{
 const f=await createMainV3Fixture({auth:true,contacts:1});let app;
 try{
  app=await application(f);
  assert.deepEqual((await app.request('/api/session')).body,{user:null,demoAvailable:false,registrationAvailable:false});
  const legacy=await app.request('/api/session',{cookie:'posta_session=fixture-session'});assert.equal(legacy.body.user.id,'actor');assert.equal(legacy.body.user.tenant,'tenant');assert.equal('password' in legacy.body.user,false);
  assert.equal((await app.request('/api/auth/login',{body:login,headers:{Origin:'https://evil.invalid'}})).status,403);
  assert.equal((await app.request('/api/auth/login',{body:{...login,extra:true}})).status,400);
  const id=randomUUID(),results=await Promise.all([app.request('/api/auth/login',{body:login,id}),app.request('/api/auth/login',{body:login,id})]);
  for(const result of results){assert.equal(result.status,200);assert.deepEqual(result.body,{ok:true});assert.match(result.cookie,/HttpOnly/);assert.match(result.cookie,/Secure/);assert.match(result.cookie,/SameSite=Strict/);assert.match(result.cookie,/Path=\//);assert.equal(result.id,id);assert.equal(JSON.stringify(result.body).includes(cookie(result.cookie).split('=')[1]),false);}
  assert.equal(cookie(results[0].cookie),cookie(results[1].cookie));assert.equal(rows(f,'SELECT * FROM login_operations').length,1);assert.equal(f.calls.filter(x=>x==='reserve').length,1);
  const session=cookie(results[0].cookie);
  assert.equal((await app.request('/api/auth/login',{body:{...login,password:'errada'},id})).status,401);
  assert.equal(f.calls.filter(x=>x==='reserve').length,1);
  assert.equal((await app.request('/api/session',{cookie:session})).body.user.email,login.email);
  const logoutId=randomUUID();const out=await app.request('/api/auth/logout',{body:{},cookie:session,id:logoutId});assert.equal(out.status,200);assert.match(out.cookie,/Expires=Thu, 01 Jan 1970/);
  assert.equal((await app.request('/api/auth/logout',{body:{},cookie:session,id:logoutId})).status,200);
  assert.equal((await app.request('/api/session',{cookie:session})).body.user,null);
  assert.equal((await app.request('/api/auth/login',{body:login,id})).status,409);
  assert.equal(f.calls.filter(x=>x==='reserve').length,2);
  const record=rows(f,'SELECT * FROM login_operations')[0];assert.equal(record.state,'revoked');assert.equal(record.session_token,null);assert.equal(JSON.stringify(record).includes(login.password),false);
  assert.equal((await app.request('/api/auth/logout',{body:{},cookie:'posta_session=fixture-session'})).status,200);
  assert.equal(rows(f,'SELECT * FROM sessions').length,0);
  const count=f.calls.filter(x=>x==='reserve').length;let rateLimited=false;for(let n=0;n<31;n++){const result=await app.request('/api/auth/login',{body:{}});if(result.status===429){rateLimited=true;break;}assert.equal(result.status,400);}assert.equal(rateLimited,true);assert.equal(f.calls.filter(x=>x==='reserve').length,count);
 }finally{await app?.close();await f.close();}
});
for(const action of ['login','logout'])test(`auth ${action} commit with lost confirmation recovers exact journal and retries without duplicate session`,{skip:!linux},async()=>{
 const f=await createMainV3Fixture({auth:true,contacts:1});let app,context,recovery;
 try{
  app=await application(f);let session='';
  if(action==='logout'){const result=await app.request('/api/auth/login',{body:login});assert.equal(result.status,200);session=cookie(result.cookie);}
  const id=randomUUID(),body=action==='login'?login:{},path=`/api/auth/${action}`;
  f.holdConfirm();const lost=await app.request(path,{body,id,cookie:session});assert.equal(lost.status,503);assert.equal(lost.cookie,null);
  await app.close();app=null;
  const reserves=f.calls.filter(x=>x==='reserve').length;
  const before=rows(f,'SELECT * FROM login_operations');
  context=await f.load();assert.equal(context.status().recoveryRequired,true);recovery=createMainV3Supervisor(context,'recovery');f.releaseConfirm();assert.equal((await runOperationalCoordinatorRecovery(context,recovery)).reconciled,true);context.close();context=null;closeOperationalSupervisorSession(recovery);recovery=null;
  app=await application(f);const retry=await app.request(path,{body,id,cookie:session});assert.equal(retry.status,200);assert.deepEqual(retry.body,{ok:true});assert.equal(f.calls.filter(x=>x==='reserve').length,reserves);assert.deepEqual(rows(f,'SELECT * FROM login_operations'),before);
  if(action==='login')assert.equal(cookie(retry.cookie),`posta_session=${before[0].session_token}`);
  else {assert.equal(before[0].state,'revoked');assert.equal(before[0].session_token,null);assert.equal(rows(f,'SELECT * FROM logout_operations').length,1);}
 }finally{await app?.close();if(recovery)closeOperationalSupervisorSession(recovery);context?.close();await f.close();}
});

test('V4 missing, changed and replaced auth credentials fail closed; V3 cannot authorize auth writes',{skip:!linux},async()=>{
 const {chmodSync,readFileSync,writeFileSync,renameSync,unlinkSync}=await import('node:fs');const {join}=await import('node:path');
 for(const change of ['missing','digest','inode']){const f=await createMainV3Fixture({auth:true,contacts:1});let context;
 try{const path=join(f.credentialDirectory,'posta-intake-auth-key');if(change==='inode')context=await f.load();if(change==='missing')unlinkSync(path);else if(change==='digest'){chmodSync(path,0o600);writeFileSync(path,Buffer.alloc(32,24));chmodSync(path,0o400);}else{const bytes=readFileSync(path);renameSync(path,path+'.old');writeFileSync(path,bytes,{mode:0o400});}
 if(context)assert.throws(()=>context.status());else await assert.rejects(f.load());assert.equal(f.calls.filter(value=>value==='reserve').length,0);
 }finally{context?.close();await f.close();}}
 const f=await createMainV3Fixture({staging:true,contacts:1});let app;try{app=await application(f);assert.equal((await app.request('/api/session',{cookie:'posta_session=fixture-session'})).status,200);const result=await app.request('/api/auth/logout',{body:{},cookie:'posta_session=fixture-session'});assert.equal(result.status,503);assert.equal(result.cookie,null);assert.equal(f.calls.filter(value=>value==='reserve').length,0);}finally{await app?.close();await f.close();}
});

test('V4 key identity continuity rejects a different keyId after a durable logout tombstone',{skip:!linux},async()=>{
 const {chmodSync,readFileSync,writeFileSync}=await import('node:fs');const {join}=await import('node:path');const {createHash}=await import('node:crypto');const {canonicalMainCheckpointV2AnchorBytes,parseMainCheckpointV2Anchor,parseMainCheckpointV4Anchor}=await import('../server/intake/main-checkpoint-v2-anchor.mjs');
 const f=await createMainV3Fixture({auth:true,contacts:1});let app;
 try{app=await application(f);assert.equal((await app.request('/api/auth/logout',{body:{},cookie:'posta_session=fixture-session'})).status,200);await app.close();app=null;const path=join(f.credentialDirectory,'posta-intake-main-anchor'),original=readFileSync(path),anchor=parseMainCheckpointV4Anchor(original);assert.throws(()=>parseMainCheckpointV2Anchor(original));const bytes=canonicalMainCheckpointV2AnchorBytes({...anchor,authFingerprintKeyId:'different-key'});chmodSync(path,0o600);writeFileSync(path,bytes);chmodSync(path,0o400);const pin=join(f.root,'anchor.sha256');chmodSync(pin,0o644);writeFileSync(pin,createHash('sha256').update(bytes).digest('hex')+'\n');chmodSync(pin,0o444);await assert.rejects(f.load());assert.equal(f.calls.filter(value=>value==='reserve').length,1);}finally{await app?.close();await f.close();}
});

test('normal auth cookie authorizes a consent operation and logout removes that authority',{skip:!linux},async()=>{
 const f=await createMainV3Fixture({auth:true,contacts:1});let app;
 try{app=await application(f);const authenticated=await app.request('/api/auth/login',{body:login});assert.equal(authenticated.status,200);const session=cookie(authenticated.cookie),path=`/api/contacts/c/consent-operations/${randomUUID()}`;
 const accepted=await app.request(path,{cookie:session,body:{purpose:'marketing',evidence:'Consentimento sintético de fixture',consentConfirmed:true}});assert.equal(accepted.status,200);assert.equal(rows(f,'SELECT * FROM intake_consent_audit').length,1);
 assert.equal((await app.request('/api/auth/logout',{body:{},cookie:session})).status,200);
 assert.equal((await app.request(`/api/contacts/c/consent-operations/${randomUUID()}`,{cookie:session,body:{purpose:'marketing',evidence:'Não deve gravar',consentConfirmed:true}})).status,401);
 assert.equal(rows(f,'SELECT * FROM intake_consent_audit').length,1);assert.equal(f.calls.filter(value=>value==='reserve').length,3);
 }finally{await app?.close();await f.close();}
});

test('concurrent session inspection and logout serialize without stale authorization or extra reservations',{skip:!linux},async()=>{
 const f=await createMainV3Fixture({auth:true,contacts:1});let app;
 try{app=await application(f);const authenticated=await app.request('/api/auth/login',{body:login});assert.equal(authenticated.status,200);const session=cookie(authenticated.cookie);
 const results=await Promise.all([app.request('/api/session',{cookie:session}),app.request('/api/auth/logout',{body:{},cookie:session}),app.request('/api/session',{cookie:session})]);
 assert.equal(results[1].status,200);for(const result of [results[0],results[2]]){assert.equal(result.status,200);assert.ok(result.body.user===null||result.body.user.id==='actor');}
 for(let n=0;n<3;n++){const revoked=await app.request('/api/session',{cookie:session});assert.equal(revoked.status,200);assert.equal(revoked.body.user,null);}
 assert.equal(f.calls.filter(value=>value==='reserve').length,2);assert.equal(rows(f,'SELECT * FROM posta_freshness_log').length,2);
 }finally{await app?.close();await f.close();}
});

// Story 1.1.2, V04. These are independent synthetic target states, not a
// migration. Both use the fixture auth key and start without sessions.
test('V04 operational login distinguishes a password rotation from a new hash of the old password',{skip:!linux},async()=>{
 const {hashPasswordCredential}=await import('../server/password-credential.mjs');
 const replacement={...login,password:'senha-sintetica-substituta'};
 for(const rotate of [false,true]){
  const f=await createMainV3Fixture({auth:true,contacts:1,beforeSeal(db){
   db.exec('DELETE FROM sessions');
   const previous=db.prepare("SELECT password FROM users WHERE id='actor'").get().password;
   const candidate=hashPasswordCredential(rotate?replacement.password:login.password);
   assert.notEqual(candidate,previous);
   assert.equal(db.prepare("UPDATE users SET password=? WHERE id='actor'").run(candidate).changes,1);
  }});
  let app;
  try{
   app=await application(f);
   const oldCookie='posta_session=fixture-session';
   assert.equal((await app.request('/api/session',{cookie:oldCookie})).body.user,null);
   const old=await app.request('/api/auth/login',{body:login});
   if(!rotate){
    assert.equal(old.status,200);
    assert.equal((await app.request('/api/session',{cookie:cookie(old.cookie)})).body.user.id,'actor');
    continue;
   }
   assert.equal(old.status,401);
   assert.equal(old.cookie,null);
   assert.equal(rows(f,'SELECT 1 FROM sessions').length,0);
   assert.equal(rows(f,'SELECT 1 FROM login_operations').length,0);
   assert.equal(f.calls.includes('reserve'),false);
   const current=await app.request('/api/auth/login',{body:replacement});
   assert.equal(current.status,200);
   const session=cookie(current.cookie);
   const user=(await app.request('/api/session',{cookie:session})).body.user;
   assert.equal(user.id,'actor');
   assert.equal(user.tenant,'tenant');
   assert.equal(user.email,login.email);
   assert.equal((await app.request('/api/session',{cookie:oldCookie})).body.user,null);
   assert.equal((await app.request('/api/auth/login',{body:login,id:current.id})).status,401);
   assert.equal(rows(f,'SELECT 1 FROM sessions').length,1);
   assert.equal(rows(f,'SELECT 1 FROM login_operations').length,1);
  }finally{await app?.close();await f.close();}
 }
});
