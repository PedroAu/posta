import test from 'node:test';
import assert from 'node:assert/strict';
import {createScheduleV2Fixture} from './helpers/schedule-materialization-v2-fixture.mjs';
import {computeMainCheckpointV2Gateway,pageMainCheckpointV2DueIntents} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {createMainCheckpointV2JournalVerifier,createMainCheckpointV2JournalHeadVerifier,inspectMainCheckpointV2IndexedHead,inspectFreshnessJournal,closeFreshnessJournalVerifier} from '../server/intake/freshness-journal-verifier.mjs';
function fixture(){
 const f=createScheduleV2Fixture();f.db.exec('BEGIN');const root=computeMainCheckpointV2Gateway(f.gateway).commitment;f.db.exec('ROLLBACK');
 const genesis={position:'0',version:'0',commitment:'a'.repeat(64),snapshot:root};
 f.db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position,genesis.version,genesis.commitment,genesis.snapshot);
 let live=true;
 const config={db:f.db,installationId:'installation',storeId:'main',generationId:'generation',epochId:'epoch',policyVersion:'policy',integrityKey:Buffer.alloc(32,8),assertFence:()=>live,maxRows:100000,maxBytes:100000000,maxJournalEntries:100,resourceKind:'main',orderedSpool:false,genesis};
 const verifier=createMainCheckpointV2JournalVerifier(config,f.gateway);
 return {...f,verifier,config,root,revoke(){live=false;},close(){live=true;closeFreshnessJournalVerifier(verifier);f.close();}};
}
test('indexed selection authenticates head/catalogue and proves due rows without asserting unread snapshot integrity',async()=>{
 const f=fixture();const original=f.db.prepare;let audits=0;
 try{
  f.db.prepare=function(sql){if(sql==='PRAGMA main.integrity_check(1)')audits++;return original.call(this,sql);};
  f.db.exec('BEGIN');
  const head=inspectMainCheckpointV2IndexedHead(f.verifier);
  assert.equal(audits,0);assert.equal(head.journalVerified,true);assert.equal(head.checkpointRootVerified,true);
  assert.equal(head.snapshotVerified,false);assert.equal(head.readSetVerified,false);assert.equal(head.admission,false);assert.equal(head.authorityHeadVerified,false);
  const page=pageMainCheckpointV2DueIntents(f.gateway,{expectedGlobalRoot:head.snapshot,tenant:'tenant',cutoff:new Date(f.args.now).toISOString(),limit:32});
  assert.equal(page.rows.length,1);assert.equal(page.rows[0].id,f.intent.id);assert.equal(page.complete,true);
  const full=await inspectFreshnessJournal(f.verifier);assert.equal(full.snapshotVerified,true);assert.equal(audits,1);
 }finally{f.db.prepare=original;if(f.db.isTransaction)f.db.exec('ROLLBACK');f.close();}
});
test('indexed selection requires original bound gateway verifier, active transaction and fence',()=>{
 const f=fixture();let headOnly;try{
  headOnly=createMainCheckpointV2JournalHeadVerifier(f.config);
  assert.throws(()=>inspectMainCheckpointV2IndexedHead(f.verifier));f.db.exec('BEGIN');
  assert.throws(()=>inspectMainCheckpointV2IndexedHead({}));assert.throws(()=>inspectMainCheckpointV2IndexedHead(headOnly));
  f.revoke();assert.throws(()=>inspectMainCheckpointV2IndexedHead(f.verifier));
 }finally{if(f.db.isTransaction)f.db.exec('ROLLBACK');closeFreshnessJournalVerifier(headOnly);f.close();}
});
test('a legitimate new tree cannot be selected against the previous journal head',()=>{
 const f=fixture();try{
  f.mutate(()=>f.db.exec("INSERT INTO tenants VALUES('later','Later',0,'{}')"));
  f.db.exec('BEGIN');assert.throws(()=>inspectMainCheckpointV2IndexedHead(f.verifier));
 }finally{if(f.db.isTransaction)f.db.exec('ROLLBACK');f.close();}
});
