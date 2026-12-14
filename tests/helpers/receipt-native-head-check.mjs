// Offline Linux child of the native F1a launcher. This process alone opens
// MAIN O_RDWR; its inherited FD4 and FD24 remain read-only.
import {createHash, createPublicKey} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync,
  readSync, realpathSync} from 'node:fs';
import {dirname, isAbsolute, join} from 'node:path';
import {verifyOperationalAuthorityHandoverClosed} from '../../server/intake/operational-authority-handover-closed-contract.mjs';
import {verifyOperationalAuthorityGenerationGenesisV2} from '../../server/intake/operational-authority-generation-genesis-v2.mjs';
import {authenticateMainReceiptFixtureHead} from '../../server/intake/operational-main-receipt-possession-fixture.mjs';
import {assertReceiptMigrationCandidateMaterialDigests} from '../../scripts/main-checkpoint-receipt-migration-materializer.mjs';
import {parseStrictJson} from '../../server/intake/strict-json.mjs';

const fail=()=>{throw new Error('Native MAIN head check unavailable.');};
const fields=['dev','ino','mode','uid','gid','nlink','size','mtimeNs','ctimeNs'];
const stable=['dev','ino','uid','gid','nlink','size','mtimeNs'];
const headFields=['position','version','commitment','snapshot'];
const identityFields=['installationId','storeId','generationId','epochId','policyVersion'];
const stamp=info=>Object.fromEntries(fields.map(key=>[key,String(info[key])]));
const equal=(a,b,keys)=>keys.every(key=>a?.[key]===b?.[key]);
const same=(a,b)=>equal(a,b,fields);
const O_PATH=0o10000000;
const O_ACCMODE=3;

function noSidecars(path){
  for(const suffix of ['-wal','-shm','-journal']){
    try{lstatSync(path+suffix);fail();}
    catch(error){if(error?.code!=='ENOENT')throw error;}
  }
}

function digestFd(fd){
  const hash=createHash('sha256'),buffer=Buffer.alloc(65536);
  try{
    let offset=0;
    for(let count;(count=readSync(fd,buffer,0,buffer.length,offset))>0;offset+=count){
      hash.update(buffer.subarray(0,count));
    }
    return hash.digest('hex');
  }finally{buffer.fill(0);}
}

function fdInfo(fd){
  const wire=readFileSync(`/proc/self/fdinfo/${fd}`,'ascii');
  if(wire.length>8192)fail();
  const flags=[...wire.matchAll(/^flags:\s+([0-7]+)$/gm)];
  if(flags.length!==1)fail();
  return {flags:Number.parseInt(flags[0][1],8),wire};
}

function checkedInputs(projection,limits){
  if(process.platform!=='linux'||!projection||projection.protocol!=='POSTA_MAIN_RECEIPT_CLOSED_PROJECTION_V1'||
     projection.mode!=='CLOSED'||projection.targetSchemaVersion!=='0019'||
     projection.activationPermitted!==false||projection.scopeAvailable!==false||
     !limits||Object.keys(limits).sort().join(',')!=='maxBytes,maxJournalEntries,maxRows'||
     !Object.values(limits).every(value=>Number.isSafeInteger(value)&&value>0))fail();
  const path=projection.target?.file?.path;
  if(typeof path!=='string'||!isAbsolute(path)||realpathSync(path)!==path||
     !path.endsWith('/candidate-main.sqlite'))fail();
  return path;
}

