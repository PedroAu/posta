// Disposable process used to crash after the SQLite commit and before the
// synthetic external authority confirms an ordered receipt.
import { DatabaseSync } from 'node:sqlite';
import { writeSync } from 'node:fs';
import { createAsyncCommitExecutor } from '../../server/intake/async-commit-executor.mjs';
import { createSpoolStore } from '../../server/intake/spool-store.mjs';

const [spoolPath,authorityPath,genesisText,phase]=process.argv.slice(2);
const db=new DatabaseSync(spoolPath), external=new DatabaseSync(authorityPath);
db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
external.exec('PRAGMA busy_timeout=5000');
const authority={
  async reserve(request) {
    const state=external.prepare('SELECT * FROM state').get();
    if(state.state!=='CONFIRMED' || state.version!==request.expectedVersion || state.position!==request.previousPosition || state.commitment!==request.previousCommitment) return {transport:'UNKNOWN'};
    external.prepare("UPDATE state SET state='PREPARED',operation_id=?").run(request.operationId);
    external.prepare("INSERT INTO log VALUES(?,'PREPARED')").run(request.operationId);
    if(phase==='before-commit' && request.operationType==='intent') external.prepare('INSERT INTO captured_operation VALUES(?)').run(JSON.stringify(request));
    return {transport:'RESPONSE_RECEIVED'};
  },
  async confirm(request) {
    if(request.operationType==='intent') {
      process.send?.({type:'local-committed'});
      // A pending Promise alone does not keep Node alive. Hold an active handle
      // so the parent, not natural event-loop exit, ends this process.
      return new Promise(()=>{ setInterval(()=>{},1000); });
    }
    const state=external.prepare('SELECT * FROM state').get();
    if(state.state!=='PREPARED' || state.operation_id!==request.operationId) return {transport:'UNKNOWN'};
    external.prepare("UPDATE state SET state='CONFIRMED',version=?,position=?,commitment=?,operation_id=NULL").run((BigInt(request.expectedVersion)+2n).toString(),request.position,request.nextCommitment);
    external.prepare("UPDATE log SET state='CONFIRMED' WHERE operation_id=?").run(request.operationId);
    return {transport:'RESPONSE_RECEIVED'};
  },
  async observe(request) {
    const state=external.prepare('SELECT * FROM state').get();
    return {transport:'RESPONSE_RECEIVED',remoteState:state.state==='PREPARED' && state.operation_id===request.operationId ? 'PREPARED' : state.state==='CONFIRMED' && state.position===request.position && state.commitment===request.nextCommitment ? 'CONFIRMED' : 'UNCERTAIN'};
  },
};
const identity={installationId:'i',storeId:'s',generationId:'g',epochId:'e',policyVersion:'p'};
const assertFence=()=>{
  if(phase==='before-commit' && db.isTransaction && db.prepare('SELECT count(*) n FROM intake_candidate_receipt_order').get().n===1) {
    writeSync(1,'before-commit\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);
  }
  return true;
};
const executor=createAsyncCommitExecutor({db,authority,assertFence,...identity,integrityKey:Buffer.alloc(32,9),genesis:JSON.parse(genesisText),maxRows:1000,maxBytes:100000,maxJournalEntries:100,orderedSpool:true});
const keyProvider={activeWrite(_installation,purpose){return {key:Buffer.alloc(32,purpose==='payload'?1:2),keyId:purpose,epochId:'e',proof:'fixture'};},readById(_installation,purpose){return {key:Buffer.alloc(32,purpose==='payload'?1:2)};}};
const store=createSpoolStore({db,installationId:'i',tenantId:'t',generationId:'g',policyVersion:'p',maxRecords:20,maxPayloadBytes:1024,clock:{now:()=>new Date('2026-11-05T12:00:00Z')},keyProvider,
  attestationVerifier:{verifyWrite:({materialCommitment})=>({valid:true,materialUnique:true,continuity:true,materialCommitment})},withIdentityLock:(_id,fn)=>fn(),asyncTransactionRunner:executor.run,
  withAsyncIdentityLock:async(_id,fn)=>fn({assertHeld:()=>true}),schemaMode:'ordered-candidate'});
store.persistAsync({kind:'sns',deliveryFields:['topic','id'],verifiedDigest:Buffer.alloc(32,8),plaintext:Buffer.from('person@example.invalid')})
  .then(()=>{process.send?.({type:'unexpected-success'});process.exitCode=1;process.disconnect?.();})
  .catch(()=>{process.send?.({type:'failed'});process.exitCode=1;process.disconnect?.();});
