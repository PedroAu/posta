// Local capacity probe with disposable, synthetic data; no network or ACK.
// This measures a checkpoint, not end-to-end receipt throughput or host SLA.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { initializeManagedSpoolSchema } from '../server/intake/spool-schema.mjs';
import { initializeCandidateReceiptOrder, appendCandidateReceiptOrder } from '../server/intake/spool-sequence-candidate.mjs';
import { computeCandidateOrderedSpoolCommitment, computeCandidateOrderedSpoolCommitmentAsync } from '../server/intake/spool-checkpoint.mjs';

const dir=mkdtempSync(join(tmpdir(),'posta-order-benchmark-'));
const db=new DatabaseSync(join(dir,'spool.sqlite'));
try {
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
  initializeManagedSpoolSchema(db); initializeCandidateReceiptOrder(db); db.exec('COMMIT');
  const insert=db.prepare('INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const order=db.prepare('INSERT INTO intake_candidate_receipt_order(sequence,intent_id) VALUES(?,?)');
  const fixture=(n)=> {
    const id=`fixture-${n}`;
    insert.run(id,'i','t','g','unsubscribe','p',Buffer.from(id),Buffer.alloc(32,1),'key','epoch',Buffer.alloc(12),Buffer.alloc(256,2),Buffer.alloc(16,3),'2026-01-01T00:00:00.000Z','pending');
    return id;
  };
  let inserted=0;
  const results=[];
  for(const size of [1000,5000,15000]) {
    db.exec('BEGIN IMMEDIATE');
    while(inserted<size) { const id=fixture(inserted); inserted++; order.run(inserted,id); }
    db.exec('COMMIT');
    const start=performance.now();
    const heartbeat=new Promise(resolve=>setTimeout(()=>resolve(performance.now()),0));
    db.exec('BEGIN');
    const options={db,installationId:'i',storeId:'s',generationId:'g',epochId:'e',policyVersion:'p',integrityKey:Buffer.alloc(32,9),assertFence:()=>true,maxRows:40000,maxBytes:50000000};
    const checkpoint=computeCandidateOrderedSpoolCommitment(options);
    const checkpointMs=performance.now()-start;
    const heartbeatDelayMs=(await heartbeat)-start;
    let ticks=0, maxGap=0, last=performance.now();
    const timer=setInterval(()=>{const now=performance.now();maxGap=Math.max(maxGap,now-last);last=now;ticks++;},25);
    const asyncStart=performance.now();
    let cooperative;
    try { cooperative=await computeCandidateOrderedSpoolCommitmentAsync(options); }
    finally { clearInterval(timer); }
    const cooperativeMs=performance.now()-asyncStart;
    db.exec('ROLLBACK');
    const appendStart=performance.now();
    db.exec('BEGIN IMMEDIATE'); const id=fixture(size); appendCandidateReceiptOrder(db,id); db.exec('ROLLBACK');
    const appendMs=performance.now()-appendStart;
    if(checkpoint.clean!==false || checkpoint.version!==3 || checkpoint.commitment!==cooperative.commitment) throw new Error('Checkpoint inesperado.');
    results.push({records:size,checkpointMs:Math.round(checkpointMs),heartbeatDelayMs:Math.round(heartbeatDelayMs),cooperativeMs:Math.round(cooperativeMs),heartbeatTicks:ticks,maxHeartbeatGapMs:Math.round(maxGap),appendRollbackMs:Math.round(appendMs)});
  }
  process.stdout.write(`${JSON.stringify({node:process.version,fixture:true,network:false,results})}\n`);
} finally {
  if(db.isTransaction) db.exec('ROLLBACK');
  db.close(); rmSync(dir,{recursive:true,force:true});
}