function pinnedResources(path,projection){
  const target=fstatSync(4,{bigint:true}),named=lstatSync(path,{bigint:true});
  const targetPin=stamp(target),namedPin=stamp(named),expected=projection.target.file;
  const targetFlags=fdInfo(4).flags;
  if(!target.isFile()||!named.isFile()||!same(targetPin,namedPin)||
     !equal(targetPin,expected,stable)||target.nlink!==1n||
     target.uid!==BigInt(process.getuid())||target.gid!==BigInt(process.getgid())||
     (target.mode&0o7777n)!==0o600n||
     (targetFlags&(O_ACCMODE|O_PATH))!==constants.O_RDONLY||
     readlinkSync('/proc/self/fd/4')!==path||digestFd(4)!==expected.sha256)fail();
  noSidecars(path);
  const leasePath=join(dirname(path)+'.activation','lease');
  const lease=fstatSync(24,{bigint:true}),leaseNamed=lstatSync(leasePath,{bigint:true});
  const leaseInfo=fdInfo(24),leasePin=stamp(lease);
  const locks=[...leaseInfo.wire.matchAll(/^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+-?\d+\s+[0-9a-f]+:[0-9a-f]+:(\d+)\s+0 EOF$/gm)];
  if(!lease.isFile()||!same(leasePin,stamp(leaseNamed))||lease.nlink!==1n||lease.size!==0n||
     lease.uid!==BigInt(process.getuid())||lease.gid!==BigInt(process.getgid())||
     (lease.mode&0o7777n)!==0o600n||
     (leaseInfo.flags&(O_ACCMODE|O_PATH))!==constants.O_RDONLY||
     readlinkSync('/proc/self/fd/24')!==leasePath||
     locks.length!==1||locks[0][1]!==String(lease.ino))fail();
  return {targetPin,leasePin};
}

function main(){
  const input=parseStrictJson(readFileSync(0),{maxBytes:262144,maxDepth:12});
  if(!input||Object.keys(input).sort().join(',')!=='limits,projection,publicKey'||
     typeof input.publicKey!=='string')fail();
  const {projection,limits,publicKey}=input;
  const path=checkedInputs(projection,limits);
  const directory=dirname(path),before=pinnedResources(path,projection);
  const verified={materialDigests:projection.materialDigests,e2MaterialsSha256:projection.e2MaterialsSha256};
  assertReceiptMigrationCandidateMaterialDigests(directory,verified);
  const handover=parseStrictJson(readFileSync(join(directory,'candidate-handover.json')),
    {maxBytes:32768,maxDepth:12});
  const signed=verifyOperationalAuthorityHandoverClosed({
    envelope:{payload:handover.payload,signature:handover.signature},
    publicKey:createPublicKey(publicKey),expectedDigest:projection.handoverSha256,
  });
  const key=Buffer.alloc(32,58);
  let db,writeFd;
  try{
    const genesis=verifyOperationalAuthorityGenerationGenesisV2(signed.payload,key).newGenesis;
    if(!equal(genesis,projection.target.head,headFields)){
      process.exitCode=65;
      return;
    }
    if(signed.payload.newGenerationId!==projection.target.identity.generationId||
       signed.payload.newEpochId!==projection.target.identity.epochId||
       signed.payload.installationId!==projection.target.identity.installationId||
       signed.payload.storeId!==projection.target.identity.storeId)fail();
    writeFd=openSync(path,constants.O_RDWR|constants.O_NOFOLLOW);
    if(!same(stamp(fstatSync(writeFd,{bigint:true})),before.targetPin))fail();
    db=new DatabaseSync(`/proc/self/fd/${writeFd}`);
    if(db.prepare('PRAGMA database_list').get()?.file!==path||
       db.prepare('PRAGMA journal_mode').get().journal_mode!=='delete')fail();
    db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK; PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    if(db.prepare('PRAGMA query_only').get().query_only!==1)fail();
    const journalConfig={...Object.fromEntries(identityFields.map(field=>[field,projection.target.identity[field]])),
      ...limits,integrityKey:key,schemaHash:projection.target.schemaHash,
      indexCatalogHash:projection.target.indexCatalogHash};
    const lease={check:()=>{
      const current=pinnedResources(path,projection);
      if(!same(current.targetPin,before.targetPin)||!same(current.leasePin,before.leasePin))fail();
      return true;
    }};
    const head=authenticateMainReceiptFixtureHead(db,journalConfig,genesis,lease);
    if(db.isTransaction||db.prepare('PRAGMA query_only').get().query_only!==1)fail();
    db.close();db=null;
    closeSync(writeFd);writeFd=null;
    const after=pinnedResources(path,projection);
    if(!same(after.targetPin,before.targetPin)||!same(after.leasePin,before.leasePin))fail();
    assertReceiptMigrationCandidateMaterialDigests(directory,verified);
    process.stdout.write(JSON.stringify({head})+'\n');
  }finally{
    if(db)db.close();
    if(writeFd!==undefined&&writeFd!==null)closeSync(writeFd);
    key.fill(0);
  }
}

try{main();}catch{process.exitCode=1;}
