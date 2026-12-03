import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {computeMainCommitment} from '../server/intake/main-checkpoint.mjs';
import {prepareMainCheckpointV2Migration,openMainCheckpointV2Gateway,closeMainCheckpointV2Gateway,pageMainCheckpointV2RevisionMembers} from '../server/intake/main-checkpoint-v2-gateway.mjs';
function fixture(){
 const db=new DatabaseSync(':memory:');db.exec("BEGIN; CREATE TABLE contacts(id TEXT); CREATE TABLE jobs(id TEXT); CREATE TABLE suppressions(id TEXT); CREATE TABLE intake_replay_applied(id TEXT);CREATE TABLE campaign_revision_members(revision TEXT NOT NULL,contact TEXT NOT NULL,email TEXT NOT NULL,name TEXT NOT NULL,PRIMARY KEY(revision,contact));CREATE TABLE campaign_schedule_intents(id TEXT,tenant TEXT,due_at TEXT)");
 for(const contact of ['a','a\0b','é','e\u0301','😀'])db.prepare('INSERT INTO campaign_revision_members VALUES(?,?,?,?)').run('r\0x',contact,contact+'@example.invalid','Nome\0'+contact);
 const target={db,installationId:'i',storeId:'main',generationId:'new',epochId:'e',policyVersion:'p',integrityKey:Buffer.alloc(32,4),assertFence:()=>true,maxRows:100,maxBytes:1000000,maxNodes:100000};
 const source={...target,generationId:'old'};const migration=prepareMainCheckpointV2Migration({source,target,expectedSourceCommitment:computeMainCommitment(source).commitment});
 const gateway=openMainCheckpointV2Gateway({...target,expectedRoot:migration.root});return{db,gateway,root:migration.root};
}
const query=f=>({expectedGlobalRoot:f.root,tenant:'tenant',revision:'r\0x',limit:2});
function close(f){closeMainCheckpointV2Gateway(f.gateway);f.db.close();}
test('QA gateway round-trips NUL and distinct Unicode forms without JS text truncation',()=>{
 const f=fixture();try{
  const found=[];let cursor;
  do{const page=pageMainCheckpointV2RevisionMembers(f.gateway,{...query(f),cursor});found.push(...page.rows);cursor=page.nextCursor;}while(cursor);
  assert.deepEqual(found.map(x=>x.contact),['a','a\0b','e\u0301','é','😀']);
  for(const row of found){assert.equal(row.revision,'r\0x');assert.equal(row.name,'Nome\0'+row.contact);assert.equal(row.email,row.contact+'@example.invalid');}
 }finally{close(f);}
});
test('QA ordered proof cannot authorize a substituted primary leaf even when physical rows and index are intact',()=>{
 const f=fixture();try{
  f.db.prepare("UPDATE posta_main_v2_tree_rows SET row_image=x'00' WHERE tree='campaign_revision_members'").run();
  assert.throws(()=>pageMainCheckpointV2RevisionMembers(f.gateway,query(f)));
 }finally{close(f);}
});
