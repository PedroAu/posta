// Fixed administrative observations and intent-bound transition CAS.
// No action selects files, starts services or grants admission. The operational
// loader must independently reobserve after offline selection.
import {createHash,createPublicKey} from 'node:crypto';
import {constants,openSync,closeSync,fstatSync,lstatSync,readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {DynamoDBClient,TransactGetItemsCommand,TransactWriteItemsCommand} from '@aws-sdk/client-dynamodb';
import {STSClient,GetCallerIdentityCommand} from '@aws-sdk/client-sts';
import {parseStrictJson} from '../server/intake/strict-json.mjs';
import {capturePlainData} from '../server/plain-data.mjs';
import {inspectFreshnessTable} from '../server/intake/freshness-table-inspection.mjs';
import {assertOperationalAuthorityHandoverClosed,verifyOperationalAuthorityHandoverClosed} from '../server/intake/operational-authority-handover-closed-contract.mjs';
import {buildOperationalAuthorityHandoverClosedTransaction,buildOperationalAuthorityPredecessorCloseTransaction,inspectOperationalAuthorityPredecessorActiveObservation,buildOperationalAuthorityHandoverClosedObservation,inspectOperationalAuthorityHandoverClosedObservation,inspectOperationalAuthorityHandoverPredecessorObservation} from '../server/intake/operational-authority-handover-closed-transaction.mjs';
import {buildOperationalAuthorityHandoverFinalizationV2Transaction,buildOperationalAuthorityHandoverFinalizationV2Observation,inspectOperationalAuthorityHandoverFinalizationV2Observation,buildOperationalAuthorityCurrentGenerationV2Observation,matchesOperationalAuthorityCurrentGenerationV2Observation} from '../server/intake/operational-authority-handover-finalization-v2.mjs';
import {parseMainCheckpointAnchor} from '../server/intake/main-checkpoint-v2-anchor.mjs';
const directory='/var/lib/posta-main-checkpoint-migration';
const sha=raw=>createHash('sha256').update(raw).digest('hex');
const fail=()=>{throw Error('Checkpoint administrative authority unavailable.');};
const exact=(value,keys)=>{const result=capturePlainData(value,keys);if(Object.keys(result).length!==keys.length)fail();return result;};
function identity(info){return [info.dev,info.ino,info.mode,info.uid,info.gid,info.nlink,info.size,info.mtimeNs,info.ctimeNs].join(':');}
function canonical(value){if(Array.isArray(value))return value.map(canonical);if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));return value;}
function configValue(input){
 const config=exact(input,['version','protocol','account','region','principalArn','handoverSha256','authorityKeySha256','timeoutMs']);
 if(config.version!==1||config.protocol!=='POSTA_MAIN_CHECKPOINT_ADMINISTRATIVE_AUTHORITY_V1'||!/^\d{12}$/.test(config.account)||!/^arn:aws:sts::\d{12}:assumed-role\/[A-Za-z0-9+=,.@_-]{1,64}\/[A-Za-z0-9+=,.@_-]{2,64}$/.test(config.principalArn)||config.principalArn.split(':')[4]!==config.account||!/^([a-z]{2})(?:-gov)?-[a-z]+-\d+$/.test(config.region)||!['handoverSha256','authorityKeySha256'].every(name=>/^[a-f0-9]{64}$/.test(config[name]))||!Number.isSafeInteger(config.timeoutMs)||config.timeoutMs<1||config.timeoutMs>30000)fail();return Object.freeze(config);
}
function targetPlan(input){
 const names=['protocol','installationId','tenantId','storeId','generationId','epochId','policyVersion','mainPath','ownerEmail','maxRows','maxBytes','maxJournalEntries','genesis'];
 const auth=input?.protocol==='POSTA_MAIN_CHECKPOINT_TARGET_PLAN_V2';
 const value=exact(input,auth?[...names,'authFingerprintKeyId','authFingerprintKeySha256']:names),head=exact(value.genesis,['position','version','commitment','snapshot']);
 if(auth&&(!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.authFingerprintKeyId)||typeof value.authFingerprintKeyId!=='string'||typeof value.authFingerprintKeySha256!=='string'||!/^[a-f0-9]{64}$/.test(value.authFingerprintKeySha256)))fail();
 if(value.protocol!==(auth?'POSTA_MAIN_CHECKPOINT_TARGET_PLAN_V2':'POSTA_MAIN_CHECKPOINT_TARGET_PLAN_V1')||value.storeId!=='main'||value.mainPath!=='/var/lib/posta-intake-coordinator/main.sqlite'||!['installationId','tenantId','generationId','epochId','policyVersion'].every(name=>typeof value[name]==='string'&&/^[A-Za-z0-9._-]{1,128}$/.test(value[name]))||typeof value.ownerEmail!=='string'||value.ownerEmail.length>254||!value.ownerEmail.includes('@')||!['maxRows','maxBytes','maxJournalEntries'].every(name=>Number.isSafeInteger(value[name])&&value[name]>0)||!['position','version'].every(name=>typeof head[name]==='string'&&/^(0|[1-9][0-9]{0,19})$/.test(head[name])&&BigInt(head[name])<(1n<<64n))||!['commitment','snapshot'].every(name=>typeof head[name]==='string'&&/^[a-f0-9]{64}$/.test(head[name])))fail();
 return Object.freeze({...value,genesis:Object.freeze(head)});
}
function requireAnchor(anchor,verified,config){
 const p=assertOperationalAuthorityHandoverClosed(verified).payload;
 if(p.table.account!==config.account||p.table.region!==config.region||verified.digest!==config.handoverSha256||anchor.installationId!==p.installationId||anchor.storeId!==p.storeId||anchor.generationId!==p.newGenerationId||anchor.epochId!==p.newEpochId||Object.keys(p.newGenesis).some(name=>anchor.genesis[name]!==p.newGenesis[name]))fail();
 return {expectedVersion:anchor.genesis.version,previousPosition:anchor.genesis.position,previousCommitment:anchor.genesis.commitment};
}
export function administrativeAuthorityTransaction(verified,action){
 if(!['close-predecessor','handover','finalize'].includes(action))fail();
 const request=action==='close-predecessor'?buildOperationalAuthorityPredecessorCloseTransaction(verified):action==='handover'?buildOperationalAuthorityHandoverClosedTransaction(verified):buildOperationalAuthorityHandoverFinalizationV2Transaction(verified);
 return {...request,ClientRequestToken:sha(Buffer.from('posta/main-migration/'+action+'/'+verified.digest)).slice(0,32)};
}
async function observe({config,verified,anchor,dynamo,sts,assertPins,action='observe-current',intent}) {
 config=configValue(config);const head=requireAnchor(anchor,verified,config),controller=new AbortController();let timer;
 const check=()=>{if(controller.signal.aborted||assertPins()!==true)fail();};
 try {
  return await Promise.race([(async()=>{
   check();const principal=await sts.send(new GetCallerIdentityCommand({}),{abortSignal:controller.signal});check();
   if(principal?.$metadata?.httpStatusCode!==200||principal.Account!==config.account||principal.Arn!==config.principalArn)fail();
   const client={send(command){check();return dynamo.send(command,{abortSignal:controller.signal});}};
   const before=await inspectFreshnessTable({client,anchor:verified.payload.table,timeoutMs:config.timeoutMs});check();if(before.matches!==true)fail();
   let result;
   if(action==='observe-current'){
    const response=await client.send(new TransactGetItemsCommand(buildOperationalAuthorityCurrentGenerationV2Observation(verified)));check();
    if(!matchesOperationalAuthorityCurrentGenerationV2Observation(verified,head,response))fail();
    result={protocol:'POSTA_MAIN_CHECKPOINT_ADMINISTRATIVE_OBSERVATION_V1',transport:'RESPONSE_RECEIVED',remoteState:'CONFIRMED',handoverSha256:verified.digest,head:Object.freeze({...anchor.genesis}),admission:false,send:false};
   }else if(action==='observe-transition'){
    const final=await client.send(new TransactGetItemsCommand(buildOperationalAuthorityHandoverFinalizationV2Observation(verified)));check();
    if(inspectOperationalAuthorityHandoverFinalizationV2Observation(verified,final).finalized===true){
     result={observed:'FINALIZED',handoverSha256:verified.digest,finalization:{protocol:'POSTA_MAIN_CHECKPOINT_FINALIZATION_EVIDENCE_V1',handoverSha256:verified.digest,response:{$metadata:{httpStatusCode:200},Responses:final.Responses.map(canonical)}}};
    }else{
     const response=await client.send(new TransactGetItemsCommand(buildOperationalAuthorityHandoverClosedObservation(verified)));check();
     const closed=inspectOperationalAuthorityHandoverClosedObservation(verified,response);
     if(closed.handoverRecorded===true)result={observed:'HANDOVER',handoverSha256:verified.digest};
     else if(inspectOperationalAuthorityHandoverPredecessorObservation(verified,response).observed==='PREDECESSOR_CLOSED')result={observed:'PREDECESSOR_CLOSED',handoverSha256:verified.digest};
     else if(inspectOperationalAuthorityPredecessorActiveObservation(verified,response).observed==='PREDECESSOR_ACTIVE')result={observed:'PREDECESSOR_ACTIVE',handoverSha256:verified.digest};
     else fail();
    }
   }else if(['close-predecessor','handover','finalize'].includes(action)){
    const request=administrativeAuthorityTransaction(verified,action);
    const wanted=sha(Buffer.from(JSON.stringify(request)+'\n'));
    if(!intent||intent.protocol!=='POSTA_MAIN_CHECKPOINT_CAS_INTENT_V1'||intent.action!==action||intent.handoverSha256!==verified.digest||intent.requestSha256!==wanted)fail();
    const response=await client.send(new TransactWriteItemsCommand(request));check();
    if(response?.$metadata?.httpStatusCode!==200)fail();
    result={observed:'WRITE_RETURNED',handoverSha256:verified.digest,requestSha256:wanted};
   }else fail();
   const after=await inspectFreshnessTable({client,anchor:verified.payload.table,timeoutMs:config.timeoutMs});check();if(after.matches!==true)fail();
   return Object.freeze({...result,admission:false,send:false});
  })(),new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('Checkpoint administrative authority unavailable.'));},config.timeoutMs);})]);
 }catch{fail();}finally{controller.abort();clearTimeout(timer);dynamo.destroy();sts.destroy();}
}
export function loadMainCheckpointAdministrativeInputs(action='observe-current'){
 if(process.platform!=='linux'||process.geteuid()!==0||process.env.NODE_ENV!=='production'||!['observe-current','observe-transition','close-predecessor','handover','finalize','build-target','materialize','validate'].includes(action))fail();
 const held=[];
 const read=(name,mode,max)=>{
  const path=directory+'/'+name;
  for(const parent of ['/','/var','/var/lib',directory]){const info=lstatSync(parent);if(!info.isDirectory()||info.uid!==0||(info.mode&0o022))fail();}
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);held.push({fd,path});
  const info=fstatSync(fd,{bigint:true});
  if(!info.isFile()||info.uid!==0n||info.nlink!==1n||(Number(info.mode)&0o7777)!==mode||info.size<1n||info.size>BigInt(max))fail();
  const raw=readFileSync(fd);const record=held.at(-1);record.raw=raw;record.identity=identity(info);
  if(identity(lstatSync(path,{bigint:true}))!==record.identity||identity(fstatSync(fd,{bigint:true}))!==record.identity||raw.length!==Number(info.size))fail();return raw;
 };
 const close=()=>{for(const entry of held){entry.raw?.fill(0);closeSync(entry.fd);}};
 try{
  const raw=read('administrative-authority.json',0o400,65536),pin=read('administrative-authority.sha256',0o444,65);
  if(pin.toString('ascii')!==sha(raw)+'\n')fail();
  const config=configValue(parseStrictJson(raw,{maxBytes:65536,maxDepth:5}));if(!raw.equals(Buffer.from(JSON.stringify(canonical(config))+'\n')))fail();
  const publicKeyBytes=read('administrative-authority-public-key.pem',0o444,16384);if(sha(publicKeyBytes)!==config.authorityKeySha256)fail();
  const envelope=read('authority-handover.json',0o444,65536);
  const verified=verifyOperationalAuthorityHandoverClosed({envelope:parseStrictJson(envelope,{maxBytes:65536,maxDepth:8}),publicKey:createPublicKey(publicKeyBytes),expectedDigest:config.handoverSha256});
  const anchor=action==='observe-current'||action==='validate'?parseMainCheckpointAnchor(read('anchor.json',0o444,65536)):targetPlan(parseStrictJson(read('target-plan.json',0o400,65536),{maxBytes:65536,maxDepth:5}));requireAnchor(anchor,verified,config);
  const intent=['close-predecessor','handover','finalize'].includes(action)?exact(parseStrictJson(read(action+'-intent.json',0o400,16384),{maxBytes:16384,maxDepth:4}),['protocol','migrationId','action','handoverSha256','requestSha256']):undefined;
  const credentials=exact(parseStrictJson(read('administrative-authority-credentials.json',0o400,16384),{maxBytes:16384,maxDepth:3}),['accessKeyId','secretAccessKey','sessionToken','expiration']);
  if(!Object.values(credentials).every(value=>typeof value==='string')||!/^ASIA[A-Z0-9]{16}$/.test(credentials.accessKeyId)||!/^[-A-Za-z0-9/+=]{40}$/.test(credentials.secretAccessKey)||!/^[-A-Za-z0-9/+=]{1,8192}$/.test(credentials.sessionToken)||!Number.isFinite(Date.parse(credentials.expiration)))fail();
  const assertPins=()=>{
   if(process.platform!=='linux'||process.geteuid()!==0||process.env.NODE_ENV!=='production'||Date.parse(credentials.expiration)<=Date.now())fail();
   for(const entry of held)if(identity(fstatSync(entry.fd,{bigint:true}))!==entry.identity||identity(lstatSync(entry.path,{bigint:true}))!==entry.identity)fail();return true;
  };assertPins();
  return {config,verified,anchor,credentials,assertPins,close,read,intent};
 }catch(error){close();throw error;}
}
export async function observeMainCheckpointAdministrativeAuthority(action='observe-current'){
 if(!['observe-current','observe-transition','close-predecessor','handover','finalize'].includes(action))fail();
 if(process.platform!=='linux'||process.geteuid()!==0||process.env.NODE_ENV!=='production'||process.env.NODE_OPTIONS||process.env.AWS_LAMBDA_FUNCTION_NAME)fail();
 const material=loadMainCheckpointAdministrativeInputs(action);let dynamo,sts;
 try{
  const options={region:material.config.region,credentials:()=>{material.assertPins();return Promise.resolve({...material.credentials,expiration:new Date(material.credentials.expiration)});},maxAttempts:1,ignoreConfiguredEndpointUrls:true,useFipsEndpoint:false,useDualstackEndpoint:false};
  dynamo=new DynamoDBClient(options);sts=new STSClient(options);
  return await observe({...material,dynamo,sts,action});
 }catch{fail();}finally{dynamo?.destroy();sts?.destroy();material.close();}
}
// The fake AWS boundary is unavailable to the productive command.
export async function observeMainCheckpointAdministrativeAuthorityFixture(options){
 if(process.env.NODE_ENV!=='test'||process.env.POSTA_TEST_SLICE!=='1'||process.env.AWS_LAMBDA_FUNCTION_NAME)fail();
 return observe(options);
}
if(process.argv[1]?.endsWith('/main-checkpoint-administrative-authority.mjs')&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{if(process.argv.length!==3)fail();process.stdout.write(JSON.stringify(await observeMainCheckpointAdministrativeAuthority(process.argv[2]))+'\n');}
 catch{process.stderr.write('Checkpoint administrative authority unavailable.\n');process.exitCode=1;}
}
