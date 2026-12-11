import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync,
  readFileSync, readSync, realpathSync, writeFileSync,
} from 'node:fs';
import {dirname, isAbsolute, join} from 'node:path';
import {capturePlainData} from '../server/plain-data.mjs';
import {macV2} from '../server/intake/authenticated-row-multiset-v2.mjs';
import {campaignRevisionFixtureEnabled, FIXTURE_REVISION_RECEIPT_SCHEMA_PIN} from '../server/intake/operational-campaign-revision-fixture.mjs';
import {requireSynchronousGuard} from '../server/intake/guard-result.mjs';
import {deriveMainCheckpointV2Key} from '../server/intake/main-checkpoint-v2.mjs';
import {authenticateMainReceiptFixtureHead, receiveMainReceiptPossessionFixture} from '../server/intake/operational-main-receipt-possession-fixture.mjs';
import {assertOperationalAuthorityHandoverClosed} from '../server/intake/operational-authority-handover-closed-contract.mjs';
import {parseStrictJson} from '../server/intake/strict-json.mjs';
import {consumeMainReceiptCandidateContextFixture} from './main-checkpoint-receipt-candidate-fixture-loader.mjs';
import {exchangeMainReceiptBindingPeerFixture,inspectMainReceiptBindingPeerFixture} from './main-receipt-binding-peer-fixture.mjs';
import {
  assertReceiptMigrationCandidateMaterialDigests, assertReceiptMigrationSealedDescriptor, inspectReceiptMigrationSealedFile, verifyMainReceiptMigrationHistoricalMaterials,
} from './main-checkpoint-receipt-migration-materializer.mjs';

const authorities=new WeakMap(), contexts=new WeakMap(), leases=new Map();
const bindingProofs=new WeakMap(), pendingTransfers=new WeakSet(), possessions=new WeakMap();
const fail=()=>{throw new Error('Ativação 0019 da fixture indisponível.');};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const canonical=value=>Buffer.from(JSON.stringify(value)+'\n');
const equal=(a,b,fields)=>fields.every(key=>a?.[key]===b?.[key]);
const pick=(value,fields)=>Object.fromEntries(fields.map(key=>[key,value[key]]));
const noFollow=constants.O_NOFOLLOW;
const headFields=['position','version','commitment','snapshot'];
const pinFields=['dev','ino','uid','gid','nlink','mode'];
const stableFields=[...pinFields,'size','mtimeNs','ctimeNs'];
const identityFields=['installationId','storeId','generationId','epochId','policyVersion','integrityKey','maxRows','maxBytes'];
const intentName='activate-intent.json',terminalName='activate-terminal.json';
const intentProtocol='POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_INTENT_V2';
const terminalProtocol='POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_TERMINAL_V2';
const flags=Object.freeze({fixtureOnly:true,scopeAvailable:false,admission:false,send:false});
const proofFields=['protocol','op','challenge','handoverSha256','transport','remoteState','head'];
const bindingProtocol='POSTA_MAIN_RECEIPT_FIXTURE_BINDING_ELECTION_V1';
const bindingScopeFields=['installationId','storeId','generationId','epochId'];
const bindingValueFields=['bindingSha256','e2MaterialsSha256','mainDev','mainIno','handoverSha256'];
const bindingReplyFields=['protocol','op','challenge','scope','transport','state','winner'];

function requireFixture(){
  if(!campaignRevisionFixtureEnabled())fail();
}

function closeFds(...fds){
  for(const fd of fds)if(fd!==undefined)try{closeSync(fd);}catch{/* Continue releasing the other owned descriptors. */}
}

function pinStat(fd,path,mode,kind='file'){
  const data=fstatSync(fd,{bigint:true}),atPath=lstatSync(path,{bigint:true});
  if(!isAbsolute(path)||realpathSync(path)!==path||!equal(data,atPath,pinFields)||
      data.uid!==BigInt(process.getuid())||data.gid!==BigInt(process.getgid())||(data.mode&0o7777n)!==mode||
      (kind==='directory'? !data.isDirectory() : !data.isFile()||data.nlink!==1n))fail();
  return Object.freeze(Object.fromEntries(stableFields.map(key=>[key,String(data[key])])));
}

