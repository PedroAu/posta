import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync,
  readFileSync, readdirSync, readlinkSync, readSync, realpathSync, writeFileSync,
} from 'node:fs';
import {dirname, isAbsolute, join} from 'node:path';
import {capturePlainData} from '../server/plain-data.mjs';
import {
  campaignRevisionReceiptSql, campaignRevisionRequestWindowEndInTransaction, describeCampaignRevisionReceiptRequest,
  executeCampaignRevisionReceiptInTransaction, inspectCampaignRevisionReceiptInTransaction,
} from '../server/campaign-revision-receipts.mjs';
import {campaignRevisionRejections} from '../server/campaign-revision-write-contract.mjs';
import {
  authorizeOperationalCampaignRevisionFixture, authorizeOperationalCampaignRevisionSessionFixture,
  campaignRevisionFixtureStatements, captureOperationalCampaignRevisionFixtureRequest, inspectOperationalCampaignRevisionFixture,
} from '../server/intake/operational-campaign-revision-domain.mjs';
import {consentDomainFailure} from '../server/intake/operational-consent-domain.mjs';
import {operationalScheduleStore} from '../server/intake/operational-schedule-domain.mjs';
import {
  authenticateMainCheckpointV2JournalHead, closeFreshnessJournalVerifier, createMainCheckpointV2JournalHeadVerifier, deriveFreshnessJournalEntryCommitment,
} from '../server/intake/freshness-journal-verifier.mjs';
import {
  abortMainCheckpointV2Mutation, beginMainCheckpointV2Mutation, closeMainCheckpointV2Gateway, describeMainCheckpointV2Gateway,
  finishMainCheckpointV2Mutation, openMainCheckpointV2Gateway,
} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {checkpointBusinessCatalogueHashV2} from '../server/intake/stage-revision-identity-schema-v2.mjs';
import {macV2} from '../server/intake/authenticated-row-multiset-v2.mjs';
import {campaignRevisionFixtureEnabled, campaignRevisionFixtureKind, FIXTURE_REVISION_RECEIPT_SCHEMA_PIN} from '../server/intake/operational-campaign-revision-fixture.mjs';
import {requireSynchronousGuard} from '../server/intake/guard-result.mjs';
import {deriveMainCheckpointV2Key} from '../server/intake/main-checkpoint-v2.mjs';
import {authenticateMainReceiptFixtureHead, receiveMainReceiptPossessionFixture} from '../server/intake/operational-main-receipt-possession-fixture.mjs';
import {assertOperationalAuthorityHandoverClosed} from '../server/intake/operational-authority-handover-closed-contract.mjs';
import {parseStrictJson} from '../server/intake/strict-json.mjs';
import {consumeMainReceiptCandidateContextFixture} from './main-checkpoint-receipt-candidate-fixture-loader.mjs';
import {
  closeMainReceiptBindingPeerFixture, exchangeMainReceiptBindingPeerFixture, inspectMainReceiptBindingPeerFixture,
  readOnlyReceiptLeaseProfile, startMainReceiptCompoundBindingPeerFixture,
} from './main-receipt-binding-peer-fixture.mjs';
import {
  assertReceiptMigrationCandidateMaterialDigests, assertReceiptMigrationSealedDescriptor, assertSeededReviewCandidateMaterialDigests, inspectReceiptMigrationSealedFile, verifyMainReceiptMigrationHistoricalMaterials,
} from './main-checkpoint-receipt-migration-materializer.mjs';

