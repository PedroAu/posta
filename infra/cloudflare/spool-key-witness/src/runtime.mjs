import {createHash,createPrivateKey,createPublicKey,sign} from 'node:crypto';
import {capturePlainData} from '../../../../server/plain-data.mjs';
import {parseStrictJson} from '../../../../server/intake/strict-json.mjs';
import {createOperationalSpoolKeyWitnessMode,isOperationalSpoolKeyWitnessMode} from '../../../../server/intake/operational-spool-key-witness-mode.mjs';
import {createSpoolKeyCloudflareAccessJwtVerifier,assertDistinctSpoolKeyCloudflareAccessJwtVerifiers} from '../../../../server/intake/experimental-cloudflare-access-jwt.mjs';
import {createSpoolKeyWitnessDurableStorage} from '../../../../server/intake/spool-key-witness-store.mjs';
import {canonicalSpoolWitnessDocumentBytes,spoolKeyWitnessBootstrapSigningBytes,spoolKeyWitnessReceiptSigningBytes,verifySpoolWitnessSignature,verifySpoolKeyWitnessAdminEnvelope,SPOOL_WITNESS_COMMAND_MAX_BYTES} from '../../../../server/intake/spool-key-witness-admin-contract.mjs';

const fail=()=>{throw Error('spool witness unavailable');};
const sha=raw=>createHash('sha256').update(raw).digest('hex');
const hash=/^[a-f0-9]{64}$/;
const exact=(raw,names)=>{const value=capturePlainData(raw,names);if(Object.keys(value).length!==names.length||names.some(name=>!Object.hasOwn(value,name)))fail();return value;};
const headers=Object.freeze({'content-type':'application/json; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff'});
export const unavailableSpoolWitness=()=>new Response('{"error":"unavailable"}',{status:503,headers});
function key(raw,privateKey=false){
  if(typeof raw!=='string'||raw.length>8192||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(raw))fail();
  const bytes=Buffer.from(raw,'base64');if(bytes.toString('base64')!==raw||bytes.length<32)fail();
  const value=privateKey?createPrivateKey({key:bytes,type:'pkcs8',format:'der'}):createPublicKey({key:bytes,type:'spki',format:'der'});
  if(value.type!==(privateKey?'private':'public')||value.asymmetricKeyType!=='ed25519')fail();return value;
}
const keySha=value=>sha(createPublicKey(value.type==='private'?value:value.export({type:'spki',format:'pem'})).export({type:'spki',format:'der'}));
function configuration(env,mode){
  if(!isOperationalSpoolKeyWitnessMode(mode)||typeof env.POSTA_SPOOL_WITNESS_CONFIGURATION_JSON!=='string'||Buffer.byteLength(env.POSTA_SPOOL_WITNESS_CONFIGURATION_JSON)>65536)fail();
  const bytes=Buffer.from(env.POSTA_SPOOL_WITNESS_CONFIGURATION_JSON);
  const config=exact(parseStrictJson(bytes,{maxBytes:65536,maxDepth:12}),['version','protocol','state','origin','auditPrincipalArn','administrativeKeySha256','independentFloorSha256','access']);
  if(config.version!==1||config.protocol!=='POSTA_SPOOL_KEY_WITNESS_DEPLOYMENT_V1'||!canonicalSpoolWitnessDocumentBytes(config).equals(bytes)||sha(bytes)!==env.POSTA_SPOOL_WITNESS_CONFIGURATION_SHA256)fail();
  const url=new URL(config.origin);
  if(url.protocol!=='https:'||url.origin!==config.origin||url.username||url.password||url.port||url.pathname!=='/'||url.search||url.hash||!hash.test(config.state?.objectId??'')||!hash.test(config.independentFloorSha256??''))fail();
  if(typeof config.auditPrincipalArn!=='string'||!/^arn:aws:sts::\d{12}:assumed-role\/[A-Za-z0-9+=,.@_-]{1,64}\/[A-Za-z0-9+=,.@_-]{2,64}$/.test(config.auditPrincipalArn)||config.auditPrincipalArn.split(':')[4]!==config.state.table?.account)fail();
  const admin=key(env.POSTA_SPOOL_ADMIN_PUBLIC_KEY_SPKI_B64),observer=key(env.POSTA_SPOOL_OBSERVER_PUBLIC_KEY_SPKI_B64);
  if(keySha(admin)!==config.administrativeKeySha256||keySha(admin)!==env.POSTA_SPOOL_ADMIN_KEY_SHA256||keySha(admin)!==config.state.root?.signerSha256||keySha(observer)!==config.state.observerKeyId||new Set([keySha(admin),keySha(observer),config.state.signingKeySha256]).size!==3)fail();
  verifySpoolWitnessSignature(spoolKeyWitnessBootstrapSigningBytes(config),env.POSTA_SPOOL_BOOTSTRAP_SIGNATURE,admin);
  const access=exact(config.access,['issuer','jwks','observe','admin']);
  const verifier=role=>{
    const value=exact(access[role],['audience','serviceTokenId']);
    if(typeof value.serviceTokenId!=='string'||!(/^[a-f0-9]{32}\.access$/).test(value.serviceTokenId))fail();
    return createSpoolKeyCloudflareAccessJwtVerifier(mode,{issuer:access.issuer,jwks:access.jwks,...value,clockSkewSeconds:30});
  };
  return {config,configurationSha256:sha(bytes),admin,observer,access:assertDistinctSpoolKeyCloudflareAccessJwtVerifiers(mode,verifier('observe'),verifier('admin'))};
}
function route(request,origin,ceremony=false){
  if(!(request instanceof Request)||request.method!=='POST')return null;
  const url=new URL(request.url);if(url.origin!==origin||url.username||url.password||url.search||url.hash)return null;
  if(ceremony)return url.pathname==='/spool-key/v1/bootstrap'?'admin':null;
  return url.pathname==='/spool-key/v1/observe'?'observe':url.pathname==='/spool-key/v1/admin'?'admin':null;
}
async function body(request,maximum){
  if(request.headers.get('content-type')!=='application/json'||!request.body)fail();
  const length=request.headers.get('content-length');
  if(length!==null&&(!/^(0|[1-9][0-9]*)$/.test(length)||Number(length)>maximum))fail();
  const reader=request.body.getReader(),chunks=[];let size=0,expired=false;
  const timer=setTimeout(()=>{expired=true;void reader.cancel().catch(()=>{});},5000);
  try{
    for(;;){const item=await reader.read();if(expired)fail();if(item.done)break;size+=item.value.byteLength;if(size>maximum)fail();chunks.push(item.value);}
    if(size===0||(length!==null&&size!==Number(length)))fail();
    const bytes=Buffer.concat(chunks);const value=parseStrictJson(bytes,{maxBytes:maximum,maxDepth:16});
    if(!canonicalSpoolWitnessDocumentBytes(value).equals(bytes))fail();return value;
  }finally{clearTimeout(timer);await reader.cancel().catch(()=>{});}
}
function router(env,ceremony){
  try{
    const mode=createOperationalSpoolKeyWitnessMode(env),material=configuration(env,mode),namespace=env.POSTA_SPOOL_KEY_WITNESS;
    if(typeof namespace?.getByName!=='function')fail();
    return Object.freeze({async fetch(request){try{
      if(!isOperationalSpoolKeyWitnessMode(mode))fail();
      const selected=route(request,material.config.origin,ceremony);if(!selected)fail();
      material.access[selected==='observe'?'observeVerifier':'adminVerifier'].verify(request.headers.get('cf-access-jwt-assertion'));
      return await namespace.getByName(material.config.state.objectId).fetch(request);
    }catch{return unavailableSpoolWitness();}}});
  }catch{return Object.freeze({fetch:async()=>unavailableSpoolWitness()});}
}
function durableObject(ctx,env,ceremony){
  const mode=createOperationalSpoolKeyWitnessMode(env),material=configuration(env,mode);
  if(ctx.id?.name!==material.config.state.objectId)fail();
  const signer=key(env.POSTA_SPOOL_WITNESS_PRIVATE_KEY_PKCS8_B64,true);
  if(keySha(signer)!==material.config.state.signingKeySha256)fail();
  const store=createSpoolKeyWitnessDurableStorage(ctx.storage,material.config.state,material.admin,signer);
  return Object.freeze({async fetch(request){try{
    if(!isOperationalSpoolKeyWitnessMode(mode))fail();
    const selected=route(request,material.config.origin,ceremony);if(!selected)fail();
    material.access[selected==='observe'?'observeVerifier':'adminVerifier'].verify(request.headers.get('cf-access-jwt-assertion'));
    const raw=await body(request,selected==='observe'?4096:SPOOL_WITNESS_COMMAND_MAX_BYTES);
    if(selected==='observe')return new Response(await store.observe(raw),{status:200,headers});
    const checked=verifySpoolKeyWitnessAdminEnvelope(raw,material.config,material.configurationSha256,material.admin,material.observer,Date.now());
    if(checked.action!==(ceremony?'provision':'advance'))fail();
    const result=await store.command(checked.action,checked.metadata,checked.snapshot);
    const receipt={protocol:'POSTA_SPOOL_KEY_WITNESS_RECEIPT_V1',...result,authorityCurrent:false,materialUnique:false,admission:false,ack:false,send:false};
    return new Response(canonicalSpoolWitnessDocumentBytes({receipt,signature:sign(null,spoolKeyWitnessReceiptSigningBytes(receipt),signer).toString('base64url')}),{status:200,headers});
  }catch{return unavailableSpoolWitness();}}});
}

export function createSpoolKeyWitnessRouter(env){return router(env,false);}
export function createSpoolKeyWitnessDurableObject(ctx,env){return durableObject(ctx,env,false);}
export function createSpoolKeyWitnessBootstrapRouter(env){return router(env,true);}
export function createSpoolKeyWitnessBootstrapDurableObject(ctx,env){return durableObject(ctx,env,true);}
