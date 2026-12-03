import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign,verify} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {createTestHarness} from 'wrangler';
import {createSpoolKeyReservationFixture as fixture} from './helpers/spool-key-reservation-fixture.mjs';
import {buildOperationalSpoolKeyReservation as build} from '../server/intake/operational-spool-key-reservation.mjs';
import {operationalSpoolKeyWitnessPinsBytes,beginOperationalSpoolKeyWitnessObservation as begin,finishOperationalSpoolKeyWitnessObservation as finish} from '../server/intake/operational-spool-key-witness.mjs';
import {canonicalSpoolWitnessDocumentBytes as canonical,spoolKeyWitnessBootstrapSigningBytes,spoolKeyWitnessAdminSigningBytes,spoolKeyWitnessAuditSigningBytes,spoolKeyWitnessReceiptSigningBytes} from '../server/intake/spool-key-witness-admin-contract.mjs';

const sha=raw=>createHash('sha256').update(raw).digest('hex');
const keySha=key=>sha(key.export({type:'spki',format:'der'}));
const origin='https://spool-witness.example.test';
const binding='POSTA_SPOOL_KEY_WITNESS';
function scenario(){
  const administrative=generateKeyPairSync('ed25519'),observer=generateKeyPairSync('ed25519'),signer=generateKeyPairSync('ed25519'),access=generateKeyPairSync('rsa',{modulusLength:2048});
  const pins={authorityDomainId:'fixture-domain',objectId:'b'.repeat(64),witnessId:'spool-global-only',observerKeyId:keySha(observer.publicKey),signingKeySha256:keySha(signer.publicKey)};
  const witnessPinsSha256=sha(operationalSpoolKeyWitnessPinsBytes(pins));
  const first=fixture({pair:administrative,witnessPinsSha256}),plan=build(first.input);
  const state={protocol:'POSTA_SPOOL_KEY_WITNESS_STATE_V1',...pins,root:first.input.root,table:first.input.table,initialGlobalHead:first.input.globalHead};
  const config={version:1,protocol:'POSTA_SPOOL_KEY_WITNESS_DEPLOYMENT_V1',state,origin,auditPrincipalArn:'arn:aws:sts::620444453976:assumed-role/RegistryObserver/synthetic-session',administrativeKeySha256:keySha(administrative.publicKey),independentFloorSha256:'f'.repeat(64),access:{issuer:'https://fixture.cloudflareaccess.com',jwks:[{...access.publicKey.export({format:'jwk'}),kid:'fixture',alg:'RS256',use:'sig'}],observe:{audience:'spool-observe',serviceTokenId:'1'.repeat(32)+'.access'},admin:{audience:'spool-admin',serviceTokenId:'2'.repeat(32)+'.access'}}};
  const bytes=canonical(config),configSha=sha(bytes);
  const env={NODE_ENV:'production',POSTA_SPOOL_WITNESS_MODE:'operational-spool-key-candidate-v1',POSTA_SPOOL_WITNESS_CONFIGURATION_JSON:bytes.toString(),POSTA_SPOOL_WITNESS_CONFIGURATION_SHA256:configSha,POSTA_SPOOL_ADMIN_KEY_SHA256:keySha(administrative.publicKey),POSTA_SPOOL_ADMIN_PUBLIC_KEY_SPKI_B64:administrative.publicKey.export({type:'spki',format:'der'}).toString('base64'),POSTA_SPOOL_OBSERVER_PUBLIC_KEY_SPKI_B64:observer.publicKey.export({type:'spki',format:'der'}).toString('base64'),POSTA_SPOOL_WITNESS_PRIVATE_KEY_PKCS8_B64:signer.privateKey.export({type:'pkcs8',format:'der'}).toString('base64'),POSTA_SPOOL_BOOTSTRAP_SIGNATURE:sign(null,spoolKeyWitnessBootstrapSigningBytes(config),administrative.privateKey).toString('base64url')};
  const genesis={currentGlobalHead:first.input.globalHead,items:[plan.expectedItems[0],{...plan.expectedItems[1],version:{N:first.input.globalHead.version},digest:{S:first.input.globalHead.digest}}]};
  const advanced={currentGlobalHead:plan.nextGlobalHead,items:plan.expectedItems};
  const token=role=>{
    const now=Math.floor(Date.now()/1000),cap=config.access[role];
    const unsigned=Buffer.from(JSON.stringify({alg:'RS256',kid:'fixture',typ:'JWT'})).toString('base64url')+'.'+Buffer.from(JSON.stringify({type:'app',aud:[cap.audience],exp:now+300,iss:config.access.issuer,common_name:cap.serviceTokenId,iat:now-1,sub:''})).toString('base64url');
    return unsigned+'.'+sign('RSA-SHA256',Buffer.from(unsigned),access.privateKey).toString('base64url');
  };
  const command=(action,n,snapshot,expectedHead,changes={})=>{
    const now=Date.now(),issuedAt=new Date(now-1000).toISOString(),expiresAt=new Date(now+60000).toISOString();
    const payload={protocol:'POSTA_SPOOL_KEY_AUDIT_EVIDENCE_V1',...Object.fromEntries(['authorityDomainId','objectId','witnessId','observerKeyId'].map(k=>[k,pins[k]])),table:state.table,head:snapshot.currentGlobalHead,snapshotSha256:sha(canonical(snapshot)),principalArn:config.auditPrincipalArn,observedAt:new Date(now).toISOString()};
    const evidence={payload,signature:sign(null,spoolKeyWitnessAuditSigningBytes(payload),observer.privateKey).toString('base64url')};
    const value={protocol:'POSTA_SPOOL_KEY_WITNESS_ADMIN_V1',action,operationId:`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`,nonce:sha(String(n)),configurationSha256:configSha,expectedHead,snapshotSha256:sha(canonical(snapshot)),evidenceSha256:sha(canonical(evidence)),issuedAt,expiresAt,...changes};
    return {command:value,signature:sign(null,spoolKeyWitnessAdminSigningBytes(value),administrative.privateKey).toString('base64url'),snapshot,evidence};
  };
  const request=head=>begin({pins,publicKey:signer.publicKey,expectedHead:head,timeoutMs:5000});
  const resignEvidence=(envelope,patch)=>{
    const payload={...envelope.evidence.payload,...patch};
    const evidence={payload,signature:sign(null,spoolKeyWitnessAuditSigningBytes(payload),observer.privateKey).toString('base64url')};
    const value={...envelope.command,evidenceSha256:sha(canonical(evidence))};
    return {...envelope,command:value,signature:sign(null,spoolKeyWitnessAdminSigningBytes(value),administrative.privateKey).toString('base64url'),evidence};
  };
  return {env,config,pins,signer,genesis,advanced,token,command,request,resignEvidence};
}
async function harness(f,overrides={}){
  const runtime=await createTestHarness({root:fileURLToPath(new URL('../',import.meta.url)),workers:[{config:{name:'posta-spool-key-workerd',main:fileURLToPath(new URL('./helpers/spool-key-witness-bootstrap-workerd-fixture.mjs',import.meta.url)),compatibility_date:'2026-11-14',compatibility_flags:['nodejs_compat'],define:{'process.env.NODE_ENV':'"production"'},workers_dev:false,preview_urls:false,vars:{...f.env,...overrides},durable_objects:{bindings:[{name:binding,class_name:'FixtureSpoolKeyWitness'}]},exports:{FixtureSpoolKeyWitness:{type:'durable-object',storage:'sqlite'}}}}]});
  await runtime.listen();return runtime;
}
async function activateNormal(runtime){await runtime.update(current=>({...current,workers:current.workers.map(worker=>({...worker,config:{...worker.config,main:fileURLToPath(new URL('./helpers/spool-key-witness-workerd-fixture.mjs',import.meta.url))}}))}));}
const send=(runtime,f,path,role,value)=>runtime.fetch(origin+path,{method:'POST',headers:{'content-type':'application/json','cf-access-jwt-assertion':f.token(role)},body:canonical(value)});
async function observe(runtime,f,head){
  const handle=f.request(head),response=await send(runtime,f,'/spool-key/v1/observe','observe',handle.request);
  assert.equal(response.status,200);const bytes=Buffer.from(await response.arrayBuffer()),now=Date.now();
  const value=finish(handle,bytes,{lowerMs:now,upperMs:now+1});assert.equal(value.authorityCurrent,false);return value;
}
async function receipt(response,f){
  assert.equal(response.status,200);const value=await response.json();assert.equal(verify(null,spoolKeyWitnessReceiptSigningBytes(value.receipt),f.signer.publicKey,Buffer.from(value.signature,'base64url')),true);assert.equal(value.receipt.ack,false);return value.receipt;
}