const authorities=new WeakMap(), contexts=new WeakMap(), leases=new Map();
const bindingProofs=new WeakMap(), pendingTransfers=new WeakSet(), possessions=new WeakMap();
const compoundPreviews=new WeakMap(), compoundLaunchPermits=new WeakMap();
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
// Only the lock file is opened read-only. MAIN and the signed activation
// artifacts retain their own access rules and the existing transaction fence.
const legacyLease=Object.freeze({mode:constants.O_RDWR,intentProtocol,terminalProtocol});
const readOnlyLease=Object.freeze({mode:constants.O_RDONLY,
  intentProtocol:'POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_INTENT_V3',
  terminalProtocol:'POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_TERMINAL_V3'});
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
  if(!isAbsolute(path)||realpathSync.native(path)!==path||!equal(data,atPath,pinFields)||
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
function acquireLease(candidate,fd,profile=legacyLease){
  if(!Number.isSafeInteger(fd)||fd<3||leases.has(fd))fail();
  const directory=`${candidate.outputDirectory}.activation`,path=join(directory,'lease');
  let dirFd;
  try{
    if(!isAbsolute(directory))fail();
    dirFd=openSync(directory,constants.O_RDONLY|constants.O_DIRECTORY|noFollow);
    const dirPin=pinStat(dirFd,directory,0o700n,'directory');
    const lockPin=pinStat(fd,path,0o600n);
    const extra=profile===readOnlyLease?{leaseProfile:readOnlyReceiptLeaseProfile}:{};
    if(profile===readOnlyLease&&lockPin.size!=='0')fail();
    const check=()=>{
      requireFixture();
      const {info,mode}=fdAccess(fd),lock=info.split('\n').find(line=>/^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+\d+\s+/.test(line));
      if(!lock||mode!==profile.mode||!lock.trimEnd().endsWith(`:${lockPin.ino} 0 EOF`)||
         !equal(dirPin,pinStat(dirFd,directory,0o700n,'directory'),pinFields)||
         !equal(lockPin,pinStat(fd,path,0o600n),stableFields))fail();
      requireSynchronousGuard(candidate.assertFence(),'Ativação 0019 da fixture indisponível.');
      return true;
    };
    check();
    if([...leases.values()].some(lease=>lease.path===path))fail();
    const lease={fd,dirFd,directory,path,check,profile,pin:Object.freeze({path,...pick(lockPin,pinFields),...extra})};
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
  const {instance,scope,operationEnabled}=inspectMainReceiptBindingPeerFixture(peer);
  if(operationEnabled)fail();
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
  // Only the unopened-for-write compound fixture may keep a verified
  // gateway. A normal handoff still reopens and audits on each inspection.
  const compound=inspectMainReceiptBindingPeerFixture(authority.bindingPeer).compoundActivation;
  const requireImage=compound?()=>{
    assertActivationState(state);
    const digest=digestFd(state.mainFd);
    assertActivationState(state);
    return digest;
  }:undefined;
  receiveMainReceiptPossessionFixture(destination,{
    state,observation,bindingPeer:authority.bindingPeer,requireImage,
    checkRuntime(){
      assertBindingAuthorityLive(authority);
      assertActivationRuntimeFence(state);
    },
    async confirmAuthority(check){
      await confirmAuthority(authority,observation.head,check);
      await exchangeBinding(check,authority,observation.scope,'observeBinding',observation.binding);
    },
    commitReview:(pinFd,input,seed,guard,clock)=>commitOwnedCompoundReview(state,pinFd,input,seed,guard,clock),
    authorizeIngress:(pinFd,session)=>{
      if(!inspectMainReceiptBindingPeerFixture(authority.bindingPeer).compoundReviewApproval)fail();
      assertActivationState(state);
      const pin=readSeededReviewPin(pinFd);
      assertSeededReviewPin(state,pin);
      const result=authenticateMainReceiptFixtureHead(state.db,state.journalConfig,state.history.verified.genesis,state.lease,head=>{
        if(!equal(head,observation.head,headFields))fail();
        assertSeededReviewSource(state.db,pin);
        return authorizeReceiptIngress(state.db,pin,session,Date.now());
      });
      assertActivationState(state);
      return result;
    },
    close:()=>closeActivationState(state),
  });
  possessions.delete(possession);
}

function checkHistoricalMaterials(history,lease,reviewJournal){
  lease.check();
  if(!equal(inspectReceiptMigrationSealedFile(history.sourcePin.path),history.sourcePin,[...stableFields,'sha256','path']))fail();
  if(reviewJournal)assertSeededReviewCandidateMaterialDigests(history.verified.directory,history.verified,reviewJournal.db,reviewJournal.fd);
  else assertReceiptMigrationCandidateMaterialDigests(history.verified.directory,history.verified);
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

function inspectActivationInputs(candidate,original,lease,backupPin){
  const {status,mainPin,externalPin}=original;
  const sourcePin=Object.freeze({...candidate.sourcePin});
  const verified=verifyMainReceiptMigrationHistoricalMaterials({...candidate,sourcePin,assertFence:lease.check},mainPin);
  const profile=expectedProfile(candidate,verified);
  if(!equal(status.profile,profile,Object.keys(profile))||!equal(status.head,verified.genesis,headFields)||
     !equal(externalPin,externalPinFrom(verified),['completeSha256','anchorSha256']))fail();
  const pinnedBackup=validateBackup(backupPin,mainPin,candidate,lease);
  return {verified,profile,pinnedBackup,history:Object.freeze({verified,sourcePin})};
}

function projectActivation(candidate,original,lease,input,instance){
  const {mainPin}=original,{profile,verified,pinnedBackup}=input;
  const handover=assertOperationalAuthorityHandoverClosed(candidate.verifiedHandover);
  const profileSha256=sha(canonical(profile));
  const fields={profileSha256,e2MaterialsSha256:profile.e2MaterialsSha256,handoverSha256:handover.digest,bindingInstance:instance};
  const intent=signed({protocol:lease.profile.intentProtocol,lease:lease.pin,genesisPin:mainPin,backupPin:pinnedBackup,
    profileSha256,e2MaterialsSha256:fields.e2MaterialsSha256,externalPin:externalPinFrom(verified),
    genesis:verified.genesis,handoverSha256:fields.handoverSha256,bindingInstance:instance},candidate.target);
  const intentBytes=canonical(intent),intentSha256=sha(intentBytes);
  const terminalFor=main=>signed({protocol:lease.profile.terminalProtocol,intentSha256,main:pick(main,pinFields),...fields},candidate.target);
  const predictedMain={...mainPin,mode:String((BigInt(mainPin.mode)&~0o7777n)|0o600n)};
  const terminalBytes=canonical(terminalFor(predictedMain));
  const binding=Object.freeze({bindingSha256:sha(terminalBytes),e2MaterialsSha256:profile.e2MaterialsSha256,
    handoverSha256:handover.digest,mainDev:mainPin.dev,mainIno:mainPin.ino});
  return {intent,intentBytes,intentSha256,terminalFor,terminalBytes,binding,profileSha256};
}

export function prepareCompoundReceiptActivationFixture(input){
  return prepareCompound(input,legacyLease);
}

export function prepareReadOnlyLeaseCompoundReceiptActivationFixture(input){
  return prepareCompound(input,readOnlyLease);
}

function prepareCompound({candidate,context,leaseFd,backupPin},leaseProfile){
  requireFixture();
  const lease=acquireLease(candidate,leaseFd,leaseProfile);
  let original;
  try{
    original=consumeMainReceiptCandidateContextFixture(context);
    if(existsActivationArtifact(lease,intentName)||existsTerminal(lease))fail();
    const inspected=inspectActivationInputs(candidate,original,lease,backupPin);
    const instance=randomBytes(32).toString('hex');
    const plan=projectActivation(candidate,original,lease,inspected,instance);
    const scope=Object.freeze(pick(inspected.profile,bindingScopeFields));
    const predecessor=Object.freeze(pick(inspected.verified.genesis,headFields));
    const profile=Object.freeze({binding:plan.binding,profileSha256:plan.profileSha256,predecessor});
    const summary=Object.freeze({instance,scope,...profile,intentSha256:plan.intentSha256});
    const preview=Object.freeze({});
    compoundPreviews.set(preview,{candidate,original,lease,backupPin:inspected.pinnedBackup,summary,plan,
      expected:Object.freeze({instance,profile}),launching:false});
    return preview;
  }catch(error){
    closeFds(original?.mainFd);
    closeLease(lease);
    throw error;
  }
}

export function inspectCompoundReceiptActivationFixture(preview){
  requireFixture();
  const entry=compoundPreviews.get(preview);
  if(!entry)fail();
  try{
    entry.lease.check();
    assertReceiptMigrationSealedDescriptor(entry.original.mainFd,entry.original.mainPin);
    return entry.summary;
  }catch(error){closeCompoundReceiptActivationFixture(preview);throw error;}
}

export function closeCompoundReceiptActivationFixture(preview){
  const entry=compoundPreviews.get(preview);
  if(!entry)return;
  compoundPreviews.delete(preview);
  closeMainReceiptBindingPeerFixture(entry.peer);
  closeFds(entry.original.mainFd);
  closeLease(entry.lease);
}

export async function launchCompoundReceiptActivationFixture(preview,bootstrapFd){
  return launchCompoundReceiptFixture(preview,bootstrapFd,undefined);
}

export async function launchCompoundReceiptWriteActivationFixture(preview,bootstrapFd){
  return launchCompoundReceiptFixture(preview,bootstrapFd,'review');
}

export async function launchCompoundReceiptApprovalActivationFixture(preview,bootstrapFd){
  return launchCompoundReceiptFixture(preview,bootstrapFd,'approve');
}

export async function launchCompoundReceiptReviewApprovalActivationFixture(preview,bootstrapFd){
  return launchCompoundReceiptFixture(preview,bootstrapFd,'review',true);
}

export function launchWitnessedReceiptReviewApprovalFixture(preview,bootstrapFd,confirmationFd){
  if(!Number.isSafeInteger(confirmationFd)||confirmationFd<3||confirmationFd===bootstrapFd)fail();
  return launchCompoundReceiptFixture(preview,bootstrapFd,'review',true,confirmationFd);
}

async function launchCompoundReceiptFixture(preview,bootstrapFd,writeAction,prepareApproval=false,confirmationFd){
  inspectCompoundReceiptActivationFixture(preview);
  const entry=compoundPreviews.get(preview);
  if(entry.launching||(confirmationFd!==undefined&&
    (entry.lease.profile!==readOnlyLease||!fstatSync(confirmationFd).isSocket())))fail();
  entry.launching=true;
  const permit=Object.freeze({});
  compoundLaunchPermits.set(permit,{preview,entry,writeAction,prepareApproval,confirmationFd});
  try{return await startMainReceiptCompoundBindingPeerFixture(permit,bootstrapFd);}
  catch(error){closeCompoundReceiptActivationFixture(preview);throw error;}
  finally{compoundLaunchPermits.delete(permit);}
}

// The launch permit never leaves the two fixture modules. Provisioners
// receive the peer, never the completion writer.
export function claimCompoundReceiptPeerLaunchFixture(permit){
  requireFixture();
  const launch=compoundLaunchPermits.get(permit);
  if(!launch||!compoundLaunchPermits.delete(permit)||compoundPreviews.get(launch.preview)!==launch.entry)fail();
  const {preview,entry,writeAction,prepareApproval}=launch;
  const {lease,summary,expected}=entry;
  lease.check();
  return Object.freeze({
    scope:summary.scope,expected:Object.freeze({...expected,writeAction,prepareApproval,confirmationFd:launch.confirmationFd}),
    supervisorPin:Object.freeze({activationDirectoryFd:lease.dirFd,leaseFd:lease.fd,profileSha256:summary.profileSha256,
      ...(lease.profile===readOnlyLease?{leaseProfile:readOnlyReceiptLeaseProfile}:{})}),
    installed(peer,complete){
      if(compoundPreviews.get(preview)!==entry||entry.peer)fail();
      entry.lease.check();
      entry.peer=peer;
      entry.complete=complete;
    },
  });
}

export async function activateCompoundReceiptFixture(preview,authority){
  requireFixture();
  const entry=compoundPreviews.get(preview);
  if(!entry||!entry.peer)fail();
  compoundPreviews.delete(preview);
  let context;
  try{
    context=await activateReceiptFixture({candidate:entry.candidate,backupPin:entry.backupPin,authority},entry);
    inspectMainReceiptActivationFixture(context);
    await entry.complete();
    inspectMainReceiptActivationFixture(context);
    return context;
  }catch(error){
    closeMainReceiptActivationFixture(context);
    closeMainReceiptBindingPeerFixture(entry.peer);
    throw error;
  }
}

export async function activateMainReceiptCandidateFixture(input){
  return activateReceiptFixture(input);
}

async function activateReceiptFixture({candidate,context,leaseFd,backupPin,authority},preview){
  requireFixture();
  const lease=preview?.lease??acquireLease(candidate,leaseFd);
  let originalFd=preview?.original.mainFd,activeFd,db,journalConfig,transferred=false;
  try{
    const original=preview?.original??consumeMainReceiptCandidateContextFixture(context);
    const {mainFd,mainPin}=original;
    originalFd=mainFd;
    const mainPath=mainPin.path;
    assertReceiptMigrationSealedDescriptor(originalFd,mainPin);
    const inspected=inspectActivationInputs(candidate,original,lease,backupPin);
    const {verified,history,profile,pinnedBackup}=inspected;
    journalConfig=pinJournalConfig(candidate);
    const bindingAuthority=activationAuthority(authority,candidate);
    if(Boolean(preview)!==Boolean(inspectMainReceiptBindingPeerFixture(bindingAuthority.bindingPeer).compoundActivation)||
       (preview&&bindingAuthority.bindingPeer!==preview.peer))fail();
    const plan=projectActivation(candidate,original,lease,inspected,bindingAuthority.bindingInstance);
    if(preview&&(!plan.intentBytes.equals(preview.plan.intentBytes)||!plan.terminalBytes.equals(preview.plan.terminalBytes)))fail();
    if(existsTerminal(lease))fail();
    const intentSha256=writeArtifact(lease,intentName,plan.intent);
    if(intentSha256!==plan.intentSha256||!artifactBytes(lease,intentName).equals(plan.intentBytes))fail();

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
    const terminal=plan.terminalFor(active);
    if(!canonical(terminal).equals(plan.terminalBytes))fail();
    checkHistoricalMaterials(history,lease);
    assertPendingIntent(lease,intentSha256);
    assertBindingAuthorityLive(bindingAuthority);
    const bindingSha256=writeArtifact(lease,terminalName,terminal);
    if(bindingSha256!==plan.binding.bindingSha256||!artifactBytes(lease,terminalName).equals(plan.terminalBytes))fail();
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

function existsActivationArtifact(lease,name){
  try{lstatSync(join(lease.directory,name));return true;}
  catch(error){if(error.code==='ENOENT')return false;throw error;}
}

const existsTerminal=lease=>existsActivationArtifact(lease,terminalName);

function verifyStoredActivation(candidate,lease,bindingInstance){
  const intent=readArtifact(lease,intentName,lease.profile.intentProtocol,candidate.target);
  const terminal=readArtifact(lease,terminalName,lease.profile.terminalProtocol,candidate.target);
  const {genesisPin,backupPin}=intent.body;
  const mainPath=join(candidate.outputDirectory,'candidate-main.sqlite');
  if(genesisPin.path!==mainPath||!equal(intent.body.lease,lease.pin,Object.keys(lease.pin))||
     Object.keys(intent.body.lease).length!==Object.keys(lease.pin).length||
     terminal.body.intentSha256!==intent.sha256)fail();
  const sourcePin=Object.freeze({...candidate.sourcePin});
  const verified=verifyMainReceiptMigrationHistoricalMaterials({...candidate,sourcePin,assertFence:lease.check},genesisPin);
  const history=Object.freeze({verified,sourcePin});
  const profile=expectedProfile(candidate,verified),profileSha256=sha(canonical(profile));
  const handover=assertOperationalAuthorityHandoverClosed(candidate.verifiedHandover);
  if(!equal(intent.body.genesis,verified.genesis,headFields)||
     !equal(intent.body.externalPin,externalPinFrom(verified),['completeSha256','anchorSha256'])||
     [intent.body,terminal.body].some(body=>body.profileSha256!==profileSha256||
       body.e2MaterialsSha256!==profile.e2MaterialsSha256||body.handoverSha256!==handover.digest||
       body.bindingInstance!==bindingInstance))fail();
  validateBackup(backupPin,genesisPin,candidate,lease);
  return {intent,terminal,genesisPin,backupPin,mainPath,verified,history,profile,profileSha256};
}

export async function reopenMainReceiptActivationFixture({candidate,leaseFd,authority}){
  requireFixture();
  const lease=acquireLease(candidate,leaseFd);
  let mainFd,db,journalConfig,transferred=false;
  try{
    const bindingAuthority=activationAuthority(authority,candidate);
    const {intent,terminal,genesisPin,backupPin,mainPath,verified,history,profile}=
      verifyStoredActivation(candidate,lease,bindingAuthority.bindingInstance);
    journalConfig=pinJournalConfig(candidate);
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

// The offline controller pins the CAS packet before the lost reply. Recovery
// can only inspect that exact historical result, never recreate a live peer.
function confirmedApprovalPacket(fd,digest){
  const path=readlinkSync(`/proc/self/fd/${fd}`);
  const version=pinStat(fd,path,0o400n);
  if(fdAccess(fd).mode!==constants.O_RDONLY||BigInt(version.size)>4096n)fail();
  const raw=Buffer.alloc(Number(version.size));
  if(readSync(fd,raw,0,raw.length,0)!==raw.length||sha(raw)!==digest||
     !equal(version,pinStat(fd,path,0o400n),stableFields))fail();
  const packet=parseStrictJson(raw,{maxBytes:4096,maxDepth:4});
  for(const [record,fields] of [
    [packet,['protocol','instance','scope','binding','profileSha256','predecessor','seed','successor','receipt']],
    [packet.binding,bindingValueFields],[packet.scope,bindingScopeFields],
    [packet.predecessor,headFields],[packet.successor,headFields],
    [packet.seed,['operationId','action','revision','authorityId','requestDigest']],
    [packet.receipt,['status','revision','approvalId','rejectCode']],
  ]){
    if(Object.keys(capturePlainData(record,fields)).length!==fields.length)fail();
  }
  if(packet.protocol!=='POSTA_RECEIPT_CONFIRMED_APPROVAL_FIXTURE_V1'||
     ![200,409].includes(packet.receipt.status)||packet.seed.action!=='approve'||
     packet.predecessor.position!=='1'||packet.successor.position!=='2'||
     !canonical(packet).equals(raw))fail();
  return packet;
}

export function auditConfirmedApprovalAfterRestartFixture({candidate,leaseFd,evidenceFd,digest,request}){
  requireFixture();
  const lease=acquireLease(candidate,leaseFd,readOnlyLease);
  let mainFd,db,journalConfig;
  try{
    const proof=confirmedApprovalPacket(evidenceFd,digest);
    const {intent,terminal,genesisPin,backupPin,mainPath,verified,history,profile,profileSha256}=
      verifyStoredActivation(candidate,lease,proof.instance);
    const binding={...profile,bindingSha256:terminal.sha256,handoverSha256:intent.body.handoverSha256};
    if(profileSha256!==proof.profileSha256||!equal(profile,proof.scope,bindingScopeFields)||
       !equal(binding,proof.binding,bindingValueFields))fail();
    const captured=captureOperationalCampaignRevisionFixtureRequest(request);
    if(captured.operationId!==proof.seed.operationId||captured.payload.action!=='approve'||
       captured.payload.revision!==proof.seed.revision)fail();
    rejectSidecars(mainPath);
    mainFd=openSync(mainPath,constants.O_RDONLY|noFollow);
    const image=pinStat(mainFd,mainPath,0o600n);
    if(!equal(image,terminal.body.main,pinFields)||!equal(image,genesisPin,['dev','ino','uid','gid','nlink']))fail();
    db=new DatabaseSync(`/proc/self/fd/${mainFd}`,{readOnly:true});
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    if(db.prepare('PRAGMA database_list').get()?.file!==mainPath||
       db.prepare('PRAGMA journal_mode').get()?.journal_mode!=='delete')fail();
    journalConfig=pinJournalConfig(candidate);
    const result=authenticateMainReceiptFixtureHead(db,journalConfig,verified.genesis,lease,head=>{
      if(!equal(head,proof.successor,headFields)||
         db.prepare('SELECT operation_id FROM posta_freshness_log WHERE position=?').get('2')?.operation_id!==proof.seed.authorityId||
         !equal(db.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_log WHERE position=?')
           .get('1'),proof.predecessor,headFields))fail();
      const row=db.prepare('SELECT value FROM meta WHERE key=?').get('posta_fixture_c3a_review_seed');
      const seed=capturePlainData(parseStrictJson(Buffer.from(row.value),{maxBytes:4096,maxDepth:4}),reviewSeedFields);
      const anchor={...profile,ownerEmail:seed.ownerEmail};
      const input=authorizeOperationalCampaignRevisionFixture(db,anchor,captured,Date.now());
      if(input.actor!==seed.actor||input.campaign!==seed.campaign||
         !equal(describeCampaignRevisionReceiptRequest(input),proof.seed,['authorityId','requestDigest','action']))fail();
      const {result}=inspectCampaignRevisionReceiptInTransaction(seededReviewStore(db,lease.check),input);
      const receipt=proof.receipt;
      if(result?.status!==receipt.status)fail();
      if(result.status===200){
        if(receipt.rejectCode!==null||result.body.id!==receipt.approvalId||
           result.body.revision!==receipt.revision)fail();
      }else{
        const rejection=campaignRevisionRejections[receipt.rejectCode];
        if(receipt.approvalId!==null||receipt.revision!==null||rejection?.status!==409||
           result.body.error!==rejection.error)fail();
      }
      return result;
    });
    checkHistoricalMaterials(history,lease);
    assertActivationArtifacts(lease,intent.sha256,terminal.sha256);
    validateBackup(backupPin,genesisPin,candidate,lease);
    confirmedApprovalPacket(evidenceFd,digest);
    rejectSidecars(mainPath);
    if(!equal(image,pinStat(mainFd,mainPath,0o600n),stableFields))fail();
    lease.check();
    return Object.freeze({...flags,historicalOnly:true,result});
  }finally{journalConfig?.integrityKey.fill(0);cleanup(lease,mainFd,db);}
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

function assertPinnedActivationInode(state){
  const stamp=pinStat(state.mainFd,state.mainPath,0o600n);
  if(!equal(state.version,stamp,pinFields))fail();
  return stamp;
}

function assertActivationPhysicalPin(state,reviewJournal){
  assertBindingAuthorityLive(authorities.get(state.authority));
  checkHistoricalMaterials(state.history,state.lease,reviewJournal);
  const stamp=assertPinnedActivationInode(state);
  assertActivationArtifacts(state.lease,state.intentSha256,state.status.profile.bindingSha256);
  return stamp;
}

function assertActivationRuntimeFence(state){
  const stamp=assertActivationPhysicalPin(state);
  if(state.db.prepare('PRAGMA query_only').get().query_only!==1)fail();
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

// C3a is a disposable, local review experiment. No C2 or operational grant
// enters this port. The authenticated source explicitly carries the test seed.
const reviewPorts=new WeakMap(), runningReviews=new WeakMap();
const reviewPinProtocol='POSTA_MAIN_RECEIPT_SEEDED_REVIEW_PIN_V1';
const approvalPinProtocol='POSTA_MAIN_RECEIPT_SEEDED_APPROVAL_PIN_V1';
const reviewScope=['installationId','tenantId','storeId','generationId','epochId'];
const reviewSeedFields=['ownerEmail','actor','campaign','operationId','requestDigest'];
const approvalSeedFields=[...reviewSeedFields,'action','revision'];
const pinBindingFields=['bindingSha256','e2MaterialsSha256','bindingInstance'];
const reviewStatements=new Map(campaignRevisionFixtureStatements);
const reviewSavepoints=new Set([
  'SAVEPOINT campaign_revision_effect','ROLLBACK TO campaign_revision_effect',
  'RELEASE campaign_revision_effect','ROLLBACK TO campaign_revision_effect; RELEASE campaign_revision_effect',
]);

function readSeededReviewPin(fd,approval=false){
  const path=readlinkSync(`/proc/self/fd/${fd}`);
  const version=pinStat(fd,path,0o400n);
  if(fdAccess(fd).mode!==constants.O_RDONLY||BigInt(version.size)>4096n)fail();
  const raw=Buffer.alloc(Number(version.size));
  if(readSync(fd,raw,0,raw.length,0)!==raw.length||!equal(version,pinStat(fd,path,0o400n),stableFields))fail();
  const seedFields=approval?approvalSeedFields:reviewSeedFields;
  const pinFields=['protocol',...reviewScope,...seedFields,...pinBindingFields];
  const value=capturePlainData(parseStrictJson(raw,{maxBytes:4096,maxDepth:4}),pinFields);
  if(Object.keys(value).length!==pinFields.length||value.protocol!==(approval?approvalPinProtocol:reviewPinProtocol)||
     (approval&&value.action!=='approve')||
     !raw.equals(canonical(value)))fail();
  return {path,version,value,digest:sha(raw),seedFields};
}

function assertSeededReviewPin(state,pin){
  const {value}=pin,{profile}=state.status;
  if(!equal(profile,value,[...reviewScope,'bindingSha256','e2MaterialsSha256'])||
     authorities.get(state.authority)?.bindingInstance!==value.bindingInstance)fail();
}

function assertSeededReviewSource(db,pin){
  const key=pin.value.action==='approve'?`posta_fixture_e2_approval_seed:${pin.value.operationId}`:'posta_fixture_c3a_review_seed';
  const row=db.prepare('SELECT value FROM meta WHERE key=?').get(key);
  if(typeof row?.value!=='string')fail();
  const seed=capturePlainData(parseStrictJson(Buffer.from(row.value),{maxBytes:4096,maxDepth:4}),pin.seedFields);
  if(!equal(seed,pin.value,pin.seedFields))fail();
}

export function issueSeededMainReceiptReviewFixture(context,pinFd,checkpoint=()=>true){
  requireFixture();
  const state=contexts.get(context);
  if(!state||!Number.isSafeInteger(pinFd)||pinFd<3||
     [state.mainFd,state.lease.fd,state.lease.dirFd].includes(pinFd)||typeof checkpoint!=='function')fail();
  const bindingAuthority=authorities.get(state.authority);
  if(inspectMainReceiptBindingPeerFixture(bindingAuthority?.bindingPeer).compoundActivation)fail();
  let issued=false;
  try{
    inspectMainReceiptActivationFixture(context);
    const pin=readSeededReviewPin(pinFd);
    assertSeededReviewPin(state,pin);
    state.db.exec('BEGIN');
    try{assertSeededReviewSource(state.db,pin);}
    finally{state.db.exec('ROLLBACK');}
    inspectMainReceiptActivationFixture(context);
    const port=Object.freeze({});
    contexts.delete(context);
    reviewPorts.set(port,{state,pin,pinFd,checkpoint});
    issued=true;
    return port;
  }finally{
    if(!issued){closeFds(pinFd);closeMainReceiptActivationFixture(context);}
  }
}

function closeSeededReviewState(review){
  closeFds(review.pinFd);
  closeActivationState(review.state);
}

export function closeSeededMainReceiptReviewFixture(port){
  const review=reviewPorts.get(port);
  if(!review)return;
  reviewPorts.delete(port);
  closeSeededReviewState(review);
}

function findSeededReviewJournal(state){
  const path=state.mainPath+'-journal',descriptors=[];
  for(const name of readdirSync('/proc/self/fd')){
    if(!/^\d+$/.test(name))continue;
    try{if(readlinkSync(`/proc/self/fd/${name}`)===path)descriptors.push(Number(name));}
    catch(error){if(error.code!=='ENOENT')throw error;}
  }
  if(descriptors.length!==1)fail();
  const [fd]=descriptors;
  if(fdAccess(fd).mode!==constants.O_RDWR)fail();
  return {db:state.db,fd,path,pin:pinStat(fd,path,0o600n)};
}

function assertSeededReviewJournal(journal){
  if(journal.db.isTransaction!==true||fdAccess(journal.fd).mode!==constants.O_RDWR||
     !equal(journal.pin,pinStat(journal.fd,journal.path,0o600n),pinFields))fail();
}

function seededReviewFence(review,full=true){
  const {state,pin,pinFd,journal}=review;
  if(journal)assertSeededReviewJournal(journal);
  if(full)assertActivationPhysicalPin(state,journal);
  else{
    assertBindingAuthorityLive(authorities.get(state.authority));
    state.lease.check();
    assertPinnedActivationInode(state);
  }
  if(!review.verifySource&&(!equal(pin.version,pinStat(pinFd,pin.path,0o400n),stableFields)||
     (full&&digestFd(pinFd)!==pin.digest)))fail();
  for(const suffix of ['-wal','-shm','-journal']){
    const sidecar=lstatSync(state.mainPath+suffix,{bigint:true,throwIfNoEntry:false});
    if(sidecar===undefined)continue;
    if(suffix!=='-journal'||state.db.isTransaction!==true||!sidecar.isFile()||sidecar.nlink!==1n||
       sidecar.uid!==BigInt(process.getuid())||sidecar.gid!==BigInt(process.getgid())||
       (sidecar.mode&0o7777n)!==0o600n)fail();
  }
  if(journal)assertSeededReviewJournal(journal);
  if(review.reentered)fail();
  review.guard?.();
  return true;
}

function seededReviewStore(db,fence){
  const check=()=>{if(db.isTransaction!==true)fail();fence();};
  const view=Object.freeze({
    get isTransaction(){check();return true;},
    exec(sql){
      check();
      if(!reviewSavepoints.has(sql))fail();
      db.exec(sql);
    },
    prepare(sql){
      check();
      const method=reviewStatements.get(sql);
      if(!method)fail();
      const statement=db.prepare(sql);
      return Object.freeze({[method](...args){check();return statement[method](...args);}});
    },
  });
  return operationalScheduleStore(view);
}

function authorizeSeededReview(db,pin,request,now){
  const input=authorizeOperationalCampaignRevisionFixture(db,pin.value,request,now);
  const identity=describeCampaignRevisionReceiptRequest(input);
  if(input.actor!==pin.value.actor||identity.action!==(pin.value.action??'review')||identity.requestDigest!==pin.value.requestDigest)fail();
  return {input,identity};
}

export function executeSeededMainReceiptReviewFixture(port,input){
  requireFixture();
  const active=runningReviews.get(port);
  if(active){active.reentered=true;fail();}
  const review=reviewPorts.get(port);
  if(!review)fail();
  reviewPorts.delete(port);
  runningReviews.set(port,review);
  try{return executeLocalSeededReview(review,input);}
  finally{runningReviews.delete(port);closeSeededReviewState(review);}
}

function reviewClock(review,windowEnd){
  if(review.clock)return review.clock(windowEnd);
  const now=Date.now();
  return {sessionNow:now,writeNow:now};
}

function assertReviewSeedIdentity(review,request,identity){
  const seed=review.seed;
  if(seed&&(!equal(seed,identity,['action','authorityId','requestDigest'])||request.operationId!==seed.operationId||
     (seed.action==='approve'&&request.payload.revision!==seed.revision)))fail();
}

function assertSeededOperationReceipt(review,db,input,result){
  if(!review.approval){
    if(result.status!==201)fail();
    return;
  }
  const seed=review.seed;
  const row=db.prepare(campaignRevisionReceiptSql.read).get(input.tenant,input.actor,input.campaign,input.operationId);
  if(!row||row.action!=='approve'||row.authority_id!==seed.authorityId||row.request_digest!==seed.requestDigest||
     row.status!==result.status)fail();
  if(result.status===200){
    if(row.approval_id!==result.body.id||row.revision_id!==seed.revision)fail();
    return row;
  }
  const rejection=Object.hasOwn(campaignRevisionRejections,row.reject_code)?campaignRevisionRejections[row.reject_code]:null;
  if(result.status!==409||rejection?.status!==409||rejection.error!==result.body.error||
     row.approval_id!==null||row.revision_id!==null||row.idempotent!==null)fail();
  return row;
}

function approvalWindowEnd(store,input){
  const end=campaignRevisionRequestWindowEndInTransaction(store,input);
  if(end===null){
    const rejection=campaignRevisionRejections.revision_not_found;
    throw Object.assign(new Error(rejection.error),{status:rejection.status});
  }
  return end;
}

function uncertainReviewCommit(cause){
  return Object.assign(new Error('Commit da revisão da fixture 0019 indeterminado.',{cause}),{status:503,indeterminate:true});
}

function authorizeReceiptIngress(db,pin,session,now){
  const actor=authorizeOperationalCampaignRevisionSessionFixture(db,pin.value,session,now);
  if(actor.actor!==pin.value.actor)throw consentDomainFailure(403);
  return actor;
}

function readCommittedSeededOperation(review,committed,store,reauthorize,sampleSessionClock,cookie){
  const {state,seed,pin,clock}=review,{authorized,local}=committed;
  const journalRow=state.db.prepare('SELECT operation_type,prior_commitment,position,version,snapshot,commitment FROM main.posta_freshness_log WHERE operation_id=?')
    .get(seed.authorityId);
  if(!journalRow||journalRow.operation_type!==campaignRevisionFixtureKind||
     journalRow.prior_commitment!==(review.predecessor??state.status.head).commitment||!equal(journalRow,local.head,headFields))fail();
  if(reauthorize){
    const sessionNow=sampleSessionClock?sampleSessionClock():clock(null,true).sessionNow;
    const request=cookie===undefined?committed.request:{...committed.request,session:cookie};
    const identity=authorizeSeededReview(store.db,pin,request,sessionNow);
    assertReviewSeedIdentity(review,identity.input,identity.identity);
  }
  const historical=inspectCampaignRevisionReceiptInTransaction(store,authorized);
  if(historical.authorityId!==seed.authorityId||!historical.result||
     !canonical(historical.result).equals(canonical(local.result)))fail();
  const row=assertSeededOperationReceipt(review,store.db,authorized,historical.result);
  return {result:historical.result,row};
}

function commitOwnedCompoundReview(state,pinFd,input,seed,guard,clock){
  const authority=authorities.get(state.authority);
  const approval=seed.action==='approve';
  const peer=inspectMainReceiptBindingPeerFixture(authority?.bindingPeer);
  if(!(approval?peer.compoundApprovalWrite:peer.compoundReviewWrite)||
     !Number.isSafeInteger(pinFd)||pinFd<3||[state.mainFd,state.lease.fd,state.lease.dirFd].includes(pinFd))fail();
  let review;
  try{
    guard();
    assertActivationState(state);
    const pin=readSeededReviewPin(pinFd,approval);
    assertSeededReviewPin(state,pin);
    if(!equal(seed,pin.value,approval?['action','revision','operationId','requestDigest']:['operationId','requestDigest']))fail();
    review={state,pin,pinFd,seed,approval,guard,clock,checkpoint:()=>true};
    const committed=executeLocalSeededReview(review,input);
    const dataVersion=()=>state.db.prepare('PRAGMA main.data_version').get().data_version;
    const postCommitDataVersion=dataVersion();
    if(state.db.isTransaction!==false||!Number.isSafeInteger(postCommitDataVersion)||postCommitDataVersion<0)fail();
    let version=assertActivationRuntimeFence(state);
    if(dataVersion()!==postCommitDataVersion)fail();
    let continuationSpent=false,next,approved;
    const audit=(tip,stamp,reauthorize,sampleSessionClock,approvalResult,cookie,ingress)=>{
      if(state.db.isTransaction!==false||!equal(assertActivationRuntimeFence(state),stamp,stableFields)||
         dataVersion()!==postCommitDataVersion)fail();
      const snapshot=authenticateMainReceiptFixtureHead(
        state.db,state.journalConfig,state.history.verified.genesis,state.lease,head=>{
          const {authorized,local}=committed;
          if(!equal(head,(tip??committed).local.head,headFields))fail();
          const store=seededReviewStore(state.db,()=>assertPinnedActivationInode(state));
          const now=ingress?clock(null,true).sessionNow:undefined;
          const actor=ingress?authorizeReceiptIngress(store.db,pin,cookie,now):undefined;
          const {result:receipt}=readCommittedSeededOperation(review,committed,store,reauthorize&&!approvalResult,sampleSessionClock,cookie);
          if(tip){
            const {result,row}=readCommittedSeededOperation(next,tip,store,reauthorize&&approvalResult,sampleSessionClock,cookie);
            if(approvalResult)return Object.freeze({head:tip.local.head,receipt:result,projection:Object.freeze({
              status:row.status,approvalId:row.approval_id,revision:row.revision_id,rejectCode:row.reject_code,
            })});
          }
          if(approvalResult)fail();
          if(ingress){
            if(!ingress.campaign)return actor;
            if(ingress.campaign!==authorized.campaign)throw consentDomainFailure(404);
            if(receipt.status!==201||actor.tenant!==authorized.tenant||actor.actor!==authorized.actor)fail();
            // The scoped query and strict snapshot check run inside this
            // authenticated read transaction, including for obsolete IDs.
            return inspectOperationalCampaignRevisionFixture(store,{...actor,campaign:authorized.campaign},ingress.revision,now);
          }
          let projection;
          if(peer.compoundReviewApproval){
            if(receipt.status!==201)fail();
            const {tenant,actor,campaign}=authorized;
            projection=Object.freeze({...seed,tenant,actor,campaign,status:201,revision:receipt.body.id});
          }
          return Object.freeze({head:local.head,receipt,...(projection&&{projection})});
        },
      );
      if(dataVersion()!==postCommitDataVersion||!equal(assertActivationRuntimeFence(state),stamp,stableFields))fail();
      return snapshot;
    };
    const read=(reauthorize=false,sampleSessionClock,cookie)=>audit(approved,version,reauthorize,sampleSessionClock,false,cookie);
    const approve=(intent,nextSeed,predecessor,nextGuard,nextClock,cookie)=>{
      if(!peer.compoundReviewApproval||continuationSpent)fail();
      continuationSpent=true;
      const sample=()=>nextClock(null,false).sessionNow;
      const first=read(true,sample,cookie);
      if(!equal(first.head,predecessor,headFields)||
         !equal(intent,first.projection,['tenant','actor','campaign'])||intent.parentReviewOperationId!==seed.operationId||
         nextSeed.action!=='approve'||intent.operationId!==nextSeed.operationId||first.projection.revision!==nextSeed.revision)fail();
      const anchor={value:Object.freeze({...pin.value,action:'approve',operationId:nextSeed.operationId,
        revision:nextSeed.revision,requestDigest:nextSeed.requestDigest})};
      const request={session:cookie??committed.request.session,campaign:intent.campaign,operationId:intent.operationId,
        payload:{action:'approve',revision:nextSeed.revision}};
      next={state,pin:anchor,seed:nextSeed,approval:true,predecessor,guard:nextGuard,clock:nextClock,checkpoint:()=>true,
        verifySource(store){
          if(dataVersion()!==postCommitDataVersion)fail();
          readCommittedSeededOperation(review,committed,store,true,sample,cookie);
        }};
      try{
        const candidate=executeLocalSeededReview(next,request);
        const stamp=assertActivationRuntimeFence(state);
        const snapshot=audit(candidate,stamp,false,undefined,true);
        approved=candidate;
        version=stamp;
        const reprove=(reauthorize=false,sampleSessionClock,currentCookie)=>
          audit(approved,version,reauthorize,sampleSessionClock,true,currentCookie);
        return Object.freeze({snapshot,reprove});
      }catch(error){
        if(next.commitAttempted&&!error.indeterminate)throw uncertainReviewCommit(error);
        throw error;
      }
    };
    return Object.freeze({snapshot:read(),reprove:read,close:()=>closeActivationState(state),
      ...(peer.compoundReviewApproval?{approve,ingress:(cookie,inspection={})=>
        audit(approved,version,false,undefined,false,cookie,inspection)}:{})});
  }catch(error){
    if(review?.commitAttempted&&!error.indeterminate)throw uncertainReviewCommit(error);
    throw error;
  }finally{closeFds(pinFd);}
}

function executeLocalSeededReview(review,input){
  const {state,pin}=review,{db,journalConfig}=state;
  let verifier,gateway,writable=false,commitAttempted=false;
  try{
    const request=captureOperationalCampaignRevisionFixtureRequest(input);
    seededReviewFence(review);
    if(!equal(request,pin.value,['campaign','operationId'])||db.isTransaction!==false||
       db.prepare('PRAGMA query_only').get().query_only!==1)fail();
    db.exec('BEGIN');
    try{
      const {input:authorized,identity}=authorizeSeededReview(db,pin,request,reviewClock(review,null).sessionNow);
      assertReviewSeedIdentity(review,authorized,identity);
    }
    finally{db.exec('ROLLBACK');}
    seededReviewFence(review);
    const fence=()=>{if(db.isTransaction!==true)fail();return seededReviewFence(review,false);};
    const config={...pick(journalConfig,identityFields),db,genesis:state.history.verified.genesis,
      maxJournalEntries:journalConfig.maxJournalEntries,assertFence:fence,resourceKind:'main',orderedSpool:false};
    verifier=createMainCheckpointV2JournalHeadVerifier(config);
    db.exec('PRAGMA query_only=OFF; BEGIN IMMEDIATE');
    writable=true;
    const head=authenticateMainCheckpointV2JournalHead(verifier);
    if(!equal(head,review.predecessor??state.status.head,headFields)||head.count>=journalConfig.maxJournalEntries)fail();
    gateway=openMainCheckpointV2Gateway({...config,expectedRoot:head.snapshot});
    const catalogue=describeMainCheckpointV2Gateway(gateway);
    if(checkpointBusinessCatalogueHashV2(db)!==FIXTURE_REVISION_RECEIPT_SCHEMA_PIN||
       !equal(catalogue,journalConfig,['schemaHash','indexCatalogHash']))fail();
    if(review.verifySource)review.verifySource(seededReviewStore(db,fence));
    else assertSeededReviewSource(db,pin);
    requireSynchronousGuard(review.checkpoint('before-effects'),'Revisão local indisponível.',false);
    seededReviewFence(review);
    fence();
    rejectSidecars(state.mainPath);
    beginMainCheckpointV2Mutation(gateway,head.snapshot);
    const store=seededReviewStore(db,fence);
    let windowEnd=request.payload.windowEnd;
    if(review.approval){
      const scoped=authorizeSeededReview(store.db,pin,request,reviewClock(review,null).sessionNow);
      assertReviewSeedIdentity(review,scoped.input,scoped.identity);
      windowEnd=approvalWindowEnd(store,scoped.input);
    }
    const clock=reviewClock(review,windowEnd);
    const {input:authorized,identity}=authorizeSeededReview(store.db,pin,request,clock.sessionNow);
    assertReviewSeedIdentity(review,authorized,identity);
    if(inspectCampaignRevisionReceiptInTransaction(store,authorized).result)fail();
    const result=executeCampaignRevisionReceiptInTransaction(store,authorized,clock.writeNow);
    review.journal=findSeededReviewJournal(state);
    assertSeededOperationReceipt(review,store.db,authorized,result);
    const snapshot=finishMainCheckpointV2Mutation(gateway).commitment;
    const position=(BigInt(head.position)+1n).toString(),version=(BigInt(head.version)+2n).toString();
    const operationId=identity.authorityId,operationType=campaignRevisionFixtureKind;
    const commitment=deriveFreshnessJournalEntryCommitment(verifier,{
      previousCommitment:head.commitment,operationId,operationType,position,version,snapshot,
    });
    db.prepare('INSERT INTO main.posta_freshness_log VALUES(?,?,?,?,?,?,?)')
      .run(position,version,operationId,operationType,head.commitment,snapshot,commitment);
    const update=db.prepare('UPDATE main.posta_freshness_head SET position=?,version=?,commitment=?,snapshot=? WHERE singleton=1 AND position=? AND version=? AND commitment=? AND snapshot=?')
      .run(position,version,commitment,snapshot,head.position,head.version,head.commitment,head.snapshot);
    if(update.changes!==1)fail();
    requireSynchronousGuard(review.checkpoint('before-commit'),'Revisão local indisponível.',false);
    seededReviewFence(review);
    let currentEnd=windowEnd;
    if(review.clock){
      if(review.approval){
        currentEnd=result.status===200?approvalWindowEnd(store,authorized):null;
        if(result.status===200&&currentEnd!==windowEnd)fail();
      }
      const currentClock=reviewClock(review,currentEnd);
      const current=authorizeSeededReview(store.db,pin,request,currentClock.sessionNow);
      assertReviewSeedIdentity(review,current.input,current.identity);
    }
    fence();
    if(review.approval&&result.status===200&&reviewClock(review,currentEnd).writeNow>=Date.parse(currentEnd)){
      throw Object.assign(new Error('Janela de aprovação fechada durante a operação.'),{status:503});
    }
    commitAttempted=true;
    review.commitAttempted=true;
    db.exec('COMMIT');
    writable=false;
    rejectSidecars(state.mainPath);
    const local=Object.freeze({locallyCommitted:true,authorityConfirmed:false,scopeAvailable:false,
      admission:false,ack:false,send:false,head:Object.freeze({position,version,commitment,snapshot}),result});
    return review.clock?Object.freeze({local,authorized,request}):local;
  }catch(error){
    if(review.clock&&commitAttempted)throw uncertainReviewCommit(error);
    throw error;
  }finally{
    try{
      if(writable){
        try{if(gateway)abortMainCheckpointV2Mutation(gateway);}
        finally{
          if(db.isTransaction)db.exec('ROLLBACK');
          rejectSidecars(state.mainPath);
        }
      }
    }finally{
      try{if(gateway)closeMainCheckpointV2Gateway(gateway);}
      finally{
        if(verifier)closeFreshnessJournalVerifier(verifier);
        if(review.clock&&db.isTransaction===false)db.exec('PRAGMA query_only=ON');
      }
    }
  }
}
