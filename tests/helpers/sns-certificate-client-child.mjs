import assert from 'node:assert/strict';import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync,readFileSync,chmodSync} from 'node:fs';import {join} from 'node:path';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './operational-main-v3-fixture.mjs';
import {assertOperationalMainCoordinatorContext,assertOperationalMainCertificateConfig,executeOperationalSnsVerification,executeOperationalPublicTokenLookup} from '../../server/intake/operational-main-coordinator-context-engine.mjs';
import {resolveOperationalSupervisorMode,closeOperationalSupervisorSession,assertOperationalSupervisorSession} from '../../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../../server/intake/operational-provider-diagnostics-channel.mjs';
import {createOperationalSnsCertificateMaterialFixture,closeOperationalSnsCertificateMaterial} from '../../server/intake/operational-sns-certificate-material.mjs';
import {createOperationalSnsCertificateChannelFixture,closeOperationalSnsCertificateChannel,fetchOperationalSnsCertificate} from '../../server/intake/operational-sns-certificate-channel.mjs';
import {createOperationalSnsNotificationVerifier,closeSnsNotificationVerifier,verifySnsNotificationBody} from '../../server/intake/sns-notification-verifier.mjs';
import {encodeSnsCertificateFrame} from '../../server/intake/sns-certificate-contract.mjs';
import {syntheticSnsSignature} from './synthetic-sns-signature.mjs';
const [root,mode]=process.argv.slice(2);if(process.env.NODE_ENV!=='test'||!['good','pin','revoke','bad-session','untrusted-ca','bad-url','eof-cache'].includes(mode))throw new Error('fixture unavailable');
const f=await createMainV3Fixture();let context,session,diagnostic,material,channel,verifier;
try{
 context=await f.load();session=createMainV3Supervisor(context,'normal',true,true);diagnostic=createMainV3Diagnostics(context);await resolveOperationalSupervisorMode(session,context);
 const identity=assertOperationalMainCoordinatorContext(context),directory=join(f.root,'certificate-credentials');mkdirSync(directory,{mode:0o700});
 const config={protocol:'POSTA_SNS_CERTIFICATE_CONFIG_V1',...Object.fromEntries(['installationId','tenantId','storeId','generationId','epochId','policyVersion'].map(key=>[key,identity[key]])),region:diagnostic.config.region,mainAnchorSha256:createHash('sha256').update(readFileSync(join(f.credentialDirectory,'posta-intake-main-anchor'))).digest('hex')};
 assert.throws(()=>assertOperationalMainCertificateConfig(context,{...config,mainAnchorSha256:'0'.repeat(64)}));
 const raw=encodeSnsCertificateFrame(config,8192);writeFileSync(join(directory,'posta-sns-certificate-config'),raw,{mode:0o400});writeFileSync(join(directory,'posta-sns-certificate-config-sha256'),createHash('sha256').update(raw).digest('hex')+'\n',{mode:0o400});
 material=createOperationalSnsCertificateMaterialFixture({directory,uid:process.getuid(),gid:process.getgid()});
 assert.throws(()=>createOperationalSnsCertificateChannelFixture(33,context,session,{},diagnostic.config));
 channel=createOperationalSnsCertificateChannelFixture(33,context,session,material,diagnostic.config);verifier=createOperationalSnsNotificationVerifier(channel);
 await assert.rejects(fetchOperationalSnsCertificate(channel,'https://evil.invalid/a.pem',{redirect:'error',signal:AbortSignal.timeout(5000)}));
 await assert.rejects(verifySnsNotificationBody({},Buffer.from('{}')));
 const signed=syntheticSnsSignature(diagnostic.config.topicArn);writeFileSync(join(root,'signing.pem'),signed.certificate);
 console.log(JSON.stringify({ready:true,config}));
 const body=Buffer.from(JSON.stringify(signed.envelope()));
 const pending=executeOperationalSnsVerification(context,session,verifier,body);
 await assert.rejects(executeOperationalPublicTokenLookup(context,session,{operation:'intake.unsubscribe.inspect',operationId:randomUUID(),session:'',payload:{token:'other-token'}}),error=>error.status===503);
 if(mode==='revoke')setTimeout(()=>closeOperationalSupervisorSession(session),75);
 if(['revoke','bad-session','untrusted-ca','bad-url'].includes(mode)){await assert.rejects(pending);}
 else{
  const evidence=await pending;assert.equal(evidence.envelope.Message,signed.envelope().Message);evidence.evidence.fill(0);assertOperationalSupervisorSession(session,context);
  if(mode==='eof-cache'){await new Promise(resolve=>setTimeout(resolve,750));await assert.rejects(executeOperationalSnsVerification(context,session,verifier,body));}
  else if(mode==='pin'){
   const path=join(directory,'posta-sns-certificate-config');chmodSync(path,0o600);writeFileSync(path,Buffer.from(raw.toString().replace('us-east-2','us-east-1')));chmodSync(path,0o400);
   await assert.rejects(executeOperationalSnsVerification(context,session,verifier,body));
  }else{const cached=await executeOperationalSnsVerification(context,session,verifier,body);cached.evidence.fill(0);}
 }
 assert.equal(f.calls.filter(value=>value==='reserve').length,0);
 console.log(JSON.stringify({mode,passed:true,ack:false,send:false}));
}finally{
 if(verifier)closeSnsNotificationVerifier(verifier);if(channel)closeOperationalSnsCertificateChannel(channel);if(material)closeOperationalSnsCertificateMaterial(material);
 if(diagnostic)closeProviderDiagnosticsChannel(diagnostic.channel);if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();
}
