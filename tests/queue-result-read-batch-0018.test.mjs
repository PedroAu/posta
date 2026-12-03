import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createPublish0018Fixture} from './helpers/publish-0018-fixture.mjs';
import {applyQueueControl,inspectQueueControl} from '../server/intake/operational-queue-controls.mjs';
import {captureOperationalQueueRequest} from '../server/intake/operational-queue-domain.mjs';
import {computeMainCheckpointV2Gateway,withMainQueueResultReadBatch,beginMainCheckpointV2Mutation} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {proveOperationalQueueResult,proveOperationalQueueResultInBatch,finishOperationalQueueResult} from '../server/intake/operational-queue-result-readset.mjs';

const anchor={tenantId:'tenant',ownerEmail:'owner@example.invalid',generationId:'generation'};
const fence=()=>true;
async function ready(){
 const f=await createPublish0018Fixture();
 try{
  const control=captureOperationalQueueRequest({operation:'queue.control',operationId:randomUUID(),session:'fixture-session',payload:{campaign:'batch-result',action:'pause',confirmName:null,expectedVersion:null}});
  f.mutate(()=>f.db.prepare('INSERT INTO entities VALUES(?,?,?,?,?)').run('batch-result','tenant','campaigns',JSON.stringify({name:'Batch',status:'queued',sendMode:'local',body:'é😀'.repeat(1000)}),'created'));
  const args={tenant:'tenant',actor:'actor',campaign:'batch-result'};
  const metadata=f.mutate(()=>applyQueueControl(f.db,args,control,inspectQueueControl(f.db,args,control)));
  const request=captureOperationalQueueRequest({...control,operation:'queue.result',payload:{campaign:args.campaign,digest:metadata.digest,offset:0}});
  f.db.exec('BEGIN');
  return {f,args,request,root:computeMainCheckpointV2Gateway(f.gateway).commitment};
 }catch(error){f.close();throw error;}
}

test('each result proof rebuilds exactly two snapshots and retains byte-exact legacy result',async()=>{
 const {f,args,request,root}=await ready();
 const prepare=f.db.prepare.bind(f.db);let snapshots=0;
 f.db.prepare=(sql)=>{if(sql==='SELECT tree,namespace,hash,row_count,distinct_count FROM posta_main_v2_tree_roots ORDER BY CAST(tree AS BLOB)')snapshots++;return prepare(sql);};
 try{
  const changes=prepare('SELECT total_changes() n').get().n;
  const proof=proveOperationalQueueResult(f.db,f.gateway,root,anchor,request,Date.now(),fence);
  assert.equal(snapshots,2);
  // This boundary models the actual remote-observation gap: no batch remains.
  f.db.exec('ROLLBACK; BEGIN');
  const result=finishOperationalQueueResult(proof,f.db,f.gateway,root,anchor,request,Date.now(),fence);
  assert.equal(snapshots,4);
  assert.deepEqual(result,inspectQueueControl(f.db,args,request));
  assert.equal(prepare('SELECT total_changes() n').get().n,changes);
  assert.throws(()=>finishOperationalQueueResult(proof,f.db,f.gateway,root,anchor,request,Date.now(),fence));
 }finally{f.db.prepare=prepare;f.close();}
});

test('private queue handler refuses forged batch and fixed dispatcher refuses callbacks or writable scope',async()=>{
 const {f,request,root}=await ready();
 try{
  assert.throws(()=>proveOperationalQueueResultInBatch(f.db,f.gateway,root,anchor,request,Date.now(),fence,{}));
  const input={expectedRoot:root,anchor,request,now:Date.now(),assertFence:fence};
  assert.throws(()=>withMainQueueResultReadBatch(f.gateway,{...input,callback:()=>true}));
  let getter=false;
  assert.throws(()=>withMainQueueResultReadBatch(f.gateway,{...input,get expectedRoot(){getter=true;return root;}}));
  assert.equal(getter,false);
  beginMainCheckpointV2Mutation(f.gateway,root);
  assert.throws(()=>proveOperationalQueueResult(f.db,f.gateway,root,anchor,request,Date.now(),fence));
 }finally{f.close();}
});

test('same-connection write then rollback inside a batch invalidates proof and finally clears the batch',async()=>{
 const {f,request,root}=await ready();let calls=0;
 try{
  const guard=()=>{
   if(++calls===2){
    f.db.exec('SAVEPOINT batch_probe');
    f.db.prepare("INSERT INTO meta VALUES('batch-result-probe','changed')").run();
    f.db.exec('ROLLBACK TO batch_probe; RELEASE batch_probe');
   }
   return true;
  };
  assert.throws(()=>proveOperationalQueueResult(f.db,f.gateway,root,anchor,request,Date.now(),guard));
  assert.equal(f.db.prepare("SELECT 1 FROM meta WHERE key='batch-result-probe'").get(),undefined);
  assert.equal(computeMainCheckpointV2Gateway(f.gateway).commitment,root);
  const proof=proveOperationalQueueResult(f.db,f.gateway,root,anchor,request,Date.now(),fence);
  assert.ok(finishOperationalQueueResult(proof,f.db,f.gateway,root,anchor,request,Date.now(),fence).chunk);
 }finally{f.close();}
});

test('nested dispatch, async fence and fence loss never retain a reusable batch',async()=>{
 const {f,request,root}=await ready();let calls=0,nested=0;
 try{
  const input={expectedRoot:root,anchor,request,now:Date.now(),assertFence:fence};
  const guard=()=>{
   if(++calls>1){assert.throws(()=>withMainQueueResultReadBatch(f.gateway,input));nested++;}
   return calls<4;
  };
  assert.throws(()=>proveOperationalQueueResult(f.db,f.gateway,root,anchor,request,Date.now(),guard));
  assert.ok(nested>0);
  assert.throws(()=>proveOperationalQueueResult(f.db,f.gateway,root,anchor,request,Date.now(),async()=>true));
  const proof=proveOperationalQueueResult(f.db,f.gateway,root,anchor,request,Date.now(),fence);
  assert.ok(finishOperationalQueueResult(proof,f.db,f.gateway,root,anchor,request,Date.now(),fence).chunk);
 }finally{f.close();}
});
