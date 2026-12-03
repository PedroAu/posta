import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,copyFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {loadMigrations} from '../server/migrations/runner.mjs';
import {computeMainCommitment} from '../server/intake/main-checkpoint.mjs';
import {prepareMainCheckpointV2Migration,openMainCheckpointV2Gateway,beginMainCheckpointV2Mutation,finishMainCheckpointV2Mutation,closeMainCheckpointV2Gateway} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {MAIN_MIGRATION_PLAN_V2_SOURCES,describeMainCheckpointV2MigrationPlan,applyMainCheckpointV2MigrationPlan,rebuildMainCheckpointV2PlannedSourceProjection,verifyMainCheckpointV2PlannedMigrationCopy} from '../server/intake/main-checkpoint-v2-migration-plan.mjs';
import {verifyMainCheckpointV2MigrationCopy} from '../server/intake/main-checkpoint-v2-source-projection.mjs';
import {FRESHNESS_JOURNAL_SCHEMA} from '../server/intake/journal-schema.mjs';
import {createCampaignRevision,approveCampaignRevision} from '../server/campaign-approvals.mjs';
import {operationalScheduleStore} from '../server/intake/operational-schedule-domain.mjs';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const now=Date.parse('2026-12-02T00:00:00.000Z');
async function fixture(version='0010',{approved=false}={}){
 const directory=mkdtempSync(join(tmpdir(),'posta-plan-v2-')),sourcePath=join(directory,'source.sqlite'),targetPath=join(directory,'target.sqlite');
 const db=new DatabaseSync(sourcePath);db.exec('PRAGMA recursive_triggers=ON; BEGIN; CREATE TABLE schema_migrations(id TEXT PRIMARY KEY,name TEXT NOT NULL,checksum TEXT NOT NULL,applied_at TEXT NOT NULL,reversible INTEGER NOT NULL CHECK(reversible IN (0,1)),description TEXT NOT NULL)');
 for(const m of (await loadMigrations()).filter(m=>m.id<=version)){
  m.up(db);db.prepare('INSERT INTO schema_migrations VALUES(?,?,?,?,?,?)').run(m.id,m.name,m.checksum,new Date(now-1000).toISOString(),m.reversible?1:0,m.description);
 }
 db.exec("INSERT INTO tenants(id,name,demo,settings) VALUES('t','Tenant',0,'{}'); INSERT INTO contacts(id,tenant,email,name,tag,status,consent,source,created) VALUES(NULL,'t','a@example.invalid',CAST(x'ff0041' AS TEXT),'','active',1,'test','2026-12-01'),(NULL,'t','b@example.invalid',CAST(x'ff0041' AS TEXT),'','active',1,'test','2026-12-01'); INSERT INTO entities(id,tenant,kind,data,created) VALUES(NULL,'t','templates','{}','2026-12-01'),(NULL,'t','templates','{}','2026-12-01')");
 db.exec('COMMIT');
 if(approved){
  const created=new Date(now).toISOString();
  db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('compact','Tenant',0,JSON.stringify({company:'Company',address:'Street 123'}));
  db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('actor','compact','owner@example.invalid','Owner','test');
  db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('contact','compact','approved@example.invalid','Pessoa','Cursos','subscribed',1,'fixture',created);
  db.prepare('INSERT INTO intake_subscription_epochs VALUES(?,?,?,?,1)').run('compact','contact','epoch-contact','Cursos');
  const campaign={name:'Course',status:'draft',subject:'Convite',senderName:'Empresa',senderEmail:'owner@example.invalid',replyTo:'owner@example.invalid',segment:'Cursos',blocks:[{id:'b',type:'text',content:'Texto'}]};
  db.prepare('INSERT INTO entities VALUES(?,?,?,?,?)').run('campaign','compact','campaigns',JSON.stringify(campaign),created);
  const args={tenant:'compact',actor:'actor',campaign:'campaign',purpose:'Cursos',windowStart:new Date(now+60000).toISOString(),windowEnd:new Date(now+3600000).toISOString(),now};
  const store=operationalScheduleStore(db),revision=createCampaignRevision(store,args);
  approveCampaignRevision(store,{...args,revision:revision.id});
 }
 db.exec(FRESHNESS_JOURNAL_SCHEMA.head+';'+FRESHNESS_JOURNAL_SCHEMA.log);db.close();copyFileSync(sourcePath,targetPath);
 const sourceDb=new DatabaseSync(sourcePath,{readOnly:true}),targetDb=new DatabaseSync(targetPath);
 sourceDb.exec('PRAGMA query_only=ON; BEGIN');targetDb.exec('PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; BEGIN');
 const common={installationId:'installation',storeId:'main',policyVersion:'policy',assertFence:()=>true,maxRows:10000,maxBytes:10000000,maxNodes:1000000};
 const source={...common,db:sourceDb,generationId:'source',epochId:'old',integrityKey:Buffer.alloc(32,7)};
 const target={...common,db:targetDb,generationId:'target',epochId:'new',integrityKey:Buffer.alloc(32,9)};
 const expectedSourceCommitment=computeMainCommitment(source).commitment,plan=describeMainCheckpointV2MigrationPlan({sourceSchemaVersion:version,now});
 return {source,target,expectedSourceCommitment,plan,sourcePath,close(){sourceDb.close();targetDb.close();rmSync(directory,{recursive:true,force:true});}};
}
function build(f){
 applyMainCheckpointV2MigrationPlan(f.target.db,f.plan,{assertFence:()=>true});
 const sourceOnCopy={...f.source,db:f.target.db};
 const built=prepareMainCheckpointV2Migration({source:sourceOnCopy,target:f.target,expectedSourceCommitment:computeMainCommitment(sourceOnCopy).commitment});
 return {...f,expectedGenesisRoot:built.root};
}
test('versioned plan pins exact shipped migrations and rejects extensions',async()=>{
 for(const [path,digest] of Object.entries(MAIN_MIGRATION_PLAN_V2_SOURCES))assert.equal(sha(readFileSync(path)),digest,path);
 const f=await fixture();try{
  assert.throws(()=>applyMainCheckpointV2MigrationPlan(f.target.db,{...f.plan,extra:true},{assertFence:()=>true}));
  assert.throws(()=>applyMainCheckpointV2MigrationPlan(f.target.db,{...f.plan,version:1},{assertFence:()=>true}));
  assert.throws(()=>applyMainCheckpointV2MigrationPlan(f.target.db,{...f.plan,planSha256:'0'.repeat(64)},{assertFence:()=>true}));
 }finally{f.close();}
});
test('0010/0011/0012 replay preserves legacy raw rows and duplicates, source stays unchanged',async()=>{
 for(const version of ['0010','0011','0012']){
  const f=await fixture(version);try{
   const before=sha(readFileSync(f.sourcePath)),args=build(f),proof=verifyMainCheckpointV2PlannedMigrationCopy(args);
   assert.equal(proof.version,2);assert.equal(proof.sourceRebuildRoot,args.expectedGenesisRoot);assert.equal(proof.targetRebuildRoot,args.expectedGenesisRoot);
   assert.equal(proof.planSha256,f.plan.planSha256);assert.equal(proof.activationPermitted,false);
   assert.equal(f.target.db.prepare('SELECT count(*) n FROM contacts WHERE id IS NULL').get().n,2);
   assert.equal(f.target.db.prepare("SELECT hex(CAST(name AS BLOB)) n FROM contacts LIMIT 1").get().n,'FF0041');
   assert.equal(sha(readFileSync(f.sourcePath)),before);
   assert.throws(()=>verifyMainCheckpointV2MigrationCopy(args));
  }finally{f.close();}
 }
});
test('planned source projection remains genesis after a legitimate target commit, copy qualification does not',async()=>{
 const f=await fixture();let gateway;try{
  const args=build(f);gateway=openMainCheckpointV2Gateway({...f.target,expectedRoot:args.expectedGenesisRoot});
  beginMainCheckpointV2Mutation(gateway,args.expectedGenesisRoot);f.target.db.exec("INSERT INTO tenants VALUES('other','Other',0,'{}')");
  const next=finishMainCheckpointV2Mutation(gateway);closeMainCheckpointV2Gateway(gateway);gateway=null;
  assert.notEqual(next.commitment,args.expectedGenesisRoot);
  assert.equal(rebuildMainCheckpointV2PlannedSourceProjection(args).sourceRebuildRoot,args.expectedGenesisRoot);
  assert.throws(()=>verifyMainCheckpointV2PlannedMigrationCopy(args));
 }finally{closeMainCheckpointV2Gateway(gateway);f.close();}
});
test('approved revision is audited before genesis and only its exact compact projection qualifies',async()=>{
 const f=await fixture('0010',{approved:true});try{
  const old=f.source.db.prepare('SELECT CAST(payload AS BLOB) payload FROM campaign_revisions').get().payload;
  const args=build(f),proof=verifyMainCheckpointV2PlannedMigrationCopy(args);
  assert.equal(proof.sourceRebuildRoot,args.expectedGenesisRoot);
  const compact=f.target.db.prepare('SELECT * FROM campaign_revision_compact').get();
  assert.equal(compact.dependency_roots,null);assert.equal(compact.source_global_root,null);
  assert.equal(JSON.parse(compact.projection_json).eligibleCount,1);
  assert.equal(f.target.db.prepare('SELECT count(*) n FROM campaign_revision_validation_active').get().n,0);
  assert.deepEqual(f.target.db.prepare('SELECT CAST(payload AS BLOB) payload FROM campaign_revisions').get().payload,old);
 }finally{f.close();}
});
test('unexpected old data/schema and failure during migration cannot become a qualified copy',async()=>{
 const f=await fixture();try{
  const sourceSchema=f.target.db.prepare('SELECT count(*) n FROM sqlite_schema').get().n;
  // The isolated reference completes first; revoke only after the actual copy
  // has installed 0013, proving rollback of real DDL/data in its savepoint.
  assert.throws(()=>applyMainCheckpointV2MigrationPlan(f.target.db,f.plan,{assertFence:()=>!f.target.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='campaign_revision_compact'").get()}));
  assert.equal(f.target.db.prepare('SELECT count(*) n FROM sqlite_schema').get().n,sourceSchema);
  assert.equal(f.target.db.prepare("SELECT max(id) id FROM schema_migrations").get().id,'0010');
  f.target.db.exec("UPDATE contacts SET name='different'");
  const args=build(f);assert.throws(()=>verifyMainCheckpointV2PlannedMigrationCopy(args));
 }finally{f.close();}
});
