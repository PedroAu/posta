// Disposable Linux/root setup only; no network or host authority is used.
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {mkdirSync,writeFileSync,copyFileSync,chmodSync,readFileSync,rmSync,statSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {computeMainCommitment} from '../../server/intake/main-checkpoint.mjs';
import {FRESHNESS_JOURNAL_SCHEMA} from '../../server/intake/journal-schema.mjs';
import {prepareMainCheckpointV2Migration} from '../../server/intake/main-checkpoint-v2-gateway.mjs';
import {mainCheckpointMigrationHandoverFixture,mainCheckpointHistoricalFinalizationFixture} from './main-checkpoint-migration-fixture.mjs';
import {operationalAuthorityHandoverClosedSigningBytes,verifyOperationalAuthorityHandoverClosed} from '../../server/intake/operational-authority-handover-closed-contract.mjs';
const root='/var/lib/posta-main-checkpoint-migration',sha=raw=>createHash('sha256').update(raw).digest('hex');
const canonical=v=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):Array.isArray(v)?v.map(canonical):v;
const raw=v=>Buffer.from(JSON.stringify(v)+'\n');
if(process.platform!=='linux'||process.geteuid()!==0||process.env.POSTA_ADMIN_WORKER_FIXTURE!=='1')throw Error('fixture unavailable');
mkdirSync(root,{recursive:true,mode:0o550});
if(process.argv[2]==='finalization'){
 const envelope=JSON.parse(readFileSync(root+'/authority-handover.json')),config=JSON.parse(readFileSync(root+'/administrative-authority.json'));
 const {createPublicKey}=await import('node:crypto');
 const verified=verifyOperationalAuthorityHandoverClosed({envelope,publicKey:createPublicKey(readFileSync(root+'/administrative-authority-public-key.pem')),expectedDigest:config.handoverSha256});
 process.stdout.write(mainCheckpointHistoricalFinalizationFixture(verified));
}else{
 const sourceKey=Buffer.alloc(32,17),targetKey=Buffer.alloc(32,19);
 const options=(db,next)=>({db,installationId:'installation',storeId:'main',generationId:next?'new-generation':'old-generation',epochId:next?'new-epoch':'old-epoch',policyVersion:'policy',integrityKey:next?targetKey:sourceKey,assertFence:()=>true,maxRows:1000,maxBytes:1000000});
 const active='/var/lib/posta-intake-coordinator/main.sqlite';mkdirSync('/var/lib/posta-intake-coordinator',{recursive:true,mode:0o700});
 let db=new DatabaseSync(active);db.exec('CREATE TABLE contacts(id TEXT PRIMARY KEY,value BLOB);CREATE TABLE jobs(id TEXT PRIMARY KEY);CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,UNIQUE(tenant,email));CREATE TABLE intake_replay_applied(id TEXT);'+FRESHNESS_JOURNAL_SCHEMA.head+';'+FRESHNESS_JOURNAL_SCHEMA.log+';BEGIN');
 const oldHead={position:'0',version:'41',commitment:'a'.repeat(64),snapshot:computeMainCommitment(options(db,false)).commitment};
 db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(...Object.values(oldHead));db.exec('COMMIT');db.close();
 copyFileSync(active,root+'/scratch.sqlite');db=new DatabaseSync(root+'/scratch.sqlite');db.exec('PRAGMA trusted_schema=OFF;PRAGMA recursive_triggers=ON;BEGIN');
 const built=prepareMainCheckpointV2Migration({source:options(db,false),target:options(db,true),expectedSourceCommitment:oldHead.snapshot});db.exec('ROLLBACK');db.close();rmSync(root+'/scratch.sqlite');
 const first=mainCheckpointMigrationHandoverFixture({oldHead,newRoot:built.root,targetKey}),payload=first.verifiedHandover.payload,keys=generateKeyPairSync('ed25519'),signing=operationalAuthorityHandoverClosedSigningBytes(payload),envelope={payload,signature:sign(null,signing,keys.privateKey).toString('base64url')};
 const publicKey=keys.publicKey.export({type:'spki',format:'pem'});
 const config={version:1,protocol:'POSTA_MAIN_CHECKPOINT_ADMINISTRATIVE_AUTHORITY_V1',account:payload.table.account,region:payload.table.region,principalArn:`arn:aws:sts::${payload.table.account}:assumed-role/posta-admin/selection`,handoverSha256:sha(signing),authorityKeySha256:sha(publicKey),timeoutMs:1000};
 const plan={protocol:'POSTA_MAIN_CHECKPOINT_TARGET_PLAN_V1',installationId:'installation',tenantId:'tenant',storeId:'main',generationId:'new-generation',epochId:'new-epoch',policyVersion:'policy',mainPath:active,ownerEmail:'owner@example.invalid',maxRows:1000,maxBytes:1000000,maxJournalEntries:1000,genesis:payload.newGenesis};
 const info=statSync(active,{bigint:true});
 const sourceAnchor={protocol:'POSTA_INTAKE_MAIN_ANCHOR_V2',installationId:'installation',tenantId:'tenant',storeId:'main',generationId:'old-generation',epochId:'old-epoch',policyVersion:'policy',mainPath:active,mainDev:String(info.dev),mainIno:String(info.ino),integrityKeySha256:sha(sourceKey),genesis:oldHead,maxRows:1000,maxBytes:1000000,maxJournalEntries:1000,ownerEmail:'owner@example.invalid'};
 const credentials={accessKeyId:'ASIA'+'A'.repeat(16),secretAccessKey:'a'.repeat(40),sessionToken:'b'.repeat(64),expiration:'2099-01-01T00:00:00.000Z'};
 for(const[name,value,mode]of [['administrative-authority.json',raw(canonical(config)),0o400],['administrative-authority.sha256',sha(raw(canonical(config)))+'\n',0o444],['administrative-authority-public-key.pem',publicKey,0o444],['authority-handover.json',raw(envelope),0o444],['administrative-authority-credentials.json',raw(credentials),0o400],['target-plan.json',raw(plan),0o400],['source-anchor.json',raw(sourceAnchor),0o444],['source-integrity-key',sourceKey,0o400],['target-integrity-key',targetKey,0o400]]){writeFileSync(root+'/'+name,value,{mode});chmodSync(root+'/'+name,mode);}
 chmodSync(active,0o600);chmodSync(root,0o550);
 process.stdout.write(JSON.stringify({sourceAnchor,plan})+'\n');
}
