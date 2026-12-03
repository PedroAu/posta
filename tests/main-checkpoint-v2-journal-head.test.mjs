import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {FRESHNESS_JOURNAL_SCHEMA} from '../server/intake/journal-schema.mjs';
import {createFreshnessJournalVerifier,createMainCheckpointV2JournalHeadVerifier,closeFreshnessJournalVerifier,deriveFreshnessJournalEntryCommitment,authenticateMainCheckpointV2JournalHead,inspectFreshnessJournal} from '../server/intake/freshness-journal-verifier.mjs';
function fixture(){
 const db=new DatabaseSync(':memory:');db.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};CREATE TABLE contacts(id TEXT);CREATE TABLE jobs(id TEXT);CREATE TABLE suppressions(id TEXT);CREATE TABLE intake_replay_applied(id TEXT)`);
 const genesis={position:'0',version:'0',commitment:'a'.repeat(64),snapshot:'b'.repeat(64)};
 db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position,genesis.version,genesis.commitment,genesis.snapshot);
 let live=true;
 const config={db,installationId:'i',storeId:'main',generationId:'g',epochId:'e',policyVersion:'p',integrityKey:Buffer.alloc(32,7),genesis,maxRows:100,maxBytes:100000,maxJournalEntries:10,resourceKind:'main',orderedSpool:false,assertFence:()=>live};
 const verifier=createMainCheckpointV2JournalHeadVerifier(config);
 return{db,verifier,genesis,config,revoke(){live=false;},close(){closeFreshnessJournalVerifier(verifier);db.close();}};
}
test('V2 bootstrap head is chain-authenticated evidence and cannot claim snapshot or remote authority',async()=>{
 const f=fixture();try{
  assert.throws(()=>authenticateMainCheckpointV2JournalHead(f.verifier));f.db.exec('BEGIN');
  const first=authenticateMainCheckpointV2JournalHead(f.verifier);assert.equal(first.snapshot,f.genesis.snapshot);assert.equal(first.journalVerified,true);assert.equal(first.snapshotVerified,false);assert.equal(first.authorityHeadVerified,false);assert.equal(first.admission,false);
  const entry={position:'1',version:'2',operationId:'fixture',operationType:'schedule-stage',previousCommitment:f.genesis.commitment,snapshot:'c'.repeat(64)};
  const commitment=deriveFreshnessJournalEntryCommitment(f.verifier,entry);
  f.db.prepare('INSERT INTO posta_freshness_log VALUES(?,?,?,?,?,?,?)').run(entry.position,entry.version,entry.operationId,entry.operationType,entry.previousCommitment,entry.snapshot,commitment);
  f.db.prepare('UPDATE posta_freshness_head SET position=?,version=?,commitment=?,snapshot=?').run(entry.position,entry.version,commitment,entry.snapshot);
  const next=authenticateMainCheckpointV2JournalHead(f.verifier);assert.equal(next.position,'1');assert.equal(next.snapshot,entry.snapshot);assert.equal(next.snapshotVerified,false);
  // Physical data is intentionally not covered by this narrow API. A consumer
  // must audit the tree/rows and use the complete verifier before admission.
  f.db.exec("INSERT INTO contacts VALUES('changed')");assert.equal(authenticateMainCheckpointV2JournalHead(f.verifier).snapshotVerified,false);
  assert.throws(()=>inspectFreshnessJournal(f.verifier));
  f.db.exec('ROLLBACK');
 }finally{f.close();}
});
test('V2 bootstrap rejects a forged head, chain, closed capability or revoked fence',()=>{
 for(const mutation of ["UPDATE posta_freshness_head SET snapshot='"+'c'.repeat(64)+"'", "UPDATE posta_freshness_head SET position='1'"]){
  const f=fixture();try{f.db.exec('BEGIN');f.db.exec(mutation);assert.throws(()=>authenticateMainCheckpointV2JournalHead(f.verifier));f.db.exec('ROLLBACK');}finally{f.close();}
 }
 const f=fixture();try{f.db.exec('BEGIN');f.revoke();assert.throws(()=>authenticateMainCheckpointV2JournalHead(f.verifier));f.db.exec('ROLLBACK');}finally{f.close();}
 assert.throws(()=>authenticateMainCheckpointV2JournalHead({}));
});

test('V1 journal entries cannot be reinterpreted as an incremental V2 chain',()=>{
 const f=fixture(),legacy=createFreshnessJournalVerifier(f.config);try{
  const entry={position:'1',version:'2',operationId:'fixture',operationType:'checkpoint',previousCommitment:f.genesis.commitment,snapshot:'c'.repeat(64)};
  const commitment=deriveFreshnessJournalEntryCommitment(legacy,entry);
  assert.notEqual(commitment,deriveFreshnessJournalEntryCommitment(f.verifier,entry));
  f.db.exec('BEGIN');
  f.db.prepare('INSERT INTO posta_freshness_log VALUES(?,?,?,?,?,?,?)').run(entry.position,entry.version,entry.operationId,entry.operationType,entry.previousCommitment,entry.snapshot,commitment);
  f.db.prepare('UPDATE posta_freshness_head SET position=?,version=?,commitment=?,snapshot=?').run(entry.position,entry.version,commitment,entry.snapshot);
  assert.throws(()=>authenticateMainCheckpointV2JournalHead(f.verifier));
  assert.throws(()=>authenticateMainCheckpointV2JournalHead(legacy));
  f.db.exec('ROLLBACK');
 }finally{closeFreshnessJournalVerifier(legacy);f.close();}
});
