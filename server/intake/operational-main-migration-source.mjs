// Private read-only source audit for V3 bootstrap. No source DB, key or caller
// callback escapes the opaque resource; this is not an admission capability.
import {createHash} from 'node:crypto';
import {campaignRevisionReceiptBindings} from '../campaign-revision-authority.mjs';
import {classifyRevisionIdentityBusinessCatalogueV2} from './stage-revision-identity-schema-v2.mjs';
import {closeSync,constants,fstatSync,lstatSync,openSync,readSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {capturePlainData} from '../plain-data.mjs';
import {computeMainCommitment} from './main-checkpoint.mjs';
import {parseMainCheckpointMigrationLink} from './main-checkpoint-migration-contract.mjs';
import {parseStrictJson} from './strict-json.mjs';
import {rebuildMainCheckpointV2PlannedSourceProjection} from './main-checkpoint-v2-migration-plan.mjs';
import {rebuildMainCheckpointV2SourceProjection} from './main-checkpoint-v2-source-projection.mjs';
import {parseMainCheckpointSourceManifest,parseMainCheckpointRebuildEvidence,parseMainCheckpointMigrationPlan,mainCheckpointSourceSchemaSha256,verifyMainCheckpointMigrationProvenance} from './main-checkpoint-migration-provenance.mjs';
const resources=new WeakMap(),fail=()=>{throw new Error('Main migration source unavailable.');};
export const mainMigrationSourcePaths=Object.freeze({directory:'/var/lib/posta-main-checkpoint-migration',source:'source.sqlite',manifest:'source-manifest.json',link:'link.json',seal:'seal.json',rebuild:'rebuild-evidence.json',finalization:'finalization-evidence.json',plan:'migration-plan.json',sourceKey:'posta-intake-main-migration-source-key'});
const statFields=['dev','ino','mode','uid','gid','nlink','size','mtimeNs','ctimeNs'];
const metadata=stat=>Object.fromEntries(statFields.map(name=>[name,stat[name]]));
const same=(a,b)=>statFields.every(name=>a[name]===b[name]);
function pin(fd,path,uid,gid,mode){const stat=fstatSync(fd,{bigint:true}),edge=lstatSync(path,{bigint:true});if(!stat.isFile() || edge.isSymbolicLink() || stat.nlink!==1n || stat.uid!==BigInt(uid) || !gid.some(value=>stat.gid===BigInt(value)) || (stat.mode&0o7777n)!==BigInt(mode) || !same(stat,edge))fail();return metadata(stat);}
function checkDirectory(path,uid,gid){const stat=lstatSync(path,{bigint:true});if(!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path)!==path || stat.uid!==BigInt(uid) || stat.gid!==BigInt(gid) || (stat.mode&0o7777n)!==0o550n)fail();return{dev:stat.dev,ino:stat.ino,uid:stat.uid,gid:stat.gid,mode:stat.mode};}
function sameDirectory(a,b){return Object.keys(a).every(key=>a[key]===b[key]);}
function credentialPin(path,uid,gid){const stat=lstatSync(path,{bigint:true});if(!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path)!==path || stat.uid!==BigInt(uid) || ![0n,BigInt(gid)].includes(stat.gid) || ![0o500n,0o700n].includes(stat.mode&0o7777n))fail();return{dev:stat.dev,ino:stat.ino,uid:stat.uid,gid:stat.gid,mode:stat.mode};}
function read(entry,limit){if(entry.pin.size<1n || entry.pin.size>BigInt(limit))fail();const bytes=Buffer.alloc(Number(entry.pin.size));let offset=0;try{while(offset<bytes.length){const n=readSync(entry.fd,bytes,offset,bytes.length-offset,offset);if(n<1)fail();offset+=n;}if(!same(entry.pin,pin(entry.fd,entry.path,entry.uid,entry.gid,entry.mode)))fail();return bytes;}catch(error){bytes.fill(0);throw error;}}
function stateFor(cap){const state=resources.get(cap);if(!state || state.closed)fail();if(!state.fixture && state.source && !same(state.source.pin,pin(9,state.source.path,state.ownerUid,[state.gid],0o444)))fail();if(!sameDirectory(state.directoryPin,checkDirectory(state.directory,state.ownerUid,state.gid)) || !sameDirectory(state.credentialPin,credentialPin(state.credentialDirectory,state.uid,state.gid)))fail();for(const entry of state.entries)if(!same(entry.pin,pin(entry.fd,entry.path,entry.uid,entry.gid,entry.mode)))fail();for(const suffix of ['-wal','-shm','-journal']){try{lstatSync(state.source.path+suffix);fail();}catch(error){if(error.code!=='ENOENT')throw error;}}return state;}
export function closeMainMigrationSource(cap){const state=resources.get(cap);if(!state || state.closed)return;state.closed=true;try{state.db?.close();}finally{state.key?.fill(0);for(const value of Object.values(state.bytes))value.fill(0);for(const entry of state.entries)closeSync(entry.fd);}}
export function openMainMigrationSource(options){
 const names=['fixture','directory','credentialDirectory','uid','gid','ownerUid','maxRows','maxBytes','expectedManifestSha256','expectedArtifactSha256'];
 const input=capturePlainData(options,names);if(Object.keys(input).length!==names.length)fail();
 const {fixture,directory,credentialDirectory,uid,gid,ownerUid,maxRows,maxBytes,expectedManifestSha256,expectedArtifactSha256}=input;
 if(typeof fixture!=='boolean' || ![uid,gid,ownerUid].every(value=>Number.isSafeInteger(value)&&value>=0) || ![maxRows,maxBytes].every(value=>Number.isSafeInteger(value)&&value>0) || ![expectedManifestSha256,expectedArtifactSha256].every(value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value)))fail();
 if(fixture ? process.env.NODE_ENV!=='test' || process.env.POSTA_TEST_SLICE!=='1' || process.env.AWS_LAMBDA_FUNCTION_NAME : process.env.NODE_ENV!=='production' || process.env.POSTA_INTAKE_ROLE!=='coordinator' || directory!==mainMigrationSourcePaths.directory || credentialDirectory!=='/run/credentials/posta-intake-coordinator.service' || ownerUid!==0 || process.getuid()!==uid || process.geteuid()!==uid || process.getgid()!==gid || process.getegid()!==gid || uid<=0)fail();
 const state={fixture,directory,credentialDirectory,uid,ownerUid,gid,entries:[],bytes:{},closed:false,db:null,key:null};const cap=Object.freeze({});resources.set(cap,state);
 try{
  state.directoryPin=checkDirectory(directory,ownerUid,gid);
  state.credentialPin=credentialPin(credentialDirectory,uid,gid);
  const add=(path,owner,groups,mode)=>{const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const entry={fd,path,uid:owner,gid:groups,mode,pin:pin(fd,path,owner,groups,mode)};state.entries.push(entry);return entry;}catch(error){closeSync(fd);throw error;}};
  state.source=add(join(directory,mainMigrationSourcePaths.source),ownerUid,[gid],0o444);
  for(const name of ['manifest','link','seal','rebuild','finalization'])state.bytes[name]=read(add(join(directory,mainMigrationSourcePaths[name]),ownerUid,[gid],0o444),65536);
  if(parseStrictJson(state.bytes.rebuild,{maxBytes:65536,maxDepth:12}).protocol==='POSTA_MAIN_CHECKPOINT_REBUILD_EVIDENCE_V2'){
   parseMainCheckpointRebuildEvidence(state.bytes.rebuild);
   state.bytes.plan=read(add(join(directory,mainMigrationSourcePaths.plan),ownerUid,[gid],0o444),65536);
   state.plan=parseMainCheckpointMigrationPlan(state.bytes.plan);
  }
  state.key=read(add(join(credentialDirectory,mainMigrationSourcePaths.sourceKey),uid,[0,gid],0o400),32);
  const manifest=parseMainCheckpointSourceManifest(state.bytes.manifest);state.manifest=manifest;
  const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
  if(state.key.length!==32 || sha(state.bytes.manifest)!==expectedManifestSha256 || manifest.sourceArtifactSha256!==expectedArtifactSha256 || manifest.sourceKeySha256!==sha(state.key) || manifest.sourceArtifactDev!==String(state.source.pin.dev) || manifest.sourceArtifactIno!==String(state.source.pin.ino) || manifest.sourceArtifactSize!==String(state.source.pin.size))fail();
  const checksum=createHash('sha256'),buffer=Buffer.alloc(65536);let offset=0;
  try{while(BigInt(offset)<state.source.pin.size){const count=readSync(state.source.fd,buffer,0,Math.min(buffer.length,Number(state.source.pin.size-BigInt(offset))),offset);if(count<=0)fail();checksum.update(buffer.subarray(0,count));offset+=count;}if(checksum.digest('hex')!==expectedArtifactSha256)fail();}finally{buffer.fill(0);}
  stateFor(cap);
  const path=process.platform==='linux'?`/proc/self/fd/${fixture?state.source.fd:9}`:state.source.path;
  state.db=new DatabaseSync(path,{readOnly:true});state.db.exec('PRAGMA trusted_schema=OFF;PRAGMA query_only=ON;BEGIN');
  try{
   const actualHead=state.db.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head WHERE singleton=1').get();
   if(!actualHead || Object.keys(manifest.sourceHead).some(name=>actualHead[name]!==manifest.sourceHead[name]) || mainCheckpointSourceSchemaSha256(state.db)!==manifest.sourceSchemaSha256)fail();
   state.sourceOptions={db:state.db,installationId:manifest.installationId,storeId:manifest.storeId,generationId:manifest.generationId,epochId:manifest.epochId,policyVersion:manifest.policyVersion,integrityKey:state.key,maxRows,maxBytes,assertFence:()=>{stateFor(cap);return true;}};
   if(computeMainCommitment(state.sourceOptions).commitment!==manifest.sourceHead.snapshot)fail();
  }finally{if(state.db.isTransaction)state.db.exec('ROLLBACK');}
  stateFor(cap);return cap;
 }catch(error){closeMainMigrationSource(cap);throw error;}
}
export function verifyMainMigrationSourceLineage(cap,{anchor,targetKey,verifiedHandover}){
 const state=stateFor(cap);if(!state.key || !state.db)fail();
 const result=verifyMainCheckpointMigrationProvenance({anchor,targetKey,verifiedHandover,sourceKey:state.key,linkBytes:state.bytes.link,sealBytes:state.bytes.seal,sourceManifestBytes:state.bytes.manifest,rebuildBytes:state.bytes.rebuild,finalizationBytes:state.bytes.finalization,migrationPlanBytes:state.bytes.plan});
 stateFor(cap);state.lineageVerified=true;state.lineageAnchor=JSON.stringify(anchor);return result;
}
export function assertMainMigrationSource(cap){stateFor(cap);return true;}

