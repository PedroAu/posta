import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { capturePlainData } from '../server/plain-data.mjs';
import { campaignRevisionFixtureEnabled, FIXTURE_REVISION_RECEIPT_SCHEMA_PIN } from '../server/intake/operational-campaign-revision-fixture.mjs';
import { requireSynchronousGuard } from '../server/intake/guard-result.mjs';
import { parseStrictJson } from '../server/intake/strict-json.mjs';
import {
  assertReceiptMigrationCandidateMaterialDigests, assertReceiptMigrationSealedDescriptor,
  inspectReceiptMigrationSealedFile, openReceiptMigrationSealedDescriptorDatabase, verifyMainReceiptMigrationCandidate,
} from './main-checkpoint-receipt-migration-materializer.mjs';
import { proveMainReceiptMigrationCandidate } from './main-checkpoint-receipt-migration-plan.mjs';

const contexts=new WeakMap();
const pinProtocol='POSTA_MAIN_RECEIPT_CANDIDATE_EXTERNAL_PIN_V1';
const pinFields=['protocol','version','completeSha256','anchorSha256'];
const inodeFields=['dev','ino','uid','gid','mode'];
const pinStatFields=[...inodeFields,'nlink','size','mtimeNs','ctimeNs'];
const hash=/^[a-f0-9]{64}$/;
const unavailable=()=>{throw new Error('Contexto somente leitura da candidata 0019 indisponível.');};
const equals=(a,b,fields)=>fields.every(key=>a?.[key]===b?.[key]);
const readonly=constants.O_RDONLY|constants.O_NOFOLLOW;

function requireFixture() {
  if(!campaignRevisionFixtureEnabled())unavailable();
}

function directoryPin(fd,path) {
  const stat=fstatSync(fd,{bigint:true}),named=lstatSync(path,{bigint:true});
  if(!stat.isDirectory() || !named.isDirectory() || !equals(stat,named,inodeFields) || realpathSync(path)!==path ||
     stat.uid!==BigInt(process.getuid()) || stat.gid!==BigInt(process.getgid()) || (stat.mode&0o7777n)!==0o700n) unavailable();
  return Object.freeze(Object.fromEntries(inodeFields.map(key=>[key,stat[key]])));
}

function readExternalPin(fd) {
  const path=readlinkSync(`/proc/self/fd/${fd}`);
  const flags=/^flags:\s+([0-7]+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`,'ascii'));
  if(!flags || (Number.parseInt(flags[1],8)&3)!==0 || !isAbsolute(path) || realpathSync(path)!==path)unavailable();
  const stat=fstatSync(fd,{bigint:true}),named=lstatSync(path,{bigint:true});
  if(!stat.isFile() || !named.isFile() || !equals(stat,named,pinStatFields) || stat.nlink!==1n ||
     stat.uid!==BigInt(process.getuid()) || stat.gid!==BigInt(process.getgid()) ||
     (stat.mode&0o7777n)!==0o444n || stat.size<2n || stat.size>512n) unavailable();
  const bytes=Buffer.alloc(Number(stat.size));
  if(readSync(fd,bytes,0,bytes.length,0)!==bytes.length || !equals(stat,fstatSync(fd,{bigint:true}),pinStatFields) ||
     !equals(stat,lstatSync(path,{bigint:true}),pinStatFields)) unavailable();
  const value=capturePlainData(parseStrictJson(bytes,{maxBytes:512,maxDepth:2}),pinFields);
  if(value.protocol!==pinProtocol || value.version!==1 || typeof value.completeSha256!=='string' ||
     typeof value.anchorSha256!=='string' || !hash.test(value.completeSha256) || !hash.test(value.anchorSha256)) unavailable();
  const canonical=JSON.stringify(Object.fromEntries(pinFields.map(key=>[key,value[key]])))+'\n';
  if(!Buffer.from(canonical).equals(bytes))unavailable();
  return {bytes,stat,value};
}

function expectedMaterial(verified,name) {
  return verified.materialDigests.find(record=>record.name===name)?.sha256;
}

function closeDescriptors(...fds) {
  for(const fd of fds){
    if(fd!==undefined)try{closeSync(fd);}catch{/* Continue closing the other owned descriptors. */}
  }
}

export async function loadMainReceiptCandidateContextFixture(input,pinFd) {
  requireFixture();
  if(!Number.isSafeInteger(pinFd)||pinFd<3)unavailable();
  let directoryFd,sourceFd,mainFd;
  let owned=false;
  try {
    const pin=readExternalPin(pinFd);
    const {source,target,outputDirectory,plan,evidence,assertFence}=input;
    const sourcePin=capturePlainData(input.sourcePin);
    if(!isAbsolute(outputDirectory) || !isAbsolute(sourcePin.path))unavailable();
    directoryFd=openSync(outputDirectory,readonly|constants.O_DIRECTORY);
    const directory=directoryPin(directoryFd,outputDirectory);
    sourceFd=openSync(sourcePin.path,readonly);
    const mainPath=join(outputDirectory,'candidate-main.sqlite');
    mainFd=openSync(mainPath,readonly);
    const mainPin=inspectReceiptMigrationSealedFile(mainPath);
    assertReceiptMigrationSealedDescriptor(mainFd,mainPin);

    const verified=verifyMainReceiptMigrationCandidate({...input,sourcePin});
    if(expectedMaterial(verified,'candidate-complete.json')!==pin.value.completeSha256 ||
       expectedMaterial(verified,'candidate-anchor.json')!==pin.value.anchorSha256 ||
       JSON.stringify(verified.targetFile)!==JSON.stringify(mainPin))unavailable();
    const predecessor=openReceiptMigrationSealedDescriptorDatabase(sourceFd,sourcePin);
    try {
      const reproduced=await proveMainReceiptMigrationCandidate({
        source:{...source,db:predecessor,assertFence},target,plan,expectedHead:input.verifiedHandover.payload.oldHead,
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
    contexts.set(context,{check,directoryFd,sourceFd,mainFd,pinFd,mainPin,externalPin:pin.value});
    owned=true;
    return context;
  }finally{
    if(!owned)closeDescriptors(mainFd,sourceFd,directoryFd,pinFd);
  }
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
  return Object.freeze({status,mainFd:bound.mainFd,mainPin:bound.mainPin,externalPin:bound.externalPin});
}
