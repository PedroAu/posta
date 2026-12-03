// Synthetic, offline bootstrap of V3 materials for the network-none systemd
// composition. This never selects or migrates an external operational host.
import {randomBytes,createHash} from 'node:crypto';
import {chmodSync,chownSync,closeSync,copyFileSync,mkdirSync,openSync,readFileSync,renameSync,writeFileSync,statSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {prepareMainCheckpointV2Migration} from '../../server/intake/main-checkpoint-v2-gateway.mjs';
import {materializeMainCheckpointMigration} from '../../scripts/main-checkpoint-migration-materializer.mjs';
import {createOperationalV2AuthorityFixture} from './operational-v2-authority-fixture.mjs';
import {mainCheckpointHistoricalFinalizationFixture} from './main-checkpoint-migration-fixture.mjs';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const canonical=value=>Buffer.from(JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])))+'\n');
export async function prepareSystemdCheckpointV3Fixture(main,identity,certificateSha256) {
 if(process.env.POSTA_SYSTEMD_CHECKPOINT_V3_FIXTURE!=='1'||process.env.POSTA_FIXTURE_NETWORK_NONE!=='1'||process.geteuid()!==0)throw Error('V3 fixture unavailable');
 const directory='/var/lib/posta-main-checkpoint-migration',sourcePath=directory+'/source.sqlite',intake='/etc/posta/intake';
 mkdirSync(directory,{mode:0o700});
 const authKey=process.env.POSTA_SYSTEMD_CHECKPOINT_V4_FIXTURE==='1'?randomBytes(32):null;
 const authFields=authKey?{authFingerprintKeyId:'fixture-installation-auth-key',authFingerprintKeySha256:sha(authKey)}:{};
 if(authKey)writeFileSync(intake+'/posta-intake-auth-key',authKey,{flag:'wx',mode:0o400});
 const sourceKey=readFileSync(intake+'/posta-intake-main-integrity-key'),targetKey=randomBytes(32);
 const options=(db,next)=>({db,installationId:identity.installationId,storeId:'main',generationId:next?identity.generationId:main.anchor.generationId,epochId:next?identity.epochId:main.anchor.epochId,policyVersion:main.anchor.policyVersion,integrityKey:next?targetKey:sourceKey,maxRows:main.anchor.maxRows,maxBytes:main.anchor.maxBytes,assertFence:()=>true});
 let sourceFd,targetFd;
 try {
  renameSync(main.path,sourcePath);chownSync(sourcePath,0,23101);chmodSync(sourcePath,0o444);
  copyFileSync(sourcePath,main.path);chownSync(main.path,0,23101);chmodSync(main.path,0o600);
  const db=new DatabaseSync(main.path);let authority;
  try {
   db.exec('PRAGMA trusted_schema=OFF;PRAGMA recursive_triggers=ON;BEGIN');
   const built=prepareMainCheckpointV2Migration({source:options(db,false),target:options(db,true),expectedSourceCommitment:main.genesis.snapshot});
   authority=await createOperationalV2AuthorityFixture({certificateSha256,genesisIntegrityKey:targetKey,handoverOverrides:{oldHead:main.genesis,newGenesis:{position:'0',version:'42',commitment:'0'.repeat(64),snapshot:built.root}}});
   db.exec('DELETE FROM posta_freshness_head');
   db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(...Object.values(authority.verifiedHandover.payload.newGenesis));db.exec('COMMIT');
  }finally{db.close();}
  chmodSync(main.path,0o444);sourceFd=openSync(sourcePath,'r');targetFd=openSync(main.path,'r');
  const material=await materializeMainCheckpointMigration({source:options(null,false),target:options(null,true),sourceFd,targetFd,sourceGenesis:main.genesis,maxJournalEntries:main.anchor.maxJournalEntries,targetAnchor:{...authFields,installationId:identity.installationId,tenantId:'tenant',storeId:'main',generationId:identity.generationId,epochId:identity.epochId,policyVersion:main.anchor.policyVersion,mainPath:main.path,maxRows:main.anchor.maxRows,maxBytes:main.anchor.maxBytes,maxJournalEntries:main.anchor.maxJournalEntries,ownerEmail:'owner@example.invalid'},verifiedHandover:authority.verifiedHandover,finalizationBytes:mainCheckpointHistoricalFinalizationFixture(authority.verifiedHandover)});
  for(const [name,bytes]of Object.entries(material.materials)){writeFileSync(directory+'/'+name,bytes,{flag:'wx',mode:0o444});chownSync(directory+'/'+name,0,23101);}
  // Administrative SDK fixture reads the same live synthetic backend used by
  // the mTLS coordinator; no historical response is promoted to live proof.
  const writeAdmin=(name,raw,mode=0o444)=>writeFileSync(directory+'/'+name,raw,{flag:'wx',mode});
  const authorityKey=Buffer.from(authority.artifacts.administrativePublicKeyPem);
  const configuration={version:1,protocol:'POSTA_MAIN_CHECKPOINT_ADMINISTRATIVE_AUTHORITY_V1',account:authority.identity.table.account,region:authority.identity.table.region,principalArn:`arn:aws:sts::${authority.identity.table.account}:assumed-role/posta-admin/selection`,handoverSha256:authority.verifiedHandover.digest,authorityKeySha256:sha(authorityKey),timeoutMs:10000};
  const configBytes=canonical(configuration);writeAdmin('administrative-authority.json',configBytes,0o400);writeAdmin('administrative-authority.sha256',sha(configBytes)+'\n');writeAdmin('administrative-authority-public-key.pem',authorityKey);
  writeAdmin('authority-handover.json',Buffer.from(JSON.stringify({payload:authority.verifiedHandover.payload,signature:authority.verifiedHandover.signature})+'\n'));
  writeAdmin('administrative-authority-credentials.json',canonical({accessKeyId:'ASIA'+'A'.repeat(16),secretAccessKey:'A'.repeat(40),sessionToken:'syntheticOnly',expiration:'2099-01-01T00:00:00.000Z'}),0o400);
  writeAdmin('source-anchor.json',readFileSync(intake+'/posta-intake-main-anchor.json'));writeAdmin('source-integrity-key',sourceKey,0o400);writeAdmin('target-integrity-key',targetKey,0o400);
  const prepared={protocol:'POSTA_MAIN_CHECKPOINT_PREPARED_SELECTION_V1',files:{},authorityCurrent:false,admission:false,send:false};
  for(const name of ['source.sqlite','target.sqlite',...Object.keys(material.materials)]){const path=name==='target.sqlite'?main.path:directory+'/'+name,info=statSync(path,{bigint:true});prepared.files[name]={sha256:sha(readFileSync(path)),size:String(info.size),dev:String(info.dev),ino:String(info.ino)};}
  writeAdmin('prepared-selection.json',Buffer.from(JSON.stringify(prepared)+'\n'));chownSync(directory+'/prepared-selection.json',0,23101);
  const anchorBytes=material.materials['anchor.json'];
  writeFileSync(intake+'/posta-intake-main-anchor.json',anchorBytes);
  writeFileSync(intake+'/posta-intake-main-anchor.sha256',sha(anchorBytes)+'\n');
  writeFileSync(intake+'/posta-intake-main-integrity-key',targetKey);
  writeFileSync(intake+'/posta-intake-main-migration-source-key',sourceKey,{flag:'wx',mode:0o400});
  chownSync(directory,0,23101);chmodSync(directory,0o550);
  chmodSync(main.path,0o600);const writable=new DatabaseSync(main.path);try{writable.exec('PRAGMA journal_mode=WAL;PRAGMA wal_checkpoint(TRUNCATE)');}finally{writable.close();}chownSync(main.path,23101,23101);
  return {authority,main:{anchor:JSON.parse(anchorBytes),genesis:authority.verifiedHandover.payload.newGenesis,path:main.path},evidence:{protocol:'POSTA_SYSTEMD_CHECKPOINT_V3_FIXTURE_V1',sourceSha256:sha(readFileSync(sourcePath)),anchorSha256:sha(anchorBytes),preparedOnly:true,authorityExternalVerified:false,send:false}};
 }finally{if(sourceFd!==undefined)closeSync(sourceFd);if(targetFd!==undefined)closeSync(targetFd);sourceKey.fill(0);targetKey.fill(0);authKey?.fill(0);}
}