// Called only by the private loader after the anchor itself was authenticated
// by FD5. The declaration selects hashes, never authority or an external path.
export function openMainMigrationSourceForAnchor(options, anchor) {
 const path=join(options.directory,mainMigrationSourcePaths.link);
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);let bytes;
 try {
  const entry={fd,path,uid:options.ownerUid,gid:[options.gid],mode:0o444,pin:pin(fd,path,options.ownerUid,[options.gid],0o444)};
  bytes=read(entry,65536);
  if(createHash('sha256').update(bytes).digest('hex')!==anchor.checkpoint.migrationLinkSha256)fail();
  const link=parseMainCheckpointMigrationLink(bytes);
  return openMainMigrationSource({...options,expectedManifestSha256:link.statement.sourceManifestSha256,expectedArtifactSha256:link.statement.sourceArtifactSha256});
 }finally{bytes?.fill(0);closeSync(fd);}
}
// A successful exact projection authenticates the pre-generation receipts.
// Never infer inheritance from an absent journal entry or from the target DB.
const projectedReceipts = new WeakMap();
export function inheritedMainRevisionReceipts(db, genesisRoot) {
 const prior = projectedReceipts.get(db);
 if (!prior) return new Map();
 if (prior.root !== genesisRoot || !stateFor(prior.cap).audited) fail();
 return new Map(prior.bindings);
}

