import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { initializeManagedSpoolSchema } from '../server/intake/spool-schema.mjs';
import { initializeCandidateReceiptOrder, appendCandidateReceiptOrder, listCandidatePendingInReceiptOrder } from '../server/intake/spool-sequence-candidate.mjs';
import { computeSpoolCommitment, computeCandidateOrderedSpoolCommitment, computeCandidateOrderedSpoolCommitmentAsync } from '../server/intake/spool-checkpoint.mjs';
import { createNonceAllocator } from '../server/intake/envelope.mjs';
import { createSpoolStore } from '../server/intake/spool-store.mjs';

function insert(db,id,created,tenant='t') {
  db.prepare('INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,'i',tenant,'g','unsubscribe','p',Buffer.from(id),Buffer.alloc(32),'key','epoch',Buffer.alloc(12),Buffer.from('encrypted'),Buffer.alloc(16),created,'pending');
}
function list(db) { return listCandidatePendingInReceiptOrder(db,{installationId:'i',tenantId:'t',limit:10}); }

test('receipt sequence persists commit order despite equal or reversed timestamps and restart', () => {
  const dir=mkdtempSync(join(tmpdir(),'posta-order-')), path=join(dir,'spool.sqlite');
  let db=new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE'); initializeManagedSpoolSchema(db); initializeCandidateReceiptOrder(db); db.exec('COMMIT');
    for (const [id,time] of [['z','2026-01-02'],['a','2026-01-02'],['b','2026-01-01']]) {
      db.exec('BEGIN IMMEDIATE'); insert(db,id,time); appendCandidateReceiptOrder(db,id); db.exec('COMMIT');
    }
    db.close(); db=new DatabaseSync(path); db.exec('PRAGMA foreign_keys=ON; BEGIN');
    assert.deepEqual(list(db).map(row=>row.id),['z','a','b']); db.exec('COMMIT');
    assert.throws(()=>db.exec("UPDATE intake_candidate_receipt_order SET sequence=9 WHERE intent_id='a'"),/imutável/);
    assert.throws(()=>db.exec("DELETE FROM intake_candidate_receipt_order WHERE intent_id='a'"),/imutável/);
  } finally { if(db.isTransaction) db.exec('ROLLBACK'); db.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('intent and sequence roll back together and legacy nonempty spool is not adopted', () => {
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN'); initializeManagedSpoolSchema(db); db.exec('COMMIT');
    db.exec('BEGIN'); insert(db,'old','2026-01-01');
    assert.throws(()=>initializeCandidateReceiptOrder(db),/indisponível/); db.exec('ROLLBACK');
    db.exec('BEGIN'); initializeCandidateReceiptOrder(db); db.exec('COMMIT');
    db.exec('BEGIN'); insert(db,'temporary','2026-01-01'); appendCandidateReceiptOrder(db,'temporary'); db.exec('ROLLBACK');
    db.exec('BEGIN'); assert.deepEqual(list(db),[]); insert(db,'committed','2026-01-01'); appendCandidateReceiptOrder(db,'committed');
    assert.throws(()=>appendCandidateReceiptOrder(db,'committed'),/indisponível/); db.exec('COMMIT');
    db.exec('BEGIN'); assert.deepEqual(list(db).map(row=>row.sequence),[1]); db.exec('ROLLBACK');
  } finally { if(db.isTransaction) db.exec('ROLLBACK'); db.close(); }
});

test('missing ordering rows or disabled foreign keys fail closed', () => {
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN'); initializeManagedSpoolSchema(db); initializeCandidateReceiptOrder(db); db.exec('COMMIT');
    db.exec('BEGIN'); insert(db,'unsequenced','2026-01-01'); assert.throws(()=>list(db),/indisponível/); db.exec('ROLLBACK');
    db.exec('PRAGMA foreign_keys=OFF; BEGIN'); assert.throws(()=>list(db),/indisponível/); db.exec('ROLLBACK');
  } finally { if(db.isTransaction) db.exec('ROLLBACK'); db.close(); }
});

test('fresh receipt order persists atomically through the ordered store in production', async () => {
  const db=new DatabaseSync(':memory:'), previous=process.env.NODE_ENV;
  try {
    process.env.NODE_ENV='production';
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE'); initializeManagedSpoolSchema(db); initializeCandidateReceiptOrder(db); db.exec('COMMIT');
    createNonceAllocator(db,undefined,'managed').initialize({installationId:'i',purpose:'payload',epochId:'e',prefix:Buffer.from([1,2,3,4])});
    const keyProvider={activeWrite(_installation,purpose){return {key:Buffer.alloc(32,purpose==='payload'?1:2),keyId:`${purpose}-key`,epochId:'e',proof:'fixture'};},readById(_installation,purpose){return {key:Buffer.alloc(32,purpose==='payload'?1:2)};}};
    const store=createSpoolStore({db,installationId:'i',tenantId:'t',generationId:'g',policyVersion:'p',maxRecords:10,maxPayloadBytes:1024,clock:{now:()=>new Date('2026-11-30T12:00:00.000Z')},keyProvider,attestationVerifier:{verifyWrite:({materialCommitment})=>({valid:true,materialUnique:true,continuity:true,materialCommitment})},withIdentityLock:(_id,fn)=>fn(),asyncTransactionRunner:async({db:connection},fn)=>{connection.exec('BEGIN IMMEDIATE');try{const value=fn(connection);connection.exec('COMMIT');return {confirmed:true,value};}catch(error){if(connection.isTransaction)connection.exec('ROLLBACK');throw error;}},withAsyncIdentityLock:async(_id,fn)=>fn({assertHeld:()=>true}),schemaMode:'ordered-candidate'});
    const result=await store.persistAsync({kind:'unsubscribe',deliveryFields:['receipt-a'],verifiedDigest:Buffer.alloc(32,7),plaintext:Buffer.from('{"fixture":true}')});
    assert.equal(result.status,'persisted');
    db.exec('BEGIN'); assert.deepEqual(list(db).map(row=>[row.id,row.sequence]),[[result.id,1]]); db.exec('ROLLBACK');
  } finally {
    if(previous===undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV=previous;
    if(db.isTransaction) db.exec('ROLLBACK'); db.close();
  }
});

test('candidate checkpoint authenticates receipt order and rejects catalog tampering', () => {
  function setup(ids) {
    const db=new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys=ON; BEGIN'); initializeManagedSpoolSchema(db); initializeCandidateReceiptOrder(db); db.exec('COMMIT');
    for (const id of ids) { db.exec('BEGIN'); insert(db,id,'2026-01-01'); appendCandidateReceiptOrder(db,id); db.exec('COMMIT'); }
    db.exec('BEGIN');
    const options={db,installationId:'i',storeId:'spool',generationId:'g',epochId:'e',policyVersion:'p',integrityKey:Buffer.alloc(32,3),assertFence:()=>true,maxRows:100,maxBytes:100000};
    return {db,options};
  }
  const first=setup(['z','a']), second=setup(['a','z']);
  try {
    const a=computeCandidateOrderedSpoolCommitment(first.options), b=computeCandidateOrderedSpoolCommitment(second.options);
    assert.equal(a.version,3); assert.equal(a.clean,false);
    assert.equal(computeCandidateOrderedSpoolCommitment(first.options).commitment,a.commitment);
    assert.notEqual(a.commitment,b.commitment);
    assert.throws(()=>computeSpoolCommitment(first.options),/checkpoint unavailable/);
    first.db.exec('ROLLBACK; DROP TRIGGER intake_candidate_receipt_delete; BEGIN');
    assert.throws(()=>computeCandidateOrderedSpoolCommitment(first.options),/checkpoint unavailable/);
  } finally { for(const f of [first,second]) { if(f.db.isTransaction) f.db.exec('ROLLBACK'); f.db.close(); } }
});

test('cooperative checkpoint matches bytes and fails closed if the fence is lost during a yield', async () => {
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN'); initializeManagedSpoolSchema(db); initializeCandidateReceiptOrder(db);
    for(let n=0;n<300;n++) { const id=`fixture-${n}`; insert(db,id,'2026-01-01'); appendCandidateReceiptOrder(db,id); }
    db.exec('COMMIT; BEGIN');
    let held=true;
    const options={db,installationId:'i',storeId:'spool',generationId:'g',epochId:'e',policyVersion:'p',integrityKey:Buffer.alloc(32,3),assertFence:()=>held,maxRows:1000,maxBytes:1000000};
    const expected=computeCandidateOrderedSpoolCommitment(options);
    const cooperative=await computeCandidateOrderedSpoolCommitmentAsync(options);
    assert.deepEqual(cooperative,expected);
    setImmediate(()=>{ held=false; });
    await assert.rejects(computeCandidateOrderedSpoolCommitmentAsync(options),/checkpoint unavailable/);
    assert.equal(db.isTransaction,true);
    db.exec('ROLLBACK');
  } finally { if(db.isTransaction) db.exec('ROLLBACK'); db.close(); }
});

test('two separate writers serialize receipt positions through SQLite transactions', {timeout:15000}, async () => {
  const dir=mkdtempSync(join(tmpdir(),'posta-order-process-')), path=join(dir,'spool.sqlite');
  const db=new DatabaseSync(path), children=[];
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE'); initializeManagedSpoolSchema(db); initializeCandidateReceiptOrder(db); db.exec('COMMIT');
    // Hold the writer lock until both processes have started attempting writes.
    db.exec('BEGIN IMMEDIATE');
    const worker=fileURLToPath(new URL('./helpers/ordered-receipt-worker.mjs',import.meta.url));
    for(const prefix of ['a','b']) children.push(fork(worker,[path,prefix],{stdio:['ignore','ignore','pipe','ipc'],execArgv:['--no-warnings']}));
    const ready=await Promise.all(children.map(child=>once(child,'message')));
    assert.ok(ready.every(([message])=>message.type==='ready'));
    const attempts=children.map(child=>once(child,'message'));
    const exits=children.map(child=>once(child,'exit'));
    children.forEach(child=>child.send('go'));
    assert.ok((await Promise.all(attempts)).every(([message])=>message.type==='attempting'));
    await delay(100);
    assert.ok(children.every(child=>child.exitCode===null));
    db.exec('COMMIT');
    assert.ok((await Promise.all(exits)).every(([code,signal])=>code===0 && signal===null));
    db.exec('BEGIN');
    const rows=listCandidatePendingInReceiptOrder(db,{installationId:'i',tenantId:'t',limit:20});
    assert.deepEqual(rows.map(row=>row.sequence),Array.from({length:16},(_,index)=>index+1));
    for(const prefix of ['a','b']) assert.deepEqual(rows.filter(row=>row.id.startsWith(`${prefix}-`)).map(row=>row.id),Array.from({length:8},(_,index)=>`${prefix}-${index}`));
    db.exec('COMMIT');
  } finally {
    if(db.isTransaction) db.exec('ROLLBACK');
    for(const child of children) if(child.exitCode===null) child.kill();
    db.close(); rmSync(dir,{recursive:true,force:true});
  }
});
