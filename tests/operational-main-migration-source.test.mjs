import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,writeFileSync,chmodSync,readFileSync,statSync,rmSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {FRESHNESS_JOURNAL_SCHEMA} from '../server/intake/journal-schema.mjs';
import {computeMainCommitment} from '../server/intake/main-checkpoint.mjs';
import {mainCheckpointSourceSchemaSha256} from '../server/intake/main-checkpoint-migration-provenance.mjs';
import {openMainMigrationSource,closeMainMigrationSource,assertMainMigrationSource,verifyMainMigrationSourceLineage} from '../server/intake/operational-main-migration-source.mjs';
const original={NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE};
test.after(()=>{for(const [key,value]of Object.entries(original))if(value===undefined)delete process.env[key];else process.env[key]=value;});
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
function fixture(){
 process.env.NODE_ENV='test';process.env.POSTA_TEST_SLICE='1';
 const root=realpathSync(mkdtempSync(join(tmpdir(),'posta-main-v3-source-'))),directory=join(root,'migration'),credentialDirectory=join(root,'credentials');mkdirSync(directory);mkdirSync(credentialDirectory,{mode:0o700});
 const path=join(directory,'source.sqlite'),key=Buffer.alloc(32,7),db=new DatabaseSync(path);
 const identity={installationId:'i',storeId:'main',generationId:'old',epochId:'old-epoch',policyVersion:'old-policy'};
 db.exec(`BEGIN;CREATE TABLE contacts(id TEXT);CREATE TABLE jobs(id TEXT);CREATE TABLE suppressions(id TEXT);CREATE TABLE intake_replay_applied(id TEXT);${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};INSERT INTO contacts VALUES('fixture')`);
 const schema=mainCheckpointSourceSchemaSha256(db),snapshot=computeMainCommitment({db,...identity,integrityKey:key,assertFence:()=>true,maxRows:100,maxBytes:100000}).commitment;
 const head={position:'0',version:'0',commitment:'a'.repeat(64),snapshot};db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(head.position,head.version,head.commitment,head.snapshot);db.exec('COMMIT');db.close();chmodSync(path,0o444);
 const stat=statSync(path,{bigint:true}),artifactSha=sha(readFileSync(path));
 const manifest={protocol:'POSTA_MAIN_CHECKPOINT_SOURCE_MANIFEST_V1',...identity,tenantId:'t'};
 const ordered={protocol:manifest.protocol,installationId:identity.installationId,tenantId:'t',storeId:identity.storeId,generationId:identity.generationId,epochId:identity.epochId,policyVersion:identity.policyVersion,sourceArtifactSha256:artifactSha,sourceArtifactSize:String(stat.size),sourceArtifactDev:String(stat.dev),sourceArtifactIno:String(stat.ino),sourceKeySha256:sha(key),sourceHead:head,sourceSchemaSha256:schema};
 const bytes=Buffer.from(JSON.stringify(ordered)+'\n');writeFileSync(join(directory,'source-manifest.json'),bytes,{mode:0o444});
 for(const name of ['link.json','seal.json','rebuild-evidence.json','finalization-evidence.json'])writeFileSync(join(directory,name),'{}\n',{mode:0o444});
 writeFileSync(join(credentialDirectory,'posta-intake-main-migration-source-key'),key,{mode:0o400});chmodSync(directory,0o550);
 return {path,directory,options:{fixture:true,directory,credentialDirectory,uid:process.getuid(),gid:process.getgid(),ownerUid:process.getuid(),maxRows:100,maxBytes:100000,expectedManifestSha256:sha(bytes),expectedArtifactSha256:artifactSha},close(){chmodSync(directory,0o700);rmSync(root,{recursive:true,force:true});key.fill(0);}};
}
test('V3 source resource hashes and recomputes the sealed V1 snapshot without exposing its DB or key',()=>{
 const f=fixture();let cap;try{cap=openMainMigrationSource(f.options);assert.deepEqual(Object.keys(cap),[]);assert.equal(assertMainMigrationSource(cap),true);assert.throws(()=>verifyMainMigrationSourceLineage(cap,{anchor:{},targetKey:Buffer.alloc(32),verifiedHandover:{}}));}finally{if(cap)closeMainMigrationSource(cap);f.close();}
 assert.throws(()=>assertMainMigrationSource(cap));
});
test('source audit rejects wrong artifact digest and revokes when immutable file permissions change',()=>{
 const f=fixture();let cap;try{assert.throws(()=>openMainMigrationSource({...f.options,expectedArtifactSha256:'f'.repeat(64)}));cap=openMainMigrationSource(f.options);chmodSync(f.path,0o644);assert.throws(()=>assertMainMigrationSource(cap));}finally{if(cap)closeMainMigrationSource(cap);f.close();}
});
