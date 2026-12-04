import {once} from 'node:events';
import {createOperationalClosedIntakeServer} from '../../server/intake/receiver.mjs';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './operational-main-v3-fixture.mjs';
import {executeOperationalScheduleTick} from '../../server/intake/operational-main-coordinator-context-engine.mjs';
import {closeOperationalSupervisorSession} from '../../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../../server/intake/operational-provider-diagnostics-channel.mjs';
import {createOperationalIngressStagingFixture,submitOperationalIngressStaging,closeOperationalIngressChannel} from '../../server/intake/operational-ingress-staging-channel.mjs';
import {createSnsNotificationVerifier,closeSnsNotificationVerifier} from '../../server/intake/sns-notification-verifier.mjs';
import {processOperationalIngressStagingClosed} from '../../server/intake/operational-ingress-coordinator.mjs';
import {syntheticSnsSignature} from './synthetic-sns-signature.mjs';
if(process.env.NODE_ENV!=='test'||process.platform!=='linux')throw new Error('fixture unavailable');
const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,revisionIdentity:true,contacts:1});
let context,session,diagnostics,coordinator,receiver,verifier,server;
try{
 context=await f.load();session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
 for(const step of ['compact-start','compact-page','compact-activate','initial','publish'])assert.equal((await executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config)).value.step,step);
 const db=new DatabaseSync(f.mainPath,{readOnly:true});let token;try{token=db.prepare('SELECT token FROM jobs').get().token;}finally{db.close();}
 coordinator=createOperationalIngressStagingFixture(32,'coordinator');receiver=createOperationalIngressStagingFixture(33,'receiver');
 const signature=syntheticSnsSignature();let revoke=false;
 const makeVerifier=()=>createSnsNotificationVerifier({...signature,fetchCertificate:async()=>{if(revoke)closeOperationalSupervisorSession(session);return new Response(signature.certificate);}});
 server=createOperationalClosedIntakeServer({channel:receiver,headersTimeoutMs:5000,bodyTimeoutMs:5000});server.listen(0,'127.0.0.1');await once(server,'listening');
 const url=`http://127.0.0.1:${server.address().port}`;
 verifier=makeVerifier();const calls=f.calls.filter(x=>x==='reserve').length;
 const exercise=async(kind,body,expected)=>{
  const [local,remote]=await Promise.all([processOperationalIngressStagingClosed(coordinator,context,session,verifier),submitOperationalIngressStaging(receiver,kind,body)]);
  assert.equal(local.verification,expected);assert.equal(local.persistenceConfirmed,false);assert.deepEqual(remote,{staged:true,httpStatus:503,ack:false,deletePermitted:false,send:false});
 };
 const httpExercise=async(path,body,contentType,expected)=>{
  const [local,response]=await Promise.all([processOperationalIngressStagingClosed(coordinator,context,session,verifier),fetch(url+path,{method:'POST',headers:{Connection:'close',...(contentType?{'Content-Type':contentType}:{})},body})]);
  assert.equal(response.status,503);assert.equal(local.verification,expected);assert.equal(local.persistenceConfirmed,false);assert.equal(local.ack,false);
 };
 await httpExercise(`/u/${encodeURIComponent(token)}`,undefined,undefined,'valid');
 await httpExercise('/u/unknown-token/one-click','List-Unsubscribe=One-Click','application/x-www-form-urlencoded','invalid');
 // The selected readset refuses an intermediate V2 business schema; ingress
 // remains diagnostic-only and cannot turn that refusal into persistence/ACK.
 const intermediate=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,contacts:1});
 let intermediateContext,intermediateSession;
 try{
  intermediateContext=await intermediate.load();intermediateSession=createMainV3Supervisor(intermediateContext,'normal',true);
  const prior=intermediate.calls.filter(x=>x==='reserve').length;
  const [local,remote]=await Promise.all([
   processOperationalIngressStagingClosed(coordinator,intermediateContext,intermediateSession,verifier),
   submitOperationalIngressStaging(receiver,'unsubscribe',Buffer.from('intermediate-v2-token')),
  ]);
  assert.equal(local.verification,'unavailable');assert.equal(local.httpStatus,503);
  assert.equal(local.persistenceConfirmed,false);assert.equal(local.ack,false);
  assert.equal(local.deletePermitted,false);assert.equal(local.send,false);
  assert.deepEqual(remote,{staged:true,httpStatus:503,ack:false,deletePermitted:false,send:false});
  assert.equal(intermediate.calls.filter(x=>x==='reserve').length,prior);
 }finally{if(intermediateSession)closeOperationalSupervisorSession(intermediateSession);intermediateContext?.close();await intermediate.close();}
 await exercise('unsubscribe',Buffer.from([255]),'unavailable');
 await httpExercise('/webhooks/ses',JSON.stringify(signature.envelope()),'text/plain; charset=UTF-8','valid');
 assert.equal((await fetch(url+'/webhooks/ses',{method:'POST',headers:{Connection:'close','Content-Type':'application/json'},body:'{"a":1,"a":2}'})).status,400);
 await exercise('sns',Buffer.from('{"Type":"Notification","Type":"Notification"}'),'invalid');
 // Fresh verifier avoids cache so the final case crosses certificate await.
 closeSnsNotificationVerifier(verifier);verifier=makeVerifier();revoke=true;
 await httpExercise('/webhooks/ses',JSON.stringify(signature.envelope()),'application/json','unavailable');
 assert.equal(f.calls.filter(x=>x==='reserve').length,calls);
 console.log(JSON.stringify({cases:7,realHttp:true,realSocketpair:true,realRsaVerification:true,mainSnapshotRead:true,fd6Revocation:true,newReserves:0,peerAuthenticated:false,persistenceConfirmed:false,ack:false,send:false}));
}finally{
 server?.closeAllConnections();if(server)await new Promise(resolve=>server.close(resolve));
 if(verifier)closeSnsNotificationVerifier(verifier);if(coordinator)closeOperationalIngressChannel(coordinator);if(receiver)closeOperationalIngressChannel(receiver);
 if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();
}
