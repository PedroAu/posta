import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { capturePlainData } from '../server/plain-data.mjs';
import { campaignRevisionFixtureEnabled, FIXTURE_REVISION_RECEIPT_SCHEMA_PIN } from '../server/intake/operational-campaign-revision-fixture.mjs';
import { requireSynchronousGuard } from '../server/intake/guard-result.mjs';
import { parseStrictJson } from '../server/intake/strict-json.mjs';
import {
  assertReceiptMigrationCandidateMaterialDigests, assertReceiptMigrationSealedDescriptor,
  openReceiptMigrationSealedDescriptorDatabase, verifyMainReceiptMigrationCandidatePinned,
} from './main-checkpoint-receipt-migration-materializer.mjs';
import { proveMainReceiptMigrationCandidate } from './main-checkpoint-receipt-migration-plan.mjs';

const contexts=new WeakMap();
const closedProjections=new WeakMap();
const ownedDescriptors=new Set();
const pinProtocol='POSTA_MAIN_RECEIPT_CANDIDATE_EXTERNAL_PIN_V1';
const pinFields=['protocol','version','completeSha256','anchorSha256'];
const projectionPinProtocol='POSTA_MAIN_RECEIPT_CLOSED_PROJECTION_PIN_V1';
const projectionProtocol='POSTA_MAIN_RECEIPT_CLOSED_PROJECTION_V1';
const headFields=['position','version','commitment','snapshot'];
const inodeFields=['dev','ino','uid','gid','mode'];
const pinStatFields=[...inodeFields,'nlink','size','mtimeNs','ctimeNs'];
const hash=/^[a-f0-9]{64}$/;
const unavailable=()=>{throw new Error('Contexto somente leitura da candidata 0019 indisponível.');};
const equals=(a,b,fields)=>fields.every(key=>a?.[key]===b?.[key]);
const readonly=constants.O_RDONLY|constants.O_NOFOLLOW;
const canonical=value=>Buffer.from(JSON.stringify(value)+'\n');

function requireFixture() {
  if(!campaignRevisionFixtureEnabled())unavailable();
}

function directoryPin(fd,path) {
  const stat=fstatSync(fd,{bigint:true}),named=lstatSync(path,{bigint:true});
  if(!stat.isDirectory() || !named.isDirectory() || !equals(stat,named,inodeFields) || realpathSync(path)!==path ||
     stat.uid!==BigInt(process.getuid()) || stat.gid!==BigInt(process.getgid()) || (stat.mode&0o7777n)!==0o700n) unavailable();
  return Object.freeze(Object.fromEntries(inodeFields.map(key=>[key,stat[key]])));
}

