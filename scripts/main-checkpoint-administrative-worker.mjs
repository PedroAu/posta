// Bundled administrative worker. Paths/actions are fixed; no request carries
// SQL, credentials, endpoints, keys or a selectable module.
import {constants,openSync,closeSync,fstatSync,lstatSync,readFileSync,chmodSync,fsyncSync,realpathSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {loadMainCheckpointAdministrativeInputs,observeMainCheckpointAdministrativeAuthority,administrativeAuthorityTransaction} from './main-checkpoint-administrative-authority.mjs';
import {materializeMainCheckpointMigration} from './main-checkpoint-migration-materializer.mjs';
import {prepareMainCheckpointV2Migration} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {verifyMainCheckpointV2MigrationCopy} from '../server/intake/main-checkpoint-v2-source-projection.mjs';
import {verifyOperationalAuthorityGenerationGenesisV2} from '../server/intake/operational-authority-generation-genesis-v2.mjs';
import {createFreshnessJournalVerifier,inspectFreshnessJournal,closeFreshnessJournalVerifier} from '../server/intake/freshness-journal-verifier.mjs';
import {verifyMainCheckpointMigrationProvenance,parseMainCheckpointSourceManifest} from '../server/intake/main-checkpoint-migration-provenance.mjs';
import {parseStrictJson} from '../server/intake/strict-json.mjs';
const root='/var/lib/posta-main-checkpoint-migration',fail=()=>{throw Error('Checkpoint administrative worker unavailable.');};
const sha=raw=>createHash('sha256').update(raw).digest('hex');
const headFields=['position','version','commitment','snapshot'];
function openSnapshot(name,mutable=false){
 const path=root+'/'+name,fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK),stat=fstatSync(fd,{bigint:true});
 if(!stat.isFile()||stat.uid!==0n||stat.nlink!==1n||![0o444,...(mutable?[0o600]:[])].includes(Number(stat.mode)&0o7777)||stat.size<512n){closeSync(fd);fail();}
 if(lstatSync(path,{bigint:true}).ino!==stat.ino){closeSync(fd);fail();}return fd;
}
async function prepareOrValidate(action){
 const installed=['validate-installed','enable-wal'].includes(action);
 const material=loadMainCheckpointAdministrativeInputs(action==='validate'||installed?'validate':'build-target');
 let sourceFd,targetFd,sourceDb,targetDb,verifier,sourceKey,targetKey;
 try{
  const sourceAnchor=parseStrictJson(material.read('source-anchor.json',0o444,16384),{maxBytes:16384,maxDepth:5});
  sourceKey=material.read('source-integrity-key',0o400,32);targetKey=material.read('target-integrity-key',0o400,32);
  if(sourceKey.length!==32||targetKey.length!==32||sha(sourceKey)!==sourceAnchor.integrityKeySha256)fail();
  const p=material.verified.payload,plan=material.anchor;
  if(!['POSTA_INTAKE_MAIN_ANCHOR_V1','POSTA_INTAKE_MAIN_ANCHOR_V2'].includes(sourceAnchor.protocol)||sourceAnchor.installationId!==p.installationId||sourceAnchor.generationId!==p.oldGenerationId||sourceAnchor.epochId!==p.oldEpochId||sourceAnchor.storeId!=='main')fail();
  verifyOperationalAuthorityGenerationGenesisV2(material.verified.payload,targetKey);
  sourceFd=openSnapshot('source.sqlite');
  if(installed){
   const path='/var/lib/posta-intake-coordinator/main.sqlite';targetFd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
   const info=fstatSync(targetFd,{bigint:true}),edge=lstatSync(path,{bigint:true});
   if(!info.isFile()||info.nlink!==1n||![0o444,0o600].includes(Number(info.mode)&0o7777)||String(info.dev)!==plan.mainDev||String(info.ino)!==plan.mainIno||info.ino!==edge.ino||info.dev!==edge.dev)fail();
  }else targetFd=openSnapshot('target.sqlite',action==='build-target');
  const sourceStat=fstatSync(sourceFd,{bigint:true}),sourcePath=root+'/source.sqlite';
  const fence=()=>{material.assertPins();const s=fstatSync(sourceFd,{bigint:true}),e=lstatSync(sourcePath,{bigint:true});if(s.ino!==sourceStat.ino||s.dev!==sourceStat.dev||s.size!==sourceStat.size||s.mtimeNs!==sourceStat.mtimeNs||s.ctimeNs!==sourceStat.ctimeNs||e.ino!==s.ino||e.dev!==s.dev)fail();return true;};
  const options=(db,next)=>({db,installationId:p.installationId,storeId:'main',generationId:next?p.newGenerationId:p.oldGenerationId,epochId:next?p.newEpochId:p.oldEpochId,policyVersion:next?plan.policyVersion:sourceAnchor.policyVersion,integrityKey:next?targetKey:sourceKey,maxRows:next?plan.maxRows:sourceAnchor.maxRows,maxBytes:next?plan.maxBytes:sourceAnchor.maxBytes,assertFence:fence});
  sourceDb=new DatabaseSync('/proc/self/fd/'+sourceFd,{readOnly:true});sourceDb.exec('PRAGMA trusted_schema=OFF;PRAGMA recursive_triggers=ON');
  verifier=createFreshnessJournalVerifier({...options(sourceDb,false),genesis:sourceAnchor.genesis,maxJournalEntries:sourceAnchor.maxJournalEntries,resourceKind:'main',orderedSpool:false});
  sourceDb.exec('BEGIN');const sourceHead=await inspectFreshnessJournal(verifier);closeFreshnessJournalVerifier(verifier);verifier=undefined;
  if(!sourceHead.journalVerified||headFields.some(name=>sourceHead[name]!==p.oldHead[name]))fail();
  targetDb=new DatabaseSync('/proc/self/fd/'+targetFd,{readOnly:installed&&action!=='enable-wal'});targetDb.exec('PRAGMA trusted_schema=OFF;PRAGMA recursive_triggers=ON;BEGIN');
  const current=targetDb.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head WHERE singleton=1').get();
  if(action==='build-target'&&headFields.every(name=>current?.[name]===p.oldHead[name])){
   const built=prepareMainCheckpointV2Migration({source:options(targetDb,false),target:options(targetDb,true),expectedSourceCommitment:p.oldHead.snapshot});
   if(built.root!==p.newGenesis.snapshot)fail();
   targetDb.exec('DELETE FROM posta_freshness_log;DELETE FROM posta_freshness_head');
   targetDb.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(...headFields.map(name=>p.newGenesis[name]));
  }else if(!headFields.every(name=>current?.[name]===p.newGenesis[name]))fail();
  verifyMainCheckpointV2MigrationCopy({source:options(sourceDb,false),target:options(targetDb,true),expectedSourceCommitment:p.oldHead.snapshot,expectedGenesisRoot:p.newGenesis.snapshot});
  targetDb.exec(action==='build-target'?'COMMIT':'ROLLBACK');sourceDb.exec('ROLLBACK');targetDb.close();targetDb=null;sourceDb.close();sourceDb=null;
  if(installed){
   const sourceManifestBytes=material.read('source-manifest.json',0o444,65536),manifest=parseMainCheckpointSourceManifest(sourceManifestBytes);
   if(sha(readFileSync(sourceFd))!==manifest.sourceArtifactSha256||String(sourceStat.dev)!==manifest.sourceArtifactDev||String(sourceStat.ino)!==manifest.sourceArtifactIno)fail();
   verifyMainCheckpointMigrationProvenance({anchor:plan,linkBytes:material.read('link.json',0o444,65536),sealBytes:material.read('seal.json',0o444,65536),sourceManifestBytes,rebuildBytes:material.read('rebuild-evidence.json',0o444,65536),finalizationBytes:material.read('finalization-evidence.json',0o444,65536),sourceKey,targetKey,verifiedHandover:material.verified});
   if(action==='enable-wal'){const db=new DatabaseSync('/proc/self/fd/'+targetFd);try{db.exec('PRAGMA journal_mode=WAL;PRAGMA wal_checkpoint(TRUNCATE)');}finally{db.close();}fsyncSync(targetFd);}
   return {validated:true,admission:false,send:false};
  }
  if(action==='build-target'){
   chmodSync(root+'/target.sqlite',0o444);fsyncSync(targetFd);
   return {built:true,handoverSha256:material.verified.digest,transactionDigests:Object.fromEntries(['close-predecessor','handover','finalize'].map(name=>[name,sha(Buffer.from(JSON.stringify(administrativeAuthorityTransaction(material.verified,name))+'\n'))])),admission:false,send:false};
  }
  const targetAnchor=Object.fromEntries(['installationId','tenantId','storeId','generationId','epochId','policyVersion','mainPath','maxRows','maxBytes','maxJournalEntries','ownerEmail',...(plan.authFingerprintKeyId===undefined?[]:['authFingerprintKeyId','authFingerprintKeySha256'])].map(name=>[name,plan[name]]));
  const value=await materializeMainCheckpointMigration({source:options(null,false),target:options(null,true),sourceFd,targetFd,sourceGenesis:sourceAnchor.genesis,maxJournalEntries:sourceAnchor.maxJournalEntries,targetAnchor,verifiedHandover:material.verified,finalizationBytes:material.read('finalization-evidence.json',0o444,65536)});
  if(action==='validate'){
   for(const[name,raw]of Object.entries(value.materials))if(!raw.equals(material.read(name,0o444,65536)))fail();
   return {validated:true,handoverSha256:material.verified.digest,admission:false,send:false};
  }
  return {materials:Object.fromEntries(Object.entries(value.materials).map(([name,raw])=>[name,raw.toString('base64')])),admission:false,send:false};
 }finally{
  if(verifier)closeFreshnessJournalVerifier(verifier);
  for(const db of [targetDb,sourceDb])if(db){try{if(db.isTransaction)db.exec('ROLLBACK');}finally{db.close();}}
  if(sourceFd!==undefined)closeSync(sourceFd);if(targetFd!==undefined)closeSync(targetFd);
  sourceKey?.fill(0);targetKey?.fill(0);material.close();
 }
}
export async function runMainCheckpointAdministrativeWorker(action){
 if(process.platform!=='linux'||process.geteuid()!==0||process.env.NODE_ENV!=='production'||process.env.NODE_OPTIONS)fail();
 if(['observe-current','observe-transition','close-predecessor','handover','finalize'].includes(action))return observeMainCheckpointAdministrativeAuthority(action);
 if(['build-target','materialize','validate','validate-installed','enable-wal'].includes(action))return prepareOrValidate(action);
 fail();
}
if(process.argv[1]&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href){
 try{if(process.argv.length!==3)fail();process.stdout.write(JSON.stringify(await runMainCheckpointAdministrativeWorker(process.argv[2]))+'\n');}
 catch{process.stderr.write('Checkpoint administrative worker unavailable.\n');process.exitCode=1;}
}
