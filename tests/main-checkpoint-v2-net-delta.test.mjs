import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {canonicalRowV2} from '../server/intake/authenticated-row-multiset-v2.mjs';
import {installPersistentRowMultisetSchemaV2,openPersistentRowMultisetV2,initializePersistentRowMultisetV2,applyPersistentRowChangesV2,applyPersistentRowNetChangesV2,auditPersistentRowMultisetV2,closePersistentRowMultisetV2} from '../server/intake/persistent-row-multiset-v2.mjs';
import {computeMainCommitment} from '../server/intake/main-checkpoint.mjs';
import {prepareMainCheckpointV2Migration,openMainCheckpointV2Gateway,beginMainCheckpointV2Mutation,finishMainCheckpointV2Mutation,closeMainCheckpointV2Gateway} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {rebuildInstalledMainCheckpointV2,closeMainCheckpointV2} from '../server/intake/main-checkpoint-v2.mjs';
const row=n=>canonicalRowV2([{type:'null',value:null},{type:'integer',value:Buffer.from(String(n))},{type:'blob',value:Buffer.from([0,255,65])}]);
const insert=value=>({kind:'insert',row:value}),remove=value=>({kind:'delete',row:value});
function fixture(initial=[],maxRows=1000){
 const db=new DatabaseSync(':memory:');db.exec('BEGIN');installPersistentRowMultisetSchemaV2({db,assertFence:()=>true});
 const options={db,integrityKey:Buffer.alloc(32,7),namespace:'net-delta-test',tree:'rows',assertFence:()=>true,maxRows};
 const cap=openPersistentRowMultisetV2(options),empty=initializePersistentRowMultisetV2(cap),root=applyPersistentRowChangesV2(cap,empty,initial.map(insert));
 return {db,cap,root,close(){closePersistentRowMultisetV2(cap);db.close();}};
}
test('net aggregation matches serial roots across more than one proof batch and repeated counter images',t=>{
 const serial=fixture([row(0),row(-1),row(-1)]),net=fixture([row(0),row(-1),row(-1)]);
 try{
  const changes=[];for(let n=1;n<=300;n++)changes.push(remove(row(n-1)),insert(row(n)));
  changes.push(remove(row(-1)),insert(row(-1)),insert(row(-1)),remove(row(-1)));
  const beforeSerial=serial.db.prepare('SELECT total_changes() n').get().n,beforeNet=net.db.prepare('SELECT total_changes() n').get().n;
  const expected=applyPersistentRowChangesV2(serial.cap,serial.root,changes),actual=applyPersistentRowNetChangesV2(net.cap,net.root,changes);
  assert.deepEqual(actual,expected);assert.equal(auditPersistentRowMultisetV2(net.cap,actual),true);
  const serialWrites=serial.db.prepare('SELECT total_changes() n').get().n-beforeSerial,netWrites=net.db.prepare('SELECT total_changes() n').get().n-beforeNet;
  assert.ok(netWrites*20<serialWrites,{serialWrites,netWrites});
  t.diagnostic(JSON.stringify({serialWrites,netWrites,events:changes.length}));
  assert.equal(actual.count,3);assert.equal(actual.distinct,2);
 }finally{serial.close();net.close();}
});
test('actual SQL triggers and REPLACE collisions yield the same root as a complete physical reconstruction',()=>{
 const db=new DatabaseSync(':memory:');let gateway;
 try{
  db.exec(`PRAGMA recursive_triggers=ON; BEGIN;
   CREATE TABLE contacts(id TEXT PRIMARY KEY,email TEXT UNIQUE,value BLOB);
   CREATE TABLE jobs(id TEXT PRIMARY KEY,value BLOB);
   CREATE TABLE suppressions(tenant TEXT,email TEXT);
   CREATE TABLE intake_replay_applied(id TEXT);
   CREATE TRIGGER contact_job AFTER INSERT ON contacts WHEN NEW.id IS NOT NULL BEGIN INSERT OR REPLACE INTO jobs VALUES(NEW.id,NEW.value); END;
   CREATE TRIGGER contact_job_delete AFTER DELETE ON contacts WHEN OLD.id IS NOT NULL BEGIN DELETE FROM jobs WHERE id=OLD.id; END;
   INSERT INTO contacts VALUES('a','a@example.invalid',x'00'),('b','b@example.invalid',x'ff'),(NULL,NULL,x'00ff'),(NULL,NULL,x'00ff');`);
  const target={db,installationId:'installation',storeId:'main',generationId:'new',epochId:'epoch',policyVersion:'policy',integrityKey:Buffer.alloc(32,8),assertFence:()=>true,maxRows:1000,maxBytes:1000000,maxNodes:100000};
  const source={...target,generationId:'old'},prepared=prepareMainCheckpointV2Migration({source,target,expectedSourceCommitment:computeMainCommitment(source).commitment});
  gateway=openMainCheckpointV2Gateway({...target,expectedRoot:prepared.root});
  db.exec('SAVEPOINT outer');beginMainCheckpointV2Mutation(gateway,prepared.root);
  db.exec("SAVEPOINT discard; UPDATE contacts SET value=x'01' WHERE id IS NULL; ROLLBACK TO discard; RELEASE discard");
  db.exec("INSERT OR REPLACE INTO contacts VALUES('a','b@example.invalid',x'1122'); UPDATE contacts SET value=x'ff00' WHERE id IS NULL; UPDATE contacts SET value=x'00ff' WHERE id IS NULL");
  const result=finishMainCheckpointV2Mutation(gateway),rebuilt=rebuildInstalledMainCheckpointV2(target);
  try{assert.equal(result.commitment,rebuilt.root);}finally{closeMainCheckpointV2(rebuilt);}
  assert.equal(db.prepare('SELECT count(*) n FROM contacts WHERE id IS NULL').get().n,2);
  assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,1);
  closeMainCheckpointV2Gateway(gateway);gateway=null;db.exec('ROLLBACK TO outer; RELEASE outer');
  gateway=openMainCheckpointV2Gateway({...target,expectedRoot:prepared.root});
 }finally{closeMainCheckpointV2Gateway(gateway);db.close();}
});
test('net-zero histories still reject delete-before-insert and transient capacity overflow',()=>{
 for(const {initial,limit,changes} of [
  {initial:[],limit:2,changes:[remove(row(1)),insert(row(1))]},
  {initial:[row(1)],limit:1,changes:[insert(row(1)),remove(row(1))]},
  {initial:[row(1)],limit:2,changes:[remove(row(1)),remove(row(1)),insert(row(1)),insert(row(1))]},
 ]){
  const serial=fixture(initial,limit),net=fixture(initial,limit);try{
   assert.throws(()=>applyPersistentRowChangesV2(serial.cap,serial.root,changes));
   assert.throws(()=>applyPersistentRowNetChangesV2(net.cap,net.root,changes));
   assert.equal(auditPersistentRowMultisetV2(serial.cap,serial.root),true);assert.equal(auditPersistentRowMultisetV2(net.cap,net.root),true);
  }finally{serial.close();net.close();}
 }
});
test('net path updates follow outer savepoint rollback and retain no authoritative JS root',()=>{
 const f=fixture([row(0),row(0)]);try{
  f.db.exec('SAVEPOINT outer');
  const changed=applyPersistentRowNetChangesV2(f.cap,f.root,[remove(row(0)),insert(row(2)),remove(row(0))]);
  assert.equal(changed.count,1);assert.equal(auditPersistentRowMultisetV2(f.cap,changed),true);
  f.db.exec('ROLLBACK TO outer; RELEASE outer');
  assert.equal(auditPersistentRowMultisetV2(f.cap,f.root),true);
  assert.throws(()=>applyPersistentRowNetChangesV2(f.cap,changed,[insert(row(3))]));
  const unchanged=applyPersistentRowNetChangesV2(f.cap,f.root,[remove(row(0)),insert(row(0))]);assert.deepEqual(unchanged,f.root);
 }finally{f.close();}
});