export function auditMainMigrationSourceProjection(cap,target,anchor) {
 const state=stateFor(cap);if(!state.db || !state.key || state.audited || !state.lineageVerified || state.lineageAnchor!==JSON.stringify(anchor))fail();
 state.db.exec('BEGIN');
 try {
  const options={source:state.sourceOptions,target,expectedSourceCommitment:state.manifest.sourceHead.snapshot,expectedGenesisRoot:anchor.checkpoint.genesisRoot};
  const result=state.plan?rebuildMainCheckpointV2PlannedSourceProjection({...options,plan:state.plan}):rebuildMainCheckpointV2SourceProjection(options);
  if(result.schemaHash!==anchor.checkpoint.schemaHash || result.indexCatalogHash!==anchor.checkpoint.indexCatalogHash)fail();
  let bindings;
  if (!state.plan && state.db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='campaign_revision_receipts'").get()) {
    if (classifyRevisionIdentityBusinessCatalogueV2(state.db) !== '0019') fail();
    bindings = new Map();
    for (const [id, hash] of campaignRevisionReceiptBindings(state.db, anchor.installationId, anchor.storeId)) {
      if (bindings.has(id) || bindings.size >= anchor.maxRows) fail();
      bindings.set(id, hash);
    }
  }
  stateFor(cap);state.audited=true;
  if (bindings?.size) projectedReceipts.set(target.db,{cap,root:anchor.checkpoint.genesisRoot,bindings});
  return result;
 }finally{
  if(state.db.isTransaction)state.db.exec('ROLLBACK');
  state.db.close();state.db=null;state.key.fill(0);state.key=null;state.sourceOptions=null;
 }
}