function rejectSidecars(path){
  for(const suffix of ['-wal','-shm','-journal']){
    try{lstatSync(path+suffix);}catch(error){if(error.code==='ENOENT')continue;throw error;}
    fail();
  }
}

function fdAccess(fd){
  const info=readFileSync(`/proc/self/fdinfo/${fd}`,'ascii');
  const match=/^flags:\s+([0-7]+)$/m.exec(info);
  if(!match)fail();
  return {info,mode:Number.parseInt(match[1],8)&3};
}

// A Linux flock on a distinct open-file description is excluded. This is
// cooperative containment of the fixture harness, not exclusion of host writers.
function acquireLease(candidate,fd){
  if(!Number.isSafeInteger(fd)||fd<3||leases.has(fd))fail();
  const directory=`${candidate.outputDirectory}.activation`,path=join(directory,'lease');
  let dirFd;
  try{
    if(!isAbsolute(directory))fail();
    dirFd=openSync(directory,constants.O_RDONLY|constants.O_DIRECTORY|noFollow);
    const dirPin=pinStat(dirFd,directory,0o700n,'directory');
    const lockPin=pinStat(fd,path,0o600n);
    const check=()=>{
      requireFixture();
      const {info,mode}=fdAccess(fd),lock=info.split('\n').find(line=>/^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+\d+\s+/.test(line));
      if(!lock||mode!==constants.O_RDWR||!lock.trimEnd().endsWith(`:${lockPin.ino} 0 EOF`)||
         !equal(dirPin,pinStat(dirFd,directory,0o700n,'directory'),pinFields)||
         !equal(lockPin,pinStat(fd,path,0o600n),stableFields))fail();
      requireSynchronousGuard(candidate.assertFence(),'Ativação 0019 da fixture indisponível.');
      return true;
    };
    check();
    if([...leases.values()].some(lease=>lease.path===path))fail();
    const lease={fd,dirFd,directory,path,check,pin:Object.freeze({path,...pick(lockPin,pinFields)})};
    leases.set(fd,lease);
    return lease;
  }catch(error){closeFds(dirFd,fd);throw error;}
}

function closeLease(lease){
  leases.delete(lease.fd);
  closeFds(lease.dirFd,lease.fd);
}

export function createReceiptActivationAuthorityFixture(verifiedHandover,exchange,bindingPeer,bindingHook){
  requireFixture();
  const handover=assertOperationalAuthorityHandoverClosed(verifiedHandover);
  if(typeof exchange!=='function'||(bindingHook!==undefined&&typeof bindingHook!=='function'))fail();
  const bindingInstance=assertBindingPeerScope(bindingPeer,handover);
  const capability=Object.freeze({});
  authorities.set(capability,{handover,exchange,bindingPeer,bindingInstance,bindingHook});
  return capability;
}

async function waitForAuthority(exchange){
  let timer;
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Resposta da autoridade da fixture indisponível.')),35000);});
  try{return await Promise.race([exchange(),timeout]);}
  finally{clearTimeout(timer);}
}

function assertBindingPeerScope(peer,handover){
  const {instance,scope}=inspectMainReceiptBindingPeerFixture(peer);
  const payload=handover.payload;
  if(!equal(scope,{...payload,generationId:payload.newGenerationId,epochId:payload.newEpochId},bindingScopeFields))fail();
  return instance;
}

function assertBindingAuthorityLive(authority){
  if(!authority||inspectMainReceiptBindingPeerFixture(authority.bindingPeer).instance!==authority.bindingInstance)fail();
}

function bindingResponse(request,response,scope,binding){
  const captured=capturePlainData(response,bindingReplyFields);
  if(!equal(request,captured,['protocol','op','challenge'])||captured.transport!=='RESPONSE_RECEIVED'||
     captured.state!=='ELECTED'||
     !equal(scope,capturePlainData(captured.scope,bindingScopeFields),bindingScopeFields)||
     !equal(binding,capturePlainData(captured.winner,bindingValueFields),bindingValueFields))fail();
}

