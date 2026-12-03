import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {createPublish0018Fixture} from './helpers/publish-0018-fixture.mjs';
import {applyQueueControl,inspectQueueControl} from '../server/intake/operational-queue-controls.mjs';
import {captureOperationalQueueRequest} from '../server/intake/operational-queue-domain.mjs';
import {computeMainCheckpointV2Gateway} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {proveOperationalQueueResult,finishOperationalQueueResult,closeOperationalQueueResult} from '../server/intake/operational-queue-result-readset.mjs';
const anchor={tenantId:'tenant',ownerEmail:'owner@example.invalid',generationId:'generation'},fence=()=>true;
const root=f=>computeMainCheckpointV2Gateway(f.gateway).commitment;
const prove=(f,r,a=anchor,guard=fence)=>proveOperationalQueueResult(f.db,f.gateway,root(f),a,r,Date.now(),guard);
const finish=(f,p,r,a=anchor,guard=fence)=>finishOperationalQueueResult(p,f.db,f.gateway,root(f),a,r,Date.now(),guard);
function control(f,campaign='campaign',action='pause',name='Curso'){
 const r=captureOperationalQueueRequest({operation:'queue.control',operationId:randomUUID(),session:'fixture-session',payload:{campaign,action,confirmName:action==='pause'?null:name,expectedVersion:null}}),args={tenant:'tenant',actor:'actor',campaign};
 const result=f.mutate(()=>applyQueueControl(f.db,args,r,inspectQueueControl(f.db,args,r)));
 return {r:resultRequest(r,result),metadata:result,args};
}
function resultRequest(r,metadata,offset=0){return captureOperationalQueueRequest({operation:'queue.result',operationId:r.operationId,session:r.session,payload:{campaign:r.payload.campaign,digest:metadata.digest,offset}});}
async function ready(){const f=await createPublish0018Fixture();f.advance();f.step();return f;}
test('all 2048-byte chunks exactly match legacy for ordered Unicode JSON, explicit runtime absence and historical controls',async()=>{
 const f=await ready();try{
  const data={z:'é\u0000😀'.repeat(900),'2':'numeric key',name:'Large',status:'queued',sendMode:'local',nested:{b:1,a:null},missing:undefined};
  f.mutate(()=>f.db.prepare('INSERT INTO entities VALUES(?,?,?,?,?)').run('large','tenant','campaigns',JSON.stringify(data),'created'));
  const {r,metadata,args}=control(f,'large');control(f,'large','cancel','Large');
  const chunks=[];let offset=0;f.db.exec('BEGIN');const stable=root(f);f.db.exec('ROLLBACK');
  do{const request={...r,payload:{...r.payload,offset}};f.db.exec('BEGIN');const proof=prove(f,request);assert.deepEqual(Object.keys(proof),[]);assert.throws(()=>finish(f,{...proof},request));const legacy=inspectQueueControl(f.db,args,request);f.db.exec('ROLLBACK; BEGIN');
   const actual=finish(f,proof,request);assert.deepEqual(actual,legacy);assert.throws(()=>finish(f,proof,request));chunks.push(Buffer.from(actual.chunk,'base64'));offset=actual.nextOffset;f.db.exec('ROLLBACK');
  }while(offset!==null);
  const bytes=Buffer.concat(chunks);assert.ok(chunks.length>3);assert.equal(bytes.length,metadata.bytes);assert.equal(createHash('sha256').update(bytes).digest('hex'),metadata.digest);assert.equal(JSON.parse(bytes.toString()).status,'paused');f.db.exec('BEGIN');assert.equal(root(f),stable);f.db.exec('ROLLBACK');
 }finally{f.close();}
});
test('published runtime lineage and current marker reproduce legacy; root/request/generation binding is one-shot',async()=>{
 const f=await ready();try{const {r,args}=control(f);f.db.exec('BEGIN');const p=prove(f,r);assert.deepEqual(finish(f,p,r),inspectQueueControl(f.db,args,r));
  for(const change of [{operationId:randomUUID()},{payload:{...r.payload,offset:2048}}]){const p2=prove(f,r);assert.throws(()=>finish(f,p2,{...r,...change}));assert.throws(()=>finish(f,p2,r));}
  const p3=prove(f,r);assert.throws(()=>finish(f,p3,r,{...anchor,generationId:'other'}));
  const p4=prove(f,r);closeOperationalQueueResult(p4);assert.throws(()=>finish(f,p4,r));f.db.exec('ROLLBACK');
  f.db.exec('BEGIN');const old=prove(f,r);f.db.exec('ROLLBACK');control(f,'campaign','cancel');f.db.exec('BEGIN');assert.throws(()=>finish(f,old,r));assert.deepEqual(finish(f,prove(f,r),r),inspectQueueControl(f.db,args,r));f.db.exec('ROLLBACK');
 }finally{f.close();}
});
test('404/409/400 retain legacy meaning; missing operation is not a full-audit fallback',async()=>{
 const f=await ready();try{f.mutate(()=>f.db.prepare('INSERT INTO entities VALUES(?,?,?,?,?)').run('editable','tenant','campaigns',JSON.stringify({name:'Editable',status:'queued',sendMode:'local'}),'created'));const {r,args}=control(f,'editable');f.db.exec('BEGIN');
  for(const [request,status]of [[{...r,operationId:randomUUID()},404],[{...r,payload:{...r.payload,campaign:'other'}},404],[{...r,payload:{...r.payload,digest:'0'.repeat(64)}},404],[{...r,payload:{...r.payload,offset:1}},400],[{...r,payload:{...r.payload,offset:2048*100}},400]]){
   assert.throws(()=>prove(f,request),error=>error.status===status);assert.throws(()=>inspectQueueControl(f.db,{...args,campaign:request.payload.campaign},request),error=>error.status===status);
  }f.db.exec('ROLLBACK');
  f.mutate(()=>{const e=f.db.prepare('SELECT data FROM entities WHERE id=?').get('editable');f.db.prepare('UPDATE entities SET data=? WHERE id=?').run(JSON.stringify({...JSON.parse(e.data),name:'Changed editorial'}),'editable');});
  f.db.exec('BEGIN');assert.throws(()=>prove(f,r),error=>error.status===409);assert.throws(()=>inspectQueueControl(f.db,args,r),error=>error.status===409);f.db.exec('ROLLBACK');
 }finally{f.close();}
});
test('expiry, logout, fence revocation and unknown schema cannot produce a chunk; no writes occur',async()=>{
 const f=await ready(),now=Date.now;try{const {r}=control(f);f.mutate(()=>f.db.prepare('UPDATE sessions SET expires=? WHERE token=?').run(now()+10000,'fixture-session'));
  f.db.exec('BEGIN');const p=prove(f,r),changes=f.db.prepare('SELECT total_changes() n').get().n;Date.now=()=>now()+20000;assert.throws(()=>finish(f,p,r),error=>error.status===401);Date.now=now;assert.equal(f.db.prepare('SELECT total_changes() n').get().n,changes);
  const revoked=prove(f,r);assert.throws(()=>finish(f,revoked,r,anchor,()=>false));assert.throws(()=>finish(f,revoked,r));f.db.exec('ROLLBACK');
  f.mutate(()=>f.db.prepare('DELETE FROM sessions WHERE token=?').run('fixture-session'));f.db.exec('BEGIN');assert.throws(()=>prove(f,r),error=>error.status===401);f.db.exec('ROLLBACK');
  f.db.exec('BEGIN; CREATE TABLE unknown_result_extension(id TEXT)');assert.throws(()=>prove(f,r));f.db.exec('ROLLBACK');
 }finally{Date.now=now;f.close();}
});