function readProtectedPin(fd,limit) {
  const path=readlinkSync(`/proc/self/fd/${fd}`);
  const flags=/^flags:\s+([0-7]+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`,'ascii'));
  if(!flags || (Number.parseInt(flags[1],8)&3)!==0 || !isAbsolute(path) || realpathSync(path)!==path)unavailable();
  const stat=fstatSync(fd,{bigint:true}),named=lstatSync(path,{bigint:true});
  if(!stat.isFile() || !named.isFile() || !equals(stat,named,pinStatFields) || stat.nlink!==1n ||
     stat.uid!==BigInt(process.getuid()) || stat.gid!==BigInt(process.getgid()) ||
     (stat.mode&0o7777n)!==0o444n || stat.size<2n || stat.size>BigInt(limit)) unavailable();
  const bytes=Buffer.alloc(Number(stat.size));
  if(readSync(fd,bytes,0,bytes.length,0)!==bytes.length || !equals(stat,fstatSync(fd,{bigint:true}),pinStatFields) ||
     !equals(stat,lstatSync(path,{bigint:true}),pinStatFields)) unavailable();
  return {bytes,stat};
}

function readExternalPin(fd) {
  const {bytes,stat}=readProtectedPin(fd,512);
  const value=capturePlainData(parseStrictJson(bytes,{maxBytes:512,maxDepth:2}),pinFields);
  if(value.protocol!==pinProtocol || value.version!==1 || typeof value.completeSha256!=='string' ||
     typeof value.anchorSha256!=='string' || !hash.test(value.completeSha256) || !hash.test(value.anchorSha256)) unavailable();
  if(!canonical(Object.fromEntries(pinFields.map(key=>[key,value[key]]))).equals(bytes))unavailable();
  return {bytes,stat,value};
}

function closedObservation({verified,sourcePin,reproduced,externalPin,handoverSha256}){
  const checkpoint=(side,file,head)=>Object.freeze({
    identity:side.identity,file,head:Object.freeze(Object.fromEntries(headFields.map(name=>[name,head[name]]))),
    schemaHash:side.schemaHash,indexCatalogHash:side.indexCatalogHash,
  });
  return Object.freeze({
    protocol:projectionProtocol,version:1,mode:'CLOSED',
    sourceSchemaVersion:'0018',targetSchemaVersion:'0019',planSha256:reproduced.planSha256,
    source:checkpoint(reproduced.source,sourcePin,reproduced.source.head),
    target:checkpoint(reproduced.target,verified.targetFile,verified.genesis),
    handoverSha256,externalPin,
    materialDigests:verified.materialDigests,e2MaterialsSha256:verified.e2MaterialsSha256,
    authorityCurrent:false,selectionActive:false,scopeAvailable:false,activationPermitted:false,
  });
}

function expectedMaterial(verified,name) {
  return verified.materialDigests.find(record=>record.name===name)?.sha256;
}

function claimPin(fd){
  if(!Number.isSafeInteger(fd)||fd<3||ownedDescriptors.has(fd))unavailable();
  ownedDescriptors.add(fd);
}

function openOwned(path,flags){
  const fd=openSync(path,flags);
  ownedDescriptors.add(fd);
  return fd;
}

function closeDescriptors(...fds) {
  for(const fd of fds){
    if(ownedDescriptors.delete(fd))try{closeSync(fd);}catch{/* Continue closing the other owned descriptors. */}
  }
}

export async function loadMainReceiptCandidateContextFixture(input,pinFd) {
  requireFixture();
  claimPin(pinFd);
  let directoryFd,sourceFd,mainFd;
  let owned=false;
  try {
    const pin=readExternalPin(pinFd);
    const {source,target,outputDirectory,plan,evidence,assertFence,verifiedHandover}=input;
    const sourceInput=capturePlainData(input.sourcePin);
    if(!isAbsolute(outputDirectory) || !isAbsolute(sourceInput.path))unavailable();
    directoryFd=openOwned(outputDirectory,readonly|constants.O_DIRECTORY);
    const directory=directoryPin(directoryFd,outputDirectory);
    sourceFd=openOwned(sourceInput.path,readonly);
    const sourcePin=assertReceiptMigrationSealedDescriptor(sourceFd,sourceInput);
    const mainPath=join(outputDirectory,'candidate-main.sqlite');
    mainFd=openOwned(mainPath,readonly);
    const verified=verifyMainReceiptMigrationCandidatePinned(
      {source,target,outputDirectory,plan,evidence,assertFence,verifiedHandover,sourcePin},sourceFd,mainFd);
    const mainPin=verified.targetFile;
    if(expectedMaterial(verified,'candidate-complete.json')!==pin.value.completeSha256 ||
       expectedMaterial(verified,'candidate-anchor.json')!==pin.value.anchorSha256)unavailable();
    const predecessor=openReceiptMigrationSealedDescriptorDatabase(sourceFd,sourcePin);
    let reproduced;
    try {
      reproduced=await proveMainReceiptMigrationCandidate({
        source:{...source,db:predecessor,assertFence},target,plan,expectedHead:verifiedHandover.payload.oldHead,
      });
      if(JSON.stringify(reproduced)!==JSON.stringify(evidence))unavailable();
    }finally{predecessor.close();}
    const profile=Object.freeze({
      kind:'MAIN',schemaVersion:'0019',businessCatalogueSha256:FIXTURE_REVISION_RECEIPT_SCHEMA_PIN,
      ...evidence.target.identity,mainDev:mainPin.dev,mainIno:mainPin.ino,e2MaterialsSha256:verified.e2MaterialsSha256,
    });
    const status=Object.freeze({
      profile,head:verified.genesis,schemaHash:evidence.target.schemaHash,indexCatalogHash:evidence.target.indexCatalogHash,
      candidateOnly:true,authorityCurrent:false,scopeAvailable:false,activationPermitted:false,
    });
    const context=Object.freeze({});
    const check=()=>{
      requireFixture();
      requireSynchronousGuard(assertFence(),'Contexto somente leitura da candidata 0019 indisponível.');
      const current=readExternalPin(pinFd);
      if(!current.bytes.equals(pin.bytes)||!equals(current.stat,pin.stat,pinStatFields)||
         !equals(directory,directoryPin(directoryFd,outputDirectory),inodeFields)) unavailable();
      assertReceiptMigrationSealedDescriptor(sourceFd,sourcePin);
      assertReceiptMigrationSealedDescriptor(mainFd,mainPin);
      assertReceiptMigrationCandidateMaterialDigests(outputDirectory,verified);
      return status;
    };
    check();
    contexts.set(context,{check,directoryFd,sourceFd,mainFd,pinFd,mainPin,externalPin:pin.value,
      observation:closedObservation({verified,sourcePin,reproduced,externalPin:pin.value,
        handoverSha256:verifiedHandover.digest})});
    owned=true;
    return context;
  }finally{
    if(!owned)closeDescriptors(mainFd,sourceFd,directoryFd,pinFd);
  }
}

function assertProjectionPin(fd,pin){
  const observed=readProtectedPin(fd,512);
  if(!observed.bytes.equals(pin.bytes)||!equals(observed.stat,pin.stat,pinStatFields))unavailable();
}

// Only an independently pinned F0 context can project. Neither the original
// descriptors nor the reading capability is transferred to the observer.
export function openClosedMainReceiptProjectionFixture(context,pinFd){
  requireFixture();
  claimPin(pinFd);
  const bound=contexts.get(context);
  try {
    const pin=readProtectedPin(pinFd,512);
    inspectMainReceiptCandidateContextFixture(context);
    const {observation}=bound;
    const projectionSha256=createHash('sha256').update(canonical(observation)).digest('hex');
    const expected=canonical({protocol:projectionPinProtocol,version:1,projectionSha256});
    if(!expected.equals(pin.bytes))unavailable();
    assertProjectionPin(pinFd,pin);
    const projection=Object.freeze({});
    closedProjections.set(projection,{context,observation,projectionSha256,pinFd,pin});
    return projection;
  }catch(error){
    closeDescriptors(pinFd);
    throw error;
  }
}

export function inspectClosedMainReceiptProjectionFixture(projection){
  const bound=closedProjections.get(projection);
  if(!bound)unavailable();
  try {
    assertProjectionPin(bound.pinFd,bound.pin);
    inspectMainReceiptCandidateContextFixture(bound.context);
    assertProjectionPin(bound.pinFd,bound.pin);
    return Object.freeze({observation:bound.observation,projectionSha256:bound.projectionSha256});
  }catch(error){
    closeClosedMainReceiptProjectionFixture(projection);
    throw error;
  }
}

export function closeClosedMainReceiptProjectionFixture(projection){
  const bound=closedProjections.get(projection);
  if(!bound)return;
  closedProjections.delete(projection);
  closeDescriptors(bound.pinFd);
}

export function inspectMainReceiptCandidateContextFixture(context) {
  const bound=contexts.get(context);
  if(!bound)unavailable();
  try{return bound.check();}
  catch(error){closeMainReceiptCandidateContextFixture(context);throw error;}
}

export function closeMainReceiptCandidateContextFixture(context) {
  const bound=contexts.get(context);
  if(!bound)return;
  contexts.delete(context);
  closeDescriptors(bound.mainFd,bound.sourceFd,bound.directoryFd,bound.pinFd);
}

// This transfers the original pinned descriptor only once, into the offline
// fixture activation. The old read-only capability is revoked immediately.
export function consumeMainReceiptCandidateContextFixture(context) {
  const status=inspectMainReceiptCandidateContextFixture(context);
  const bound=contexts.get(context);
  contexts.delete(context);
  closeDescriptors(bound.sourceFd,bound.directoryFd,bound.pinFd);
  ownedDescriptors.delete(bound.mainFd);
  return Object.freeze({status,mainFd:bound.mainFd,mainPin:bound.mainPin,externalPin:bound.externalPin});
}