async function exchangeBinding(check,authority,scope,op,binding){
  check();
  assertBindingAuthorityLive(authority);
  const request=Object.freeze({protocol:bindingProtocol,op,challenge:randomBytes(16).toString('hex'),
    scope,...(op==='electBinding'?{binding}:{})});
  const response=await exchangeMainReceiptBindingPeerFixture(authority.bindingPeer,request);
  const authenticated=Object.freeze({...response,scope:Object.freeze(response.scope),winner:Object.freeze(response.winner)});
  if(authority.bindingHook){
    const observed=await waitForAuthority(()=>authority.bindingHook(request,authenticated));
    bindingResponse(request,observed,scope,binding);
  }
  check();
  assertBindingAuthorityLive(authority);
  bindingResponse(request,authenticated,scope,binding);
}

export async function electMainReceiptActivationBindingFixture(context){
  const status=inspectMainReceiptActivationFixture(context);
  const authority=authorities.get(contexts.get(context).authority);
  const {digest:handoverSha256,payload}=authority.handover;
  const scope=Object.freeze(pick(status.profile,bindingScopeFields));
  if(!equal(scope,{...payload,generationId:payload.newGenerationId,epochId:payload.newEpochId},bindingScopeFields))fail();
  const binding=Object.freeze(pick({...status.profile,handoverSha256},bindingValueFields));
  const check=()=>inspectMainReceiptActivationFixture(context);
  await exchangeBinding(check,authority,scope,'electBinding',binding);
  await exchangeBinding(check,authority,scope,'observeBinding',binding);
  inspectMainReceiptActivationFixture(context);
  const proof=Object.freeze({});
  const observation=Object.freeze({scope,binding,head:status.head,queryOnly:true,...flags});
  bindingProofs.set(proof,{context,authority,observation});
  return proof;
}

export function inspectMainReceiptBindingElectionFixture(proof){
  requireFixture();
  const state=bindingProofs.get(proof);
  if(!state)fail();
  inspectMainReceiptActivationFixture(state.context);
  assertBindingAuthorityLive(state.authority);
  return state.observation;
}

function assertCurrentActivationHead(state){
  const head=authenticateMainReceiptFixtureHead(state.db,state.journalConfig,state.history.verified.genesis,state.lease);
  if(!equal(head,state.status.head,headFields))fail();
}

export async function transferMainReceiptBindingElectionFixture(proof){
  const observation=inspectMainReceiptBindingElectionFixture(proof);
  const {context,authority}=bindingProofs.get(proof);
  if(pendingTransfers.has(context))fail();
  const state=contexts.get(context);
  const check=()=>{
    inspectMainReceiptBindingElectionFixture(proof);
    assertCurrentActivationHead(state);
  };
  pendingTransfers.add(context);
  try{
    await confirmAuthority(authority,observation.head,check);
    await exchangeBinding(check,authority,observation.scope,'observeBinding',observation.binding);
    check();
    const possession=Object.freeze({});
    contexts.delete(context);
    bindingProofs.delete(proof);
    possessions.set(possession,{state,observation,authority});
    return possession;
  }catch(error){
    closeMainReceiptActivationFixture(context);
    throw error;
  }finally{
    pendingTransfers.delete(context);
  }
}

export function inspectMainReceiptPossessionFixture(possession){
  requireFixture();
  const owned=possessions.get(possession);
  if(!owned)fail();
  const {state,observation,authority}=owned;
  try{
    assertBindingAuthorityLive(authority);
    assertActivationState(state);
    assertCurrentActivationHead(state);
    return observation;
  }catch(error){
    closeMainReceiptPossessionFixture(possession);
    throw error;
  }
}

export function closeMainReceiptPossessionFixture(possession){
  const owned=possessions.get(possession);
  if(!owned)return;
  possessions.delete(possession);
  closeActivationState(owned.state);
}