test('Workerd real storage: signed explicit genesis, readonly observer, advance, dropped receipt and eviction replay',{timeout:30000},async t=>{
  const f=scenario(),runtime=await harness(f);t.after(()=>runtime.close());
  assert.equal((await send(runtime,f,'/spool-key/v1/observe','observe',f.request(f.genesis.currentGlobalHead).request)).status,503);
  const genesis=f.command('provision',1,f.genesis,null);
  assert.equal((await send(runtime,f,'/spool-key/v1/bootstrap','observe',genesis)).status,503);
  await receipt(await send(runtime,f,'/spool-key/v1/bootstrap','admin',genesis),f);await activateNormal(runtime);
  await observe(runtime,f,f.genesis.currentGlobalHead);
  assert.equal((await send(runtime,f,'/spool-key/v1/observe','admin',f.request(f.genesis.currentGlobalHead).request)).status,503);
  const advance=f.command('advance',2,f.advanced,f.genesis.currentGlobalHead);
  const dropped=await send(runtime,f,'/spool-key/v1/admin','admin',advance);assert.equal(dropped.status,200);await dropped.body.cancel();
  await runtime.getWorker().evictDurableObject(binding,{name:f.pins.objectId});
  await observe(runtime,f,f.advanced.currentGlobalHead);
  const replay=await receipt(await send(runtime,f,'/spool-key/v1/admin','admin',advance),f);assert.equal(replay.repeated,true);
  assert.equal((await send(runtime,f,'/spool-key/v1/admin','admin',f.command('advance',3,f.genesis,f.advanced.currentGlobalHead))).status,503);
  assert.equal((await send(runtime,f,'/spool-key/v1/admin','admin',f.command('provision',4,f.genesis,null))).status,503);
  await observe(runtime,f,f.advanced.currentGlobalHead);
});

