import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createPublish0018Fixture} from './helpers/publish-0018-fixture.mjs';
import {applyQueueControl,inspectQueueControl} from '../server/intake/operational-queue-controls.mjs';
import {captureOperationalQueueRequest} from '../server/intake/operational-queue-domain.mjs';
import {computeMainCheckpointV2Gateway} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {proveOperationalQueueReplay,finishOperationalQueueReplay,closeOperationalQueueReplay} from '../server/intake/operational-queue-replay-readset.mjs';
const anchor={tenantId:'tenant',ownerEmail:'owner@example.invalid'},args={tenant:'tenant',actor:'actor',campaign:'campaign'},fence=()=>true;
const request=(action='pause',extra={})=>captureOperationalQueueRequest({operation:'queue.control',operationId:randomUUID(),session:'fixture-session',payload:{campaign:'campaign',action,confirmName:action==='pause'?null:'Curso',expectedVersion:null,...extra}});
const root=f=>computeMainCheckpointV2Gateway(f.gateway).commitment;
const prove=(f,r,a=anchor)=>proveOperationalQueueReplay(f.db,f.gateway,root(f),a,r,Date.now(),fence);
const finish=(f,p,r,a=anchor)=>finishOperationalQueueReplay(p,f.db,f.gateway,root(f),a,r,Date.now(),fence);
const write=(f,r)=>f.mutate(()=>applyQueueControl(f.db,args,r,inspectQueueControl(f.db,args,r)));
async function ready(){const f=await createPublish0018Fixture();f.advance();f.step();return f;}
test('historical readonly receipt matches legacy after later state changes, consumes proof once and keeps cancel cleanupPending',async()=>{
 const f=await ready();try{
  const pause=request(),saved=write(f,pause);const cancel=request('cancel');const cancelled=write(f,cancel);
  f.mutate(()=>f.db.prepare('UPDATE campaign_queue_control_operations SET cleanup_done=1 WHERE operation_id=?').run(cancel.operationId));
  for(const [r,expected]of [[pause,saved],[cancel,cancelled]]){
   f.db.exec('BEGIN');const before=root(f),p=prove(f,r);assert.ok(p);assert.deepEqual(Object.keys(p),[]);assert.throws(()=>finish(f,{...p},r));f.db.exec('ROLLBACK; BEGIN');
   assert.deepEqual(finish(f,p,r),expected);assert.deepEqual(inspectQueueControl(f.db,args,r).result,expected);assert.equal(root(f),before);assert.throws(()=>finish(f,p,r));f.db.exec('ROLLBACK');
  }
  assert.equal(cancelled.cleanupPending,true);assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_queue_control_operations').get().n,2);
 }finally{f.close();}
});
test('authenticated absence falls back; changed request fields and foreign campaign never replay the saved receipt',async()=>{
 const f=await ready();try{const r=request();f.db.exec('BEGIN');assert.equal(prove(f,r),undefined);f.db.exec('ROLLBACK');write(f,r);
  f.db.exec('BEGIN');for(const change of [{action:'cancel'},{confirmName:'different'},{expectedVersion:1}])assert.throws(()=>prove(f,{...r,payload:{...r.payload,...change}}),error=>error.status===409);
  assert.throws(()=>prove(f,{...r,payload:{...r.payload,campaign:'different'}}),error=>error.status===404);
  const p=prove(f,r);assert.throws(()=>finish(f,p,{...r,operationId:randomUUID()}));closeOperationalQueueReplay(p);f.db.exec('ROLLBACK');
 }finally{f.close();}
});
test('logout, expiry and owner changes cannot finish an old read-only proof or receive a fresh receipt',async()=>{
 const f=await ready();const now=Date.now;try{const r=request();write(f,r);f.mutate(()=>f.db.prepare('UPDATE sessions SET expires=? WHERE token=?').run(now()+10000,'fixture-session'));
  f.db.exec('BEGIN');let p=prove(f,r);f.db.exec('ROLLBACK');Date.now=()=>now()+20000;f.db.exec('BEGIN');assert.throws(()=>finish(f,p,r),error=>error.status===401);f.db.exec('ROLLBACK');Date.now=now;
  f.db.exec('BEGIN');p=prove(f,r);assert.throws(()=>finish(f,p,r,{...anchor,ownerEmail:'changed@example.invalid'}));f.db.exec('ROLLBACK');
  f.db.exec('BEGIN');p=prove(f,r);f.db.exec('ROLLBACK');f.mutate(()=>f.db.prepare('DELETE FROM sessions WHERE token=?').run('fixture-session'));f.db.exec('BEGIN');assert.throws(()=>finish(f,p,r));assert.throws(()=>prove(f,r),error=>error.status===401);f.db.exec('ROLLBACK');
 }finally{Date.now=now;f.close();}
});
test('cleanup progress changes the entire receipt proof; unknown business schema fails closed instead of falling back',async()=>{
 const f=await ready();try{const r=request('cancel');write(f,r);f.db.exec('BEGIN');const p=prove(f,r);f.db.exec('ROLLBACK');
  f.mutate(()=>f.db.prepare('UPDATE campaign_queue_control_operations SET cleanup_done=1 WHERE operation_id=?').run(r.operationId));
  f.db.exec('BEGIN');assert.throws(()=>finish(f,p,r));const fresh=prove(f,r);assert.equal(finish(f,fresh,r).cleanupPending,true);f.db.exec('ROLLBACK');
  f.db.exec('BEGIN; CREATE TABLE unknown_queue_extension(id TEXT)');assert.throws(()=>prove(f,r));f.db.exec('ROLLBACK');
 }finally{f.close();}
});

test('another authenticated actor receives 404; owner, tenant and demo changes cannot borrow a receipt',async()=>{
 const f=await ready();try{const r=request();write(f,r);
  f.mutate(()=>{f.db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('other-actor','tenant','OWNER@EXAMPLE.INVALID','Other','synthetic');f.db.prepare('INSERT INTO sessions VALUES(?,?,?)').run('other-session','other-actor',9999999999999);});
  f.db.exec('BEGIN');assert.throws(()=>prove(f,{...r,session:'other-session'}),error=>error.status===404);f.db.exec('ROLLBACK');
  f.mutate(()=>f.db.prepare('UPDATE users SET email=? WHERE id=?').run('changed@example.invalid','actor'));f.db.exec('BEGIN');assert.throws(()=>prove(f,r),error=>error.status===403);f.db.exec('ROLLBACK');
  f.mutate(()=>{f.db.prepare('UPDATE users SET email=? WHERE id=?').run('owner@example.invalid','actor');f.db.prepare('UPDATE tenants SET demo=1 WHERE id=?').run('tenant');});f.db.exec('BEGIN');assert.throws(()=>prove(f,r),error=>error.status===403);f.db.exec('ROLLBACK');
  f.mutate(()=>{f.db.prepare('UPDATE tenants SET demo=0 WHERE id=?').run('tenant');f.db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('other-tenant','Other',0,'{}');f.db.prepare('UPDATE users SET tenant=? WHERE id=?').run('other-tenant','actor');});f.db.exec('BEGIN');assert.throws(()=>prove(f,r),error=>error.status===403);f.db.exec('ROLLBACK');
 }finally{f.close();}
});