// Only a private destination issued by the fixture MAIN can receive ownership.
// Nothing is returned to the caller, including on an invalid destination.
export function handoffMainReceiptPossessionFixture(possession,destination){
  const observation=inspectMainReceiptPossessionFixture(possession);
  const {state,authority}=possessions.get(possession);
  receiveMainReceiptPossessionFixture(destination,{
    state,observation,bindingPeer:authority.bindingPeer,
    checkRuntime(){
      assertBindingAuthorityLive(authority);
      assertActivationRuntimeFence(state);
    },
    async confirmAuthority(check){
      await confirmAuthority(authority,observation.head,check);
      await exchangeBinding(check,authority,observation.scope,'observeBinding',observation.binding);
    },
    close:()=>closeActivationState(state),
  });
  possessions.delete(possession);
}

function checkHistoricalMaterials(history,lease){
  lease.check();
  if(!equal(inspectReceiptMigrationSealedFile(history.sourcePin.path),history.sourcePin,[...stableFields,'sha256','path']))fail();
  assertReceiptMigrationCandidateMaterialDigests(history.verified.directory,history.verified);
}

function activationAuthority(capability,candidate){
  const authority=authorities.get(capability),expected=assertOperationalAuthorityHandoverClosed(candidate.verifiedHandover);
  if(!authority||authority.handover.digest!==expected.digest||
     assertBindingPeerScope(authority.bindingPeer,expected)!==authority.bindingInstance)fail();
  return authority;
}

async function confirmAuthority(authority,head,check){
  for(const op of ['observeHead','observeFinalization']){
    check();
    assertBindingAuthorityLive(authority);
    const request=Object.freeze({protocol:'POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_AUTHORITY_V1',op,
      challenge:randomBytes(16).toString('hex'),handoverSha256:authority.handover.digest});
    const response=capturePlainData(await waitForAuthority(()=>authority.exchange(request)),proofFields);
    check();
    assertBindingAuthorityLive(authority);
    const observed=capturePlainData(response.head,headFields);
    if(!equal(request,response,Object.keys(request))||response.transport!=='RESPONSE_RECEIVED'||
        response.remoteState!=='CONFIRMED'||!equal(head,observed,headFields))fail();
  }
}

function signed(body,keyOptions){
  const key=deriveMainCheckpointV2Key(keyOptions.integrityKey,keyOptions,'migration');
  try{return {...body,mac:macV2(key,`posta/main-receipt-activation/${body.protocol}`,canonical(body))};}
  finally{key.fill(0);}
}