test('Workerd refuses incomplete audit, wrong evidence origin, nonce fork and main routes without modifying head',{timeout:30000},async t=>{
  const f=scenario(),runtime=await harness(f);t.after(()=>runtime.close());
  const genesis=f.command('provision',1,f.genesis,null);await receipt(await send(runtime,f,'/spool-key/v1/bootstrap','admin',genesis),f);await activateNormal(runtime);
  const missing={...f.advanced,items:f.advanced.items.filter(row=>!row.sk.S.startsWith('MATERIAL#'))};
  assert.equal((await send(runtime,f,'/spool-key/v1/admin','admin',f.command('advance',2,missing,f.genesis.currentGlobalHead))).status,503);
  const forged=f.resignEvidence(f.command('advance',3,f.advanced,f.genesis.currentGlobalHead),{principalArn:'arn:aws:sts::620444453976:assumed-role/Other/synthetic-session'});
  assert.equal((await send(runtime,f,'/spool-key/v1/admin','admin',forged)).status,503);
  const fork=f.command('advance',4,f.advanced,f.genesis.currentGlobalHead,{nonce:genesis.command.nonce});
  assert.equal((await send(runtime,f,'/spool-key/v1/admin','admin',fork)).status,503);
  await observe(runtime,f,f.genesis.currentGlobalHead);
  assert.equal((await send(runtime,f,'/v2/witness/admin','admin',genesis)).status,503);
  const observerMutation={...f.request(f.genesis.currentGlobalHead).request,snapshot:f.advanced};
  assert.equal((await send(runtime,f,'/spool-key/v1/observe','observe',observerMutation)).status,503);
  await observe(runtime,f,f.genesis.currentGlobalHead);
  const expired=f.command('advance',5,f.advanced,f.genesis.currentGlobalHead,{issuedAt:new Date(Date.now()-60000).toISOString(),expiresAt:new Date(Date.now()-1).toISOString()});
  assert.equal((await send(runtime,f,'/spool-key/v1/admin','admin',expired)).status,503);
  const contenders=[f.command('advance',6,f.advanced,f.genesis.currentGlobalHead),f.command('advance',7,f.advanced,f.genesis.currentGlobalHead)];
  const results=await Promise.all(contenders.map(value=>send(runtime,f,'/spool-key/v1/admin','admin',value)));
  assert.deepEqual(results.map(value=>value.status).sort(),[200,503]);
  for(const response of results)await response.arrayBuffer();
  await observe(runtime,f,f.advanced.currentGlobalHead);
});

test('unsigned or swapped deployment pins fail before creating witness state',{timeout:30000},async t=>{
  const f=scenario(),runtime=await harness(f,{POSTA_SPOOL_BOOTSTRAP_SIGNATURE:'A'.repeat(86)});t.after(()=>runtime.close());
  assert.equal((await send(runtime,f,'/spool-key/v1/bootstrap','admin',f.command('provision',1,f.genesis,null))).status,503);
  assert.equal((await send(runtime,f,'/spool-key/v1/observe','observe',f.request(f.genesis.currentGlobalHead).request)).status,503);
});


test('regular runtime with absent storage refuses both valid genesis replay and automatic creation',{timeout:30000},async t=>{
  const f=scenario(),runtime=await harness(f);t.after(()=>runtime.close());await activateNormal(runtime);
  const genesis=f.command('provision',1,f.genesis,null);
  assert.equal((await send(runtime,f,'/spool-key/v1/admin','admin',genesis)).status,503);
  assert.equal((await send(runtime,f,'/spool-key/v1/bootstrap','admin',genesis)).status,503);
  assert.equal((await send(runtime,f,'/spool-key/v1/observe','observe',f.request(f.genesis.currentGlobalHead).request)).status,503);
});