function writeArtifact(lease,name,body){
  lease.check();
  const fd=openSync(join(lease.directory,name),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|noFollow,0o400);
  const bytes=canonical(body);
  try{writeFileSync(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}
  fsyncSync(lease.dirFd);
  return sha(bytes);
}

function artifactBytes(lease,name){
  lease.check();
  const path=join(lease.directory,name),fd=openSync(path,constants.O_RDONLY|noFollow);
  try{
    const stamp=pinStat(fd,path,0o400n);
    if(BigInt(stamp.size)>32768n)fail();
    const bytes=readFileSync(fd);
    if(!equal(stamp,pinStat(fd,path,0o400n),stableFields))fail();
    return bytes;
  }finally{closeSync(fd);}
}

function readArtifact(lease,name,protocol,target){
  const bytes=artifactBytes(lease,name),value=parseStrictJson(bytes,{maxBytes:32768,maxDepth:10});
  const {mac,...body}=value,expected=signed(body,target).mac;
  if(value.protocol!==protocol||typeof mac!=='string'||!/^[a-f0-9]{64}$/.test(mac)||
     !timingSafeEqual(Buffer.from(mac),Buffer.from(expected))||!canonical(value).equals(bytes))fail();
  return {body,sha256:sha(bytes)};
}

function digestFd(fd){
  const hash=createHash('sha256'),buffer=Buffer.alloc(65536);
  try{
    for(let offset=0,count;(count=readSync(fd,buffer,0,buffer.length,offset))>0;offset+=count)hash.update(buffer.subarray(0,count));
    return hash.digest('hex');
  }finally{buffer.fill(0);}
}

function validateBackup(backupPin,genesisPin,candidate,lease){
  const backup=inspectReceiptMigrationSealedFile(backupPin.path);
  if(backup.path.startsWith(candidate.outputDirectory+'/')||backup.path.startsWith(lease.directory+'/')||
     equal(backup,genesisPin,['dev','ino'])||backup.sha256!==genesisPin.sha256||
     !equal(backup,backupPin,[...stableFields,'sha256','path']))fail();
  return backup;
}

function expectedProfile(candidate,verified){
  return {kind:'MAIN',schemaVersion:'0019',businessCatalogueSha256:FIXTURE_REVISION_RECEIPT_SCHEMA_PIN,
    ...candidate.evidence.target.identity,mainDev:verified.targetFile.dev,mainIno:verified.targetFile.ino,
    e2MaterialsSha256:verified.e2MaterialsSha256};
}

function externalPinFrom(verified){
  return {
    completeSha256:verified.materialDigests.find(entry=>entry.name==='candidate-complete.json')?.sha256,
    anchorSha256:verified.materialDigests.find(entry=>entry.name==='candidate-anchor.json')?.sha256,
  };
}

function openQueryOnly(fd,path,genesisPin){
  const stamp=pinStat(fd,path,0o600n);
  if(!equal(stamp,genesisPin,['dev','ino','uid','gid','nlink'])||fdAccess(fd).mode!==constants.O_RDWR)fail();
  rejectSidecars(path);
  const db=new DatabaseSync(`/proc/self/fd/${fd}`);
  try{
    if(db.prepare('PRAGMA database_list').get()?.file!==path||db.prepare('PRAGMA journal_mode').get().journal_mode!=='delete')fail();
    // No SQL mutation. Refuse a competing SQLite transaction before admitting
    // the read-only fixture capability under the already-held external lease.
    db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK; PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    if(db.prepare('PRAGMA query_only').get().query_only!==1)fail();
    rejectSidecars(path);
    return db;
  }catch(error){db.close();throw error;}
}

function pinJournalConfig(candidate){
  return Object.freeze({
    ...pick(candidate.target,identityFields),
    integrityKey:Buffer.from(candidate.target.integrityKey),
    maxJournalEntries:candidate.source.maxJournalEntries,
    ...pick(candidate.evidence.target,['schemaHash','indexCatalogHash']),
  });
}

function publishContext(lease,mainFd,db,mainPath,profile,intentSha256,bindingSha256,head,history,authority,journalConfig){
  const version=pinStat(mainFd,mainPath,0o600n), context=Object.freeze({});
  const status=Object.freeze({profile:Object.freeze({...profile,bindingSha256}),head,queryOnly:true,...flags});
  contexts.set(context,{lease,mainFd,db,mainPath,version,intentSha256,status,history,authority,journalConfig});
  return context;
}

function cleanup(lease,mainFd,db){
  try{db?.close();}finally{
    closeFds(mainFd);
    closeLease(lease);
  }
}

export async function activateMainReceiptCandidateFixture({candidate,context,leaseFd,backupPin,authority}){
  requireFixture();
  const lease=acquireLease(candidate,leaseFd);
  let originalFd,activeFd,db,journalConfig,transferred=false;
  try{
    const {status,mainFd,mainPin,externalPin}=consumeMainReceiptCandidateContextFixture(context);
    originalFd=mainFd;
    const mainPath=mainPin.path,sourcePin=Object.freeze({...candidate.sourcePin});
    const verified=verifyMainReceiptMigrationHistoricalMaterials({...candidate,sourcePin,assertFence:lease.check},mainPin);
    const history=Object.freeze({verified,sourcePin});
    journalConfig=pinJournalConfig(candidate);
    const profile=expectedProfile(candidate,verified);
    if(!equal(status.profile,profile,Object.keys(profile))||!equal(status.head,verified.genesis,headFields)||
        !equal(externalPin,externalPinFrom(verified),['completeSha256','anchorSha256']))fail();
    const pinnedBackup=validateBackup(backupPin,mainPin,candidate,lease);
    const handover=assertOperationalAuthorityHandoverClosed(candidate.verifiedHandover);
    const bindingAuthority=activationAuthority(authority,candidate);
    const profileSha256=sha(canonical(profile));
    const intent={protocol:intentProtocol,lease:lease.pin,genesisPin:mainPin,backupPin:pinnedBackup,profileSha256,
      e2MaterialsSha256:profile.e2MaterialsSha256,externalPin:externalPinFrom(verified),genesis:verified.genesis,handoverSha256:handover.digest,
      bindingInstance:bindingAuthority.bindingInstance};
    if(existsTerminal(lease))fail();
    const intentSha256=writeArtifact(lease,intentName,signed(intent,candidate.target));

    await confirmAuthority(bindingAuthority,verified.genesis,()=>checkHistoricalMaterials(history,lease));
    validateBackup(pinnedBackup,mainPin,candidate,lease);
    assertReceiptMigrationSealedDescriptor(originalFd,mainPin);
    assertPendingIntent(lease,intentSha256);
    assertBindingAuthorityLive(bindingAuthority);
    fchmodSync(originalFd,0o600);
    const active=pinStat(originalFd,mainPath,0o600n);
    if(!equal(active,mainPin,['dev','ino','uid','gid','nlink'])||digestFd(originalFd)!==mainPin.sha256)fail();
    fsyncSync(originalFd);
    lease.check();
    activeFd=openSync(mainPath,constants.O_RDWR|noFollow);
    if(!equal(active,pinStat(activeFd,mainPath,0o600n),stableFields))fail();
    db=openQueryOnly(activeFd,mainPath,mainPin);
    const head=authenticateMainReceiptFixtureHead(db,journalConfig,verified.genesis,lease);
    if(!equal(head,verified.genesis,headFields)||digestFd(activeFd)!==mainPin.sha256)fail();

    validateBackup(pinnedBackup,mainPin,candidate,lease);
    const terminal={protocol:terminalProtocol,intentSha256,main:pick(active,pinFields),profileSha256,
      e2MaterialsSha256:profile.e2MaterialsSha256,handoverSha256:handover.digest,bindingInstance:bindingAuthority.bindingInstance};
    checkHistoricalMaterials(history,lease);
    assertPendingIntent(lease,intentSha256);
    assertBindingAuthorityLive(bindingAuthority);
    const bindingSha256=writeArtifact(lease,terminalName,signed(terminal,candidate.target));
    checkHistoricalMaterials(history,lease);
    assertActivationArtifacts(lease,intentSha256,bindingSha256);
    assertBindingAuthorityLive(bindingAuthority);
    const result=publishContext(lease,activeFd,db,mainPath,profile,intentSha256,bindingSha256,head,history,authority,journalConfig);
    transferred=true;
    return result;
  }finally{
    closeFds(originalFd);
    if(!transferred){journalConfig?.integrityKey.fill(0);cleanup(lease,activeFd,db);}
  }
}

function assertPendingIntent(lease,intentSha256){
  if(sha(artifactBytes(lease,intentName))!==intentSha256||existsTerminal(lease))fail();
}

function assertActivationArtifacts(lease,intentSha256,bindingSha256){
  if(sha(artifactBytes(lease,intentName))!==intentSha256||
     sha(artifactBytes(lease,terminalName))!==bindingSha256)fail();
}

function existsTerminal(lease){
  try{lstatSync(join(lease.directory,terminalName));return true;}
  catch(error){if(error.code==='ENOENT')return false;throw error;}
}

export async function reopenMainReceiptActivationFixture({candidate,leaseFd,authority}){
  requireFixture();
  const lease=acquireLease(candidate,leaseFd);
  let mainFd,db,journalConfig,transferred=false;
  try{
    const intent=readArtifact(lease,intentName,intentProtocol,candidate.target);
    const terminal=readArtifact(lease,terminalName,terminalProtocol,candidate.target);
    const {genesisPin,backupPin}=intent.body;
    const mainPath=join(candidate.outputDirectory,'candidate-main.sqlite');
    if(genesisPin.path!==mainPath||!equal(intent.body.lease,lease.pin,['path',...pinFields])||
       terminal.body.intentSha256!==intent.sha256)fail();
    const sourcePin=Object.freeze({...candidate.sourcePin});
    const verified=verifyMainReceiptMigrationHistoricalMaterials({...candidate,sourcePin,assertFence:lease.check},genesisPin);
    const history=Object.freeze({verified,sourcePin});
    journalConfig=pinJournalConfig(candidate);
    const profile=expectedProfile(candidate,verified),profileSha256=sha(canonical(profile));
    const handover=assertOperationalAuthorityHandoverClosed(candidate.verifiedHandover);
    const bindingAuthority=activationAuthority(authority,candidate);
    if(!equal(intent.body.genesis,verified.genesis,headFields)||
       !equal(intent.body.externalPin,externalPinFrom(verified),['completeSha256','anchorSha256'])||
       [intent.body,terminal.body].some(body=>body.profileSha256!==profileSha256||
         body.e2MaterialsSha256!==profile.e2MaterialsSha256||body.handoverSha256!==handover.digest||
         body.bindingInstance!==bindingAuthority.bindingInstance))fail();
    validateBackup(backupPin,genesisPin,candidate,lease);
    mainFd=openSync(mainPath,constants.O_RDWR|noFollow);
    if(!equal(pinStat(mainFd,mainPath,0o600n),terminal.body.main,pinFields))fail();
    db=openQueryOnly(mainFd,mainPath,genesisPin);
    const verifiedImage=pinStat(mainFd,mainPath,0o600n);
    const head=authenticateMainReceiptFixtureHead(db,journalConfig,verified.genesis,lease);
    await confirmAuthority(bindingAuthority,head,()=>checkHistoricalMaterials(history,lease));
    if(!equal(verifiedImage,pinStat(mainFd,mainPath,0o600n),stableFields))fail();
    rejectSidecars(mainPath);
    validateBackup(backupPin,genesisPin,candidate,lease);
    checkHistoricalMaterials(history,lease);
    assertActivationArtifacts(lease,intent.sha256,terminal.sha256);
    assertBindingAuthorityLive(bindingAuthority);
    const result=publishContext(lease,mainFd,db,mainPath,profile,intent.sha256,terminal.sha256,head,history,authority,journalConfig);
    transferred=true;
    return result;
  }finally{if(!transferred){journalConfig?.integrityKey.fill(0);cleanup(lease,mainFd,db);}}
}

// F1b can consume this branded pre-write observation. A later commit changes
// the pinned image version, so close this context and reopen under a fresh
// lease to authenticate the current journal/head. This issues no scope.
export function inspectMainReceiptActivationFixture(context){
  requireFixture();
  const state=contexts.get(context);
  if(!state)fail();
  try{
    assertActivationState(state);
    return state.status;
  }catch(error){closeMainReceiptActivationFixture(context);throw error;}
}

function assertActivationRuntimeFence(state){
  assertBindingAuthorityLive(authorities.get(state.authority));
  checkHistoricalMaterials(state.history,state.lease);
  const stamp=pinStat(state.mainFd,state.mainPath,0o600n);
  if(!equal(state.version,stamp,pinFields)||state.db.prepare('PRAGMA query_only').get().query_only!==1)fail();
  assertActivationArtifacts(state.lease,state.intentSha256,state.status.profile.bindingSha256);
  rejectSidecars(state.mainPath);
  return stamp;
}

function assertActivationState(state){
  if(!equal(state.version,assertActivationRuntimeFence(state),stableFields))fail();
}

function closeActivationState(state){
  state.journalConfig.integrityKey.fill(0);
  cleanup(state.lease,state.mainFd,state.db);
}

export function closeMainReceiptActivationFixture(context){
  const state=contexts.get(context);
  if(!state)return;
  contexts.delete(context);
  closeActivationState(state);
}
